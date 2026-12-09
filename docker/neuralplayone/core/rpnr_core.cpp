// rpnr-core: PS5 Remote Play (libchiaki, H.264 or HEVC) -> decode -> DLSS 5 NR (LiveNr) -> NVENC (H.264 or AV1).
//
//   rpnr-core probe  <host>                         -> JSON {"state":"ready|standby|unknown",...}
//   rpnr-core wake   <host> <regist_key_hex>
//   rpnr-core regist <host> <psn_account_id_b64> <pin>  -> JSON {"regist_key":"..","rp_key":"..",...}
//   rpnr-core stream <host> <regist_key_hex> <rp_key_hex> <psn_account_id_b64>
//   rpnr-core file   <video>                        (same pipeline, a local video replaces the PS5)
//
// stream/file speak a framed protocol: [u8 type][u32 len LE][payload].
//   out 1 video  [u8 keyframe][u64 pts_us][H.264 Annex B or AV1 OBUs] (NVENC, or the console's own stream in direct mode)
//   out 2 audio header JSON, out 3 opus packet, out 4 status JSON
//   in  1 controller [u32 buttons][u8 l2][u8 r2][i16 lx ly rx ry]
//   in  2 settings JSON {"nr":bool,"intensity":f,"style":n,"skin":f}, in 3 request IDR, in 4 PS home, in 5 quit, in 6 rest mode
//   in  7 WebRTC open {"id":n} (the core answers {"rtc":{"id":n,"type":"offer","sdp":".."}}),
//       8 WebRTC answer {"id":n,"sdp":".."}, 9 WebRTC close {"id":n} (see rtc_out.hpp)
#include "rtc_out.hpp"

#include <chiaki/base64.h>
#include <chiaki/controller.h>
#include <chiaki/discovery.h>
#include <chiaki/log.h>
#include <chiaki/regist.h>
#include <chiaki/session.h>

extern "C" {
#include <libavcodec/avcodec.h>
#include <libavcodec/bsf.h>
#include <libavformat/avformat.h>
#include <libavutil/imgutils.h>
#include <libavutil/opt.h>
#include <libswscale/swscale.h>
}

#include <arpa/inet.h>
#include <dlfcn.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <execinfo.h>
#include <csignal>
#include <unistd.h>

#include <atomic>
#include <cmath>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "live_nr.h"

