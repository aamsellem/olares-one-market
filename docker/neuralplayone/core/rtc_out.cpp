#include "rtc_out.hpp"

#include <rtc/rtc.hpp>

#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <map>
#include <memory>
#include <mutex>
#include <sstream>
#include <variant>
#include <vector>

namespace rtcout {
namespace {

struct Peer {
  int id = 0;
  std::shared_ptr<rtc::PeerConnection> pc;
  std::shared_ptr<rtc::Track> video, audio;
  std::shared_ptr<rtc::DataChannel> input;
  int lastSeq = -1;  // sequence of the last controller state taken (the channel is unordered)
  std::atomic<bool> needKey{true};  // a peer starts on a keyframe
  bool offered = false;
  // Diagnostics, printed every 5 s: frames handed to each track, sends that threw, frames held for a key.
  std::atomic<uint64_t> vSent{0}, aSent{0}, errors{0}, waitKey{0};
  std::chrono::steady_clock::time_point lastReport = std::chrono::steady_clock::now();
};

std::mutex mu;
std::map<int, std::shared_ptr<Peer>> peers;
std::function<void(const std::string&)> statusFn;
std::function<void()> keyframeFn;
std::function<void(double)> lossFn;
std::function<void(const uint8_t*, size_t)> inputFn;
bool av1 = false;

// Reads the browser's RTCP receiver reports (RR, or SR report blocks) for the fraction of packets lost.
class LossReader final : public rtc::MediaHandler {
 public:
  void incoming(rtc::message_vector& messages, const rtc::message_callback&) override {
    for (auto& m : messages) {
      if (!m || m->type != rtc::Message::Control) continue;
      const auto* d = reinterpret_cast<const uint8_t*>(m->data());
      const size_t n = m->size();
      size_t off = 0;
      while (off + 4 <= n) {
        const uint8_t rc = d[off] & 0x1f, pt = d[off + 1];
        const size_t len = ((size_t(d[off + 2]) << 8) | d[off + 3]) * 4 + 4;
        if (off + len > n) break;
        const size_t blocks = pt == 201 ? off + 8 : pt == 200 ? off + 28 : 0;
        if (blocks && lossFn)
          for (size_t i = 0; i < rc && blocks + 24 * (i + 1) <= off + len; ++i) lossFn(d[blocks + 24 * i + 4] / 256.0);
        off += len;
      }
    }
  }
};
std::atomic<int> live{0};  // peers with an open video track
std::atomic<uint64_t> audioFrames{0};
std::string publicIp, publicPort;

// RTP timestamps follow the media's own clock (console frame index, Opus frame count) so they stay even, but
// are pulled back to the wall clock whenever they drift away from it: frames the console never delivered
// otherwise left the video clock behind the audio one, and the browser delayed playout further and further
// to keep them in sync.
const auto clockStart = std::chrono::steady_clock::now();
double wallSeconds() { return std::chrono::duration<double>(std::chrono::steady_clock::now() - clockStart).count(); }
struct Anchor {
  std::mutex m;
  bool set = false;
  double offset = 0;
  double stamp(double media, double tolerance) {
    std::lock_guard<std::mutex> lock(m);
    const double now = wallSeconds();
    if (!set || std::abs(media + offset - now) > tolerance) offset = now - media, set = true;
    return media + offset;
  }
};
Anchor videoClock, audioClock;
uint16_t localPort = 0;

std::string jsonEscape(const std::string& s) {
  std::string o;
  o.reserve(s.size() + 16);
  for (char c : s) {
    switch (c) {
      case '"': o += "\\\""; break;
      case '\\': o += "\\\\"; break;
      case '\n': o += "\\n"; break;
      case '\r': o += "\\r"; break;
      case '\t': o += "\\t"; break;
      default:
        if (uint8_t(c) < 0x20) o += ' ';
        else o += c;
    }
  }
  return o;
}

void state(int id, const char* s) {
  if (statusFn) statusFn("{\"rtc\":{\"id\":" + std::to_string(id) + ",\"state\":\"" + s + "\"}}");
}

// The pod's own candidates are unreachable from the LAN: announce the node's address and the port Olares
// forwards to this pod instead, in every media section.
std::string announce(const std::string& sdp) {
  if (publicIp.empty() || publicPort.empty()) return sdp;
  std::istringstream in(sdp);
  std::string line, out;
  while (std::getline(in, line)) {
    if (!line.empty() && line.back() == '\r') line.pop_back();
    if (line.rfind("a=candidate:", 0) == 0 || line.rfind("a=end-of-candidates", 0) == 0) continue;
    out += line + "\r\n";
    if (line.rfind("a=mid:", 0) == 0) {
      out += "a=candidate:1 1 UDP 2130706431 " + publicIp + " " + publicPort + " typ host\r\n";
      out += "a=end-of-candidates\r\n";
    }
  }
  return out;
}

// The browser's own candidates are dropped: sent to directly, our packets leave the node with another source
// port than the one the browser talks to (47000 instead of the exposed one), the connection turns
// asymmetric and media stopped after a few seconds. The browser's checks reach us through the exposed port
// anyway, and we answer them on that path (peer-reflexive candidate).
std::string withoutCandidates(const std::string& sdp) {
  std::istringstream in(sdp);
  std::string line, out;
  while (std::getline(in, line)) {
    if (!line.empty() && line.back() == '\r') line.pop_back();
    if (line.rfind("a=candidate:", 0) == 0) continue;
    out += line + "\r\n";
  }
  return out;
}

std::shared_ptr<Peer> find(int id) {
  std::lock_guard<std::mutex> lock(mu);
  auto it = peers.find(id);
  return it == peers.end() ? nullptr : it->second;
}

void drop(int id) {
  std::shared_ptr<Peer> p;
  {
    std::lock_guard<std::mutex> lock(mu);
    auto it = peers.find(id);
    if (it == peers.end()) return;
    p = it->second;
    peers.erase(it);
  }
  if (p->video && p->video->isOpen()) live--;
  try { p->pc->close(); } catch (...) {}
}

std::vector<std::shared_ptr<Peer>> snapshot() {
  std::lock_guard<std::mutex> lock(mu);
  std::vector<std::shared_ptr<Peer>> v;
  v.reserve(peers.size());
  for (auto& [_, p] : peers) v.push_back(p);
  return v;
}

}  // namespace

void setCodec(const std::string& codec) { av1 = codec == "av1"; }

void init(std::function<void(const std::string&)> status, std::function<void()> keyframe, std::function<void(double)> loss,
          std::function<void(const uint8_t*, size_t)> input) {
  statusFn = std::move(status);
  keyframeFn = std::move(keyframe);
  lossFn = std::move(loss);
  inputFn = std::move(input);
  if (const char* e = getenv("RTC_PUBLIC_IP")) publicIp = e;
  if (const char* e = getenv("RTC_PUBLIC_PORT")) publicPort = e;
  if (const char* e = getenv("RTC_PORT")) localPort = uint16_t(atoi(e));
  const char* lv = getenv("RTC_LOG");
  const std::string lvs = lv ? lv : "";
  rtc::InitLogger(lvs == "verbose" ? rtc::LogLevel::Verbose : lvs == "debug" ? rtc::LogLevel::Debug : lvs == "info" ? rtc::LogLevel::Info : rtc::LogLevel::Warning,
                  [](rtc::LogLevel, std::string msg) {
    fprintf(stderr, "[rtc] %s\n", msg.c_str());
  });
}

bool enabled() { return localPort != 0 && !publicIp.empty() && !publicPort.empty(); }

void open(int id) {
  if (!enabled()) {
    state(id, "unavailable");
    return;
  }
  drop(id);
  rtc::Configuration cfg;
  cfg.portRangeBegin = cfg.portRangeEnd = localPort;
  cfg.enableIceUdpMux = true;  // every peer on the one forwarded port
  cfg.disableAutoNegotiation = true;
  auto p = std::make_shared<Peer>();
  p->id = id;
  try {
    p->pc = std::make_shared<rtc::PeerConnection>(cfg);
    const uint32_t vssrc = 0x4e500000u + uint32_t(id) * 2, assrc = vssrc + 1;
    const std::string cname = "neuralplayone", msid = "ps5";

    // H.264 High profile: NVENC and the PS5 both send it. Any level, the browser decodes what comes.
    // AV1 (main profile, level 4.1 covers 1080p60) when the session encodes it.
    const int vpt = av1 ? 45 : 102;
    auto vdesc = rtc::Description::Video("video", rtc::Description::Direction::SendOnly);
    if (av1) vdesc.addAV1Codec(vpt, "level-idx=9;profile=0;tier=0");
    else vdesc.addH264Codec(vpt, "profile-level-id=640034;packetization-mode=1;level-asymmetry-allowed=1");
    vdesc.addSSRC(vssrc, cname, msid, "video");
    vdesc.addExtMap(rtc::Description::Entry::ExtMap(3, "http://www.webrtc.org/experiments/rtp-hdrext/playout-delay"));
    p->video = p->pc->addTrack(vdesc);
    auto vcfg = std::make_shared<rtc::RtpPacketizationConfig>(vssrc, cname, vpt, rtc::H264RtpPacketizer::ClockRate);
    // Playout delay extension: tells the browser to show frames within 0-60 ms instead of growing its jitter
    // buffer on a lossy Wi-Fi link (what game streaming services send).
    vcfg->playoutDelayId = 3;
    vcfg->playoutDelayMin = 0;
    vcfg->playoutDelayMax = 6;  // in 10 ms units
    std::shared_ptr<rtc::RtpPacketizer> vpack;
    if (av1) vpack = std::make_shared<rtc::AV1RtpPacketizer>(rtc::AV1RtpPacketizer::Packetization::TemporalUnit, vcfg);
    else vpack = std::make_shared<rtc::H264RtpPacketizer>(rtc::NalUnit::Separator::StartSequence, vcfg);
    vpack->addToChain(std::make_shared<rtc::RtcpSrReporter>(vcfg));
    vpack->addToChain(std::make_shared<rtc::RtcpNackResponder>(4096));  // ~2 s of packets at 20 Mb/s
    vpack->addToChain(std::make_shared<LossReader>());
    vpack->addToChain(std::make_shared<rtc::PliHandler>([id] {
      if (auto q = find(id)) q->needKey = true;
      if (keyframeFn) keyframeFn();
    }));
    p->video->setMediaHandler(vpack);

    auto adesc = rtc::Description::Audio("audio", rtc::Description::Direction::SendOnly);
    adesc.addOpusCodec(111);
    adesc.addSSRC(assrc, cname, msid, "audio");
    p->audio = p->pc->addTrack(adesc);
    auto acfg = std::make_shared<rtc::RtpPacketizationConfig>(assrc, cname, 111, rtc::OpusRtpPacketizer::DefaultClockRate);
    auto apack = std::make_shared<rtc::OpusRtpPacketizer>(acfg);
    apack->addToChain(std::make_shared<rtc::RtcpSrReporter>(acfg));
    apack->addToChain(std::make_shared<rtc::RtcpNackResponder>());
    p->audio->setMediaHandler(apack);

    std::weak_ptr<Peer> wp = p;
    // Controller states: the newest wins, a late or repeated one is dropped (16-bit sequence, wrapping).
    rtc::DataChannelInit dci;
    dci.reliability.unordered = true;
    dci.reliability.maxRetransmits = 0;
    p->input = p->pc->createDataChannel("input", dci);
    p->input->onMessage([wp](rtc::message_variant m) {
      auto q = wp.lock();
      const auto* b = std::get_if<rtc::binary>(&m);
      if (!q || !b || b->size() < 16 || !inputFn) return;
      const auto* d = reinterpret_cast<const uint8_t*>(b->data());
      const int seq = d[0] | d[1] << 8;
      if (q->lastSeq >= 0 && int16_t(uint16_t(seq - q->lastSeq)) <= 0) return;
      q->lastSeq = seq;
      inputFn(d + 2, b->size() - 2);
    });
    p->video->onOpen([wp] {
      if (auto q = wp.lock()) {
        live++;
        q->needKey = true;
        if (keyframeFn) keyframeFn();
        state(q->id, "open");
      }
    });
    p->pc->onStateChange([wp](rtc::PeerConnection::State s) {
      auto q = wp.lock();
      if (!q) return;
      if (s == rtc::PeerConnection::State::Connected) state(q->id, "connected");
      if (s == rtc::PeerConnection::State::Disconnected) state(q->id, "disconnected");
      if (s == rtc::PeerConnection::State::Failed) state(q->id, "failed");
      if (s == rtc::PeerConnection::State::Closed) state(q->id, "closed");
    });
    p->pc->onIceStateChange([wp](rtc::PeerConnection::IceState s) {
      if (auto q = wp.lock()) fprintf(stderr, "[rtc] peer %d ice state %d\n", q->id, int(s));
    });
    p->video->onClosed([wp] { if (auto q = wp.lock()) fprintf(stderr, "[rtc] peer %d video track closed\n", q->id); });
    // Send the offer once the pod's socket is bound (gathering done), with the forwarded address in it.
    p->pc->onGatheringStateChange([wp](rtc::PeerConnection::GatheringState g) {
      auto q = wp.lock();
      if (!q || g != rtc::PeerConnection::GatheringState::Complete || q->offered) return;
      q->offered = true;
      auto d = q->pc->localDescription();
      if (!d) return;
      std::string sdp = announce(std::string(*d));
      if (statusFn)
        statusFn("{\"rtc\":{\"id\":" + std::to_string(q->id) + ",\"type\":\"offer\",\"sdp\":\"" + jsonEscape(sdp) + "\"}}");
    });
    {
      std::lock_guard<std::mutex> lock(mu);
      peers[id] = p;
    }
    p->pc->setLocalDescription(rtc::Description::Type::Offer);
  } catch (const std::exception& ex) {
    fprintf(stderr, "[rtc] peer %d: %s\n", id, ex.what());
    state(id, "failed");
    drop(id);
  }
}

void answer(int id, const std::string& sdp) {
  auto p = find(id);
  if (!p) return;
  try {
    p->pc->setRemoteDescription(rtc::Description(withoutCandidates(sdp), rtc::Description::Type::Answer));
  } catch (const std::exception& ex) {
    fprintf(stderr, "[rtc] answer %d: %s\n", id, ex.what());
    state(id, "failed");
    drop(id);
  }
}

void close(int id) { drop(id); }

void closeAll() {
  for (auto& p : snapshot()) drop(p->id);
}

void video(const uint8_t* data, size_t n, bool key, double mediaSeconds) {
  const double seconds = videoClock.stamp(mediaSeconds, 0.05);
  for (auto& p : snapshot()) {
    if (!p->video) continue;
    const auto now = std::chrono::steady_clock::now();
    if (now - p->lastReport > std::chrono::seconds(5)) {
      p->lastReport = now;
      fprintf(stderr, "[rtc] peer %d: video %llu audio %llu frames sent, %llu errors, %llu held for a keyframe, track %s, pc state %d\n",
              p->id, (unsigned long long)p->vSent.exchange(0), (unsigned long long)p->aSent.exchange(0),
              (unsigned long long)p->errors.exchange(0), (unsigned long long)p->waitKey.exchange(0),
              p->video->isOpen() ? "open" : "closed", int(p->pc->state()));
    }
    if (!p->video->isOpen()) continue;
    if (p->needKey) {
      if (!key) { ++p->waitKey; continue; }
      p->needKey = false;
    }
    try {
      p->video->sendFrame(reinterpret_cast<const std::byte*>(data), n, rtc::FrameInfo(std::chrono::duration<double>(seconds)));
      ++p->vSent;
    } catch (const std::exception& ex) {
      if (p->errors++ == 0) fprintf(stderr, "[rtc] peer %d video send: %s\n", p->id, ex.what());
    }
  }
}

void audio(const uint8_t* data, size_t n) {
  // Opus frames of 10 ms from the console: the RTP clock follows their count.
  const double seconds = audioClock.stamp(double(audioFrames++) * 0.01, 0.1);
  if (live.load() <= 0) return;
  for (auto& p : snapshot()) {
    if (!p->audio || !p->audio->isOpen()) continue;
    try {
      p->audio->sendFrame(reinterpret_cast<const std::byte*>(data), n, rtc::FrameInfo(std::chrono::duration<double>(seconds)));
      ++p->aSent;
    } catch (...) {
      ++p->errors;
    }
  }
}

}  // namespace rtcout
