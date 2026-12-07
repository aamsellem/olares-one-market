// WebRTC output (libdatachannel): the same H.264 and Opus the WebSocket carries, as RTP media tracks.
// The browser's WebRTC stack then handles jitter, loss (NACK retransmits) and playout, and a late packet no
// longer holds up every frame behind it the way TCP does.
//
// Signaling goes through the app's WebSocket: the server forwards stdin commands 7 (open a peer, the core
// answers with an offer), 8 (the browser's answer) and 9 (close), and routes the core's {"rtc":...} status
// messages to the viewer they belong to. Olares exposes one UDP port on the node and forwards it to this pod;
// the offer announces that address (RTC_PUBLIC_IP:RTC_PUBLIC_PORT), and every peer shares the pod's port
// RTC_PORT (ICE UDP mux).
#pragma once
#include <cstddef>
#include <cstdint>
#include <functional>
#include <string>

namespace rtcout {
// loss: called with each receiver report's fraction of video packets lost (0-1), for rate control.
void init(std::function<void(const std::string&)> status, std::function<void()> keyframe, std::function<void(double)> loss);
bool enabled();
void open(int id);
void answer(int id, const std::string& sdp);
void close(int id);
void closeAll();
void video(const uint8_t* data, size_t n, bool key, double seconds);
void audio(const uint8_t* data, size_t n);
}  // namespace rtcout