namespace {

using Clock = std::chrono::steady_clock;
constexpr uint32_t W = 1920, H = 1080;

// ---------- framed stdout / stdin ----------
// Messages go through a queue drained by one writer thread: libchiaki calls the audio callback on the
// thread that reads the PS5's UDP socket, and a blocking pipe write there (behind a 300 KB keyframe)
// let the socket's 200 KB receive buffer overflow, which showed up as lost frames and stutter.
std::mutex outMutex;
std::condition_variable outCv;
std::deque<std::vector<uint8_t>> outQueue;
size_t outBytes = 0;
bool outDropVideo = false;
void writerLoop() {
  for (;;) {
    std::vector<uint8_t> msg;
    {
      std::unique_lock<std::mutex> lock(outMutex);
      outCv.wait(lock, [] { return !outQueue.empty(); });
      msg.swap(outQueue.front());
      outQueue.pop_front();
      outBytes -= msg.size();
    }
    fwrite(msg.data(), 1, msg.size(), stdout);
    fflush(stdout);
    outCv.notify_all();
  }
}
void emit(uint8_t type, const void* a, size_t na, const void* b = nullptr, size_t nb = 0) {
  static std::once_flag started;
  std::call_once(started, [] { std::thread(writerLoop).detach(); });
  uint32_t len = uint32_t(na + nb);
  std::vector<uint8_t> msg(5 + len);
  uint8_t head[5] = {type, uint8_t(len), uint8_t(len >> 8), uint8_t(len >> 16), uint8_t(len >> 24)};
  std::memcpy(msg.data(), head, 5);
  if (na) std::memcpy(msg.data() + 5, a, na);
  if (nb) std::memcpy(msg.data() + 5 + na, b, nb);
  std::lock_guard<std::mutex> lock(outMutex);
  if (type == 1) {  // the reader stalled: skip video up to the next keyframe rather than queue it
    const bool key = na && static_cast<const uint8_t*>(a)[0] == 1;
    if (outBytes > (4u << 20)) outDropVideo = true;
    if (outDropVideo && !key) return;
    outDropVideo = false;
  }
  outBytes += msg.size();
  outQueue.push_back(std::move(msg));
  outCv.notify_all();
}
void flushOut() {  // before _exit: let the last status messages out (at most 1 s)
  std::unique_lock<std::mutex> lock(outMutex);
  outCv.wait_for(lock, std::chrono::seconds(1), [] { return outQueue.empty(); });
  lock.unlock();
  fflush(stdout);
}
void status(const std::string& json) { emit(4, json.data(), json.size()); }
std::string jstr(const std::string& s) {
  std::string o = "\"";
  for (char c : s) {
    if (c == '"' || c == '\\') o += '\\', o += c;
    else if (uint8_t(c) < 0x20) o += ' ';
    else o += c;
  }
  return o + "\"";
}
float jnum(const std::string& j, const char* key, float def) {
  auto p = j.find(std::string("\"") + key + "\"");
  if (p == std::string::npos) return def;
  p = j.find(':', p);
  if (p == std::string::npos) return def;
  auto v = j.substr(p + 1);
  while (!v.empty() && v[0] == ' ') v.erase(0, 1);
  if (v.rfind("true", 0) == 0) return 1;
  if (v.rfind("false", 0) == 0) return 0;
  return float(std::atof(v.c_str()));
}

// The string value of `key` in a flat JSON object (enough for an SDP: \n \r \" \\ \/ \t \uXXXX for ASCII).
std::string jget(const std::string& j, const char* key) {
  auto p = j.find(std::string("\"") + key + "\"");
  if (p == std::string::npos) return {};
  p = j.find(':', p);
  if (p == std::string::npos) return {};
  p = j.find('"', p);
  if (p == std::string::npos) return {};
  std::string o;
  for (size_t i = p + 1; i < j.size(); ++i) {
    char c = j[i];
    if (c == '"') break;
    if (c != '\\' || i + 1 >= j.size()) { o += c; continue; }
    char e = j[++i];
    if (e == 'n') o += '\n';
    else if (e == 'r') o += '\r';
    else if (e == 't') o += '\t';
    else if (e == 'u' && i + 4 < j.size()) { o += char(std::stoi(j.substr(i + 1, 4), nullptr, 16) & 0x7f); i += 4; }
    else o += e;
  }
  return o;
}

std::string hex(const uint8_t* p, size_t n) {
  static const char* d = "0123456789abcdef";
  std::string s;
  for (size_t i = 0; i < n; ++i) s += d[p[i] >> 4], s += d[p[i] & 15];
  return s;
}
bool unhex(const std::string& s, uint8_t* out, size_t n) {
  if (s.size() != n * 2) return false;
  for (size_t i = 0; i < n; ++i) out[i] = uint8_t(std::stoul(s.substr(i * 2, 2), nullptr, 16));
  return true;
}

void logCb(ChiakiLogLevel level, const char* msg, void*) {
  if (level & (CHIAKI_LOG_ERROR | CHIAKI_LOG_WARNING | CHIAKI_LOG_INFO)) fprintf(stderr, "[chiaki] %s\n", msg);
}

std::atomic<int> gInputs{0};
ChiakiSession* gSession = nullptr;  // set while streaming from the PS5, for keyframe requests

// GPU load seen through NVML (dlopen, so the binary runs without it). Returns -1 when unavailable.
int gpuUtilization() {
  struct Util { unsigned gpu, memory; };
  static void* h = nullptr;
  static int (*init)() = nullptr;
  static int (*getHandle)(unsigned, void**) = nullptr;
  static int (*getUtil)(void*, Util*) = nullptr;
  static void* dev = nullptr;
  static bool tried = false;
  if (!tried) {
    tried = true;
    h = dlopen("libnvidia-ml.so.1", RTLD_NOW);
    if (h) {
      init = (int (*)())dlsym(h, "nvmlInit_v2");
      getHandle = (int (*)(unsigned, void**))dlsym(h, "nvmlDeviceGetHandleByIndex_v2");
      getUtil = (int (*)(void*, Util*))dlsym(h, "nvmlDeviceGetUtilizationRates");
      if (!init || !getHandle || !getUtil || init() != 0 || getHandle(0, &dev) != 0) dev = nullptr;
    }
  }
  Util u{};
  if (!dev || getUtil(dev, &u) != 0) return -1;
  return int(u.gpu);
}

// What an Annex B access unit holds: a picture (slice), a keyframe, parameter sets (H.264 or HEVC NAL types).
struct AuInfo {
  bool slice = false, key = false, params = false;
};
AuInfo inspect(const uint8_t* p, size_t n, bool hevc) {
  AuInfo a;
  for (size_t i = 0; i + 3 < n; ++i) {
    if (p[i] || p[i + 1] || p[i + 2] != 1) continue;
    if (hevc) {
      const int t = (p[i + 3] >> 1) & 0x3f;
      if (t <= 21) a.slice = true;              // coded slices: 0-9 ordinary pictures, 16-21 random access points
      if (t >= 16 && t <= 21) a.key = true;     // BLA, IDR, CRA
      if (t >= 32 && t <= 34) a.params = true;  // VPS, SPS, PPS
    } else {
      const int t = p[i + 3] & 0x1f;
      if (t == 1 || t == 5) a.slice = true;
      if (t == 5) a.key = true;
      if (t == 7 || t == 8) a.params = true;
    }
    i += 2;
  }
  return a;
}
std::atomic<uint32_t> gButtons{0};

// ---------- pipeline: H.264/HEVC access units -> decode -> NR -> NVENC (H.264 or AV1) ----------
// Two threads: the decoder queues pictures in `ready` (two at most, the oldest goes first), the NR thread
// takes them, runs NR and encodes. Two, not one: Wi-Fi often delivers frames in pairs, and keeping only the
// newest threw half of them away (30 fps out of 60 at 12 ms a frame); NR catches up a pair in a few frames.
// The picture stays in the decoder's YUV planes up to the GPU, which turns it into RGB itself (live_yuv.comp),
// and NVENC reads NR's result where it lies and converts back to YUV on the GPU: no colour conversion and no
// full-frame copy on the CPU (measured 1080p: swscale 2-3 ms and two 8 MB copies a frame before).
struct Pipeline {
  std::string modelDir, kernelDir, shaderDir;
  std::atomic<bool> nrOn{true}, idr{false}, quit{false}, paramsDirty{true};
  // Without DLSS (switched off, or by itself while another app keeps the GPU busy: Olares time-slices the GPU,
  // NR then waits up to 600 ms for its turn and the frame rate collapses; DLSS comes back once the GPU has
  // been quiet), the console's own stream goes to the browser untouched, no GPU at all. That needs a stream
  // the browser's decoder for this session takes as it is: H.264 from the console and H.264 to the browser.
  // With HEVC from the console or AV1 to the browser, the picture is decoded and encoded again, without NR.
  std::atomic<bool> autoDirect{false}, wasDirect{false};
  AVCodecID srcCodec = AV_CODEC_ID_H264;
  std::string outCodec = "h264";  // what the encoder produces
  bool passthroughOk() const { return srcCodec == AV_CODEC_ID_H264 && outCodec == "h264"; }
  bool bypass() const { return !nrOn || autoDirect; }
  bool direct() const { return bypass() && passthroughOk(); }
  bool directWaitKey = true, nrWaitKey = false;
  std::vector<uint8_t> paramSets;  // the console sends its parameter sets once, as a sample of their own
  int64_t srcIndex = 0;  // console frames received: the 60 fps timeline both streams' timestamps follow
  int slowSecs = 0, quietSecs = 0, directSecs = 0;
  std::mutex statsM;
  // skin: how far the model may reshape skin, 0 (faces stay as the game drew them) to 1; negative: like the rest.
  std::atomic<float> intensity{1.f}, style{1.f}, skin{-1.f};
  // NVENC bitrate follows the browsers' WebRTC loss reports (AIMD): -25 % above 5 % loss, -8 % above 2 %,
  // +0.4 Mb/s per report under 1 %, between 3 Mb/s and STREAM_MBPS.
  std::atomic<int64_t> rateTarget{0};
  int64_t rateMax = 0;
  bool adaptive = true;
  std::mutex rateM;
  double rateNow = 0;
  std::atomic<int> lossPermille{-1};  // the worst loss the browsers reported since the last stats line
  std::atomic<int> srcLost{0}, srcHeight{0};  // console frames lost since the last stats line; picture height received
  void setRate(double mbps, bool adapt) {  // the viewer's maximum, live
    std::lock_guard<std::mutex> lock(rateM);
    if (mbps >= 1) rateMax = int64_t(mbps * 1e6);
    adaptive = adapt;
    rateNow = double(rateMax);  // start from the new maximum; loss reports bring it down if the link can't carry it
    rateTarget = rateMax;
  }
  void onLoss(double fraction) {
    const int pm = int(fraction * 1000);
    if (pm > lossPermille.load()) lossPermille = pm;
    std::lock_guard<std::mutex> lock(rateM);
    if (!rateMax || !adaptive) return;
    if (rateNow <= 0) rateNow = double(rateMax);
    if (fraction > 0.05) rateNow *= 0.75;
    else if (fraction > 0.02) rateNow *= 0.92;
    else if (fraction < 0.01) rateNow += 400e3;
    rateNow = std::min(double(rateMax), std::max(3e6, rateNow));
    rateTarget = int64_t(rateNow);
  }
  std::mutex m;
  std::condition_variable cv;
  std::deque<std::vector<uint8_t>> queue;
  std::deque<int64_t> queueIndex;  // srcIndex of each queued access unit (-1: parameter sets)
  std::thread worker, nrThread;
  std::mutex fm;
  std::condition_variable fcv;
  std::deque<AVFrame*> ready;      // decoded pictures for NR, still in the decoder's own buffers
  std::deque<int64_t> readyIndex;  // their place in the source sequence: the pts, so skipped frames leave gaps
  int64_t curIndex = 0, workIndex = 0;
  std::unique_ptr<LiveNr> nr;
  std::string nrError;
  // GPU_CONVERT=0 keeps the colour conversion on the CPU (swscale), as before 0.1.23, to compare or as a way out.
  bool gpuConvert = !(getenv("GPU_CONVERT") && std::string(getenv("GPU_CONVERT")) == "0");

