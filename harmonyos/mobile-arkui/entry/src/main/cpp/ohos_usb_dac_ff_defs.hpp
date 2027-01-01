// ohos_usb_dac_ff_defs.hpp
// Shared FFmpeg 7.1 (Lavf 61.7.100) aarch64 ABI offsets verified against bundled libmpv.so
// (phone & tablet identical sha256: F6BA59661FEF6C73325FE25EF7E46971A3A314BD28181D47C0C7691A1AFB8F8F).
#pragma once

#include <cstddef>
#include <cstdint>
#include <cstring>

namespace ff_off {

using FfInterruptCallbackFn = int (*)(void*);

constexpr size_t kFmtNbStreams = 44;      // uint32_t
constexpr size_t kFmtStreams = 48;        // void**
constexpr size_t kFmtDuration = 104;      // int64_t (AV_TIME_BASE = 1e6)
// Verified via llvm-objdump:
//   io_open_default @ 0x642774: add x3, x22, #216 (AVFormatContext::interrupt_callback)
//   ff_check_interrupt @ 0x5f5e10: ldr x0, [x0, #8] (AVIOInterruptCB::opaque)
constexpr size_t kFmtInterruptCb = 216;     // FfInterruptCallbackFn
constexpr size_t kFmtInterruptOpaque = 224; // void*
constexpr size_t kStreamCodecpar = 16;      // void*
constexpr size_t kParCodecType = 0;         // int32_t
constexpr size_t kParCodecId = 4;           // int32_t
constexpr size_t kParFormat = 44;           // int32_t
constexpr size_t kParBitsCoded = 56;        // int32_t
constexpr size_t kParBitsRaw = 60;          // int32_t
constexpr size_t kParNbChannels = 132;      // int32_t (ch_layout at +128)
constexpr size_t kParSampleRate = 152;      // int32_t
constexpr size_t kCtxSampleRate = 344;      // int32_t
constexpr size_t kCtxSampleFmt = 348;       // int32_t
constexpr size_t kCtxNbChannels = 356;      // int32_t (ch_layout at +352)
constexpr size_t kCtxBitsRaw = 652;         // int32_t
constexpr size_t kFrameData = 0;            // uint8_t*[8]
constexpr size_t kFrameExtendedData = 96;   // uint8_t**
constexpr size_t kFrameNbSamples = 112;     // int32_t
constexpr size_t kFrameFormat = 116;        // int32_t
constexpr size_t kFrameSampleRate = 344;    // int32_t
constexpr size_t kFrameNbChannels = 412;    // int32_t (ch_layout at +408)
constexpr size_t kPktData = 24;             // uint8_t*
constexpr size_t kPktSize = 32;             // int32_t
constexpr size_t kPktStreamIdx = 36;        // int32_t
constexpr int kMediaTypeAudio = 1;
constexpr int kErrEof = -static_cast<int>('E' | ('O' << 8) | ('F' << 16) | (' ' << 24));

} // namespace ff_off

template <typename T>
inline T ReadField(const void* base, size_t offset) {
    T v{};
    std::memcpy(&v, static_cast<const uint8_t*>(base) + offset, sizeof(T));
    return v;
}

template <typename T>
inline void WriteField(void* base, size_t offset, T value) {
    std::memcpy(static_cast<uint8_t*>(base) + offset, &value, sizeof(T));
}
