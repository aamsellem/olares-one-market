// WebRTC output (libdatachannel): the same video (H.264 or AV1) and Opus the WebSocket carries, as RTP media tracks.
// The browser's WebRTC stack then handles jitter, loss (NACK retransmits) and playout, and a late packet no
// longer holds up every frame behind it the way TCP does.
//
// Signaling goes through the app's WebSocket: the server forwards stdin commands 7 (open a peer, the core
// answers with an offer), 8 (the browser's answer) and 9 (close), and routes the core's {"rtc":...} status
// messages to the viewer they belong to. Olares exposes one UDP port on the node and forwards it to this pod;
// the offer announces that address (RTC_PUBLIC_IP:RTC_PUBLIC_PORT), and every peer shares the pod's port
// RTC_PORT (ICE UDP mux).
//
// Each peer also gets an "input" data channel, unordered and without retransmission: the browser sends the
// controller state on it ([u16 sequence][14 bytes of state], repeated a few times), so a packet lost on Wi-Fi
// delays nothing behind it, where the WebSocket (TCP) held every later state until the retransmission.
#pragma once
#include <cstddef>
#include <cstdint>
#include <functional>
#include <string>

namespace rtcout {
// loss: called with each receiver report's fraction of video packets lost (0-1), for rate control.
// input: called with each new controller state from a peer's data channel (the 14 bytes, see rpnr_core.cpp).
void init(std::function<void(const std::string&)> status, std::function<void()> keyframe, std::function<void(double)> loss,
          std::function<void(const uint8_t*, size_t)> input);
// The video codec of the session's stream, "h264" or "av1": before the first open().
void setCodec(const std::string& codec);
bool enabled();
void open(int id);
void answer(int id, const std::string& sdp);
void close(int id);
void closeAll();
void video(const uint8_t* data, size_t n, bool key, double seconds);
void audio(const uint8_t* data, size_t n);
}  // namespace rtcout