  AVCodecContext* dec = nullptr;
  AVCodecContext* enc = nullptr;
  SwsContext* toRgba = nullptr;
  AVBSFContext* vui = nullptr;  // rewrites the colour description NVENC writes
  AVFrame* frame = av_frame_alloc();
  AVFrame* encFrame = av_frame_alloc();
  AVPacket* pkt = av_packet_alloc();
  AVPacket* encPkt = av_packet_alloc();
  std::vector<uint8_t> rgba;  // the CPU conversion's picture, when it is used
  int fps = 60;
  Clock::time_point statsAt = Clock::now();
  int statsFrames = 0;
  std::atomic<int> statsDecoded{0};
  std::atomic<int64_t> statsDecUs{0};  // time in the decoder since the last stats line
  double statsNr = 0, statsTotal = 0, statsPrep = 0, statsEnc = 0;

  void start(AVCodecID codec, int fpsIn) {
    fps = fpsIn;
    srcCodec = codec;
    const AVCodec* d = avcodec_find_decoder(codec);
    dec = avcodec_alloc_context3(d);
    // One thread: slice threading crashed (heap corruption) on the damaged frames the console sends over a lossy
    // link, and one core decodes 1080p60 at 20 Mb/s in a few ms. No frame threading: a frame of latency per thread.
    dec->thread_count = 1;
    dec->flags |= AV_CODEC_FLAG_LOW_DELAY;
    if (avcodec_open2(dec, d, nullptr) < 0) throw std::runtime_error("decoder open failed");
    openEncoder();
    rtcout::setCodec(outCodec);
    status(std::string("{\"video\":{\"codec\":\"") + outCodec + "\",\"source\":\"" + (codec == AV_CODEC_ID_HEVC ? "hevc" : "h264") + "\"}}");
    worker = std::thread([this] { run(); });
    nrThread = std::thread([this] { nrLoop(); });
  }

  void openEncoder() {
    // First with the quality options (preset p4, spatial AQ: more bits where the eye sees them, which shows at
    // 6-10 Mb/s); if this driver refuses the combination, the plain low-latency setup that always worked.
    // AV1 (OUT_CODEC=av1) when asked for; H.264 if this GPU or driver has no AV1 encoder.
    const std::string want = getenv("OUT_CODEC") ? getenv("OUT_CODEC") : "h264";
    if (want == "av1") {
      if (const AVCodec* e = avcodec_find_encoder_by_name("av1_nvenc"); e && (tryOpenEncoder(e, true) || tryOpenEncoder(e, false)))
        outCodec = "av1";
      else
        fprintf(stderr, "[rpnr] av1_nvenc unavailable, encoding H.264\n");
    }
    if (!enc) {
      const AVCodec* e = avcodec_find_encoder_by_name("h264_nvenc");
      if (!e) throw std::runtime_error("h264_nvenc not available");
      if (!tryOpenEncoder(e, true)) {
        fprintf(stderr, "[rpnr] NVENC quality options refused, using the basic setup\n");
        if (!tryOpenEncoder(e, false)) throw std::runtime_error("h264_nvenc open failed");
      }
      outCodec = "h264";
    }
    // FFmpeg labels NVENC's RGB-input streams BT.601, but the YUV in them is the console's own (BT.709 in HD,
    // see the colour note in toRgbaCpu()). Label them BT.709 so decoders that follow the label (not Chrome's
    // WebCodecs for H.264, which assumes BT.709 for HD anyway) show the same colours.
    const bool av1 = outCodec == "av1";
    if (const AVBitStreamFilter* f = av_bsf_get_by_name(av1 ? "av1_metadata" : "h264_metadata"); f && av_bsf_alloc(f, &vui) == 0) {
      avcodec_parameters_from_context(vui->par_in, enc);
      vui->time_base_in = enc->time_base;
      av_opt_set(vui->priv_data, av1 ? "color_primaries" : "colour_primaries", "1", 0);
      av_opt_set(vui->priv_data, "transfer_characteristics", "1", 0);
      av_opt_set(vui->priv_data, "matrix_coefficients", "1", 0);
      if (av_bsf_init(vui) < 0) av_bsf_free(&vui);
    }
  }

  bool tryOpenEncoder(const AVCodec* e, bool quality) {
    const bool h264 = std::string(e->name) == "h264_nvenc";
    enc = avcodec_alloc_context3(e);
    enc->width = W;
    enc->height = H;
    enc->pix_fmt = AV_PIX_FMT_RGBA;  // NVENC converts to YUV on the GPU
    enc->time_base = AVRational{1, 1000000};
    enc->framerate = AVRational{fps, 1};
    const int64_t rate = int64_t(atoi(getenv("STREAM_MBPS") ? getenv("STREAM_MBPS") : "15")) * 1'000'000;
    enc->bit_rate = rate;
    rateMax = rate;
    rateTarget = rate;
    adaptive = !(getenv("RATE_ADAPTIVE") && std::string(getenv("RATE_ADAPTIVE")) == "0");
    enc->rc_max_rate = rate * 6 / 5;
    enc->rc_buffer_size = int(rate / fps);  // one frame of VBV: no encoder-side queueing
    // Intra-refresh: the picture is refreshed in bands over half a second instead of by a 150-300 KB keyframe
    // that clogs Wi-Fi for several frames. IDRs still come on request (new viewer, decoder restart).
    enc->gop_size = fps / 2;
    enc->max_b_frames = 0;
    if (h264) {
#ifdef AV_PROFILE_H264_HIGH
      enc->profile = AV_PROFILE_H264_HIGH;
#else
      enc->profile = FF_PROFILE_H264_HIGH;
#endif
    }
    // NVENC_PRESET (p1 fastest to p7) and NVENC_AQ=0 override the quality setup, to trade picture for encode time.
    const char* preset = getenv("NVENC_PRESET");
    const bool aq = !(getenv("NVENC_AQ") && std::string(getenv("NVENC_AQ")) == "0");
    av_opt_set(enc->priv_data, "preset", quality ? (preset && *preset ? preset : "p4") : "p3", 0);
    if (quality) {
      if (aq) av_opt_set(enc->priv_data, "spatial-aq", "1", 0);
      if (h264) av_opt_set(enc->priv_data, "profile", "high", 0);  // h264_nvenc's own option; it defaulted to Main
    }
    av_opt_set(enc->priv_data, "tune", "ull", 0);
    av_opt_set(enc->priv_data, "rc", "cbr", 0);
    av_opt_set(enc->priv_data, "zerolatency", "1", 0);
    av_opt_set(enc->priv_data, "delay", "0", 0);
    av_opt_set(enc->priv_data, "forced-idr", "1", 0);
    if (av_opt_set(enc->priv_data, "intra-refresh", "1", 0) < 0) fprintf(stderr, "[rpnr] NVENC intra-refresh unavailable\n");
    if (avcodec_open2(enc, e, nullptr) < 0) {
      avcodec_free_context(&enc);
      return false;
    }
    fprintf(stderr, "[rpnr] encoder %s (%s options)\n", e->name, quality ? "quality" : "basic");
    return true;
  }

