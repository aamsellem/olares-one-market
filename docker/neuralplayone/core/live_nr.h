#pragma once

#include <cstdint>
#include <memory>
#include <string>

// Native FP8 NR for a fixed-size sRGB capture, with motion-matched stabilization of its residual.
class LiveNr {
 public:
  LiveNr(uint32_t width, uint32_t height, const std::string& modelDir, const std::string& kernelDir,
         const std::string& demoShaderDir);
  ~LiveNr();

  // Both rasters are tight, top-down RGBA8 of the constructor dimensions. The returned pixels are
  // valid until the next call, or alias the supplied pixels while bypassed. Vulkan/model errors throw.
  const uint8_t* process(const uint8_t* rgba, bool enabled = true);
  // The same from a decoder's 8-bit 4:2:0 picture of the constructor dimensions (planes Y, U, V with their row
  // strides): the planes go to the GPU as they are (3 MB instead of 8 at 1080p) and a compute pass turns them
  // into RGB there, with the BT.601 matrix (limited range unless fullRange).
  const uint8_t* processYuv(const uint8_t* const planes[3], const int strides[3], bool fullRange);
  // Call between frames after a change of source, pause, or mode transition.
  void resetHistory();
  // Composite strength (1 = NVIDIA default), style preset (0 none, 1, 2) and how far the model may reshape
  // skin (0 keeps faces as the game drew them, 1 or negative: as much as the rest); re-records the frame.
  void setParams(float intensity, float style, float skin = -1.f);
  const std::string& deviceName() const;
  double networkMs() const;  // model dispatches in the last processed frame (zero in bypass)
  double gpuMs() const;      // upload through readback on the GPU timeline

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};