  void loadNr() {
    try {
      nr = std::make_unique<LiveNr>(W, H, modelDir, kernelDir, shaderDir);
      status("{\"nr\":\"ready\",\"device\":" + jstr(nr->deviceName()) + "}");
    } catch (const std::exception& ex) {
      nrError = ex.what();
      status("{\"nr\":\"error\",\"error\":" + jstr(nrError) + "}");
      fprintf(stderr, "[rpnr] NR unavailable: %s\n", ex.what());
    }
  }

  void push(const uint8_t* buf, size_t n) {
    const AuInfo au = inspect(buf, n, srcCodec == AV_CODEC_ID_HEVC);
    const bool hasSlice = au.slice, key = au.key;
    if (!hasSlice && au.params) paramSets.assign(buf, buf + n);  // in either mode, for later
    const int64_t index = hasSlice ? srcIndex++ : -1;
    if (direct()) {
      if (!wasDirect.exchange(true)) {
        status("{\"stream\":\"direct\"}");  // the browser starts a new decoder for the other stream
        directWaitKey = true;
        if (gSession) chiaki_session_request_idr(gSession);
      }
      if (!hasSlice) return;  // SPS/PPS alone go out with the next keyframe
      if (directWaitKey && !key) return;
      directWaitKey = false;
      // The browser's decoder needs SPS/PPS in each keyframe it may restart from; IDRs from the console lack them.
      std::vector<uint8_t> withSets;
      if (key && !au.params && !paramSets.empty()) {
        withSets.reserve(paramSets.size() + n);
        withSets.insert(withSets.end(), paramSets.begin(), paramSets.end());
        withSets.insert(withSets.end(), buf, buf + n);
        buf = withSets.data();
        n = withSets.size();
      }
      uint8_t head[9];
      head[0] = key ? 1 : 0;
      uint64_t pts = uint64_t(index) * 1000000 / uint64_t(fps);
      std::memcpy(head + 1, &pts, 8);
      emit(1, head, 9, buf, n);
      rtcout::video(buf, n, key, double(index) / fps);
      ++statsDecoded;
      tickStats(0, 0, 0, 0, true);
      return;
    }
    if (wasDirect.exchange(false)) {  // back to DLSS: the decoder restarts on a console keyframe
      status("{\"stream\":\"nr\"}");
      std::lock_guard<std::mutex> lock(m);
      queue.clear();
      queueIndex.clear();
      // A session that began in direct mode never fed SPS/PPS to the decoder ("non-existing PPS").
      if (!paramSets.empty()) queue.push_back(paramSets), queueIndex.push_back(-1);
      nrWaitKey = true;
      idr = true;
      if (gSession) chiaki_session_request_idr(gSession);
    }
    if (nrWaitKey) {
      if (hasSlice && !key) return;
      if (key) nrWaitKey = false;
    }
    std::lock_guard<std::mutex> lock(m);
    if (queue.size() > 120) queue.clear(), queueIndex.clear(), idr = true;  // hopelessly behind: start over from a keyframe
    queue.emplace_back(buf, buf + n);
    queueIndex.push_back(index);
    cv.notify_one();
  }

  void stop() {
    quit = true;
    cv.notify_all();
    fcv.notify_all();
    if (worker.joinable()) worker.join();
    if (nrThread.joinable()) nrThread.join();
  }

  void run() {
    while (!quit) {
      std::deque<std::vector<uint8_t>> batch;
      std::deque<int64_t> batchIndex;
      {
        std::unique_lock<std::mutex> lock(m);
        cv.wait(lock, [this] { return quit || !queue.empty(); });
        batch.swap(queue);
        batchIndex.swap(queueIndex);
      }
      // Decode every access unit (references); NR gets the newest two pictures.
      for (size_t b = 0; b < batch.size(); ++b) {
        auto& au = batch[b];
        if (batchIndex[b] >= 0) curIndex = batchIndex[b];  // low-delay decoder: the picture is this unit's
        const auto t0 = Clock::now();
        pkt->data = au.data();
        pkt->size = int(au.size());
        if (avcodec_send_packet(dec, pkt) < 0) continue;
        while (avcodec_receive_frame(dec, frame) == 0) {
          ++statsDecoded;
          srcHeight = frame->height;
          AVFrame* f = av_frame_alloc();
          av_frame_move_ref(f, frame);  // the picture stays in the decoder's buffer until NR has taken it
          std::lock_guard<std::mutex> lock(fm);
          if (ready.size() >= 2) {  // NR is further behind than a burst: drop the oldest
            av_frame_free(&ready.front());
            ready.pop_front();
            readyIndex.pop_front();
          }
          ready.push_back(f);
          readyIndex.push_back(curIndex);
          fcv.notify_one();
        }
        statsDecUs += std::chrono::duration_cast<std::chrono::microseconds>(Clock::now() - t0).count();
      }
    }
  }

  void nrLoop() {
    loadNr();
    while (!quit) {
      AVFrame* f = nullptr;
      {
        std::unique_lock<std::mutex> lock(fm);
        fcv.wait(lock, [this] { return quit.load() || !ready.empty(); });
        if (quit) break;
        f = ready.front();
        ready.pop_front();
        workIndex = readyIndex.front();
        readyIndex.pop_front();
      }
      processAndEncode(f);
      av_frame_free(&f);
    }
  }

  // The picture as RGBA on the CPU: for pictures the GPU pass does not take (not 8-bit 4:2:0, or not 1080p and
  // so scaled here, bicubic) and for the stream without DLSS.
  // Colour: swscale turns YUV into RGB with the BT.601 matrix (its default) and NVENC turns RGB back into YUV
  // with BT.601 too (measured: it has no other for RGB input), so the console's YUV values come out unchanged,
  // whatever matrix they are in. Do not "correct" one side only: Chrome reads HD as BT.709 whatever the stream
  // says, and a true-RGB conversion here shifted saturated colours by up to 34/255. live_yuv.comp does the same.
  const uint8_t* toRgbaCpu(const AVFrame* f) {
    if (rgba.empty()) rgba.assign(size_t(W) * H * 4, 0);
    const bool scaled = f->width != int(W) || f->height != int(H);
    toRgba = sws_getCachedContext(toRgba, f->width, f->height, AVPixelFormat(f->format), W, H, AV_PIX_FMT_RGBA,
                                  scaled ? SWS_BICUBIC : SWS_BILINEAR, nullptr, nullptr, nullptr);
    uint8_t* dst[1] = {rgba.data()};
    int stride[1] = {int(W * 4)};
    sws_scale(toRgba, f->data, f->linesize, 0, f->height, dst, stride);
    return rgba.data();
  }

  void processAndEncode(const AVFrame* f) {
    const auto t0 = Clock::now();
    const uint8_t* out = nullptr;
    double nrMs = 0;
    if (nr && !bypass()) {
      if (paramsDirty.exchange(false)) nr->setParams(intensity, style, skin);
      try {
        const bool planar = f->format == AV_PIX_FMT_YUV420P || f->format == AV_PIX_FMT_YUVJ420P;
        if (gpuConvert && planar && f->width == int(W) && f->height == int(H))
          out = nr->processYuv(f->data, f->linesize, f->format == AV_PIX_FMT_YUVJ420P);
        else
          out = nr->process(toRgbaCpu(f));
        nrMs = nr->gpuMs();
      } catch (const std::exception& ex) {
        if (gpuConvert && std::string(ex.what()).find("colour conversion") != std::string::npos) {
          gpuConvert = false;  // shaders without the YUV pass: the CPU converts from now on
        } else {
          fprintf(stderr, "[rpnr] NR failed: %s\n", ex.what());
          status("{\"nr\":\"error\",\"error\":" + jstr(ex.what()) + "}");
          nr.reset();
        }
        out = nullptr;
      }
    } else if (nr) {
      nr->resetHistory();
    }
    if (!out) out = toRgbaCpu(f);  // no DLSS on this frame: the decoded picture goes to the encoder
    const auto t1 = Clock::now();
    // NVENC reads the picture where it lies (NR's readback buffer, or the CPU conversion's): the frame only
    // points at it. Both stay valid until the packet loop below has run, which is when NVENC uploads it.
    av_frame_unref(encFrame);
    encFrame->format = AV_PIX_FMT_RGBA;
    encFrame->width = W;
    encFrame->height = H;
    encFrame->buf[0] = av_buffer_create(const_cast<uint8_t*>(out), size_t(W) * H * 4, [](void*, uint8_t*) {}, nullptr, AV_BUFFER_FLAG_READONLY);
    encFrame->data[0] = const_cast<uint8_t*>(out);
    encFrame->linesize[0] = int(W * 4);
    // pts = the source frame's place at 60 fps, so the browser can show frames on a steady timeline.
    encFrame->pts = av_rescale_q(workIndex, AVRational{1, fps}, enc->time_base);
    encFrame->pict_type = idr.exchange(false) ? AV_PICTURE_TYPE_I : AV_PICTURE_TYPE_NONE;
    if (const int64_t r = rateTarget.load(); r > 0 && r != enc->bit_rate) {  // NVENC applies it on the next frame
      enc->bit_rate = r;
      enc->rc_max_rate = r * 6 / 5;
      enc->rc_buffer_size = int(r / fps);
    }
    if (avcodec_send_frame(enc, encFrame) == 0) {
      while (avcodec_receive_packet(enc, encPkt) == 0) {
        if (direct()) { av_packet_unref(encPkt); continue; }  // switched to direct while this frame waited for the GPU
        if (vui && (av_bsf_send_packet(vui, encPkt) < 0 || av_bsf_receive_packet(vui, encPkt) < 0)) {
          av_packet_unref(encPkt);
          continue;
        }
        uint8_t head[9];
        head[0] = (encPkt->flags & AV_PKT_FLAG_KEY) ? 1 : 0;
        uint64_t pts = uint64_t(encPkt->pts);
        std::memcpy(head + 1, &pts, 8);
        emit(1, head, 9, encPkt->data, size_t(encPkt->size));
        rtcout::video(encPkt->data, size_t(encPkt->size), head[0] == 1, double(workIndex) / fps);
        av_packet_unref(encPkt);
      }
    }
    av_frame_unref(encFrame);
    const auto t2 = Clock::now();
    auto ms = [](Clock::duration d) { return std::chrono::duration<double, std::milli>(d).count(); };
    tickStats(nrMs, ms(t2 - t0), std::max(0.0, ms(t1 - t0) - nrMs), ms(t2 - t1), false);
  }

  // prepMs: the CPU's share before the encoder (copy to the GPU, or colour conversion), encMs: NVENC.
  void tickStats(double nrMs, double frameMs, double prepMs, double encMs, bool isDirect) {
    std::lock_guard<std::mutex> lock(statsM);
    ++statsFrames;
    statsNr += nrMs;
    statsTotal += frameMs;
    statsPrep += prepMs;
    statsEnc += encMs;
    if (Clock::now() - statsAt <= std::chrono::seconds(1)) return;
    double secs = std::chrono::duration<double>(Clock::now() - statsAt).count();
    const int decoded = statsDecoded.exchange(0);
    const double fpsIn = decoded / secs, fpsOut = statsFrames / secs;
    const double avgMs = statsFrames ? statsTotal / statsFrames : 0.0;
    const double decMs = (!isDirect && decoded) ? statsDecUs.exchange(0) / 1000.0 / decoded : (statsDecUs = 0, 0.0);
    const bool withNr = !isDirect && nr && !bypass();
    int util = -1;
    if (withNr) {
      // GPU contended: frames wait for the GPU, 25 ms and more instead of ~10.
      // The time per frame tells: a low output rate alone also comes from Wi-Fi bursts. Over 25 ms is a GPU
      // someone else holds; over the frame period with frames going missing is a GPU someone else shares
      // (measured: DLSS at 12-16 ms instead of 8, 50 fps out of 60).
      const bool slow = fpsIn > 45 && (avgMs > 25 || (avgMs > 1000.0 / fps && fpsOut < 0.9 * fpsIn));
      slowSecs = slow ? slowSecs + 1 : 0;
      if (slowSecs >= 2) {
        autoDirect = true;
        slowSecs = quietSecs = directSecs = 0;
        fprintf(stderr, "[rpnr] GPU busy (%.0f fps out of %.0f, %.1f ms/frame): stream without DLSS\n", fpsOut, fpsIn, avgMs);
      }
    } else if (autoDirect) {
      // Without NR this app's GPU load is small (none in direct mode, NVENC otherwise): the rest is someone
      // else's. Without NVML, retry after a minute.
      ++directSecs;
      util = gpuUtilization();
      quietSecs = (util >= 0 && util < 25) ? quietSecs + 1 : 0;
      if (quietSecs >= 5 || (util < 0 && directSecs >= 60)) {
        autoDirect = false;
        fprintf(stderr, "[rpnr] GPU free again (util %d %%): DLSS back on\n", util);
      }
    }
    const char* mode = bypass() ? (autoDirect ? "busy" : "direct") : "nr";  // "nr" also while the model loads
    char s[640];
    snprintf(s, sizeof s,
             "{\"stats\":{\"fps_in\":%.1f,\"fps_out\":%.1f,\"nr_ms\":%.2f,\"frame_ms\":%.2f,\"dec_ms\":%.2f,\"prep_ms\":%.2f,\"enc_ms\":%.2f,"
             "\"nr\":%s,\"mode\":\"%s\",\"enc\":%s,\"gpu\":%d,\"mbps\":%.1f,\"loss\":%.1f,\"lost\":%d,\"src\":%d,\"inputs\":%d,\"buttons\":%u}}",
             fpsIn, fpsOut, statsFrames ? statsNr / statsFrames : 0.0, avgMs, decMs, statsFrames ? statsPrep / statsFrames : 0.0,
             statsFrames ? statsEnc / statsFrames : 0.0, withNr ? "true" : "false", mode, isDirect ? "false" : "true",
             util, (isDirect || !enc) ? 0.0 : enc->bit_rate / 1e6, lossPermille.exchange(-1) / 10.0, srcLost.exchange(0),
             srcHeight.load(), gInputs.exchange(0), gButtons.load());
    status(s);
    statsAt = Clock::now();
    statsFrames = 0;
    statsNr = statsTotal = statsPrep = statsEnc = 0;
  }

  void applySettings(const std::string& j) {
    const bool was = nrOn;
    nrOn = jnum(j, "nr", nrOn ? 1.f : 0.f) > 0.5f;
    if (nrOn && !was) autoDirect = false;  // the viewer turned DLSS on again: try it now
    intensity = jnum(j, "intensity", intensity);
    style = jnum(j, "style", style);
    skin = jnum(j, "skin", skin);
    paramsDirty = true;
    const float mbps = jnum(j, "streamMbps", 0);
    if (mbps >= 1) setRate(mbps, jnum(j, "adaptive", 1) > 0.5f);
  }
};

Pipeline pipeline;

void setDirs() {
  auto env = [](const char* n, const char* d) { const char* e = getenv(n); return std::string(e ? e : d); };
  pipeline.modelDir = env("NR_MODEL_DIR", "/models/nr");
  pipeline.kernelDir = env("NR_KERNEL_DIR", "/opt/rpnr/shaders");
  pipeline.shaderDir = env("NR_SHADER_DIR", "/opt/rpnr/data/shaders");
  pipeline.intensity = float(atof(env("NR_INTENSITY", "1").c_str()));
  pipeline.style = float(atof(env("NR_STYLE", "1").c_str()));
  pipeline.skin = float(atof(env("NR_SKIN", "-1").c_str()));
  pipeline.nrOn = env("NR_ENABLED", "1") != "0";
}

// ---------- controller ----------
// [u32 buttons][u8 l2][u8 r2][i16 lx ly rx ry], from the WebSocket (stdin) or a peer's WebRTC data channel.
void controller(const uint8_t* buf, size_t len) {
  if (len < 14) return;
  ++gInputs;
  gButtons = uint32_t(buf[0] | buf[1] << 8 | buf[2] << 16 | uint32_t(buf[3]) << 24);
  ChiakiSession* session = gSession;
  if (!session) return;
  ChiakiControllerState st;
  chiaki_controller_state_set_idle(&st);
  std::memcpy(&st.buttons, buf, 4);
  st.l2_state = buf[4];
  st.r2_state = buf[5];
  std::memcpy(&st.left_x, buf + 6, 2);
  std::memcpy(&st.left_y, buf + 8, 2);
  std::memcpy(&st.right_x, buf + 10, 2);
  std::memcpy(&st.right_y, buf + 12, 2);
  chiaki_session_set_controller_state(session, &st);
}

// ---------- stdin commands ----------
void readStdin(ChiakiSession* session) {
  std::vector<uint8_t> buf;
  uint8_t head[5];
  while (fread(head, 1, 5, stdin) == 5) {
    uint32_t len = head[1] | head[2] << 8 | head[3] << 16 | uint32_t(head[4]) << 24;
    buf.resize(len);
    if (len && fread(buf.data(), 1, len, stdin) != len) break;
    switch (head[0]) {
      case 1: controller(buf.data(), len); break;
      case 2: pipeline.applySettings(std::string(buf.begin(), buf.end())); break;
      case 3:
        pipeline.idr = true;
        if (session) chiaki_session_request_idr(session);
        break;
      case 4:
        if (session) chiaki_session_go_home(session);
        break;
      case 6:  // rest mode: the PS5 ends the session and goes to sleep
        if (session) chiaki_session_goto_bed(session);
        break;
      case 7: rtcout::open(int(jnum(std::string(buf.begin(), buf.end()), "id", 0))); break;
      case 8: {
        std::string j(buf.begin(), buf.end());
        rtcout::answer(int(jnum(j, "id", 0)), jget(j, "sdp"));
        break;
      }
      case 9: rtcout::close(int(jnum(std::string(buf.begin(), buf.end()), "id", 0))); break;
      case 5: return;
    }
  }
}

// ---------- probe / wake / regist ----------
int probe(const char* host) {
  int s = socket(AF_INET, SOCK_DGRAM, 0);
  timeval tv{1, 0};
  setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
  sockaddr_in a{};
  a.sin_family = AF_INET;
  a.sin_port = htons(9302);
  inet_pton(AF_INET, host, &a.sin_addr);
  const char msg[] = "SRCH * HTTP/1.1\ndevice-discovery-protocol-version:00030010\n";
  char buf[2048];
  for (int i = 0; i < 3; ++i) {
    sendto(s, msg, sizeof msg - 1, 0, reinterpret_cast<sockaddr*>(&a), sizeof a);
    ssize_t n = recv(s, buf, sizeof buf - 1, 0);
    if (n <= 0) continue;
    buf[n] = 0;
    std::string r(buf), state = r.find("200 Ok") != std::string::npos ? "ready"
                                : r.find("620") != std::string::npos ? "standby" : "unknown";
    auto field = [&](const char* k) {
      auto p = r.find(k);
      if (p == std::string::npos) return std::string();
      p += strlen(k);
      return r.substr(p, r.find('\n', p) - p);
    };
    printf("{\"state\":\"%s\",\"name\":%s,\"type\":%s,\"version\":%s}\n", state.c_str(),
           jstr(field("host-name:")).c_str(), jstr(field("host-type:")).c_str(),
           jstr(field("system-version:")).c_str());
    close(s);
    return 0;
  }
  printf("{\"state\":\"unreachable\"}\n");
  close(s);
  return 1;
}

int wake(const char* host, const char* key) {
  ChiakiLog log;
  chiaki_log_init(&log, CHIAKI_LOG_ERROR | CHIAKI_LOG_WARNING, logCb, nullptr);
  // The regist key is an ASCII hex string (padded with NULs); wakeup wants it parsed as a number.
  uint8_t raw[CHIAKI_SESSION_AUTH_SIZE + 1] = {};
  if (!unhex(key, raw, CHIAKI_SESSION_AUTH_SIZE)) return 1;
  uint64_t cred = std::strtoull(reinterpret_cast<char*>(raw), nullptr, 16);
  return chiaki_discovery_wakeup(&log, nullptr, host, cred, true) == CHIAKI_ERR_SUCCESS ? 0 : 1;
}

bool decodeAccount(const char* b64, uint8_t out[CHIAKI_PSN_ACCOUNT_ID_SIZE]) {
  size_t n = CHIAKI_PSN_ACCOUNT_ID_SIZE;
  return chiaki_base64_decode(b64, strlen(b64), out, &n) == CHIAKI_ERR_SUCCESS && n == CHIAKI_PSN_ACCOUNT_ID_SIZE;
}

struct RegistResult {
  std::mutex m;
  std::condition_variable cv;
  bool done = false;
  std::string json;
};

int regist(const char* host, const char* account, const char* pin) {
  ChiakiLog log;
  chiaki_log_init(&log, CHIAKI_LOG_ERROR | CHIAKI_LOG_WARNING | CHIAKI_LOG_INFO, logCb, nullptr);
  ChiakiRegistInfo info{};
  info.target = CHIAKI_TARGET_PS5_1;
  info.host = host;
  info.broadcast = false;
  info.psn_online_id = nullptr;
  if (!decodeAccount(account, info.psn_account_id)) {
    printf("{\"error\":\"invalid PSN account id\"}\n");
    return 1;
  }
  info.pin = uint32_t(atoi(pin));
  info.console_pin = 0;
  RegistResult res;
  ChiakiRegist reg;
  auto cb = [](ChiakiRegistEvent* ev, void* user) {
    auto* r = static_cast<RegistResult*>(user);
    std::lock_guard<std::mutex> lock(r->m);
    if (ev->type == CHIAKI_REGIST_EVENT_TYPE_FINISHED_SUCCESS) {
      auto* h = ev->registered_host;
      r->json = "{\"regist_key\":\"" + hex(reinterpret_cast<uint8_t*>(h->rp_regist_key), sizeof h->rp_regist_key) +
                "\",\"rp_key\":\"" + hex(h->rp_key, sizeof h->rp_key) + "\",\"nickname\":" +
                jstr(h->server_nickname) + ",\"mac\":\"" + hex(h->server_mac, 6) + "\"}";
    } else {
      r->json = ev->type == CHIAKI_REGIST_EVENT_TYPE_FINISHED_CANCELED ? "{\"error\":\"canceled\"}"
                                                                      : "{\"error\":\"registration failed\"}";
    }
    r->done = true;
    r->cv.notify_all();
  };
  if (chiaki_regist_start(&reg, &log, &info, cb, &res) != CHIAKI_ERR_SUCCESS) {
    printf("{\"error\":\"could not start registration\"}\n");
    return 1;
  }
  {
    std::unique_lock<std::mutex> lock(res.m);
    if (!res.cv.wait_for(lock, std::chrono::seconds(30), [&] { return res.done; })) res.json = "{\"error\":\"timeout\"}";
  }
  chiaki_regist_stop(&reg);
  chiaki_regist_fini(&reg);
  printf("%s\n", res.json.c_str());
  return res.json.find("error") == std::string::npos ? 0 : 1;
}

// ---------- stream from the PS5 ----------
struct SessionCtx {
  std::atomic<bool> ended{false};
};

int stream(const char* host, const char* registKey, const char* rpKey, const char* account) {
  ChiakiLog log;
  chiaki_log_init(&log, CHIAKI_LOG_ERROR | CHIAKI_LOG_WARNING | CHIAKI_LOG_INFO, logCb, nullptr);
  ChiakiConnectInfo ci{};
  ci.ps5 = true;
  ci.host = host;
  std::memset(ci.regist_key, 0, sizeof ci.regist_key);
  uint8_t key[CHIAKI_SESSION_AUTH_SIZE];
  if (!unhex(registKey, key, sizeof key) || !unhex(rpKey, ci.morning, sizeof ci.morning)) {
    status("{\"error\":\"bad keys, pair again\"}");
    return 1;
  }
  std::memcpy(ci.regist_key, key, sizeof key);
  if (!decodeAccount(account, ci.psn_account_id)) {
    status("{\"error\":\"invalid PSN account id\"}");
    return 1;
  }
  const int fps = atoi(getenv("PS5_FPS") ? getenv("PS5_FPS") : "60");
  const int res = atoi(getenv("PS5_RES") ? getenv("PS5_RES") : "1080");
  chiaki_connect_video_profile_preset(&ci.video_profile,
                                      res <= 540 ? CHIAKI_VIDEO_RESOLUTION_PRESET_540p
                                      : res <= 720 ? CHIAKI_VIDEO_RESOLUTION_PRESET_720p : CHIAKI_VIDEO_RESOLUTION_PRESET_1080p,
                                      fps == 30 ? CHIAKI_VIDEO_FPS_PRESET_30 : CHIAKI_VIDEO_FPS_PRESET_60);
  ci.video_profile.bitrate = unsigned(atoi(getenv("PS5_BITRATE") ? getenv("PS5_BITRATE") : "30000"));
  // HEVC (PS5_CODEC=hevc): about the same picture at half the bitrate, so half the data on the console's Wi-Fi
  // link. The One decodes it either way; without DLSS it is encoded again, the browser's stream staying H.264 or AV1.
  const bool hevc = getenv("PS5_CODEC") && std::string(getenv("PS5_CODEC")) == "hevc";
  ci.video_profile.codec = hevc ? CHIAKI_CODEC_H265 : CHIAKI_CODEC_H264;
  ci.video_profile_auto_downgrade = true;
  ci.enable_keyboard = false;
  ci.enable_dualsense = false;
  ci.audio_video_disabled = CHIAKI_NONE_DISABLED;
  ci.auto_regist = false;
  ci.holepunch_session = nullptr;
  ci.rudp_sock = nullptr;
  ci.packet_loss_max = 0.05;
  // A frame FEC could not rebuild no longer stops the picture until the next keyframe: chiaki points the next
  // frames at an older good reference, the console is told which frames were lost (it avoids them as
  // references), and the decoder here conceals the rest. NVENC re-encodes whatever comes out, so the browser
  // gets clean frames with a brief smudge instead of a quarter-second freeze.
  ci.enable_idr_on_fec_failure = false;

  static ChiakiSession session;
  if (chiaki_session_init(&session, &ci, &log) != CHIAKI_ERR_SUCCESS) {
    status("{\"error\":\"session init failed\"}");
    return 1;
  }
  SessionCtx ctx;
  chiaki_session_set_event_cb(
      &session,
      [](ChiakiEvent* ev, void* user) {
        auto* c = static_cast<SessionCtx*>(user);
        switch (ev->type) {
          case CHIAKI_EVENT_CONNECTED: status("{\"session\":\"connected\"}"); break;
          case CHIAKI_EVENT_NICKNAME_RECEIVED:
            status("{\"nickname\":" + jstr(ev->server_nickname) + "}");
            break;
          case CHIAKI_EVENT_LOGIN_PIN_REQUEST: status("{\"error\":\"the PS5 asks for a login PIN\"}"); break;
          case CHIAKI_EVENT_QUIT:
            status("{\"session\":\"quit\",\"reason\":" + jstr(chiaki_quit_reason_string(ev->quit.reason)) +
                   (ev->quit.reason_str ? ",\"detail\":" + jstr(ev->quit.reason_str) : std::string()) + "}");
            c->ended = true;
            break;
          default: break;
        }
      },
      &ctx);
  chiaki_session_set_video_sample_cb(
      &session,
      [](uint8_t* buf, size_t n, int32_t framesLost, bool, void*) {
        if (framesLost > 0) pipeline.srcLost += framesLost;
        pipeline.push(buf, n);
        return true;
      },
      nullptr);
  ChiakiAudioSink sink{};
  sink.header_cb = [](ChiakiAudioHeader* h, void*) {
    char s[160];
    snprintf(s, sizeof s, "{\"channels\":%u,\"rate\":%u,\"frame_size\":%u}", h->channels, h->rate, h->frame_size);
    emit(2, s, strlen(s));
  };
  sink.frame_cb = [](uint8_t* buf, size_t n, void*) {
    emit(3, buf, n);
    rtcout::audio(buf, n);
  };
  chiaki_session_set_audio_sink(&session, &sink);

  pipeline.start(hevc ? AV_CODEC_ID_HEVC : AV_CODEC_ID_H264, fps);
  gSession = &session;
  if (chiaki_session_start(&session) != CHIAKI_ERR_SUCCESS) {
    status("{\"error\":\"session start failed\"}");
    pipeline.stop();
    return 1;
  }
  status("{\"session\":\"connecting\"}");
  std::thread input([] { readStdin(&session); chiaki_session_stop(&session); });
  input.detach();
  chiaki_session_join(&session);
  chiaki_session_fini(&session);
  pipeline.stop();
  flushOut();
  _exit(0);  // skip driver teardown at exit, which can hang
}

// ---------- a local video instead of the PS5 (tests) ----------
int fileSource(const char* path) {
  AVFormatContext* fmt = nullptr;
  if (avformat_open_input(&fmt, path, nullptr, nullptr) < 0) return 1;
  avformat_find_stream_info(fmt, nullptr);
  int vs = av_find_best_stream(fmt, AVMEDIA_TYPE_VIDEO, -1, -1, nullptr, 0);
  if (vs < 0) return 1;
  AVStream* st = fmt->streams[vs];
  AVRational rate = av_guess_frame_rate(fmt, st, nullptr);
  int fps = rate.num ? int(std::lround(av_q2d(rate))) : 30;
  // Annex B for the decoder (mp4 stores AVCC).
  const AVBitStreamFilter* bsf = av_bsf_get_by_name(st->codecpar->codec_id == AV_CODEC_ID_HEVC ? "hevc_mp4toannexb"
                                                                                               : "h264_mp4toannexb");
  AVBSFContext* b = nullptr;
  av_bsf_alloc(bsf, &b);
  avcodec_parameters_copy(b->par_in, st->codecpar);
  b->time_base_in = st->time_base;
  av_bsf_init(b);
  pipeline.start(st->codecpar->codec_id, fps);
  status("{\"session\":\"connected\",\"source\":\"file\"}");
  std::thread input([] { readStdin(nullptr); pipeline.quit = true; });
  input.detach();
  AVPacket* p = av_packet_alloc();
  auto next = Clock::now();
  const auto period = std::chrono::microseconds(1000000 / fps);
  while (!pipeline.quit) {
    if (av_read_frame(fmt, p) < 0) {
      av_seek_frame(fmt, vs, 0, AVSEEK_FLAG_BACKWARD);  // loop
      continue;
    }
    if (p->stream_index != vs) { av_packet_unref(p); continue; }
    av_bsf_send_packet(b, p);
    while (av_bsf_receive_packet(b, p) == 0) {
      pipeline.push(p->data, size_t(p->size));
      av_packet_unref(p);
    }
    next += period;
    std::this_thread::sleep_until(next);
  }
  pipeline.stop();
  flushOut();
  _exit(0);  // skip driver teardown at exit, which can hang
}

}  // namespace

int main(int argc, char** argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: rpnr-core probe|wake|regist|stream|file ...\n");
    return 2;
  }
  { void* warm[2]; backtrace(warm, 2); }  // loads libgcc now, not inside a crashed malloc
  for (int sig : {SIGSEGV, SIGABRT, SIGBUS, SIGFPE, SIGILL})
    std::signal(sig, [](int sig) {  // a stack trace in the app log, then die with the same signal
      static const char msg[] = "[rpnr] crash, stack:\n";
      write(2, msg, sizeof msg - 1);
      void* frames[64];
      backtrace_symbols_fd(frames, backtrace(frames, 64), 2);
      std::signal(sig, SIG_DFL);
      raise(sig);
    });
  chiaki_lib_init();
  setDirs();
  // A WebRTC keyframe request (new peer, PLI): from NVENC while DLSS runs, from the console in direct mode
  // (a console IDR is a burst over Wi-Fi the DLSS stream does not need); at most one a second.
  rtcout::init([](const std::string& j) { status(j); }, [] {
    static std::atomic<int64_t> last{0};
    const int64_t now = std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now().time_since_epoch()).count();
    if (now - last.load() < 1000) return;
    last = now;
    if (pipeline.direct()) {
      if (gSession) chiaki_session_request_idr(gSession);
    } else {
      pipeline.idr = true;
    }
  }, [](double loss) { pipeline.onLoss(loss); }, controller);
  std::string mode = argv[1];
  try {
    if (mode == "probe" && argc >= 3) return probe(argv[2]);
    if (mode == "wake" && argc >= 4) return wake(argv[2], argv[3]);
    if (mode == "regist" && argc >= 5) return regist(argv[2], argv[3], argv[4]);
    if (mode == "stream" && argc >= 6) return stream(argv[2], argv[3], argv[4], argv[5]);
    if (mode == "file" && argc >= 3) return fileSource(argv[2]);
  } catch (const std::exception& ex) {
    status("{\"error\":" + jstr(ex.what()) + "}");
    fprintf(stderr, "[rpnr] %s\n", ex.what());
    return 1;
  }
  fprintf(stderr, "bad arguments\n");
  return 2;
}
