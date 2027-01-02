// ohos_usb_dac_napi.cpp
// OpenHarmony 7 (API 26.0.1) USB DAC Exclusive Authorization, UAC1/UAC2 ISO Streaming,
// and USB HID Physical Media/Volume Key NAPI Bridge for Folia HarmonyOS Desktop.
//
// Design:
// - Dynamically loads /system/lib64/ndk/libohusb_manager.so via dlopen (no link-time dep on libc++_shared.so).
// - Uses -static-libstdc++ so NEEDED contains only libc.so / libdl.so.
// - Never blocks the JS thread when showing the system "Allow access to this USB device" dialog
//   (OH_UsbManager_RequestPermission resolves a JS Promise via napi_threadsafe_function).

#include <napi/native_api.h>
#include <BasicServicesKit/ohusb_manager.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/usbdevice_fs.h>
#include <poll.h>
#include <pthread.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <climits>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

namespace {

// ---- Dynamic libohusb_manager.so loader ----
struct OhUsbApi {
    void* lib = nullptr;
    bool symbolsOk = false;
    OH_UsbManager_ErrorCode (*getDeviceList)(OH_UsbManager_UsbDevice**, uint32_t*) = nullptr;
    void (*freeDeviceList)(OH_UsbManager_UsbDevice*, uint32_t) = nullptr;
    OH_UsbManager_ErrorCode (*hasPermission)(const char*, bool*) = nullptr;
    OH_UsbManager_ErrorCode (*requestPermission)(const char*, OH_UsbManager_PermissionCallback, void*) = nullptr;
    OH_UsbManager_ErrorCode (*connectDevice)(const OH_UsbManager_UsbDevice*, OH_UsbManager_UsbPipe*) = nullptr;
    OH_UsbManager_ErrorCode (*getFileDescriptor)(const OH_UsbManager_UsbPipe*, int32_t*) = nullptr;
    OH_UsbManager_ErrorCode (*closePipe)(const OH_UsbManager_UsbPipe*) = nullptr;
};

OhUsbApi g_usb;
std::mutex g_usb_mu;
bool g_usb_loaded = false;
std::string g_usb_load_err;

bool EnsureUsbLoaded() {
    std::lock_guard<std::mutex> lk(g_usb_mu);
    if (g_usb_loaded) return g_usb.symbolsOk;
    g_usb_loaded = true;
    g_usb.lib = dlopen("/system/lib64/ndk/libohusb_manager.so", RTLD_NOW | RTLD_GLOBAL);
    if (!g_usb.lib) g_usb.lib = dlopen("libohusb_manager.so", RTLD_NOW | RTLD_GLOBAL);
    if (!g_usb.lib) {
        const char* e = dlerror();
        g_usb_load_err = e ? e : "dlopen libohusb_manager.so failed";
        return false;
    }
    auto sym = [&](auto& fn, const char* name) {
        fn = reinterpret_cast<std::remove_reference_t<decltype(fn)>>(dlsym(g_usb.lib, name));
    };
    sym(g_usb.getDeviceList, "OH_UsbManager_GetUsbDeviceList");
    sym(g_usb.freeDeviceList, "OH_UsbManager_FreeUsbDeviceList");
    sym(g_usb.hasPermission, "OH_UsbManager_HasPermission");
    sym(g_usb.requestPermission, "OH_UsbManager_RequestPermission");
    sym(g_usb.connectDevice, "OH_UsbManager_ConnectDevice");
    sym(g_usb.getFileDescriptor, "OH_UsbManager_GetFileDescriptor");
    sym(g_usb.closePipe, "OH_UsbManager_ClosePipe");
    if (!g_usb.getDeviceList || !g_usb.freeDeviceList || !g_usb.hasPermission || !g_usb.requestPermission) {
        g_usb_load_err = "missing required OH_UsbManager symbols";
        g_usb.symbolsOk = false;
        return false;
    }
    g_usb.symbolsOk = true;
    return true;
}

// ---- JSON helpers ----
std::string EscapeJson(const std::string& s) {
    std::ostringstream o;
    for (unsigned char c : s) {
        switch (c) {
            case '"': o << "\\\""; break;
            case '\\': o << "\\\\"; break;
            case '\b': o << "\\b"; break;
            case '\f': o << "\\f"; break;
            case '\n': o << "\\n"; break;
            case '\r': o << "\\r"; break;
            case '\t': o << "\\t"; break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    snprintf(buf, sizeof(buf), "\\u%04x", c);
                    o << buf;
                } else {
                    o << static_cast<char>(c);
                }
        }
    }
    return o.str();
}

std::string HexStr(const uint8_t* data, size_t len) {
    static const char kHex[] = "0123456789abcdef";
    std::string out;
    out.reserve(len * 2);
    for (size_t i = 0; i < len; i++) {
        out.push_back(kHex[(data[i] >> 4) & 0x0F]);
        out.push_back(kHex[data[i] & 0x0F]);
    }
    return out;
}

napi_value MakeString(napi_env env, const std::string& s) {
    napi_value v = nullptr;
    napi_create_string_utf8(env, s.c_str(), s.size(), &v);
    return v;
}

std::string ReadString(napi_env env, napi_value v) {
    size_t len = 0;
    napi_get_value_string_utf8(env, v, nullptr, 0, &len);
    std::string out(len, '\0');
    if (len > 0) napi_get_value_string_utf8(env, v, out.data(), len + 1, &len);
    return out;
}

// ---- USB Audio Descriptor Parsing ----
struct AltSettingInfo {
    uint8_t ifaceId = 0;
    uint8_t altSetting = 0;
    uint8_t protocol = 0;
    uint8_t formatType = 0;
    uint32_t bmFormats = 0; // UAC2: bit0=PCM, bit31=DSD_RAW; UAC1: 1=PCM
    uint8_t channels = 2;
    uint8_t subslotSize = 2;
    uint8_t bitResolution = 16;
    uint8_t outEp = 0;
    uint16_t outMaxPacket = 0;
    uint8_t outInterval = 1;
    uint8_t fbEp = 0;
    uint16_t fbMaxPacket = 0;
    uint8_t fbInterval = 1;
    uint8_t fbAttributes = 0;
    std::vector<uint32_t> uac1Rates;
};

struct HidConsumerMapping {
    uint8_t reportId = 0; // 0 if no report IDs used
    bool isArray = false;
    uint16_t bitOffset = 0;
    uint16_t bitSize = 1;
    uint16_t usage = 0;
};

struct HidCandidate {
    int ifaceId = -1;
    uint8_t ep = 0;
    uint16_t maxPacket = 8;
    uint8_t interval = 4;
    uint16_t descLen = 0;
};

struct ExclusiveState {
    std::mutex mu;
    bool open = false;
    OH_UsbManager_UsbPipe pipe{0, 0};
    bool externalFd = false;
    int32_t fd = -1;
    uint16_t vendorId = 0;
    uint16_t productId = 0;
    std::string deviceName;
    std::string productName;
    int uacVersion = 0; // 1 or 2
    int acInterface = -1;
    uint8_t clockId = 0;
    uint8_t clockSelectorId = 0;
    uint8_t clockSelectorPin = 1;
    uint8_t featureUnitId = 0;
    std::vector<uint8_t> allFeatureUnitIds;
    std::string acTopoSummary;
    int16_t volMinDb = static_cast<int16_t>(-60 * 256);
    int16_t volMaxDb = 0;
    int16_t volResDb = 256;
    std::atomic<int16_t> volCurDb{0};
    int volRangeRc = -999;
    std::atomic<int> volCurRc{-999};
    std::vector<uint32_t> sampleRates;
    std::vector<AltSettingInfo> altSettings;

    // HID state
    std::vector<HidCandidate> hidCandidates;
    int hidInterface = -1;
    uint8_t hidEp = 0;
    uint16_t hidMaxPacket = 8;
    uint8_t hidInterval = 4;
    uint16_t hidDescLen = 0;
    std::atomic<bool> hidClaimed{false};
    std::atomic<bool> hidDisconnected{false};
    std::atomic<bool> hidKernelRebound{false};
    std::vector<HidConsumerMapping> hidMappings;
    std::atomic<bool> hidStop{false};
    std::thread hidThread;
    std::mutex hidTsfnMu;
    napi_threadsafe_function hidTsfn = nullptr;
    std::atomic<uint64_t> hidEventCount{0};
    std::atomic<uint64_t> hidReadCalls{0};
    std::atomic<uint64_t> hidPacketCount{0};
    std::atomic<uint64_t> hidErrorCount{0};
    std::atomic<int> hidLastErrno{0};
    std::atomic<int> hidLastUrbStatus{0};
    std::atomic<int> hidSetIdleRc{0};
    std::atomic<int> hidGetReportRc{0};
    std::mutex hidDiagMu;
    std::string hidMode{"idle"};
    std::string hidLastRawHex;
    std::string hidNonZeroRawHex;

    // Cross-thread URB handoff (prevents ISO & HID from stealing each other's REAPURBNDELAY)
    std::mutex urbDispatchMu;
    std::condition_variable urbDispatchCv;
    struct usbdevfs_urb* pendingHidReapedUrb = nullptr;
    std::vector<struct usbdevfs_urb*> pendingIsoReapedUrbs;

    // ISO stream state
    std::atomic<bool> keepAcClaimed{false};
    std::atomic<bool> acClaimed{false};
    std::atomic<bool> asClaimed{false};
    std::atomic<bool> acKernelBusy{false};
    std::atomic<bool> directAudioBusy{false};
    std::atomic<bool> legacyIsoActive{false};
    std::atomic<int> acClaimErrno{0};
    int cfgDescRc = -999;
    int cfgDescErrno = 0;
    int acInterfaceHint = -1;
    std::string lastClaimStage;
    std::atomic<int> lastSetVolRc{-999};
    std::atomic<int> lastSetVolErrno{0};
    int activeAsInterface = -1;
    int activeAltSetting = 0;
    uint32_t activeSampleRate = 0;
    uint8_t activeChannels = 2;
    uint8_t activeBitDepth = 16;
    uint8_t activeSubslotSize = 2;
    uint8_t activeOutEp = 0;
    std::string activeFifoPath;
    std::atomic<bool> isoStop{false};
    std::thread isoThread;
    std::atomic<uint64_t> isoFramesSent{0};
    std::atomic<uint64_t> isoUnderruns{0};
    std::string lastIsoError;

    // Cached volume request (re-applied when AC interface is claimed by direct engine)
    int cachedVolPercent = 100;
    bool cachedVolMuted = false;
    bool hasCachedVol = false;
};

ExclusiveState g_st;
constexpr uintptr_t kHidUrbTag = 0x48494455ULL;
constexpr uintptr_t kFbUrbTag = 0x46425552ULL;

#include "ohos_usb_dac_ff_defs.hpp"

// ---- Dynamic FFmpeg 7.1 (exported by bundled libmpv.so) loader ----
struct FfApi {
    void* lib = nullptr;
    bool loaded = false;
    bool symbolsOk = false;
    std::string error;

    void* (*avformat_alloc_context)(void) = nullptr;
    int (*avformat_open_input)(void**, const char*, const void*, void**) = nullptr;
    int (*avformat_find_stream_info)(void*, void**) = nullptr;
    int (*av_find_best_stream)(void*, int, int, int, const void**, int) = nullptr;
    const void* (*avcodec_find_decoder)(int) = nullptr;
    void* (*avcodec_alloc_context3)(const void*) = nullptr;
    int (*avcodec_parameters_to_context)(void*, const void*) = nullptr;
    int (*avcodec_open2)(void*, const void*, void**) = nullptr;
    int (*av_read_frame)(void*, void*) = nullptr;
    int (*avcodec_send_packet)(void*, const void*) = nullptr;
    int (*avcodec_receive_frame)(void*, void*) = nullptr;
    int (*avformat_seek_file)(void*, int, int64_t, int64_t, int64_t, int) = nullptr;
    void (*avcodec_flush_buffers)(void*) = nullptr;
    void* (*av_packet_alloc)(void) = nullptr;
    void (*av_packet_free)(void**) = nullptr;
    void (*av_packet_unref)(void*) = nullptr;
    void* (*av_frame_alloc)(void) = nullptr;
    void (*av_frame_free)(void**) = nullptr;
    void (*av_frame_unref)(void*) = nullptr;
    void (*avcodec_free_context)(void**) = nullptr;
    void (*avformat_close_input)(void**) = nullptr;
    int (*av_dict_set)(void**, const char*, const char*, int) = nullptr;
    void (*av_dict_free)(void**) = nullptr;
    const char* (*avcodec_get_name)(int) = nullptr;
    int (*av_strerror)(int, char*, size_t) = nullptr;
};

FfApi g_ff;
std::mutex g_ff_mu;

bool EnsureFfLoaded() {
    std::lock_guard<std::mutex> lk(g_ff_mu);
    if (g_ff.loaded) return g_ff.symbolsOk;
    g_ff.loaded = true;
    g_ff.lib = dlopen("libmpv.so", RTLD_NOW | RTLD_NOLOAD);
    if (!g_ff.lib) g_ff.lib = dlopen("/data/storage/el1/bundle/libs/arm64/libmpv.so", RTLD_NOW | RTLD_GLOBAL);
    if (!g_ff.lib) g_ff.lib = dlopen("libmpv.so", RTLD_NOW | RTLD_GLOBAL);
    if (!g_ff.lib) {
        const char* e = dlerror();
        g_ff.error = e ? e : "dlopen libmpv.so failed";
        return false;
    }
    std::string missing;
    auto reqSym = [&](auto& fn, const char* name) {
        fn = reinterpret_cast<std::remove_reference_t<decltype(fn)>>(dlsym(g_ff.lib, name));
        if (!fn) {
            if (!missing.empty()) missing += ",";
            missing += name;
        }
    };
    auto optSym = [&](auto& fn, const char* name) {
        fn = reinterpret_cast<std::remove_reference_t<decltype(fn)>>(dlsym(g_ff.lib, name));
    };
    optSym(g_ff.avformat_alloc_context, "avformat_alloc_context");
    reqSym(g_ff.avformat_open_input, "avformat_open_input");
    reqSym(g_ff.avformat_find_stream_info, "avformat_find_stream_info");
    reqSym(g_ff.av_find_best_stream, "av_find_best_stream");
    reqSym(g_ff.avcodec_find_decoder, "avcodec_find_decoder");
    reqSym(g_ff.avcodec_alloc_context3, "avcodec_alloc_context3");
    reqSym(g_ff.avcodec_parameters_to_context, "avcodec_parameters_to_context");
    reqSym(g_ff.avcodec_open2, "avcodec_open2");
    reqSym(g_ff.av_read_frame, "av_read_frame");
    reqSym(g_ff.avcodec_send_packet, "avcodec_send_packet");
    reqSym(g_ff.avcodec_receive_frame, "avcodec_receive_frame");
    reqSym(g_ff.avformat_seek_file, "avformat_seek_file");
    reqSym(g_ff.avcodec_flush_buffers, "avcodec_flush_buffers");
    reqSym(g_ff.av_packet_alloc, "av_packet_alloc");
    reqSym(g_ff.av_packet_free, "av_packet_free");
    reqSym(g_ff.av_packet_unref, "av_packet_unref");
    reqSym(g_ff.av_frame_alloc, "av_frame_alloc");
    reqSym(g_ff.av_frame_free, "av_frame_free");
    reqSym(g_ff.av_frame_unref, "av_frame_unref");
    reqSym(g_ff.avcodec_free_context, "avcodec_free_context");
    reqSym(g_ff.avformat_close_input, "avformat_close_input");
    reqSym(g_ff.av_dict_set, "av_dict_set");
    reqSym(g_ff.av_dict_free, "av_dict_free");
    optSym(g_ff.avcodec_get_name, "avcodec_get_name");
    optSym(g_ff.av_strerror, "av_strerror");
    if (!missing.empty()) {
        g_ff.error = "missing FFmpeg symbols: " + missing;
        g_ff.symbolsOk = false;
        return false;
    }
    g_ff.symbolsOk = true;
    g_ff.error.clear();
    return true;
}

std::string FfErrStr(int code) {
    char buf[128] = {0};
    if (g_ff.av_strerror && g_ff.av_strerror(code, buf, sizeof(buf)) == 0) {
        return std::string(buf);
    }
    char num[32];
    snprintf(num, sizeof(num), "ff_err=%d", code);
    return std::string(num);
}

// Thread-safe byte ring buffer for decoded PCM frames
struct PcmRingBuffer {
    std::mutex mu;
    std::condition_variable cvRead;
    std::condition_variable cvWrite;
    std::vector<uint8_t> buf;
    size_t head = 0;
    size_t tail = 0;
    size_t size = 0;
    size_t frameAlign = 1;
    bool eof = false;
    bool aborted = false;

    void Reset(size_t capBytes, size_t alignBytes = 1) {
        std::lock_guard<std::mutex> lk(mu);
        frameAlign = alignBytes > 0 ? alignBytes : 1;
        size_t aligned = (capBytes / frameAlign) * frameAlign;
        if (aligned < frameAlign * 64) aligned = frameAlign * 64;
        buf.assign(aligned, 0);
        head = 0;
        tail = 0;
        size = 0;
        eof = false;
        aborted = false;
    }

    void ClearData() {
        std::lock_guard<std::mutex> lk(mu);
        head = 0;
        tail = 0;
        size = 0;
        eof = false;
    }

    void Abort() {
        std::lock_guard<std::mutex> lk(mu);
        aborted = true;
        cvRead.notify_all();
        cvWrite.notify_all();
    }

    void NotifySeek() {
        std::lock_guard<std::mutex> lk(mu);
        cvWrite.notify_all();
        cvRead.notify_all();
    }

    void SetEof() {
        std::lock_guard<std::mutex> lk(mu);
        eof = true;
        cvRead.notify_all();
    }

    size_t Available() {
        std::lock_guard<std::mutex> lk(mu);
        return size;
    }

    bool IsEof() {
        std::lock_guard<std::mutex> lk(mu);
        return eof;
    }

    bool IsEofAndEmpty() {
        std::lock_guard<std::mutex> lk(mu);
        return eof && size == 0;
    }

    bool WriteBlocking(const uint8_t* data, size_t len, const std::atomic<bool>& stopFlag, const std::atomic<bool>& seekFlag) {
        size_t off = 0;
        while (off < len) {
            std::unique_lock<std::mutex> lk(mu);
            cvWrite.wait(lk, [&] {
                return aborted || stopFlag.load() || seekFlag.load() || (buf.size() - size) >= frameAlign;
            });
            if (aborted || stopFlag.load() || seekFlag.load()) return false;
            size_t space = buf.size() - size;
            size_t chunk = std::min(space, len - off);
            if (frameAlign > 1) chunk -= (chunk % frameAlign);
            if (chunk == 0) continue;
            size_t first = std::min(chunk, buf.size() - head);
            memcpy(buf.data() + head, data + off, first);
            if (chunk > first) {
                memcpy(buf.data(), data + off + first, chunk - first);
            }
            head = (head + chunk) % buf.size();
            size += chunk;
            off += chunk;
            cvRead.notify_all();
        }
        return true;
    }

    size_t ReadNonBlocking(uint8_t* dst, size_t maxBytes) {
        std::lock_guard<std::mutex> lk(mu);
        if (size == 0 || maxBytes == 0) return 0;
        size_t chunk = std::min(size, maxBytes);
        if (frameAlign > 1) chunk -= (chunk % frameAlign);
        if (chunk == 0) return 0;
        size_t first = std::min(chunk, buf.size() - tail);
        memcpy(dst, buf.data() + tail, first);
        if (chunk > first) {
            memcpy(dst + first, buf.data(), chunk - first);
        }
        tail = (tail + chunk) % buf.size();
        size -= chunk;
        cvWrite.notify_one();
        return chunk;
    }
};

struct DirectState {
    std::mutex mu;
    std::string state{"idle"}; // idle | starting | playing | failed | stopped
    std::string codec;
    std::string inFormat;
    std::string outFormat;
    std::string lastError;
    uint32_t inSampleRate = 0;
    uint32_t lockedSampleRate = 0;
    uint8_t inChannels = 2;
    uint8_t inBits = 16;
    uint8_t outBits = 16;
    uint8_t activeAlt = 0;
    double duration = 0.0;
    std::string altSummary;
    std::string acTopoSummary;
    std::string fuReadback;
    std::string isoSampleHex;
    std::string isoMemMode;
    uint32_t prevSampleRate = 0;
    int clockValid = -1;
    int mmapErrno = 0;
    int usbSpeed = -1;
    bool isHighSpeed = false;
    uint32_t usbCaps = 0;
    int urbPkts = 0;
    int urbCount = 0;
    uint32_t pktsPerSec = 0;
    uint8_t outEp = 0;
    uint8_t outInterval = 0;
    uint16_t outMaxPacket = 0;
    uint8_t fbEp = 0;
    uint8_t subslotSize = 0;
    uint8_t bitResolution = 0;
    uint32_t bmFormats = 0;

    std::atomic<bool> stop{false};
    std::atomic<bool> paused{false};
    std::atomic<bool> loopFile{false};
    std::atomic<bool> eofReached{false};
    std::atomic<bool> seekPending{false};
    std::atomic<int64_t> seekTargetUs{0};
    std::atomic<bool> seeking{false};
    std::atomic<int64_t> activeSeekTargetUs{-1};
    std::atomic<uint64_t> framesSent{0};
    std::atomic<uint64_t> isoPacketsSent{0};
    std::atomic<uint64_t> isoUrbsCompleted{0};
    std::atomic<uint64_t> isoUrbErrCount{0};
    std::atomic<uint64_t> isoPktOkCount{0};
    std::atomic<uint64_t> isoPktErrCount{0};
    std::atomic<int> lastIsoUrbStatus{0};
    std::atomic<int> lastIsoPktStatus{0};
    std::atomic<int> lastIsoStartFrame{0};
    std::atomic<uint32_t> lastIsoActualLen{0};
    std::atomic<uint32_t> lastIsoReqLen{0};
    std::atomic<uint32_t> lastUrbTotalActual{0};
    std::atomic<uint32_t> lastUrbTotalReq{0};
    std::atomic<uint32_t> fbErrCount{0};
    std::atomic<int> lastFbStatus{0};
    std::atomic<uint64_t> zeroFillPkts{0};
    std::atomic<uint64_t> decFramesDecoded{0};
    std::atomic<uint32_t> decReadErrCount{0};
    std::atomic<uint32_t> pcmPeakAbs{0};
    std::atomic<uint32_t> isoPeakAbs{0};
    std::atomic<uint32_t> recentIsoPeakAbs{0};
    std::atomic<bool> isoSampleCaptured{false};
    std::atomic<uint64_t> underruns{0};
    std::atomic<double> fbRateHz{0.0};
    std::atomic<uint32_t> fbPackets{0};
    std::atomic<int> generation{0};
    std::atomic<int> activeStartGen{0};

    std::thread mainThread;
    PcmRingBuffer ring;
};

DirectState g_direct;

void SetDirectDiag(const std::string& state, const std::string& err = "") {
    std::lock_guard<std::mutex> lk(g_direct.mu);
    g_direct.state = state;
    if (!err.empty() || state == "playing" || state == "idle") {
        g_direct.lastError = err;
    }
}

void ResetDirectMetaLocked() {
    g_direct.codec.clear();
    g_direct.inFormat.clear();
    g_direct.outFormat.clear();
    g_direct.lastError.clear();
    g_direct.inSampleRate = 0;
    g_direct.lockedSampleRate = 0;
    g_direct.inChannels = 2;
    g_direct.inBits = 16;
    g_direct.outBits = 16;
    g_direct.activeAlt = 0;
    g_direct.duration = 0.0;
    g_direct.altSummary.clear();
    g_direct.acTopoSummary.clear();
    g_direct.fuReadback.clear();
    g_direct.isoSampleHex.clear();
    g_direct.isoMemMode.clear();
    g_direct.prevSampleRate = 0;
    g_direct.clockValid = -1;
    g_direct.mmapErrno = 0;
    g_direct.usbSpeed = -1;
    g_direct.isHighSpeed = false;
    g_direct.usbCaps = 0;
    g_direct.urbPkts = 0;
    g_direct.urbCount = 0;
    g_direct.pktsPerSec = 0;
    g_direct.outEp = 0;
    g_direct.outInterval = 0;
    g_direct.outMaxPacket = 0;
    g_direct.fbEp = 0;
    g_direct.subslotSize = 0;
    g_direct.bitResolution = 0;
    g_direct.bmFormats = 0;
    g_direct.paused.store(false);
    g_direct.eofReached.store(false);
    g_direct.seekPending.store(false);
    g_direct.seeking.store(false);
    g_direct.activeSeekTargetUs.store(-1);
    g_direct.framesSent.store(0);
    g_direct.isoPacketsSent.store(0);
    g_direct.isoUrbsCompleted.store(0);
    g_direct.isoUrbErrCount.store(0);
    g_direct.isoPktOkCount.store(0);
    g_direct.isoPktErrCount.store(0);
    g_direct.lastIsoUrbStatus.store(0);
    g_direct.lastIsoPktStatus.store(0);
    g_direct.lastIsoStartFrame.store(0);
    g_direct.lastIsoActualLen.store(0);
    g_direct.lastIsoReqLen.store(0);
    g_direct.lastUrbTotalActual.store(0);
    g_direct.lastUrbTotalReq.store(0);
    g_direct.fbErrCount.store(0);
    g_direct.lastFbStatus.store(0);
    g_direct.zeroFillPkts.store(0);
    g_direct.decFramesDecoded.store(0);
    g_direct.decReadErrCount.store(0);
    g_direct.pcmPeakAbs.store(0);
    g_direct.isoPeakAbs.store(0);
    g_direct.recentIsoPeakAbs.store(0);
    g_direct.isoSampleCaptured.store(false);
    g_direct.underruns.store(0);
    g_direct.fbRateHz.store(0.0);
    g_direct.fbPackets.store(0);
}

const char* SampleFmtName(int fmt) {
    switch (fmt) {
        case 0: return "u8";
        case 1: return "s16";
        case 2: return "s32";
        case 3: return "float";
        case 4: return "double";
        case 5: return "u8p";
        case 6: return "s16p";
        case 7: return "s32p";
        case 8: return "floatp";
        case 9: return "dblp";
        default: return "unknown";
    }
}

// Convert flat JSON object {"Key":"Val",...} into HTTP header lines "Key: Val\r\n"
std::string ParseHeadersJsonToHttp(const std::string& json) {
    std::string out;
    size_t i = 0;
    auto skipWs = [&] {
        while (i < json.size() && (json[i] == ' ' || json[i] == '\t' || json[i] == '\r' || json[i] == '\n')) i++;
    };
    auto readStr = [&](std::string& dst) -> bool {
        skipWs();
        if (i >= json.size() || json[i] != '"') return false;
        i++;
        dst.clear();
        while (i < json.size()) {
            char c = json[i++];
            if (c == '\\' && i < json.size()) {
                char e = json[i++];
                if (e == 'n') dst.push_back('\n');
                else if (e == 'r') dst.push_back('\r');
                else if (e == 't') dst.push_back('\t');
                else dst.push_back(e);
            } else if (c == '"') {
                return true;
            } else {
                dst.push_back(c);
            }
        }
        return false;
    };
    skipWs();
    if (i >= json.size() || json[i] != '{') return out;
    i++;
    while (i < json.size()) {
        skipWs();
        if (i < json.size() && json[i] == '}') break;
        std::string k, v;
        if (!readStr(k)) break;
        skipWs();
        if (i >= json.size() || json[i] != ':') break;
        i++;
        if (!readStr(v)) break;
        if (!k.empty()) {
            out += k + ": " + v + "\r\n";
        }
        skipWs();
        if (i < json.size() && json[i] == ',') i++;
    }
    return out;
}

void SetHidMode(const std::string& mode) {
    std::lock_guard<std::mutex> lk(g_st.hidDiagMu);
    g_st.hidMode = mode;
}

void SetHidLastRaw(const std::string& hex, bool nonZero) {
    std::lock_guard<std::mutex> lk(g_st.hidDiagMu);
    g_st.hidLastRawHex = hex;
    if (nonZero) g_st.hidNonZeroRawHex = hex;
}

void GetHidDiagStrings(std::string& mode, std::string& lastHex, std::string& nonZeroHex) {
    std::lock_guard<std::mutex> lk(g_st.hidDiagMu);
    mode = g_st.hidMode;
    lastHex = g_st.hidLastRawHex;
    nonZeroHex = g_st.hidNonZeroRawHex;
}

void ResetHidDiag() {
    g_st.hidEventCount.store(0);
    g_st.hidReadCalls.store(0);
    g_st.hidPacketCount.store(0);
    g_st.hidErrorCount.store(0);
    g_st.hidLastErrno.store(0);
    g_st.hidLastUrbStatus.store(0);
    g_st.hidSetIdleRc.store(0);
    g_st.hidGetReportRc.store(0);
    g_st.hidDisconnected.store(false);
    g_st.hidKernelRebound.store(false);
    std::lock_guard<std::mutex> lk(g_st.hidDiagMu);
    g_st.hidMode = "idle";
    g_st.hidLastRawHex.clear();
    g_st.hidNonZeroRawHex.clear();
}

int UsbControl(int fd, uint8_t reqType, uint8_t req, uint16_t val, uint16_t idx, void* data, uint16_t len, uint32_t timeoutMs = 500) {
    struct usbdevfs_ctrltransfer ctrl;
    memset(&ctrl, 0, sizeof(ctrl));
    ctrl.bRequestType = reqType;
    ctrl.bRequest = req;
    ctrl.wValue = val;
    ctrl.wIndex = idx;
    ctrl.wLength = len;
    ctrl.timeout = timeoutMs;
    ctrl.data = data;
    return ioctl(fd, USBDEVFS_CONTROL, &ctrl);
}

int DisconnectAndClaim(int fd, unsigned int iface) {
    struct usbdevfs_disconnect_claim dc;
    memset(&dc, 0, sizeof(dc));
    dc.interface = iface;
    dc.flags = 0; // force disconnect any kernel driver
    int rc = ioctl(fd, USBDEVFS_DISCONNECT_CLAIM, &dc);
    if (rc == 0) return 0;
    // Fallback: disconnect + claim
    struct usbdevfs_ioctl cmd;
    cmd.ifno = static_cast<int>(iface);
    cmd.ioctl_code = USBDEVFS_DISCONNECT;
    cmd.data = nullptr;
    ioctl(fd, USBDEVFS_IOCTL, &cmd);
    return ioctl(fd, USBDEVFS_CLAIMINTERFACE, &iface);
}

void ReleaseIface(int fd, int iface, bool rebindKernel = true) {
    if (fd >= 0 && iface >= 0) {
        unsigned int u = static_cast<unsigned int>(iface);
        ioctl(fd, USBDEVFS_RELEASEINTERFACE, &u);
        if (rebindKernel) {
            struct usbdevfs_ioctl cmd;
            cmd.ifno = iface;
            cmd.ioctl_code = USBDEVFS_CONNECT;
            cmd.data = nullptr;
            ioctl(fd, USBDEVFS_IOCTL, &cmd);
        }
    }
}

void ParseConfigDescriptor(const std::vector<uint8_t>& buf, ExclusiveState& st) {
    st.uacVersion = 0;
    st.acInterface = -1;
    st.clockId = 0;
    st.clockSelectorId = 0;
    st.clockSelectorPin = 1;
    st.featureUnitId = 0;
    st.allFeatureUnitIds.clear();
    st.acTopoSummary.clear();
    st.altSettings.clear();
    uint16_t hidDescLenByIface[256] = {0};
    std::vector<HidCandidate> parsedHid;
    uint8_t firstClockId = 0;
    uint8_t firstFeatureUnitId = 0;
    struct AcOutTerm { uint8_t id; uint16_t termType; uint8_t sourceId; uint8_t clockId; };
    struct AcInTerm { uint8_t id; uint16_t termType; uint8_t clockId; };
    struct AcUnit { uint8_t id; uint8_t sourceId; uint32_t masterCtrl; };
    struct AcClkSel { uint8_t id; std::vector<uint8_t> pins; };
    std::vector<AcOutTerm> outTerms;
    std::vector<AcInTerm> inTerms;
    std::vector<AcUnit> featureUnits;
    std::vector<AcClkSel> clockSelectors;
    std::vector<uint8_t> clockSources;
    std::unordered_map<uint8_t, uint8_t> clockSelectorPrimary;

    uint8_t curClass = 0;
    uint8_t curSubClass = 0;
    uint8_t curProtocol = 0;
    uint8_t curIface = 0;
    uint8_t curAlt = 0;
    int curAltIdx = -1;

    size_t pos = 0;
    while (pos + 2 <= buf.size()) {
        uint8_t len = buf[pos];
        uint8_t type = buf[pos + 1];
        if (len < 2 || pos + len > buf.size()) break;

        if (type == 0x04 && len >= 9) { // Interface Descriptor
            curIface = buf[pos + 2];
            curAlt = buf[pos + 3];
            curClass = buf[pos + 5];
            curSubClass = buf[pos + 6];
            curProtocol = buf[pos + 7];
            curAltIdx = -1;

            if (curClass == 0x01 && curSubClass == 0x01) { // Audio Control
                st.acInterface = curIface;
                st.uacVersion = (curProtocol == 0x20) ? 2 : 1;
            } else if (curClass == 0x01 && curSubClass == 0x02 && curAlt > 0) { // Audio Streaming
                AltSettingInfo info;
                info.ifaceId = curIface;
                info.altSetting = curAlt;
                info.protocol = curProtocol;
                st.altSettings.push_back(info);
                curAltIdx = static_cast<int>(st.altSettings.size()) - 1;
            }
        } else if (type == 0x21 && curClass == 0x03 && len >= 9) { // HID Descriptor
            uint16_t descLen = static_cast<uint16_t>(buf[pos + 7] | (buf[pos + 8] << 8));
            if (descLen > 0) hidDescLenByIface[curIface] = descLen;
        } else if (type == 0x24 && curClass == 0x01 && curSubClass == 0x01 && len >= 4) {
            uint8_t subType = buf[pos + 2];
            if (curProtocol == 0x20) {
                if (subType == 0x0A && len >= 8) { // CLOCK_SOURCE
                    uint8_t cid = buf[pos + 3];
                    if (firstClockId == 0) firstClockId = cid;
                    clockSources.push_back(cid);
                } else if (subType == 0x0B && len >= 7) { // CLOCK_SELECTOR
                    uint8_t selId = buf[pos + 3];
                    uint8_t nrIn = buf[pos + 4];
                    AcClkSel sel;
                    sel.id = selId;
                    for (uint8_t p = 0; p < nrIn && static_cast<size_t>(5 + p) < len; p++) {
                        sel.pins.push_back(buf[pos + 5 + p]);
                    }
                    if (!sel.pins.empty()) clockSelectorPrimary[selId] = sel.pins[0];
                    clockSelectors.push_back(std::move(sel));
                } else if (subType == 0x02 && len >= 12) { // UAC2 INPUT_TERMINAL
                    uint8_t tid = buf[pos + 3];
                    uint16_t ttype = static_cast<uint16_t>(buf[pos + 4] | (buf[pos + 5] << 8));
                    uint8_t cid = buf[pos + 7];
                    inTerms.push_back(AcInTerm{tid, ttype, cid});
                } else if (subType == 0x03 && len >= 12) { // UAC2 OUTPUT_TERMINAL
                    uint8_t tid = buf[pos + 3];
                    uint16_t ttype = static_cast<uint16_t>(buf[pos + 4] | (buf[pos + 5] << 8));
                    uint8_t srcId = buf[pos + 7];
                    uint8_t cid = buf[pos + 8];
                    outTerms.push_back(AcOutTerm{tid, ttype, srcId, cid});
                } else if (subType == 0x06 && len >= 6) { // FEATURE_UNIT
                    uint8_t fid = buf[pos + 3];
                    uint8_t srcId = buf[pos + 4];
                    uint32_t mCtrl = 0;
                    if (len >= 9) {
                        mCtrl = static_cast<uint32_t>(buf[pos + 5])
                            | (static_cast<uint32_t>(buf[pos + 6]) << 8)
                            | (static_cast<uint32_t>(buf[pos + 7]) << 16)
                            | (static_cast<uint32_t>(buf[pos + 8]) << 24);
                    }
                    if (firstFeatureUnitId == 0) firstFeatureUnitId = fid;
                    featureUnits.push_back(AcUnit{fid, srcId, mCtrl});
                    if (std::find(st.allFeatureUnitIds.begin(), st.allFeatureUnitIds.end(), fid) == st.allFeatureUnitIds.end()) {
                        st.allFeatureUnitIds.push_back(fid);
                    }
                }
            } else {
                if (subType == 0x03 && len >= 9) { // UAC1 OUTPUT_TERMINAL
                    uint8_t tid = buf[pos + 3];
                    uint16_t ttype = static_cast<uint16_t>(buf[pos + 4] | (buf[pos + 5] << 8));
                    uint8_t srcId = buf[pos + 7];
                    outTerms.push_back(AcOutTerm{tid, ttype, srcId, 0});
                } else if (subType == 0x06 && len >= 6) {
                    uint8_t fid = buf[pos + 3];
                    uint8_t srcId = buf[pos + 4];
                    uint32_t mCtrl = (len >= 7) ? static_cast<uint32_t>(buf[pos + 6]) : 0;
                    if (firstFeatureUnitId == 0) firstFeatureUnitId = fid;
                    featureUnits.push_back(AcUnit{fid, srcId, mCtrl});
                    if (std::find(st.allFeatureUnitIds.begin(), st.allFeatureUnitIds.end(), fid) == st.allFeatureUnitIds.end()) {
                        st.allFeatureUnitIds.push_back(fid);
                    }
                }
            }
        } else if (type == 0x24 && curClass == 0x01 && curSubClass == 0x02 && curAltIdx >= 0 && len >= 4) {
            uint8_t subType = buf[pos + 2];
            AltSettingInfo& info = st.altSettings[curAltIdx];
            if (subType == 0x02) { // FORMAT_TYPE
                info.formatType = buf[pos + 3];
                if (curProtocol == 0x20 && len >= 6) {
                    info.subslotSize = buf[pos + 4];
                    info.bitResolution = buf[pos + 5];
                } else if (len >= 8) {
                    info.channels = buf[pos + 4];
                    info.subslotSize = buf[pos + 5];
                    info.bitResolution = buf[pos + 6];
                    uint8_t samFreqType = buf[pos + 7];
                    if (samFreqType == 0 && len >= 14) {
                        uint32_t lo = buf[pos + 8] | (buf[pos + 9] << 8) | (buf[pos + 10] << 16);
                        uint32_t hi = buf[pos + 11] | (buf[pos + 12] << 8) | (buf[pos + 13] << 16);
                        for (uint32_t r : {44100u, 48000u, 88200u, 96000u, 176400u, 192000u, 384000u}) {
                            if (r >= lo && r <= hi) info.uac1Rates.push_back(r);
                        }
                    } else {
                        for (uint8_t i = 0; i < samFreqType && pos + 8 + (i + 1) * 3 <= pos + len; i++) {
                            size_t off = pos + 8 + i * 3;
                            uint32_t r = buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16);
                            if (r > 0) info.uac1Rates.push_back(r);
                        }
                    }
                }
            } else if (subType == 0x01 && curProtocol == 0x20 && len >= 11) { // UAC2 AS_GENERAL
                info.bmFormats = static_cast<uint32_t>(buf[pos + 6])
                    | (static_cast<uint32_t>(buf[pos + 7]) << 8)
                    | (static_cast<uint32_t>(buf[pos + 8]) << 16)
                    | (static_cast<uint32_t>(buf[pos + 9]) << 24);
                info.channels = buf[pos + 10];
            } else if (subType == 0x01 && curProtocol != 0x20 && len >= 7) { // UAC1 AS_GENERAL
                info.bmFormats = static_cast<uint32_t>(buf[pos + 5])
                    | (static_cast<uint32_t>(buf[pos + 6]) << 8);
            }
        } else if (type == 0x05 && len >= 7) { // Endpoint Descriptor
            uint8_t epAddr = buf[pos + 2];
            uint8_t attr = buf[pos + 3];
            uint16_t rawMaxPkt = static_cast<uint16_t>(buf[pos + 4] | (buf[pos + 5] << 8));
            uint16_t maxPkt = rawMaxPkt;
            uint8_t interval = buf[pos + 6];
            if (curAltIdx >= 0 && (attr & 0x03) == 0x01) { // Isochronous
                // Decode USB 2.0 High-Speed multi-transaction wMaxPacketSize (bits 12:11)
                uint16_t baseSz = static_cast<uint16_t>(rawMaxPkt & 0x07FFu);
                uint16_t extraTx = static_cast<uint16_t>((rawMaxPkt >> 11) & 0x03u);
                maxPkt = static_cast<uint16_t>(baseSz * (1u + extraTx));
                AltSettingInfo& info = st.altSettings[curAltIdx];
                if ((epAddr & 0x80) == 0 && info.outEp == 0) {
                    info.outEp = epAddr;
                    info.outMaxPacket = maxPkt;
                    info.outInterval = interval;
                } else if ((epAddr & 0x80) != 0 && info.fbEp == 0) {
                    // Explicit feedback EP has usage bits 0x10; accept 0x00 only for tiny feedback packets (3..8 bytes)
                    uint8_t usage = static_cast<uint8_t>(attr & 0x30);
                    if (usage == 0x10 || (usage == 0x00 && maxPkt >= 3 && maxPkt <= 8)) {
                        info.fbEp = epAddr;
                        info.fbMaxPacket = maxPkt;
                        info.fbInterval = interval;
                        info.fbAttributes = attr;
                    }
                }
            } else if (curClass == 0x03 && (epAddr & 0x80) != 0 && (attr & 0x03) == 0x03) { // HID Interrupt IN
                bool exists = false;
                for (auto& hc : parsedHid) {
                    if (hc.ifaceId == curIface && hc.ep == epAddr) { exists = true; break; }
                }
                if (!exists) {
                    parsedHid.push_back(HidCandidate{curIface, epAddr, maxPkt, interval, hidDescLenByIface[curIface]});
                }
            }
        }
        pos += len;
    }

    auto resolveClockSource = [&](uint8_t cid) -> uint8_t {
        if (cid == 0) return 0;
        for (uint8_t cs : clockSources) {
            if (cs == cid) return cid;
        }
        auto it = clockSelectorPrimary.find(cid);
        if (it != clockSelectorPrimary.end()) {
            if (st.clockSelectorId == 0) {
                st.clockSelectorId = cid;
                st.clockSelectorPin = 1;
            }
            return it->second;
        }
        return cid;
    };
    auto isPlaybackOutTerminal = [](uint16_t tt) -> bool {
        return tt >= 0x0300 && tt <= 0x03FF;
    };
    for (const auto& ot : outTerms) {
        if (!isPlaybackOutTerminal(ot.termType)) continue;
        if (st.clockId == 0 && ot.clockId != 0) {
            st.clockId = resolveClockSource(ot.clockId);
        }
        uint8_t cur = ot.sourceId;
        for (int hops = 0; hops < 6 && cur != 0; hops++) {
            bool matchedFu = false;
            for (const auto& fu : featureUnits) {
                if (fu.id == cur) {
                    if (st.featureUnitId == 0) st.featureUnitId = fu.id;
                    cur = fu.sourceId;
                    matchedFu = true;
                    break;
                }
            }
            if (matchedFu) continue;
            for (const auto& it : inTerms) {
                if (it.id == cur && st.clockId == 0 && it.clockId != 0) {
                    st.clockId = resolveClockSource(it.clockId);
                }
            }
            break;
        }
        if (st.featureUnitId != 0 && (st.uacVersion != 2 || st.clockId != 0)) break;
    }
    if (st.clockId == 0 && st.uacVersion == 2) {
        for (const auto& it : inTerms) {
            if (it.termType == 0x0101 && it.clockId != 0) {
                st.clockId = resolveClockSource(it.clockId);
                break;
            }
        }
    }
    if (st.featureUnitId == 0) st.featureUnitId = firstFeatureUnitId;
    if (st.clockId == 0) st.clockId = firstClockId;

    {
        std::ostringstream ts;
        ts << "cfg=" << buf.size() << " cs=[";
        for (size_t i = 0; i < clockSources.size(); i++) {
            if (i > 0) ts << ',';
            ts << static_cast<int>(clockSources[i]);
        }
        ts << "] csel=[";
        for (size_t i = 0; i < clockSelectors.size(); i++) {
            if (i > 0) ts << ',';
            ts << static_cast<int>(clockSelectors[i].id) << ':';
            for (size_t p = 0; p < clockSelectors[i].pins.size(); p++) {
                if (p > 0) ts << '/';
                ts << static_cast<int>(clockSelectors[i].pins[p]);
            }
        }
        ts << "] fu=[";
        for (size_t i = 0; i < featureUnits.size(); i++) {
            if (i > 0) ts << ',';
            ts << static_cast<int>(featureUnits[i].id) << "(c=0x" << std::hex << featureUnits[i].masterCtrl << std::dec << ')';
        }
        ts << "] it=[";
        for (size_t i = 0; i < inTerms.size(); i++) {
            if (i > 0) ts << ',';
            ts << static_cast<int>(inTerms[i].id) << ":0x" << std::hex << inTerms[i].termType << std::dec << "(c=" << static_cast<int>(inTerms[i].clockId) << ')';
        }
        ts << "] ot=[";
        for (size_t i = 0; i < outTerms.size(); i++) {
            if (i > 0) ts << ',';
            ts << static_cast<int>(outTerms[i].id) << ":0x" << std::hex << outTerms[i].termType << std::dec << "(s=" << static_cast<int>(outTerms[i].sourceId) << ",c=" << static_cast<int>(outTerms[i].clockId) << ')';
        }
        ts << ']';
        st.acTopoSummary = ts.str();
    }

    for (auto& hc : parsedHid) {
        if (hc.descLen == 0 && hc.ifaceId >= 0 && hc.ifaceId < 256) {
            hc.descLen = hidDescLenByIface[hc.ifaceId];
        }
    }
    if (!parsedHid.empty()) {
        st.hidCandidates = parsedHid;
    } else {
        for (auto& hc : st.hidCandidates) {
            if (hc.descLen == 0 && hc.ifaceId >= 0 && hc.ifaceId < 256) {
                hc.descLen = hidDescLenByIface[hc.ifaceId];
            }
        }
    }

    if (st.uacVersion == 0 && !st.altSettings.empty()) st.uacVersion = 1;
}

void QuerySampleRates(int fd, ExclusiveState& st) {
    st.sampleRates.clear();
    if (st.uacVersion == 2 && st.clockId != 0 && st.acInterface >= 0) {
        std::vector<uint8_t> rangeBuf(512, 0);
        uint16_t wIndex = static_cast<uint16_t>((st.clockId << 8) | (st.acInterface & 0xFF));
        // UAC2 RANGE = 0x02, CS_SAM_FREQ_CONTROL = 0x01 -> wValue = 0x0100
        int n = UsbControl(fd, 0xA1, 0x02, 0x0100, wIndex, rangeBuf.data(), static_cast<uint16_t>(rangeBuf.size()), 400);
        if (n >= 2) {
            uint16_t numTriplets = rangeBuf[0] | (rangeBuf[1] << 8);
            for (uint16_t i = 0; i < numTriplets && 2 + (i + 1) * 12 <= static_cast<size_t>(n); i++) {
                size_t off = 2 + i * 12;
                uint32_t minR = rangeBuf[off] | (rangeBuf[off + 1] << 8) | (rangeBuf[off + 2] << 16) | (rangeBuf[off + 3] << 24);
                uint32_t maxR = rangeBuf[off + 4] | (rangeBuf[off + 5] << 8) | (rangeBuf[off + 6] << 16) | (rangeBuf[off + 7] << 24);
                if (minR == maxR && minR >= 8000 && minR <= 768000) {
                    if (std::find(st.sampleRates.begin(), st.sampleRates.end(), minR) == st.sampleRates.end()) {
                        st.sampleRates.push_back(minR);
                    }
                } else if (maxR > minR) {
                    for (uint32_t r : {44100u, 48000u, 88200u, 96000u, 176400u, 192000u, 352800u, 384000u}) {
                        if (r >= minR && r <= maxR && std::find(st.sampleRates.begin(), st.sampleRates.end(), r) == st.sampleRates.end()) {
                            st.sampleRates.push_back(r);
                        }
                    }
                }
            }
        }
    }
    if (st.sampleRates.empty()) {
        for (const auto& a : st.altSettings) {
            for (uint32_t r : a.uac1Rates) {
                if (std::find(st.sampleRates.begin(), st.sampleRates.end(), r) == st.sampleRates.end()) {
                    st.sampleRates.push_back(r);
                }
            }
        }
    }
    if (st.sampleRates.empty()) {
        st.sampleRates = {44100, 48000, 88200, 96000, 192000};
    }
    std::sort(st.sampleRates.begin(), st.sampleRates.end());
}

void QueryFeatureUnitVolumeRange(int fd, ExclusiveState& st) {
    if (st.vendorId == 0x2fc6) {
        // Luxury & Precision / Comtrue CT7601 exact volume scale: -63.5 dB (-16256) .. 0 dB, 0.5 dB (128) step
        st.volMinDb = static_cast<int16_t>(-16256);
        st.volMaxDb = 0;
        st.volResDb = 128;
    } else {
        st.volMinDb = static_cast<int16_t>(-60 * 256);
        st.volMaxDb = 0;
        st.volResDb = 256;
    }
    st.volCurDb.store(0);
    st.volRangeRc = -999;
    st.volCurRc.store(-999);
    if (st.featureUnitId == 0 || st.acInterface < 0) return;
    uint16_t wIndex = static_cast<uint16_t>((st.featureUnitId << 8) | (st.acInterface & 0xFF));
    if (st.uacVersion == 2) {
        uint8_t rbuf[16] = {0};
        // UAC2 RANGE = 0x02, FU_VOLUME_CONTROL = 0x02 -> wValue = 0x0200 (Master), fallback 0x0201 (Ch1) only on STALL (EPIPE)
        int rrc = UsbControl(fd, 0xA1, 0x02, 0x0200, wIndex, rbuf, sizeof(rbuf), 100);
        int rErr = (rrc < 0) ? errno : 0;
        if (rrc < 0 && (rErr == EBUSY || rErr == ETIMEDOUT || rErr == ENODEV || rErr == ESHUTDOWN || rErr == EBADF)) {
            st.volRangeRc = rrc;
            if (!st.acClaimed.load() && (rErr == EBUSY || rErr == EACCES || rErr == EPERM)) {
                st.acKernelBusy.store(true);
            }
            return;
        }
        if (rrc < 8 && rErr == EPIPE) {
            rrc = UsbControl(fd, 0xA1, 0x02, 0x0201, wIndex, rbuf, sizeof(rbuf), 100);
        }
        st.volRangeRc = rrc;
        if (rrc >= 8) {
            uint16_t numSub = static_cast<uint16_t>(rbuf[0] | (rbuf[1] << 8));
            if (numSub >= 1) {
                int16_t mn = static_cast<int16_t>(rbuf[2] | (rbuf[3] << 8));
                int16_t mx = static_cast<int16_t>(rbuf[4] | (rbuf[5] << 8));
                int16_t rs = static_cast<int16_t>(rbuf[6] | (rbuf[7] << 8));
                if (mx > mn && rs > 0) {
                    st.volMinDb = mn;
                    st.volMaxDb = mx;
                    st.volResDb = rs;
                }
            }
        }
        uint8_t cbuf[2] = {0};
        int crc = UsbControl(fd, 0xA1, 0x01, 0x0200, wIndex, cbuf, 2, 100);
        int cErr = (crc < 0) ? errno : 0;
        if (crc < 0 && (cErr == EBUSY || cErr == ETIMEDOUT || cErr == ENODEV || cErr == ESHUTDOWN || cErr == EBADF)) {
            st.volCurRc.store(crc);
            return;
        }
        if (crc < 2 && cErr == EPIPE) {
            crc = UsbControl(fd, 0xA1, 0x01, 0x0201, wIndex, cbuf, 2, 100);
        }
        st.volCurRc.store(crc);
        if (crc >= 2) {
            st.volCurDb.store(static_cast<int16_t>(cbuf[0] | (cbuf[1] << 8)));
        }
    } else {
        uint8_t b[2] = {0};
        int rMn = UsbControl(fd, 0xA1, 0x82, 0x0200, wIndex, b, 2, 100);
        if (rMn < 0 && (errno == EBUSY || errno == ETIMEDOUT || errno == ENODEV || errno == ESHUTDOWN || errno == EBADF)) {
            st.volRangeRc = rMn;
            if (!st.acClaimed.load() && (errno == EBUSY || errno == EACCES || errno == EPERM)) {
                st.acKernelBusy.store(true);
            }
            return;
        }
        int16_t mn = static_cast<int16_t>(b[0] | (b[1] << 8));
        int rMx = UsbControl(fd, 0xA1, 0x83, 0x0200, wIndex, b, 2, 100);
        int16_t mx = static_cast<int16_t>(b[0] | (b[1] << 8));
        int rRs = UsbControl(fd, 0xA1, 0x84, 0x0200, wIndex, b, 2, 100);
        int16_t rs = static_cast<int16_t>(b[0] | (b[1] << 8));
        st.volRangeRc = (rMn >= 2 && rMx >= 2 && rRs >= 2) ? 6 : -1;
        if (st.volRangeRc > 0 && mx > mn && rs > 0) {
            st.volMinDb = mn;
            st.volMaxDb = mx;
            st.volResDb = rs;
        }
        int crc = UsbControl(fd, 0xA1, 0x81, 0x0200, wIndex, b, 2, 100);
        st.volCurRc.store(crc);
        if (crc >= 2) st.volCurDb.store(static_cast<int16_t>(b[0] | (b[1] << 8)));
    }
}

// Reads + parses the USB configuration descriptor with retries (sets acInterface/altSettings/clockId/featureUnitId).
// Parse only: never queries sample rates / volume range (caller decides).
bool ReadAndParseConfigDescriptorLocked(int fd) {
    for (int attempt = 0; attempt < 4; attempt++) {
        if (attempt > 0) usleep(40000 * attempt);
        uint8_t cfgHdr[9] = {0};
        int hn = UsbControl(fd, 0x80, 0x06, 0x0200, 0, cfgHdr, sizeof(cfgHdr), 500);
        if (hn < 4) {
            int e = errno;
            g_st.cfgDescRc = hn;
            g_st.cfgDescErrno = e;
            if (e == ENODEV || e == ESHUTDOWN || e == EBADF) break;
            continue;
        }
        uint16_t totalLen = static_cast<uint16_t>(cfgHdr[2] | (cfgHdr[3] << 8));
        if (totalLen < 9 || totalLen > 4096) {
            g_st.cfgDescRc = -2;
            g_st.cfgDescErrno = 0;
            continue;
        }
        std::vector<uint8_t> cfgBuf(totalLen, 0);
        int bn = UsbControl(fd, 0x80, 0x06, 0x0200, 0, cfgBuf.data(), totalLen, 500);
        if (bn < 9) {
            int e = errno;
            g_st.cfgDescRc = bn;
            g_st.cfgDescErrno = e;
            if (e == ENODEV || e == ESHUTDOWN || e == EBADF) break;
            continue;
        }
        cfgBuf.resize(static_cast<size_t>(bn));
        ParseConfigDescriptor(cfgBuf, g_st);
        g_st.cfgDescRc = bn;
        g_st.cfgDescErrno = 0;
        break;
    }
    if (g_st.acInterface < 0 && g_st.acInterfaceHint >= 0) {
        g_st.acInterface = g_st.acInterfaceHint;
    }
    return g_st.acInterface >= 0;
}

bool EnsureAcClaimedLocked(bool requeryRange) {
    if (!g_st.open || g_st.fd < 0) {
        g_st.lastClaimStage = "not_open";
        return false;
    }
    if ((g_st.acInterface < 0 || g_st.altSettings.empty()) && !g_st.asClaimed.load() && !g_st.directAudioBusy.load()) {
        ReadAndParseConfigDescriptorLocked(g_st.fd);
        requeryRange = true;
    }
    if (g_st.acInterface < 0) {
        g_st.lastClaimStage = "no_ac_interface";
        return false;
    }
    if (g_st.acClaimed.load()) {
        g_st.lastClaimStage = "claimed";
        return true;
    }
    if (DisconnectAndClaim(g_st.fd, static_cast<unsigned int>(g_st.acInterface)) == 0) {
        g_st.acClaimed.store(true);
        g_st.acKernelBusy.store(false);
        g_st.acClaimErrno.store(0);
        g_st.lastClaimStage = "claimed";
        if (requeryRange) {
            QuerySampleRates(g_st.fd, g_st);
            QueryFeatureUnitVolumeRange(g_st.fd, g_st);
        }
        return true;
    }
    int e = errno;
    g_st.acClaimErrno.store(e);
    g_st.lastClaimStage = "claim_errno";
    if (e == ENODEV || e == ESHUTDOWN || e == EBADF || e == ENXIO) {
        g_st.hidDisconnected.store(true);
        SetHidMode("disconnected");
    } else if (e == EBUSY || e == EACCES || e == EPERM) {
        g_st.acKernelBusy.store(true);
    }
    return false;
}

// ---- HID Report Descriptor parser (Consumer Page 0x0C) ----
const char* ConsumerUsageToAction(uint16_t usage) {
    switch (usage) {
        case 0xCD: return "toggle-play";
        case 0xB0: return "play";
        case 0xB1: return "pause";
        case 0xB5: return "next";
        case 0xB6: return "previous";
        case 0xB7: return "pause";
        case 0xE2: return "toggle-mute";
        case 0xE9: return "volume-up";
        case 0xEA: return "volume-down";
        default: return nullptr;
    }
}

void ParseHidReportDescriptor(const uint8_t* desc, size_t len, std::vector<HidConsumerMapping>& out) {
    out.clear();
    uint32_t usagePage = 0;
    uint32_t reportSize = 0;
    uint32_t reportCount = 0;
    uint8_t reportId = 0;
    uint32_t usageMin = 0;
    uint32_t usageMax = 0;
    bool hasRange = false;
    std::vector<uint32_t> localUsages;
    uint32_t bitOffsetByReport[256] = {0};

    size_t pos = 0;
    while (pos < len) {
        uint8_t prefix = desc[pos++];
        if (prefix == 0xFE) { // long item
            if (pos + 2 > len) break;
            uint8_t dLen = desc[pos++];
            pos += 1 + dLen;
            continue;
        }
        uint8_t szCode = prefix & 0x03;
        uint8_t dataLen = (szCode == 3) ? 4 : szCode;
        uint8_t tag = (prefix >> 4) & 0x0F;
        uint8_t type = (prefix >> 2) & 0x03;
        if (pos + dataLen > len) break;
        uint32_t val = 0;
        for (uint8_t i = 0; i < dataLen; i++) {
            val |= (static_cast<uint32_t>(desc[pos + i]) << (i * 8));
        }
        pos += dataLen;

        if (type == 1) { // Global
            if (tag == 0) usagePage = val;
            else if (tag == 7) reportSize = val;
            else if (tag == 8) reportId = static_cast<uint8_t>(val & 0xFF);
            else if (tag == 9) reportCount = val;
        } else if (type == 2) { // Local
            if (tag == 0) localUsages.push_back(val);
            else if (tag == 1) { usageMin = val; hasRange = true; }
            else if (tag == 2) { usageMax = val; hasRange = true; }
        } else if (type == 0) { // Main
            if (tag == 8) { // Input
                uint32_t baseBit = bitOffsetByReport[reportId];
                bool isConst = (val & 0x01) != 0;
                bool isVariable = (val & 0x02) != 0;
                if (!isConst && usagePage == 0x0C) {
                    if (isVariable) {
                        for (uint32_t i = 0; i < reportCount; i++) {
                            uint32_t u = 0;
                            if (hasRange) u = usageMin + i;
                            else if (i < localUsages.size()) u = localUsages[i];
                            if (u > 0 && (!hasRange || u <= usageMax)) {
                                if (ConsumerUsageToAction(static_cast<uint16_t>(u)) != nullptr) {
                                    HidConsumerMapping m;
                                    m.reportId = reportId;
                                    m.isArray = false;
                                    m.bitOffset = static_cast<uint16_t>(baseBit + i * reportSize);
                                    m.bitSize = static_cast<uint16_t>(reportSize > 0 ? reportSize : 1);
                                    m.usage = static_cast<uint16_t>(u);
                                    out.push_back(m);
                                }
                            }
                        }
                    } else {
                        for (uint32_t i = 0; i < reportCount; i++) {
                            HidConsumerMapping m;
                            m.reportId = reportId;
                            m.isArray = true;
                            m.bitOffset = static_cast<uint16_t>(baseBit + i * reportSize);
                            m.bitSize = static_cast<uint16_t>(reportSize > 0 ? reportSize : 8);
                            m.usage = 0;
                            out.push_back(m);
                        }
                    }
                }
                bitOffsetByReport[reportId] += reportSize * reportCount;
            }
            localUsages.clear();
            hasRange = false;
            usageMin = 0;
            usageMax = 0;
        }
    }
}

uint32_t ExtractBits(const uint8_t* data, size_t len, uint16_t bitOffset, uint16_t bitSize) {
    uint32_t out = 0;
    for (uint16_t i = 0; i < bitSize && i < 32; i++) {
        size_t byteIdx = (bitOffset + i) / 8;
        uint8_t bitIdx = (bitOffset + i) % 8;
        if (byteIdx >= len) break;
        if ((data[byteIdx] >> bitIdx) & 1u) out |= (1u << i);
    }
    return out;
}

void HidTsfnCallJs(napi_env env, napi_value jsCb, void*, void* data) {
    std::string* json = static_cast<std::string*>(data);
    if (env && jsCb && json) {
        napi_value undefined = nullptr;
        napi_get_undefined(env, &undefined);
        napi_value arg = MakeString(env, *json);
        napi_value ignored = nullptr;
        napi_call_function(env, undefined, jsCb, 1, &arg, &ignored);
    }
    delete json;
}

void EmitHidKey(const std::string& action, uint16_t usage, const std::string& rawHex, const std::string& devName) {
    g_st.hidEventCount.fetch_add(1);
    std::ostringstream o;
    o << "{\"action\":\"" << EscapeJson(action)
      << "\",\"usage\":" << usage
      << ",\"rawHex\":\"" << EscapeJson(rawHex)
      << "\",\"deviceName\":\"" << EscapeJson(devName) << "\"}";
    std::string* payload = new std::string(o.str());
    std::lock_guard<std::mutex> lk(g_st.hidTsfnMu);
    if (g_st.hidTsfn) {
        if (napi_call_threadsafe_function(g_st.hidTsfn, payload, napi_tsfn_nonblocking) != napi_ok) {
            delete payload;
        }
    } else {
        delete payload;
    }
}

void ProcessHidReport(
    const uint8_t* data,
    size_t act,
    const std::string& devName,
    const std::vector<HidConsumerMapping>& mappings,
    std::unordered_map<uint8_t, std::vector<uint8_t>>& prevByReport,
    uint8_t& heldReportId,
    uint16_t& heldVolUsage,
    std::string& heldVolRawHex,
    std::chrono::steady_clock::time_point& heldStart,
    std::chrono::steady_clock::time_point& lastRepeat
) {
    if (!data || act == 0) return;
    std::string rawHex = HexStr(data, act);
    bool usesReportIds = false;
    for (const auto& m : mappings) {
        if (m.reportId != 0) { usesReportIds = true; break; }
    }
    const uint8_t rid = usesReportIds ? data[0] : 0;
    auto prevIt = prevByReport.find(rid);
    const bool hasPrev = (prevIt != prevByReport.end());
    const std::vector<uint8_t> emptyPrev;
    const std::vector<uint8_t>& prevBuf = hasPrev ? prevIt->second : emptyPrev;

    bool nonZero = false;
    for (size_t i = (usesReportIds ? 1 : 0); i < act; i++) {
        if (data[i] != 0) { nonZero = true; break; }
    }
    SetHidLastRaw(rawHex, nonZero);

    bool matchedAny = false;
    bool reportMatchesConsumer = false;
    uint16_t curHeldVol = 0;

    if (!mappings.empty()) {
        for (const auto& m : mappings) {
            const uint8_t* payload = data;
            size_t pLen = act;
            const uint8_t* prevPayload = prevBuf.data();
            size_t prevLen = prevBuf.size();
            if (m.reportId != 0) {
                if (act < 2 || data[0] != m.reportId) continue;
                payload = data + 1;
                pLen = act - 1;
                if (hasPrev && prevLen >= 2 && prevBuf[0] == m.reportId) {
                    prevPayload = prevBuf.data() + 1;
                    prevLen = prevLen - 1;
                } else {
                    prevPayload = nullptr;
                    prevLen = 0;
                }
            }
            reportMatchesConsumer = true;
            uint32_t curVal = ExtractBits(payload, pLen, m.bitOffset, m.bitSize);
            uint32_t oldVal = prevPayload ? ExtractBits(prevPayload, prevLen, m.bitOffset, m.bitSize) : 0;
            if (m.isArray) {
                if (curVal == 0xE9 || curVal == 0xEA) curHeldVol = static_cast<uint16_t>(curVal);
                if (curVal != 0 && curVal != oldVal) {
                    const char* actStr = ConsumerUsageToAction(static_cast<uint16_t>(curVal));
                    if (actStr) {
                        EmitHidKey(actStr, static_cast<uint16_t>(curVal), rawHex, devName);
                        matchedAny = true;
                    }
                }
            } else {
                if (curVal != 0 && (m.usage == 0xE9 || m.usage == 0xEA)) curHeldVol = m.usage;
                if (curVal != 0 && oldVal == 0) {
                    const char* actStr = ConsumerUsageToAction(m.usage);
                    if (actStr) {
                        EmitHidKey(actStr, m.usage, rawHex, devName);
                        matchedAny = true;
                    }
                }
            }
        }
    } else {
        reportMatchesConsumer = true;
        // Fallback 1: 1-byte or 8-byte Comtrue/W2ACG Consumer bitmask report (byte[0] bits 0..6)
        bool isBitmaskReport = (act == 1)
            || (act == 8 && data[1] == 0 && data[2] == 0 && data[3] == 0 && data[4] == 0 && data[5] == 0 && data[6] == 0 && data[7] == 0);
        if (!matchedAny && isBitmaskReport) {
            uint8_t curMask = data[0];
            uint8_t oldMask = (hasPrev && !prevBuf.empty()) ? prevBuf[0] : 0;
            struct BitMap { uint8_t bit; uint16_t usage; const char* action; };
            static const BitMap kBits[] = {
                { 0x01, 0xE9, "volume-up" },
                { 0x02, 0xEA, "volume-down" },
                { 0x04, 0xE2, "toggle-mute" },
                { 0x08, 0xB7, "pause" },
                { 0x10, 0xCD, "toggle-play" },
                { 0x20, 0xB5, "next" },
                { 0x40, 0xB6, "previous" },
            };
            for (const auto& b : kBits) {
                if (curMask & b.bit) {
                    if (b.usage == 0xE9 || b.usage == 0xEA) curHeldVol = b.usage;
                    if (!(oldMask & b.bit)) {
                        EmitHidKey(b.action, b.usage, rawHex, devName);
                        matchedAny = true;
                    }
                }
            }
        }

        // Fallback 2: non-standard 2-3 byte consumer usage reports when descriptor mapping absent
        if (!matchedAny && curHeldVol == 0 && act <= 4) {
            uint16_t candidateUsage = 0;
            if (act == 2) candidateUsage = data[0] | (data[1] << 8);
            else if (act == 3) candidateUsage = data[1] | (data[2] << 8);
            if (candidateUsage == 0xE9 || candidateUsage == 0xEA) curHeldVol = candidateUsage;
            const char* actStr = ConsumerUsageToAction(candidateUsage);
            uint16_t prevUsage = 0;
            if (hasPrev && prevBuf.size() == act) {
                if (act == 2) prevUsage = prevBuf[0] | (prevBuf[1] << 8);
                else if (act == 3) prevUsage = prevBuf[1] | (prevBuf[2] << 8);
            }
            if (actStr && candidateUsage != prevUsage) {
                EmitHidKey(actStr, candidateUsage, rawHex, devName);
                matchedAny = true;
            }
        }
    }

    if (reportMatchesConsumer) {
        if (curHeldVol != 0) {
            if (curHeldVol != heldVolUsage || rid != heldReportId) {
                heldVolUsage = curHeldVol;
                heldReportId = rid;
                heldVolRawHex = rawHex;
                heldStart = std::chrono::steady_clock::now();
                lastRepeat = heldStart;
            }
        } else if (heldVolUsage != 0 && rid == heldReportId) {
            heldVolUsage = 0;
            heldReportId = 0;
            heldVolRawHex.clear();
        }
    }

    if (!matchedAny && nonZero && (!hasPrev || act != prevBuf.size() || memcmp(data, prevBuf.data(), act) != 0)) {
        EmitHidKey("raw", 0, rawHex, devName);
    }

    prevByReport[rid].assign(data, data + act);
}

void MaybeRepeatHeldVolume(
    uint16_t heldVolUsage,
    const std::string& heldVolRawHex,
    const std::string& devName,
    const std::chrono::steady_clock::time_point& heldStart,
    std::chrono::steady_clock::time_point& lastRepeat
) {
    if (heldVolUsage == 0) return;
    auto now = std::chrono::steady_clock::now();
    auto heldMs = std::chrono::duration_cast<std::chrono::milliseconds>(now - heldStart).count();
    auto sinceLastMs = std::chrono::duration_cast<std::chrono::milliseconds>(now - lastRepeat).count();
    if (heldMs >= 320 && sinceLastMs >= 110) {
        const char* actStr = ConsumerUsageToAction(heldVolUsage);
        if (actStr) EmitHidKey(actStr, heldVolUsage, heldVolRawHex, devName);
        lastRepeat = now;
    }
}

void EmitUsbDisconnected(int err, const std::string& devName);

void HidThreadLoop(int fd, int hidIface, uint8_t ep, uint16_t maxPkt, std::string devName, std::vector<HidConsumerMapping> mappings) {
    if (maxPkt == 0 || maxPkt > 256) maxPkt = 64;
    std::vector<uint8_t> buf(maxPkt, 0);
    std::unordered_map<uint8_t, std::vector<uint8_t>> prevByReport;
    uint8_t heldReportId = 0;

    // Auto-repeat state for held volume keys (0xE9 / 0xEA): 320ms delay, 110ms interval.
    uint16_t heldVolUsage = 0;
    std::string heldVolRawHex;
    auto heldStart = std::chrono::steady_clock::now();
    auto lastRepeat = heldStart;

    // Mode 1 (PRIMARY): interrupt URB kept continuously queued on host controller
    // (heap-allocated per submission to eliminate kernel DMA stack UAF on discard).
    struct HidUrbHolder {
        struct usbdevfs_urb urb;
        std::vector<uint8_t> buf;
    };
    SetHidMode("int-urb");
    bool useBulkFallback = false;
    int urbConsecErr = 0;
    int urbPipeRetries = 0;
    while (!g_st.hidStop.load()) {
        {
            std::lock_guard<std::mutex> lk(g_st.urbDispatchMu);
            g_st.pendingHidReapedUrb = nullptr;
        }
        HidUrbHolder* holder = new HidUrbHolder();
        memset(&holder->urb, 0, sizeof(holder->urb));
        holder->buf.assign(buf.size(), 0);
        holder->urb.type = USBDEVFS_URB_TYPE_INTERRUPT;
        holder->urb.endpoint = ep;
        holder->urb.buffer = holder->buf.data();
        holder->urb.buffer_length = static_cast<int>(holder->buf.size());
        holder->urb.usercontext = reinterpret_cast<void*>(kHidUrbTag);

        g_st.hidReadCalls.fetch_add(1);
        if (ioctl(fd, USBDEVFS_SUBMITURB, &holder->urb) < 0) {
            int e = errno;
            delete holder;
            g_st.hidLastErrno.store(e);
            if (e == EINTR) continue;
            if (e == ENODEV || e == ESHUTDOWN || e == EBADF || e == ENXIO) {
                bool firstDisc = !g_st.hidDisconnected.exchange(true);
                SetHidMode("disconnected");
                if (firstDisc) EmitUsbDisconnected(e, devName);
                return;
            }
            if (e == EINVAL || e == ENOTTY || e == ENOSYS || e == EOPNOTSUPP) {
                useBulkFallback = true;
                break;
            }
            g_st.hidErrorCount.fetch_add(1);
            urbConsecErr++;
            if (urbConsecErr >= 15) {
                useBulkFallback = true;
                break;
            }
            usleep(30000);
            continue;
        }

        bool reaped = false;
        bool hupFatal = false;
        while (!g_st.hidStop.load()) {
            {
                std::lock_guard<std::mutex> lk(g_st.urbDispatchMu);
                if (g_st.pendingHidReapedUrb == &holder->urb) {
                    g_st.pendingHidReapedUrb = nullptr;
                    reaped = true;
                    break;
                }
            }
            struct pollfd pfd;
            pfd.fd = fd;
            pfd.events = POLLIN | POLLOUT; // Include POLLIN for HongMeng Kernel 1.13 usbfs interrupt IN wakeups
            pfd.revents = 0;
            int timeoutMs = (heldVolUsage != 0) ? 40 : 50;
            int pr = poll(&pfd, 1, timeoutMs);
            if (pr > 0) {
                int reapedCount = 0;
                for (int tries = 0; tries < 16; tries++) {
                    void* reapedPtr = nullptr;
                    if (ioctl(fd, USBDEVFS_REAPURBNDELAY, &reapedPtr) != 0) {
                        int re = errno;
                        if (re == ENODEV || re == ESHUTDOWN || re == EBADF || re == ENXIO) {
                            hupFatal = true;
                        }
                        break;
                    }
                    if (!reapedPtr) break;
                    reapedCount++;
                    if (reapedPtr == &holder->urb) {
                        reaped = true;
                        break;
                    }
                    struct usbdevfs_urb* other = static_cast<struct usbdevfs_urb*>(reapedPtr);
                    if (reinterpret_cast<uintptr_t>(other->usercontext) != kHidUrbTag) {
                        std::lock_guard<std::mutex> lk(g_st.urbDispatchMu);
                        g_st.pendingIsoReapedUrbs.push_back(other);
                        g_st.urbDispatchCv.notify_all();
                    }
                }
                if (reaped) break;
                if (hupFatal || (pfd.revents & (POLLHUP | POLLNVAL))) {
                    hupFatal = true;
                    break;
                }
                if (reapedCount == 0) {
                    usleep(5000);
                }
            } else {
                // On HongMeng Kernel usbfs, poll() may occasionally miss waking for Interrupt IN URBs;
                // perform one non-blocking reap sweep on every timeout (<= 50ms latency, ~0% CPU).
                for (int tries = 0; tries < 8; tries++) {
                    void* reapedPtr = nullptr;
                    if (ioctl(fd, USBDEVFS_REAPURBNDELAY, &reapedPtr) != 0) {
                        int re = errno;
                        if (re == ENODEV || re == ESHUTDOWN || re == EBADF || re == ENXIO) {
                            hupFatal = true;
                        }
                        break;
                    }
                    if (!reapedPtr) break;
                    if (reapedPtr == &holder->urb) {
                        reaped = true;
                        break;
                    }
                    struct usbdevfs_urb* other = static_cast<struct usbdevfs_urb*>(reapedPtr);
                    if (reinterpret_cast<uintptr_t>(other->usercontext) != kHidUrbTag) {
                        std::lock_guard<std::mutex> lk(g_st.urbDispatchMu);
                        g_st.pendingIsoReapedUrbs.push_back(other);
                        g_st.urbDispatchCv.notify_all();
                    }
                }
                if (reaped || hupFatal) break;
                MaybeRepeatHeldVolume(heldVolUsage, heldVolRawHex, devName, heldStart, lastRepeat);
            }
            {
                std::lock_guard<std::mutex> lk(g_st.urbDispatchMu);
                if (g_st.pendingHidReapedUrb == &holder->urb) {
                    g_st.pendingHidReapedUrb = nullptr;
                    reaped = true;
                    break;
                }
            }
        }
        if (!reaped) {
            int discRc = ioctl(fd, USBDEVFS_DISCARDURB, &holder->urb);
            int discErr = (discRc < 0) ? errno : 0;
            bool safeToFree = (discErr == ENODEV || discErr == EBADF || discErr == ESHUTDOWN || discErr == ENXIO);
            if (!safeToFree) {
                for (int i = 0; i < 50; i++) {
                    {
                        std::lock_guard<std::mutex> lk(g_st.urbDispatchMu);
                        if (g_st.pendingHidReapedUrb == &holder->urb) {
                            g_st.pendingHidReapedUrb = nullptr;
                            safeToFree = true;
                            break;
                        }
                    }
                    bool found = false;
                    for (int t = 0; t < 16; t++) {
                        void* reapedPtr = nullptr;
                        if (ioctl(fd, USBDEVFS_REAPURBNDELAY, &reapedPtr) != 0) {
                            int re = errno;
                            if (re == ENODEV || re == EBADF || re == ESHUTDOWN || re == ENXIO) {
                                safeToFree = true;
                            }
                            break;
                        }
                        if (!reapedPtr) break;
                        if (reapedPtr == &holder->urb) {
                            safeToFree = true;
                            found = true;
                            break;
                        }
                        struct usbdevfs_urb* other = static_cast<struct usbdevfs_urb*>(reapedPtr);
                        if (reinterpret_cast<uintptr_t>(other->usercontext) != kHidUrbTag) {
                            std::lock_guard<std::mutex> lk(g_st.urbDispatchMu);
                            g_st.pendingIsoReapedUrbs.push_back(other);
                        }
                    }
                    if (found || safeToFree) break;
                    usleep(5000);
                }
            }
            // If kernel still hasn't returned the discarded URB after 250ms, leak ~128B instead of DMA UAF.
            if (safeToFree) delete holder;
            if (hupFatal) {
                bool firstDisc = !g_st.hidDisconnected.exchange(true);
                SetHidMode("disconnected");
                if (firstDisc) EmitUsbDisconnected(ENODEV, devName);
            }
            return;
        }

        int urbStatus = holder->urb.status;
        int urbActLen = holder->urb.actual_length;
        if (urbStatus == 0 && urbActLen > 0) {
            size_t copyLen = std::min<size_t>(static_cast<size_t>(urbActLen), buf.size());
            memcpy(buf.data(), holder->buf.data(), copyLen);
            urbActLen = static_cast<int>(copyLen);
        }
        delete holder;

        g_st.hidLastUrbStatus.store(urbStatus);
        if (urbStatus == -ENODEV || urbStatus == -ESHUTDOWN || urbStatus == -ENXIO) {
            g_st.hidLastErrno.store(-urbStatus);
            bool firstDisc = !g_st.hidDisconnected.exchange(true);
            SetHidMode("disconnected");
            if (firstDisc) EmitUsbDisconnected(-urbStatus, devName);
            return;
        }
        if (urbStatus == 0 && urbActLen > 0) {
            g_st.hidPacketCount.fetch_add(1);
            g_st.hidLastErrno.store(0);
            urbConsecErr = 0;
            urbPipeRetries = 0;
            ProcessHidReport(buf.data(), static_cast<size_t>(urbActLen), devName, mappings, prevByReport, heldReportId, heldVolUsage, heldVolRawHex, heldStart, lastRepeat);
            MaybeRepeatHeldVolume(heldVolUsage, heldVolRawHex, devName, heldStart, lastRepeat);
            continue;
        }
        if (urbStatus == -EPIPE && urbPipeRetries < 4) {
            urbPipeRetries++;
            unsigned int epArg = ep;
            ioctl(fd, USBDEVFS_CLEAR_HALT, &epArg);
            usleep(15000);
            continue;
        }
        if (urbStatus == 0 || urbStatus == -ENOENT || urbStatus == -ECONNRESET || urbStatus == -EAGAIN || urbStatus == -ETIMEDOUT) {
            MaybeRepeatHeldVolume(heldVolUsage, heldVolRawHex, devName, heldStart, lastRepeat);
            continue;
        }
        g_st.hidErrorCount.fetch_add(1);
        g_st.hidLastErrno.store(urbStatus < 0 ? -urbStatus : urbStatus);
        urbConsecErr++;
        if (urbConsecErr >= 15) {
            useBulkFallback = true;
            break;
        }
        usleep(20000);
    }

    if (g_st.hidStop.load()) return;

    // Mode 2 (FALLBACK): synchronous USBDEVFS_BULK when SUBMITURB is unsupported or repeatedly fails
    int consecErr = 0;
    int pipeRetries = 0;
    if (useBulkFallback) {
        SetHidMode("bulk-sync");
        while (!g_st.hidStop.load()) {
            memset(buf.data(), 0, buf.size());
            struct usbdevfs_bulktransfer bt;
            memset(&bt, 0, sizeof(bt));
            bt.ep = ep;
            bt.len = static_cast<unsigned int>(buf.size());
            bt.timeout = static_cast<unsigned int>(heldVolUsage != 0 ? 40 : 120);
            bt.data = buf.data();

            g_st.hidReadCalls.fetch_add(1);
            int r = ioctl(fd, USBDEVFS_BULK, &bt);
            if (r > 0) {
                g_st.hidPacketCount.fetch_add(1);
                g_st.hidLastErrno.store(0);
                consecErr = 0;
                pipeRetries = 0;
                ProcessHidReport(buf.data(), static_cast<size_t>(r), devName, mappings, prevByReport, heldReportId, heldVolUsage, heldVolRawHex, heldStart, lastRepeat);
                MaybeRepeatHeldVolume(heldVolUsage, heldVolRawHex, devName, heldStart, lastRepeat);
                continue;
            }
            if (r == 0) {
                g_st.hidLastErrno.store(0);
                consecErr = 0;
                MaybeRepeatHeldVolume(heldVolUsage, heldVolRawHex, devName, heldStart, lastRepeat);
                continue;
            }

            int e = errno;
            g_st.hidLastErrno.store(e);
            if (e == ETIMEDOUT || e == EAGAIN || e == EWOULDBLOCK || e == EINTR) {
                consecErr = 0;
                MaybeRepeatHeldVolume(heldVolUsage, heldVolRawHex, devName, heldStart, lastRepeat);
                continue;
            }
            if (e == ENODEV || e == ESHUTDOWN || e == EBADF || e == ENXIO) {
                bool firstDisc = !g_st.hidDisconnected.exchange(true);
                SetHidMode("disconnected");
                if (firstDisc) EmitUsbDisconnected(e, devName);
                return;
            }
            g_st.hidErrorCount.fetch_add(1);
            if (e == EPIPE && pipeRetries < 2) {
                pipeRetries++;
                unsigned int epArg = ep;
                ioctl(fd, USBDEVFS_CLEAR_HALT, &epArg);
                usleep(20000);
                continue;
            }
            consecErr++;
            if (consecErr >= 15) break;
            usleep(20000);
        }
    }

    // Mode 3: fallback — hand HID interface back to kernel usbhid driver so system media keys keep working
    if (!g_st.hidStop.load() && hidIface >= 0) {
        ReleaseIface(fd, hidIface, true);
        g_st.hidClaimed.store(false);
        g_st.hidKernelRebound.store(true);
        SetHidMode("kernel-usbhid");
    }
}

void StopIsoLocked(bool forceReleaseAc = false) {
    bool hadLegacy = g_st.legacyIsoActive.exchange(false) || g_st.isoThread.joinable();
    g_st.isoStop.store(true);
    if (g_st.isoThread.joinable()) g_st.isoThread.join();
    if (!forceReleaseAc && !hadLegacy) {
        return;
    }
    if (!forceReleaseAc && g_st.directAudioBusy.load()) {
        return;
    }
    if (g_st.fd >= 0 && g_st.asClaimed.load() && g_st.activeAsInterface >= 0) {
        struct usbdevfs_setinterface si;
        si.interface = static_cast<unsigned int>(g_st.activeAsInterface);
        si.altsetting = 0;
        ioctl(g_st.fd, USBDEVFS_SETINTERFACE, &si);
        ReleaseIface(g_st.fd, g_st.activeAsInterface, true);
    }
    bool releaseAc = forceReleaseAc || !g_st.keepAcClaimed.load();
    if (releaseAc && g_st.fd >= 0 && g_st.acClaimed.load() && g_st.acInterface >= 0) {
        ReleaseIface(g_st.fd, g_st.acInterface, true);
        g_st.acClaimed.store(false);
        g_st.acKernelBusy.store(false);
    }
    g_st.asClaimed.store(false);
    g_st.activeAsInterface = -1;
    g_st.activeAltSetting = 0;
    g_st.activeSampleRate = 0;
    {
        std::lock_guard<std::mutex> lk(g_st.urbDispatchMu);
        g_st.pendingIsoReapedUrbs.clear();
    }
}

// Helper: pack decoded AVFrame samples into target PCM LE subslot (NO resampling!)
void PackFrameToPcm(void* frame, uint8_t targetSubslot, uint8_t outChannels, std::vector<uint8_t>& outBuf) {
    const int nbSamples = ReadField<int32_t>(frame, ff_off::kFrameNbSamples);
    const int fmt = ReadField<int32_t>(frame, ff_off::kFrameFormat);
    const int inCh = std::max(1, ReadField<int32_t>(frame, ff_off::kFrameNbChannels));
    if (nbSamples <= 0) {
        outBuf.clear();
        return;
    }
    uint8_t** extData = ReadField<uint8_t**>(frame, ff_off::kFrameExtendedData);
    uint8_t* plane0 = extData ? extData[0] : ReadField<uint8_t*>(frame, ff_off::kFrameData);
    auto getPlane = [&](int c) -> uint8_t* {
        if (extData) return extData[c];
        if (c < 8) return ReadField<uint8_t*>(frame, ff_off::kFrameData + sizeof(uint8_t*) * c);
        return nullptr;
    };
    const bool isPlanar = (fmt >= 5 && fmt <= 9);
    const size_t frameBytes = static_cast<size_t>(outChannels) * targetSubslot;
    outBuf.resize(static_cast<size_t>(nbSamples) * frameBytes);

    auto readSampleI32 = [&](int s, int c) -> int32_t {
        int srcCh = (c < inCh) ? c : (inCh == 1 ? 0 : -1);
        if (srcCh < 0) return 0;
        if (fmt == 1) { // S16
            if (!plane0) return 0;
            const int16_t* p = reinterpret_cast<const int16_t*>(plane0);
            return static_cast<int32_t>(static_cast<uint32_t>(static_cast<int32_t>(p[s * inCh + srcCh])) << 16);
        }
        if (fmt == 6) { // S16P
            const int16_t* p = reinterpret_cast<const int16_t*>(getPlane(srcCh));
            return p ? static_cast<int32_t>(static_cast<uint32_t>(static_cast<int32_t>(p[s])) << 16) : 0;
        }
        if (fmt == 2) { // S32
            if (!plane0) return 0;
            const int32_t* p = reinterpret_cast<const int32_t*>(plane0);
            return p[s * inCh + srcCh];
        }
        if (fmt == 7) { // S32P
            const int32_t* p = reinterpret_cast<const int32_t*>(getPlane(srcCh));
            return p ? p[s] : 0;
        }
        if (fmt == 3) { // FLT
            if (!plane0) return 0;
            const float* p = reinterpret_cast<const float*>(plane0);
            double v = static_cast<double>(p[s * inCh + srcCh]);
            if (!std::isfinite(v)) return 0;
            v = std::max(-1.0, std::min(1.0, v));
            return static_cast<int32_t>(std::llround(v * 2147483647.0));
        }
        if (fmt == 8) { // FLTP
            const float* p = reinterpret_cast<const float*>(getPlane(srcCh));
            if (!p) return 0;
            double v = static_cast<double>(p[s]);
            if (!std::isfinite(v)) return 0;
            v = std::max(-1.0, std::min(1.0, v));
            return static_cast<int32_t>(std::llround(v * 2147483647.0));
        }
        if (fmt == 4) { // DBL
            if (!plane0) return 0;
            const double* p = reinterpret_cast<const double*>(plane0);
            double v = p[s * inCh + srcCh];
            if (!std::isfinite(v)) return 0;
            v = std::max(-1.0, std::min(1.0, v));
            return static_cast<int32_t>(std::llround(v * 2147483647.0));
        }
        if (fmt == 9) { // DBLP
            const double* p = reinterpret_cast<const double*>(getPlane(srcCh));
            if (!p) return 0;
            double v = p[s];
            if (!std::isfinite(v)) return 0;
            v = std::max(-1.0, std::min(1.0, v));
            return static_cast<int32_t>(std::llround(v * 2147483647.0));
        }
        if (fmt == 0) { // U8
            if (!plane0) return 0;
            const uint8_t* p = plane0;
            return static_cast<int32_t>(static_cast<uint32_t>(static_cast<int32_t>(p[s * inCh + srcCh]) - 128) << 24);
        }
        if (fmt == 5) { // U8P
            const uint8_t* p = getPlane(srcCh);
            return p ? static_cast<int32_t>(static_cast<uint32_t>(static_cast<int32_t>(p[s]) - 128) << 24) : 0;
        }
        (void)isPlanar;
        return 0;
    };

    uint8_t* dst = outBuf.data();
    for (int s = 0; s < nbSamples; s++) {
        for (int c = 0; c < outChannels; c++) {
            int32_t val = readSampleI32(s, c);
            uint32_t u = static_cast<uint32_t>(val);
            if (targetSubslot == 4) {
                dst[0] = static_cast<uint8_t>(u & 0xFF);
                dst[1] = static_cast<uint8_t>((u >> 8) & 0xFF);
                dst[2] = static_cast<uint8_t>((u >> 16) & 0xFF);
                dst[3] = static_cast<uint8_t>((u >> 24) & 0xFF);
            } else if (targetSubslot == 3) {
                dst[0] = static_cast<uint8_t>((u >> 8) & 0xFF);
                dst[1] = static_cast<uint8_t>((u >> 16) & 0xFF);
                dst[2] = static_cast<uint8_t>((u >> 24) & 0xFF);
            } else {
                dst[0] = static_cast<uint8_t>((u >> 16) & 0xFF);
                dst[1] = static_cast<uint8_t>((u >> 24) & 0xFF);
            }
            dst += targetSubslot;
        }
    }
}

#ifndef USBDEVFS_GET_SPEED
#define USBDEVFS_GET_SPEED _IO('U', 31)
#endif
#ifndef USBDEVFS_CAP_MMAP
#define USBDEVFS_CAP_MMAP 0x20
#endif

bool DetectUsbHighSpeed(int fd, int uacVersion, const AltSettingInfo& a, uint32_t sampleRate) {
    if (fd >= 0) {
        int spd = ioctl(fd, USBDEVFS_GET_SPEED, nullptr);
        if (spd >= 1 && spd <= 6) {
            return spd >= 3;
        }
    }
    if (sampleRate > 0 && a.outMaxPacket > 0) {
        uint64_t bytesPerSec = static_cast<uint64_t>(sampleRate) * std::max<uint8_t>(1, a.channels) * std::max<uint8_t>(2, a.subslotSize);
        if (bytesPerSec > static_cast<uint64_t>(a.outMaxPacket) * 1000ULL) return true;
    }
    return uacVersion == 2 && a.outInterval >= 1 && a.outInterval <= 4;
}

const AltSettingInfo* SelectBestPcmAlt(const std::vector<AltSettingInfo>& alts, int uacVersion, uint8_t channels, uint8_t desiredBits, uint32_t sampleRate = 0, int fd = -1, uint16_t vendorId = 0) {
    auto isPcmAlt = [&](const AltSettingInfo& a) -> bool {
        if (a.outEp == 0 || a.formatType != 1) return false;
        if (uacVersion == 2) {
            return (a.bmFormats & 0x01u) != 0 && (a.bmFormats & 0x80000000u) == 0;
        }
        return a.bmFormats == 0 || a.bmFormats == 1;
    };
    const AltSettingInfo* best = nullptr;
    int bestScore = -100000;
    for (const auto& a : alts) {
        if (!isPcmAlt(a)) continue;
        if (a.subslotSize < 2 || a.subslotSize > 4) continue;
        if (uacVersion != 2 && sampleRate > 0 && !a.uac1Rates.empty()) {
            bool supportsRate = false;
            for (uint32_t r : a.uac1Rates) {
                if (r == sampleRate) { supportsRate = true; break; }
            }
            if (!supportsRate) continue;
        }
        int score = 0;
        if (sampleRate > 0 && a.outMaxPacket > 0) {
            bool hs = DetectUsbHighSpeed(fd, uacVersion, a, sampleRate);
            uint8_t safeIv = static_cast<uint8_t>(std::max<int>(1, std::min<int>(4, a.outInterval)));
            uint32_t pktsPerSec = hs ? (8000u >> (safeIv - 1)) : 1000u;
            uint32_t ch = a.channels > 0 ? a.channels : channels;
            uint32_t neededFrames = (sampleRate + pktsPerSec - 1) / pktsPerSec + 1;
            uint32_t neededBytes = neededFrames * ch * a.subslotSize;
            if (a.outMaxPacket < neededBytes) {
                score -= 50000;
            }
        }
        if (a.channels == channels) score += 1000;
        else if (a.channels >= channels) score += 500;
        uint8_t effBits = a.bitResolution > 0 ? a.bitResolution : static_cast<uint8_t>(a.subslotSize * 8);
        if (effBits == desiredBits) score += 300;
        else if (effBits > desiredBits) score += 200 - static_cast<int>(effBits - desiredBits);
        else score -= static_cast<int>(desiredBits - effBits) * 5;
        if (a.subslotSize * 8 == desiredBits) score += 20;
        score -= static_cast<int>(a.altSetting) * 2;
        if (score > bestScore) {
            bestScore = score;
            best = &a;
        }
    }
    return best;
}

bool ApplyHwVolumeLocked(int percent, bool hasMutedArg, bool muted, int& rcMasterOut, int& errnoMasterOut, int& rcMuteOut, int& errnoMuteOut, int16_t& dbOut) {
    rcMasterOut = -1; errnoMasterOut = 0; rcMuteOut = 0; errnoMuteOut = 0; dbOut = 0;
    if (!g_st.open || g_st.fd < 0 || g_st.featureUnitId == 0 || g_st.acInterface < 0) {
        return false;
    }
    percent = std::max(0, std::min(100, percent));
    uint16_t wIndex = static_cast<uint16_t>((g_st.featureUnitId << 8) | (g_st.acInterface & 0xFF));
    const bool wantMuteCmd = (hasMutedArg || percent == 0 || (percent > 0 && !muted && g_st.cachedVolMuted));
    const bool shouldMute = muted || (percent == 0);
    auto sendMute = [&](bool m) -> bool {
        uint8_t muteByte = m ? 1 : 0;
        rcMuteOut = UsbControl(g_st.fd, 0x21, 0x01, 0x0100, wIndex, &muteByte, 1, 80);
        if (rcMuteOut >= 0) {
            errnoMuteOut = 0;
            return true;
        }
        errnoMuteOut = errno;
        if (errnoMuteOut == EBUSY || errnoMuteOut == EACCES || errnoMuteOut == EPERM) {
            if (!g_st.acClaimed.load()) g_st.acKernelBusy.store(true);
            return false;
        }
        if (errnoMuteOut == ENODEV || errnoMuteOut == ESHUTDOWN || errnoMuteOut == EBADF || errnoMuteOut == ENXIO) {
            g_st.hidDisconnected.store(true);
            SetHidMode("disconnected");
            return false;
        }
        if (errnoMuteOut == ETIMEDOUT) {
            return false;
        }
        if (errnoMuteOut == EPIPE) {
            if (g_st.vendorId == 0x2fc6) usleep(2000);
            int r1 = UsbControl(g_st.fd, 0x21, 0x01, 0x0101, wIndex, &muteByte, 1, 80);
            int e1 = (r1 < 0) ? errno : 0;
            int r2 = -1;
            if (!(r1 < 0 && (e1 == EBUSY || e1 == ETIMEDOUT || e1 == ENODEV || e1 == ESHUTDOWN || e1 == EBADF))) {
                if (g_st.vendorId == 0x2fc6) usleep(2000);
                r2 = UsbControl(g_st.fd, 0x21, 0x01, 0x0102, wIndex, &muteByte, 1, 80);
            }
            if (r1 >= 0 || r2 >= 0) {
                rcMuteOut = std::max(r1, r2);
                errnoMuteOut = 0;
                return true;
            }
            return false;
        }
        return false;
    };
    if (wantMuteCmd && shouldMute) {
        if (!sendMute(true)) return false;
    }
    int16_t dbVal = (g_st.vendorId == 0x2fc6 || g_st.volMinDb < 0) ? g_st.volMinDb : static_cast<int16_t>(0x8000);
    if (percent > 0 && g_st.volMaxDb > g_st.volMinDb) {
        int32_t span = static_cast<int32_t>(g_st.volMaxDb) - static_cast<int32_t>(g_st.volMinDb);
        int32_t raw = static_cast<int32_t>(g_st.volMinDb) + (span * static_cast<int32_t>(percent)) / 100;
        if (g_st.volResDb > 0) {
            int32_t steps = (raw - static_cast<int32_t>(g_st.volMinDb) + g_st.volResDb / 2) / g_st.volResDb;
            raw = static_cast<int32_t>(g_st.volMinDb) + steps * g_st.volResDb;
        }
        raw = std::max<int32_t>(g_st.volMinDb, std::min<int32_t>(g_st.volMaxDb, raw));
        dbVal = static_cast<int16_t>(raw);
    }
    uint8_t buf[2] = { static_cast<uint8_t>(dbVal & 0xFF), static_cast<uint8_t>((dbVal >> 8) & 0xFF) };
    rcMasterOut = UsbControl(g_st.fd, 0x21, 0x01, 0x0200, wIndex, buf, 2, 80);
    if (rcMasterOut < 0) {
        errnoMasterOut = errno;
        if (errnoMasterOut == EBUSY || errnoMasterOut == EACCES || errnoMasterOut == EPERM) {
            if (!g_st.acClaimed.load()) g_st.acKernelBusy.store(true);
            return false;
        }
        if (errnoMasterOut == ENODEV || errnoMasterOut == ESHUTDOWN || errnoMasterOut == EBADF || errnoMasterOut == ENXIO) {
            g_st.hidDisconnected.store(true);
            SetHidMode("disconnected");
            return false;
        }
        if (errnoMasterOut == ETIMEDOUT) {
            return false;
        }
    }
    int rcLeft = -1;
    int rcRight = -1;
    if (rcMasterOut >= 0 || errnoMasterOut == EPIPE) {
        if (g_st.vendorId == 0x2fc6) usleep(2000);
        rcLeft = UsbControl(g_st.fd, 0x21, 0x01, 0x0201, wIndex, buf, 2, 80);
        int leftErr = (rcLeft < 0) ? errno : 0;
        if (!(rcLeft < 0 && (leftErr == EBUSY || leftErr == ETIMEDOUT || leftErr == ENODEV || leftErr == ESHUTDOWN || leftErr == EBADF))) {
            if (g_st.vendorId == 0x2fc6) usleep(2000);
            rcRight = UsbControl(g_st.fd, 0x21, 0x01, 0x0202, wIndex, buf, 2, 80);
        }
    }
    if (wantMuteCmd && !shouldMute) {
        if (g_st.vendorId == 0x2fc6) usleep(2000);
        if (!sendMute(false)) return false;
    }
    dbOut = dbVal;
    if (rcMasterOut >= 0 || rcLeft >= 0 || rcRight >= 0) {
        g_st.volCurDb.store(dbVal);
        g_st.volCurRc.store(2);
        return true;
    }
    return hasMutedArg && rcMuteOut >= 0;
}

// ---- HarmonyOS OH_AudioVolumeManager system media volume monitor (zero link-time dep) ----
constexpr int32_t kOhosUsageMusic = 1; // AUDIOSTREAM_USAGE_MUSIC

struct SysVolMonitor {
    using FnGetAudioVolMgr = int32_t (*)(void**);
    using FnGetVolByUsage = int32_t (*)(void*, int32_t, int32_t*);
    using FnIsMuteByUsage = int32_t (*)(void*, int32_t, bool*);
    using FnOnStreamVolCb = void (*)(void*, int32_t, int32_t, bool);
    using FnRegStreamVolCb = int32_t (*)(void*, int32_t, FnOnStreamVolCb, void*);
    using FnUnregStreamVolCb = int32_t (*)(void*, FnOnStreamVolCb);

    std::mutex mu;
    std::condition_variable cv;
    void* lib = nullptr;
    void* mgr = nullptr;
    FnGetAudioVolMgr getMgr = nullptr;
    FnGetVolByUsage getMin = nullptr;
    FnGetVolByUsage getMax = nullptr;
    FnGetVolByUsage getVol = nullptr;
    FnIsMuteByUsage isMute = nullptr;
    FnRegStreamVolCb regCb = nullptr;
    FnUnregStreamVolCb unregCb = nullptr;

    std::atomic<bool> initTried{false};
    std::atomic<bool> loaded{false};
    std::atomic<bool> registered{false};
    std::atomic<bool> started{false};
    std::atomic<bool> stop{false};
    std::atomic<int32_t> initRc{-999};
    std::atomic<int32_t> regRc{-999};
    std::atomic<int> lastLevel{-1};
    std::atomic<int> lastMin{0};
    std::atomic<int> lastMax{15};
    std::atomic<bool> lastMuted{false};
    std::atomic<int> lastPercent{-1};
    std::atomic<uint64_t> cbCount{0};
    std::atomic<uint64_t> applyCount{0};
    int cachedMin = 0;
    int cachedMax = 15;
    bool hasRange = false;

    uint64_t pendingSeq = 0;
    int pendingLevel = -1;
    bool hasPending = false;
    std::thread worker;
};

SysVolMonitor g_sysVol;

void OnSysStreamVolumeChange(void*, int32_t usage, int32_t volumeLevel, bool) {
    if (usage != kOhosUsageMusic && usage != 0) return;
    g_sysVol.cbCount.fetch_add(1);
    {
        std::lock_guard<std::mutex> lk(g_sysVol.mu);
        g_sysVol.pendingLevel = volumeLevel;
        g_sysVol.hasPending = true;
        g_sysVol.pendingSeq++;
    }
    g_sysVol.cv.notify_one();
}

void EmitUsbDisconnected(int err, const std::string& devName) {
    std::ostringstream o;
    o << "{\"action\":\"usb-disconnected\""
      << ",\"errno\":" << err
      << ",\"source\":\"usb-enodev\""
      << ",\"deviceName\":\"" << EscapeJson(devName) << "\"}";
    std::string* payload = new std::string(o.str());
    std::lock_guard<std::mutex> lk(g_st.hidTsfnMu);
    if (g_st.hidTsfn) {
        if (napi_call_threadsafe_function(g_st.hidTsfn, payload, napi_tsfn_nonblocking) != napi_ok) {
            delete payload;
        }
    } else {
        delete payload;
    }
}

bool ReadSystemMediaVolume(int& levelOut, int& minOut, int& maxOut, bool& mutedOut, int& pctOut, bool& rawIsMuteOut, bool refreshRange) {
    if (!g_sysVol.mgr || !g_sysVol.getVol) return false;
    int32_t vol = -1;
    if (g_sysVol.getVol(g_sysVol.mgr, kOhosUsageMusic, &vol) != 0) return false;
    int32_t minV = g_sysVol.cachedMin;
    int32_t maxV = g_sysVol.cachedMax;
    if (!g_sysVol.hasRange || refreshRange) {
        int32_t tmpMin = minV;
        int32_t tmpMax = maxV;
        if (g_sysVol.getMin) {
            int32_t t = 0;
            if (g_sysVol.getMin(g_sysVol.mgr, kOhosUsageMusic, &t) == 0) tmpMin = t;
        }
        if (g_sysVol.getMax) {
            int32_t t = 15;
            if (g_sysVol.getMax(g_sysVol.mgr, kOhosUsageMusic, &t) == 0 && t > tmpMin) tmpMax = t;
        }
        if (tmpMax <= tmpMin) { tmpMin = 0; tmpMax = 15; }
        minV = tmpMin;
        maxV = tmpMax;
        g_sysVol.cachedMin = minV;
        g_sysVol.cachedMax = maxV;
        g_sysVol.hasRange = true;
    }
    bool isMutedNow = false;
    if (g_sysVol.isMute) {
        bool m = false;
        if (g_sysVol.isMute(g_sysVol.mgr, kOhosUsageMusic, &m) == 0) isMutedNow = m;
    }
    int pct = static_cast<int>(std::lround(static_cast<double>(vol - minV) * 100.0 / static_cast<double>(maxV - minV)));
    pct = std::max(0, std::min(100, pct));
    bool muted = isMutedNow || (pct == 0);
    g_sysVol.lastLevel.store(vol);
    g_sysVol.lastMin.store(minV);
    g_sysVol.lastMax.store(maxV);
    g_sysVol.lastMuted.store(muted);
    g_sysVol.lastPercent.store(pct);
    levelOut = vol;
    minOut = minV;
    maxOut = maxV;
    mutedOut = muted;
    rawIsMuteOut = isMutedNow;
    pctOut = pct;
    return true;
}

void EmitSysVolumeEvent(int pct, bool muted, int level, int minV, int maxV, int16_t dbVal, bool ok, const std::string& devName) {
    std::ostringstream o;
    o << "{\"action\":\"sys-volume\""
      << ",\"percent\":" << pct
      << ",\"muted\":" << (muted ? "true" : "false")
      << ",\"level\":" << level
      << ",\"min\":" << minV
      << ",\"max\":" << maxV
      << ",\"dbVal\":" << static_cast<int>(dbVal)
      << ",\"ok\":" << (ok ? "true" : "false")
      << ",\"source\":\"ohos-sys-vol\""
      << ",\"deviceName\":\"" << EscapeJson(devName) << "\"}";
    std::string* payload = new std::string(o.str());
    std::lock_guard<std::mutex> lk(g_st.hidTsfnMu);
    if (g_st.hidTsfn) {
        if (napi_call_threadsafe_function(g_st.hidTsfn, payload, napi_tsfn_nonblocking) != napi_ok) {
            delete payload;
        }
    } else {
        delete payload;
    }
}

struct HwVolSnapshot {
    bool valid = false;
    int fd = -1;
    uint8_t featureUnitId = 0;
    int acInterface = -1;
    uint16_t vendorId = 0;
    int16_t volMinDb = static_cast<int16_t>(-60 * 256);
    int16_t volMaxDb = 0;
    int16_t volResDb = 256;
    bool cachedVolMuted = false;
    std::string devName;
};

bool ApplyHwVolumeUnlocked(const HwVolSnapshot& snap, int percent, bool hasMutedArg, bool muted, int& rcMasterOut, int& errnoMasterOut, int& rcMuteOut, int& errnoMuteOut, int16_t& dbOut) {
    rcMasterOut = -1; errnoMasterOut = 0; rcMuteOut = 0; errnoMuteOut = 0; dbOut = 0;
    if (!snap.valid || snap.fd < 0 || snap.featureUnitId == 0 || snap.acInterface < 0) return false;
    percent = std::max(0, std::min(100, percent));
    uint16_t wIndex = static_cast<uint16_t>((snap.featureUnitId << 8) | (snap.acInterface & 0xFF));
    const bool wantMuteCmd = (hasMutedArg || percent == 0 || (percent > 0 && !muted && snap.cachedVolMuted));
    const bool shouldMute = muted || (percent == 0);
    auto sendMute = [&](bool m) -> bool {
        uint8_t muteByte = m ? 1 : 0;
        rcMuteOut = UsbControl(snap.fd, 0x21, 0x01, 0x0100, wIndex, &muteByte, 1, 80);
        if (rcMuteOut >= 0) {
            errnoMuteOut = 0;
            return true;
        }
        errnoMuteOut = errno;
        if (errnoMuteOut == EPIPE) {
            if (snap.vendorId == 0x2fc6) usleep(2000);
            int r1 = UsbControl(snap.fd, 0x21, 0x01, 0x0101, wIndex, &muteByte, 1, 80);
            int e1 = (r1 < 0) ? errno : 0;
            int r2 = -1;
            if (!(r1 < 0 && (e1 == EBUSY || e1 == ETIMEDOUT || e1 == ENODEV || e1 == ESHUTDOWN || e1 == EBADF))) {
                if (snap.vendorId == 0x2fc6) usleep(2000);
                r2 = UsbControl(snap.fd, 0x21, 0x01, 0x0102, wIndex, &muteByte, 1, 80);
            }
            if (r1 >= 0 || r2 >= 0) {
                rcMuteOut = std::max(r1, r2);
                errnoMuteOut = 0;
                return true;
            }
        }
        return false;
    };
    if (wantMuteCmd && shouldMute) sendMute(true);
    int16_t dbVal = (snap.vendorId == 0x2fc6 || snap.volMinDb < 0) ? snap.volMinDb : static_cast<int16_t>(0x8000);
    if (percent > 0 && snap.volMaxDb > snap.volMinDb) {
        int32_t span = static_cast<int32_t>(snap.volMaxDb) - static_cast<int32_t>(snap.volMinDb);
        int32_t raw = static_cast<int32_t>(snap.volMinDb) + (span * percent) / 100;
        if (snap.volResDb > 0) {
            int32_t steps = (raw - static_cast<int32_t>(snap.volMinDb) + snap.volResDb / 2) / snap.volResDb;
            raw = static_cast<int32_t>(snap.volMinDb) + steps * snap.volResDb;
        }
        raw = std::max<int32_t>(snap.volMinDb, std::min<int32_t>(snap.volMaxDb, raw));
        dbVal = static_cast<int16_t>(raw);
    }
    dbOut = dbVal;
    uint8_t vbuf[2] = { static_cast<uint8_t>(dbVal & 0xFF), static_cast<uint8_t>((dbVal >> 8) & 0xFF) };
    rcMasterOut = UsbControl(snap.fd, 0x21, 0x01, 0x0200, wIndex, vbuf, 2, 80);
    if (rcMasterOut < 0) errnoMasterOut = errno;
    int rcL = -1, rcR = -1;
    if (rcMasterOut >= 0 || errnoMasterOut == EPIPE) {
        if (snap.vendorId == 0x2fc6) usleep(2000);
        rcL = UsbControl(snap.fd, 0x21, 0x01, 0x0201, wIndex, vbuf, 2, 80);
        int errL = (rcL < 0) ? errno : 0;
        if (!(rcL < 0 && (errL == EBUSY || errL == ETIMEDOUT || errL == ENODEV || errL == ESHUTDOWN || errL == EBADF))) {
            if (snap.vendorId == 0x2fc6) usleep(2000);
            rcR = UsbControl(snap.fd, 0x21, 0x01, 0x0202, wIndex, vbuf, 2, 80);
        }
    }
    if (wantMuteCmd && !shouldMute) {
        if (snap.vendorId == 0x2fc6) usleep(2000);
        sendMute(false);
    }
    return (rcMasterOut >= 0 || rcL >= 0 || rcR >= 0);
}

void SysVolWorkerLoop() {
    int prevLevel = -1;
    bool prevMuted = false;
    bool hasBaseline = false;
    bool wasAcClaimed = false;
    uint64_t handledSeq = 0;

    while (!g_sysVol.stop.load()) {
        bool cbTriggered = false;
        int cbLevel = -1;
        {
            std::unique_lock<std::mutex> lk(g_sysVol.mu);
            int ms = g_st.acClaimed.load()
                ? (g_sysVol.registered.load() ? 3000 : 400)
                : 1500;
            g_sysVol.cv.wait_for(lk, std::chrono::milliseconds(ms), [&] {
                return g_sysVol.stop.load() || g_sysVol.pendingSeq != handledSeq;
            });
            if (g_sysVol.stop.load()) break;
            if (g_sysVol.pendingSeq != handledSeq) {
                cbTriggered = true;
                handledSeq = g_sysVol.pendingSeq;
                cbLevel = g_sysVol.hasPending ? g_sysVol.pendingLevel : -1;
                g_sysVol.hasPending = false;
            }
        }
        bool activeAc = g_st.acClaimed.load() && !g_st.hidDisconnected.load();
        if (!activeAc) {
            wasAcClaimed = false;
            hasBaseline = false;
            continue;
        }
        int curLevel = -1, curMin = 0, curMax = 15, curPct = 0;
        bool curMuted = false;
        bool rawIsMute = false;
        if (!ReadSystemMediaVolume(curLevel, curMin, curMax, curMuted, curPct, rawIsMute, cbTriggered)) {
            continue;
        }
        if (cbTriggered && cbLevel >= curMin && cbLevel <= curMax && cbLevel != curLevel) {
            curLevel = cbLevel;
            curPct = std::max(0, std::min(100, static_cast<int>(std::lround(static_cast<double>(curLevel - curMin) * 100.0 / static_cast<double>(curMax - curMin)))));
            curMuted = rawIsMute || (curPct == 0);
            g_sysVol.lastLevel.store(curLevel);
            g_sysVol.lastPercent.store(curPct);
            g_sysVol.lastMuted.store(curMuted);
        }
        auto isFatalUsbErr = [](int e) {
            return e == ENODEV || e == EBADF || e == ESHUTDOWN || e == ENXIO;
        };
        const bool initialSync = !wasAcClaimed;
        bool wantMuteArg = initialSync || (curMuted != prevMuted);
        if (initialSync) {
            wasAcClaimed = true;
            prevLevel = curLevel;
            prevMuted = curMuted;
            hasBaseline = true;
        } else {
            if (!cbTriggered && hasBaseline && curLevel == prevLevel && curMuted == prevMuted) {
                continue;
            }
            prevLevel = curLevel;
            prevMuted = curMuted;
            hasBaseline = true;
        }

        HwVolSnapshot snap;
        {
            std::lock_guard<std::mutex> lk(g_st.mu);
            if (g_st.open && g_st.fd >= 0 && g_st.acClaimed.load() && g_st.featureUnitId != 0
                && (!initialSync || !g_st.hasCachedVol)) {
                snap.valid = true;
                snap.fd = g_st.fd;
                snap.featureUnitId = g_st.featureUnitId;
                snap.acInterface = g_st.acInterface;
                snap.vendorId = g_st.vendorId;
                snap.volMinDb = g_st.volMinDb;
                snap.volMaxDb = g_st.volMaxDb;
                snap.volResDb = g_st.volResDb;
                snap.cachedVolMuted = g_st.cachedVolMuted;
                snap.devName = g_st.deviceName;
            }
        }
        if (!snap.valid) continue;

        int rcM = -1, errM = 0, rcMu = 0, errMu = 0;
        int16_t dbVal = 0;
        bool applyOk = ApplyHwVolumeUnlocked(snap, curPct, wantMuteArg, curMuted, rcM, errM, rcMu, errMu, dbVal);
        int fatalErr = 0;
        bool firstDisc = false;
        bool shouldEmit = false;
        {
            std::lock_guard<std::mutex> lk(g_st.mu);
            if (g_st.open && g_st.fd == snap.fd) {
                g_st.lastSetVolRc.store(rcM);
                g_st.lastSetVolErrno.store(errM ? errM : errMu);
                if (isFatalUsbErr(errM) || isFatalUsbErr(errMu)) {
                    fatalErr = isFatalUsbErr(errM) ? errM : errMu;
                    firstDisc = !g_st.hidDisconnected.exchange(true);
                    SetHidMode("disconnected");
                } else {
                    if (applyOk) {
                        g_st.volCurDb.store(dbVal);
                        g_st.volCurRc.store(2);
                    }
                    g_st.cachedVolPercent = curPct;
                    g_st.cachedVolMuted = curMuted;
                    g_st.hasCachedVol = true;
                    g_sysVol.applyCount.fetch_add(1);
                    shouldEmit = true;
                }
            }
        }
        if (fatalErr && firstDisc) {
            EmitUsbDisconnected(fatalErr, snap.devName);
        } else if (shouldEmit) {
            EmitSysVolumeEvent(curPct, curMuted, curLevel, curMin, curMax, dbVal, applyOk, snap.devName);
        }
    }
}

void ShutdownSysVolMonitor(void*) {
    if (g_sysVol.registered.exchange(false) && g_sysVol.unregCb && g_sysVol.mgr) {
        g_sysVol.unregCb(g_sysVol.mgr, OnSysStreamVolumeChange);
    }
    g_sysVol.stop.store(true);
    g_sysVol.cv.notify_all();
    if (g_sysVol.worker.joinable()) {
        g_sysVol.worker.join();
    }
}

void EnsureSysVolMonitorStarted() {
    if (g_sysVol.initTried.exchange(true)) return;
    g_sysVol.lib = dlopen("libohaudio.so", RTLD_NOW | RTLD_LOCAL);
    if (!g_sysVol.lib) {
        g_sysVol.lib = dlopen("/system/lib64/ndk/libohaudio.so", RTLD_NOW | RTLD_LOCAL);
    }
    if (!g_sysVol.lib) {
        g_sysVol.initRc.store(-100);
        return;
    }
    g_sysVol.getMgr = reinterpret_cast<SysVolMonitor::FnGetAudioVolMgr>(dlsym(g_sysVol.lib, "OH_AudioManager_GetAudioVolumeManager"));
    g_sysVol.getMin = reinterpret_cast<SysVolMonitor::FnGetVolByUsage>(dlsym(g_sysVol.lib, "OH_AudioVolumeManager_GetMinVolumeByUsage"));
    g_sysVol.getMax = reinterpret_cast<SysVolMonitor::FnGetVolByUsage>(dlsym(g_sysVol.lib, "OH_AudioVolumeManager_GetMaxVolumeByUsage"));
    g_sysVol.getVol = reinterpret_cast<SysVolMonitor::FnGetVolByUsage>(dlsym(g_sysVol.lib, "OH_AudioVolumeManager_GetVolumeByUsage"));
    g_sysVol.isMute = reinterpret_cast<SysVolMonitor::FnIsMuteByUsage>(dlsym(g_sysVol.lib, "OH_AudioVolumeManager_IsMuteByUsage"));
    g_sysVol.regCb = reinterpret_cast<SysVolMonitor::FnRegStreamVolCb>(dlsym(g_sysVol.lib, "OH_AudioVolumeManager_RegisterStreamVolumeChangeCallback"));
    g_sysVol.unregCb = reinterpret_cast<SysVolMonitor::FnUnregStreamVolCb>(dlsym(g_sysVol.lib, "OH_AudioVolumeManager_UnregisterStreamVolumeChangeCallback"));
    if (!g_sysVol.getMgr || !g_sysVol.getVol) {
        g_sysVol.initRc.store(-101);
        return;
    }
    void* mgr = nullptr;
    int32_t rc = g_sysVol.getMgr(&mgr);
    g_sysVol.initRc.store(rc);
    if (rc != 0 || !mgr) return;
    g_sysVol.mgr = mgr;
    g_sysVol.loaded.store(true);
    int lvl = -1, mn = 0, mx = 15, pct = 0;
    bool muted = false;
    bool rawIsMute = false;
    ReadSystemMediaVolume(lvl, mn, mx, muted, pct, rawIsMute, true);
    if (g_sysVol.regCb) {
        int32_t rrc = g_sysVol.regCb(mgr, kOhosUsageMusic, OnSysStreamVolumeChange, nullptr);
        g_sysVol.regRc.store(rrc);
        g_sysVol.registered.store(rrc == 0);
    }
    if (!g_sysVol.started.exchange(true)) {
        g_sysVol.worker = std::thread(SysVolWorkerLoop);
    }
}

void NotifySysVolAcChanged() {
    {
        std::lock_guard<std::mutex> lk(g_sysVol.mu);
        g_sysVol.pendingSeq++;
    }
    g_sysVol.cv.notify_one();
}

void StopDirectExternal() {
    g_direct.stop.store(true);
    g_direct.ring.Abort();
    std::thread toJoin;
    {
        std::lock_guard<std::mutex> lk(g_direct.mu);
        if (g_direct.mainThread.joinable()) {
            toJoin = std::move(g_direct.mainThread);
        }
    }
    if (toJoin.joinable()) toJoin.join();
    {
        std::lock_guard<std::mutex> lk(g_direct.mu);
        if (g_direct.state == "starting" || g_direct.state == "playing") {
            g_direct.state = "stopped";
        }
    }
}

void RestartStandaloneHidThreadIfNeeded() {
    std::lock_guard<std::mutex> lk(g_st.mu);
    if (!g_st.open || g_st.fd < 0 || g_st.hidInterface < 0 || g_st.hidEp == 0) return;
    if (g_st.hidThread.joinable()) return;
    if (g_st.hidDisconnected.load()) return;
    // Ensure HID interface is still claimed
    if (!g_st.hidClaimed.load()) {
        if (DisconnectAndClaim(g_st.fd, static_cast<unsigned int>(g_st.hidInterface)) == 0) {
            g_st.hidClaimed.store(true);
        } else {
            return;
        }
    }
    g_st.hidStop.store(false);
    g_st.hidThread = std::thread(HidThreadLoop, g_st.fd, g_st.hidInterface, g_st.hidEp, g_st.hidMaxPacket, g_st.deviceName, g_st.hidMappings);
}

// Single background engine: FFmpeg 7.1 decode thread + single-thread poll/reap USB ISO OUT + ISO FB + HID IN
void DirectPlaybackWorker(int myGen, std::string url, std::string headersJson, double startSec, std::thread prevMain, std::thread prevHid) {
    // Join previous direct worker & standalone HID thread OFF the JS main thread.
    if (prevMain.joinable()) prevMain.join();
    if (prevHid.joinable()) prevHid.join();

    auto aborted = [&] {
        return g_direct.stop.load() || g_direct.generation.load() != myGen;
    };
    auto setDiagForMe = [&](const std::string& st, const std::string& err = "") {
        std::lock_guard<std::mutex> lk(g_direct.mu);
        if (g_direct.generation.load() != myGen) return;
        g_direct.state = st;
        if (!err.empty() || st == "playing" || st == "idle") {
            g_direct.lastError = err;
        }
    };
    auto maybeRestartHid = [&] {
        if (g_direct.activeStartGen.load() <= myGen) {
            RestartStandaloneHidThreadIfNeeded();
        }
    };

    if (aborted()) {
        setDiagForMe("stopped", "");
        maybeRestartHid();
        return;
    }

    setDiagForMe("starting", "");

    if (!EnsureFfLoaded()) {
        setDiagForMe("failed", g_ff.error);
        maybeRestartHid();
        return;
    }

    // 1) Open input via FFmpeg 7.1 (bundled libmpv.so) with verified AVIOInterruptCB
    struct FfInterruptCtx {
        int64_t gen;
    };
    FfInterruptCtx interruptCtx{ static_cast<int64_t>(myGen) };
    auto interruptCb = [](void* opaque) -> int {
        auto* ctx = static_cast<FfInterruptCtx*>(opaque);
        if (!ctx) return 0;
        return (g_direct.stop.load() || static_cast<int64_t>(g_direct.generation.load()) != ctx->gen) ? 1 : 0;
    };
    ff_off::FfInterruptCallbackFn cbPtr = interruptCb;

    void* fmt = nullptr;
    if (g_ff.avformat_alloc_context) {
        fmt = g_ff.avformat_alloc_context();
        if (fmt) {
            WriteField<ff_off::FfInterruptCallbackFn>(fmt, ff_off::kFmtInterruptCb, cbPtr);
            WriteField<void*>(fmt, ff_off::kFmtInterruptOpaque, &interruptCtx);
        }
    }
    void* opts = nullptr;
    std::string hdrText = ParseHeadersJsonToHttp(headersJson);
    if (!hdrText.empty()) {
        g_ff.av_dict_set(&opts, "headers", hdrText.c_str(), 0);
    }
    g_ff.av_dict_set(&opts, "reconnect", "1", 0);
    g_ff.av_dict_set(&opts, "reconnect_streamed", "1", 0);
    g_ff.av_dict_set(&opts, "reconnect_at_eof", "1", 0);
    g_ff.av_dict_set(&opts, "reconnect_on_network_error", "1", 0);
    g_ff.av_dict_set(&opts, "reconnect_delay_max", "2", 0);
    g_ff.av_dict_set(&opts, "rw_timeout", "10000000", 0);

    int rc = g_ff.avformat_open_input(&fmt, url.c_str(), nullptr, &opts);
    g_ff.av_dict_free(&opts);
    if (rc < 0 || !fmt) {
        setDiagForMe("failed", "avformat_open_input: " + FfErrStr(rc));
        maybeRestartHid();
        return;
    }

    void* decCtx = nullptr;
    void* pkt = nullptr;
    void* frame = nullptr;
    auto cleanupFf = [&] {
        if (pkt) g_ff.av_packet_free(&pkt);
        if (frame) g_ff.av_frame_free(&frame);
        if (decCtx) g_ff.avcodec_free_context(&decCtx);
        if (fmt) g_ff.avformat_close_input(&fmt);
    };

    if (aborted()) { cleanupFf(); maybeRestartHid(); return; }

    rc = g_ff.avformat_find_stream_info(fmt, nullptr);
    if (rc < 0) {
        setDiagForMe("failed", "avformat_find_stream_info: " + FfErrStr(rc));
        cleanupFf();
        maybeRestartHid();
        return;
    }

    const void* decoder = nullptr;
    int audioIdx = g_ff.av_find_best_stream(fmt, ff_off::kMediaTypeAudio, -1, -1, &decoder, 0);
    if (audioIdx < 0) {
        setDiagForMe("failed", "no audio stream: " + FfErrStr(audioIdx));
        cleanupFf();
        maybeRestartHid();
        return;
    }

    void** streams = ReadField<void**>(fmt, ff_off::kFmtStreams);
    void* stream = streams ? streams[audioIdx] : nullptr;
    void* par = stream ? ReadField<void*>(stream, ff_off::kStreamCodecpar) : nullptr;
    if (!par) {
        setDiagForMe("failed", "missing codecpar");
        cleanupFf();
        maybeRestartHid();
        return;
    }

    int codecId = ReadField<int32_t>(par, ff_off::kParCodecId);
    if (!decoder) decoder = g_ff.avcodec_find_decoder(codecId);
    if (!decoder) {
        setDiagForMe("failed", "decoder not found for codecId=" + std::to_string(codecId));
        cleanupFf();
        maybeRestartHid();
        return;
    }

    decCtx = g_ff.avcodec_alloc_context3(decoder);
    if (!decCtx || g_ff.avcodec_parameters_to_context(decCtx, par) < 0 || g_ff.avcodec_open2(decCtx, decoder, nullptr) < 0) {
        setDiagForMe("failed", "avcodec_open2 failed");
        cleanupFf();
        maybeRestartHid();
        return;
    }

    int inSr = ReadField<int32_t>(par, ff_off::kParSampleRate);
    if (inSr <= 0) inSr = ReadField<int32_t>(decCtx, ff_off::kCtxSampleRate);
    int inCh = ReadField<int32_t>(par, ff_off::kParNbChannels);
    if (inCh <= 0) inCh = ReadField<int32_t>(decCtx, ff_off::kCtxNbChannels);
    int inFmt = ReadField<int32_t>(decCtx, ff_off::kCtxSampleFmt);
    if (inFmt < 0 || inFmt > 9) inFmt = ReadField<int32_t>(par, ff_off::kParFormat);
    int bitsRaw = ReadField<int32_t>(par, ff_off::kParBitsRaw);
    if (bitsRaw <= 0) bitsRaw = ReadField<int32_t>(decCtx, ff_off::kCtxBitsRaw);
    if (bitsRaw <= 0) bitsRaw = ReadField<int32_t>(par, ff_off::kParBitsCoded);
    if (bitsRaw <= 0) {
        bitsRaw = (inFmt == 1 || inFmt == 6) ? 16 : ((inFmt == 0 || inFmt == 5) ? 8 : 32);
    }
    int64_t durUs = ReadField<int64_t>(fmt, ff_off::kFmtDuration);
    double durSec = (durUs > 0) ? (static_cast<double>(durUs) / 1000000.0) : 0.0;
    const char* cName = g_ff.avcodec_get_name ? g_ff.avcodec_get_name(codecId) : "pcm";
    if (inSr < 8000 || inSr > 768000 || inCh <= 0 || inCh > 8) {
        setDiagForMe("failed", "invalid stream params sr=" + std::to_string(inSr) + " ch=" + std::to_string(inCh));
        cleanupFf();
        maybeRestartHid();
        return;
    }

    if (aborted()) { cleanupFf(); maybeRestartHid(); return; }

    if (startSec > 0.2) {
        int64_t targetUs = static_cast<int64_t>(startSec * 1000000.0);
        g_ff.avformat_seek_file(fmt, -1, INT64_MIN, targetUs, targetUs, 0);
        g_ff.avcodec_flush_buffers(decCtx);
    }

    // 2) Claim AC/AS interfaces, select strictly PCM altSetting (filtering DSD), lock UAC2 hardware clock!
    // Never hold g_st.mu across blocking UsbControl / ioctl transfers.
    int fd = -1;
    int uacVer = 0;
    int acIface = -1;
    uint8_t clockId = 0;
    uint8_t clockSelId = 0;
    uint8_t clockSelPin = 1;
    uint8_t featureUnitId = 0;
    std::vector<uint8_t> allFuIds;
    std::string acTopoSnap;
    uint8_t hidEp = 0;
    uint16_t hidMaxPkt = 8;
    std::string devName;
    uint16_t snapVendorId = 0;
    std::vector<HidConsumerMapping> hidMappings;
    std::vector<AltSettingInfo> altSettingsSnap;
    bool hidClaimedNow = false;
    bool hasCachedVol = false;
    int cachedVolPct = 100;
    bool cachedVolMuted = false;
    AltSettingInfo chosen{};
    uint32_t lockedSr = 0;
    bool claimedAcHere = false;
    bool claimedAsHere = false;

    auto releaseAudioIfaces = [&](bool forceReleaseAc) {
        if (fd >= 0 && claimedAsHere) {
            struct usbdevfs_setinterface si;
            si.interface = static_cast<unsigned int>(chosen.ifaceId);
            si.altsetting = 0;
            ioctl(fd, USBDEVFS_SETINTERFACE, &si);
            ReleaseIface(fd, chosen.ifaceId, true);
        }
        bool needReleaseAc = false;
        {
            std::lock_guard<std::mutex> lk(g_st.mu);
            g_st.asClaimed.store(false);
            g_st.directAudioBusy.store(false);
            bool keepAc = !forceReleaseAc && g_st.keepAcClaimed.load();
            if (!keepAc && fd >= 0 && claimedAcHere && acIface >= 0 && g_st.acClaimed.load()) {
                needReleaseAc = true;
                g_st.acClaimed.store(false);
                g_st.acKernelBusy.store(false);
            }
            g_st.activeAsInterface = -1;
            g_st.activeAltSetting = 0;
            g_st.activeSampleRate = 0;
        }
        if (needReleaseAc) {
            ReleaseIface(fd, acIface, true);
        }
    };

    // Ensure no lingering standalone HID thread shares the fd before claiming AC/AS.
    {
        std::thread extraHid;
        {
            std::lock_guard<std::mutex> lk(g_st.mu);
            g_st.hidStop.store(true);
            if (g_st.hidThread.joinable()) extraHid = std::move(g_st.hidThread);
        }
        if (extraHid.joinable()) extraHid.join();
    }

    {
        std::lock_guard<std::mutex> lk(g_st.mu);
        if (!g_st.open || g_st.fd < 0) {
            setDiagForMe("failed", "exclusive usb device not open");
            cleanupFf();
            return;
        }
        if (g_st.altSettings.empty() || g_st.acInterface < 0) {
            ReadAndParseConfigDescriptorLocked(g_st.fd);
            QuerySampleRates(g_st.fd, g_st);
            QueryFeatureUnitVolumeRange(g_st.fd, g_st);
        }
        fd = g_st.fd;
        uacVer = g_st.uacVersion;
        acIface = g_st.acInterface;
        clockId = g_st.clockId;
        clockSelId = g_st.clockSelectorId;
        clockSelPin = g_st.clockSelectorPin > 0 ? g_st.clockSelectorPin : 1;
        featureUnitId = g_st.featureUnitId;
        allFuIds = g_st.allFeatureUnitIds;
        acTopoSnap = g_st.acTopoSummary;
        hidEp = g_st.hidEp;
        hidMaxPkt = g_st.hidMaxPacket > 0 ? g_st.hidMaxPacket : 8;
        devName = g_st.deviceName;
        snapVendorId = g_st.vendorId;
        hidMappings = g_st.hidMappings;
        altSettingsSnap = g_st.altSettings;
        hidClaimedNow = g_st.hidClaimed.load();
        hasCachedVol = g_st.hasCachedVol;
        cachedVolPct = g_st.cachedVolPercent;
        cachedVolMuted = g_st.cachedVolMuted;
    }

    uint8_t desiredBits = static_cast<uint8_t>(std::min(32, std::max(16, (bitsRaw <= 16 ? 16 : (bitsRaw <= 24 ? 24 : 32)))));
    if (inFmt == 3 || inFmt == 8 || inFmt == 4 || inFmt == 9) desiredBits = 32;

    const AltSettingInfo* best = SelectBestPcmAlt(altSettingsSnap, uacVer, static_cast<uint8_t>(inCh), desiredBits, static_cast<uint32_t>(inSr), fd, snapVendorId);
    if (!best) {
        setDiagForMe("failed", "no valid PCM AudioStreaming altSetting found (DSD filtered)");
        cleanupFf();
        maybeRestartHid();
        return;
    }
    chosen = *best;
    const bool isComtrue = (snapVendorId == 0x2fc6);

    g_st.directAudioBusy.store(true);
    bool acAlreadyOwned = g_st.acClaimed.load();
    if (!acAlreadyOwned && acIface >= 0) {
        if (DisconnectAndClaim(fd, static_cast<unsigned int>(acIface)) == 0) {
            claimedAcHere = true;
            g_st.acClaimed.store(true);
            g_st.acKernelBusy.store(false);
            g_st.acClaimErrno.store(0);
        } else {
            int e = errno;
            if (e == ENODEV || e == ESHUTDOWN || e == EBADF || e == ENXIO) {
                bool firstDisc = !g_st.hidDisconnected.exchange(true);
                SetHidMode("disconnected");
                if (firstDisc) EmitUsbDisconnected(e, devName);
            }
            g_st.acClaimErrno.store(e);
            g_st.directAudioBusy.store(false);
            setDiagForMe("failed", "claim AC iface failed errno=" + std::to_string(e) + " (" + strerror(e) + ")");
            cleanupFf();
            maybeRestartHid();
            return;
        }
    } else if (acAlreadyOwned) {
        claimedAcHere = true;
    }

    if (DisconnectAndClaim(fd, static_cast<unsigned int>(chosen.ifaceId)) != 0) {
        int e = errno;
        if (e == ENODEV || e == ESHUTDOWN || e == EBADF || e == ENXIO) {
            g_st.hidDisconnected.store(true);
            SetHidMode("disconnected");
        }
        if (claimedAcHere && !g_st.keepAcClaimed.load() && acIface >= 0) {
            ReleaseIface(fd, acIface, true);
            claimedAcHere = false;
            g_st.acClaimed.store(false);
        }
        g_st.directAudioBusy.store(false);
        setDiagForMe("failed", "claim AS iface failed errno=" + std::to_string(e) + " (" + strerror(e) + ")");
        cleanupFf();
        maybeRestartHid();
        return;
    }
    claimedAsHere = true;
    {
        std::lock_guard<std::mutex> lk(g_st.mu);
        g_st.asClaimed.store(true);
        g_st.activeAsInterface = chosen.ifaceId;
    }

    // Standard UAC2 sequence: Alt 0 -> read prevSr -> select clock pin -> lock clock + poll CS_CLOCK_VALID -> Alt N -> verify clock (UAC1: Alt 0 -> Alt N -> lock EP clock)
    uint32_t prevSr = 0;
    int clockValid = -1;
    bool rateChanged = true;
    {
        struct usbdevfs_setinterface si0;
        si0.interface = static_cast<unsigned int>(chosen.ifaceId);
        si0.altsetting = 0;
        ioctl(fd, USBDEVFS_SETINTERFACE, &si0);
        usleep(isComtrue ? 20000 : 10000);
    }

    auto pollClockValid = [&]() {
        if (uacVer != 2 || clockId == 0 || acIface < 0) return;
        uint16_t wIndex = static_cast<uint16_t>((clockId << 8) | (acIface & 0xFF));
        for (int tries = 0; tries < 10; tries++) {
            uint8_t vb = 0;
            int vRc = UsbControl(fd, 0xA1, 0x01, 0x0200, wIndex, &vb, 1, 100);
            if (vRc < 0) {
                if (errno == EPIPE) {
                    clockValid = -1;
                    return;
                }
                usleep(20000);
                continue;
            }
            if (vRc >= 1 && vb != 0) {
                clockValid = 1;
                return;
            }
            clockValid = 0;
            usleep(20000);
        }
    };

    auto lockUac2Clock = [&]() -> bool {
        uint8_t rateBytes[4] = {
            static_cast<uint8_t>(inSr & 0xFF),
            static_cast<uint8_t>((inSr >> 8) & 0xFF),
            static_cast<uint8_t>((inSr >> 16) & 0xFF),
            static_cast<uint8_t>((inSr >> 24) & 0xFF),
        };
        uint16_t wIndex = static_cast<uint16_t>((clockId << 8) | (acIface & 0xFF));
        int sRc = UsbControl(fd, 0x21, 0x01, 0x0100, wIndex, rateBytes, 4, 200);
        usleep(isComtrue ? (rateChanged ? 80000 : 25000) : 10000);
        pollClockValid();
        uint8_t rb[4] = {0};
        int gRc = UsbControl(fd, 0xA1, 0x01, 0x0100, wIndex, rb, 4, 200);
        if (gRc >= 4) {
            lockedSr = static_cast<uint32_t>(rb[0])
                | (static_cast<uint32_t>(rb[1]) << 8)
                | (static_cast<uint32_t>(rb[2]) << 16)
                | (static_cast<uint32_t>(rb[3]) << 24);
        } else if (sRc >= 4) {
            lockedSr = static_cast<uint32_t>(inSr);
        }
        if (sRc >= 4 && lockedSr != static_cast<uint32_t>(inSr)) {
            usleep(25000);
            memset(rb, 0, sizeof(rb));
            gRc = UsbControl(fd, 0xA1, 0x01, 0x0100, wIndex, rb, 4, 200);
            if (gRc >= 4) {
                lockedSr = static_cast<uint32_t>(rb[0])
                    | (static_cast<uint32_t>(rb[1]) << 8)
                    | (static_cast<uint32_t>(rb[2]) << 16)
                    | (static_cast<uint32_t>(rb[3]) << 24);
            } else {
                lockedSr = static_cast<uint32_t>(inSr);
            }
        }
        if (lockedSr != static_cast<uint32_t>(inSr)) {
            setDiagForMe("failed", "UAC2 clock lock mismatch: want=" + std::to_string(inSr) + " got=" + std::to_string(lockedSr) + " setRc=" + std::to_string(sRc) + " getRc=" + std::to_string(gRc));
            return false;
        }
        return true;
    };

    if (uacVer == 2 && clockId != 0 && acIface >= 0) {
        uint16_t clkIdx = static_cast<uint16_t>((clockId << 8) | (acIface & 0xFF));
        uint8_t prevBuf[4] = {0};
        if (UsbControl(fd, 0xA1, 0x01, 0x0100, clkIdx, prevBuf, 4, 150) >= 4) {
            prevSr = static_cast<uint32_t>(prevBuf[0])
                | (static_cast<uint32_t>(prevBuf[1]) << 8)
                | (static_cast<uint32_t>(prevBuf[2]) << 16)
                | (static_cast<uint32_t>(prevBuf[3]) << 24);
            rateChanged = (prevSr != static_cast<uint32_t>(inSr));
        }
        if (clockSelId != 0) {
            uint16_t selIdx = static_cast<uint16_t>((clockSelId << 8) | (acIface & 0xFF));
            uint8_t pin = clockSelPin;
            UsbControl(fd, 0x21, 0x01, 0x0100, selIdx, &pin, 1, 200);
            usleep(isComtrue ? 10000 : 2000);
        }
        if (!lockUac2Clock()) {
            cleanupFf();
            releaseAudioIfaces(true);
            maybeRestartHid();
            return;
        }
    }

    {
        struct usbdevfs_setinterface si;
        si.interface = static_cast<unsigned int>(chosen.ifaceId);
        si.altsetting = static_cast<unsigned int>(chosen.altSetting);
        if (ioctl(fd, USBDEVFS_SETINTERFACE, &si) != 0) {
            int e = errno;
            if (e == ENODEV || e == ESHUTDOWN || e == EBADF || e == ENXIO) {
                bool firstDisc = !g_st.hidDisconnected.exchange(true);
                SetHidMode("disconnected");
                if (firstDisc) EmitUsbDisconnected(e, devName);
            }
            setDiagForMe("failed", "SETINTERFACE alt=" + std::to_string(chosen.altSetting) + " errno=" + std::to_string(e));
            cleanupFf();
            releaseAudioIfaces(true);
            maybeRestartHid();
            return;
        }
        usleep(isComtrue ? 30000 : 10000);
    }
    {
        std::lock_guard<std::mutex> lk(g_st.mu);
        g_st.activeAltSetting = chosen.altSetting;
    }

    if (uacVer == 2 && clockId != 0 && acIface >= 0) {
        uint16_t wIndex = static_cast<uint16_t>((clockId << 8) | (acIface & 0xFF));
        uint8_t rb[4] = {0};
        int gRc = UsbControl(fd, 0xA1, 0x01, 0x0100, wIndex, rb, 4, 200);
        uint32_t verifySr = (gRc >= 4)
            ? (static_cast<uint32_t>(rb[0])
                | (static_cast<uint32_t>(rb[1]) << 8)
                | (static_cast<uint32_t>(rb[2]) << 16)
                | (static_cast<uint32_t>(rb[3]) << 24))
            : lockedSr;
        if (verifySr != static_cast<uint32_t>(inSr)) {
            if (!lockUac2Clock()) {
                cleanupFf();
                releaseAudioIfaces(true);
                maybeRestartHid();
                return;
            }
        } else {
            lockedSr = verifySr;
            pollClockValid();
        }
        if (isComtrue && rateChanged) {
            usleep(60000);
        }
    } else {
        uint8_t rateBytes[3] = {
            static_cast<uint8_t>(inSr & 0xFF),
            static_cast<uint8_t>((inSr >> 8) & 0xFF),
            static_cast<uint8_t>((inSr >> 16) & 0xFF),
        };
        int sRc = UsbControl(fd, 0x22, 0x01, 0x0100, chosen.outEp, rateBytes, 3, 200);
        int sErr = (sRc < 0) ? errno : 0;
        bool fixedRateOk = (sRc < 0 && sErr == EPIPE && chosen.uac1Rates.size() == 1 && chosen.uac1Rates[0] == static_cast<uint32_t>(inSr));
        if (sRc < 0 && !fixedRateOk) {
            setDiagForMe("failed", "UAC1 endpoint clock set failed rc=" + std::to_string(sRc) + " errno=" + std::to_string(sErr));
            cleanupFf();
            releaseAudioIfaces(true);
            maybeRestartHid();
            return;
        }
        lockedSr = static_cast<uint32_t>(inSr);
    }

    // Re-query Feature Unit volume range now that we own AC interface (unlocked UsbControl via snapshot)
    int16_t qMin = static_cast<int16_t>((snapVendorId == 0x2fc6) ? -16256 : (-60 * 256));
    int16_t qMax = 0;
    int16_t qRes = static_cast<int16_t>((snapVendorId == 0x2fc6) ? 128 : 256);
    int16_t qCur = 0;
    int qRangeRc = -999, qCurRc = -999;
    std::string fuReadbackStr;
    if (featureUnitId != 0 && acIface >= 0) {
        uint16_t fuIdx = static_cast<uint16_t>((featureUnitId << 8) | (acIface & 0xFF));
        const useconds_t ctlDelayUs = isComtrue ? 5000 : 1000;
        if (uacVer == 2) {
            uint8_t rbuf[16] = {0};
            int rrc = UsbControl(fd, 0xA1, 0x02, 0x0200, fuIdx, rbuf, sizeof(rbuf), 100);
            int rErr = (rrc < 0) ? errno : 0;
            if (rrc < 8 && rErr == EPIPE) {
                usleep(ctlDelayUs);
                rrc = UsbControl(fd, 0xA1, 0x02, 0x0201, fuIdx, rbuf, sizeof(rbuf), 100);
            }
            qRangeRc = rrc;
            if (rrc >= 8 && (static_cast<uint16_t>(rbuf[0] | (rbuf[1] << 8))) >= 1) {
                int16_t mn = static_cast<int16_t>(rbuf[2] | (rbuf[3] << 8));
                int16_t mx = static_cast<int16_t>(rbuf[4] | (rbuf[5] << 8));
                int16_t rs = static_cast<int16_t>(rbuf[6] | (rbuf[7] << 8));
                if (mx > mn && rs > 0) { qMin = mn; qMax = mx; qRes = rs; }
            }
            usleep(ctlDelayUs);
            uint8_t cbuf[2] = {0};
            int crc = UsbControl(fd, 0xA1, 0x01, 0x0200, fuIdx, cbuf, 2, 100);
            int cErr = (crc < 0) ? errno : 0;
            if (crc < 2 && cErr == EPIPE) {
                usleep(ctlDelayUs);
                crc = UsbControl(fd, 0xA1, 0x01, 0x0201, fuIdx, cbuf, 2, 100);
            }
            qCurRc = crc;
            if (crc >= 2) qCur = static_cast<int16_t>(cbuf[0] | (cbuf[1] << 8));
            usleep(ctlDelayUs);
        } else {
            uint8_t b[2] = {0};
            int rMn = UsbControl(fd, 0xA1, 0x82, 0x0200, fuIdx, b, 2, 100);
            int16_t mn = static_cast<int16_t>(b[0] | (b[1] << 8));
            usleep(ctlDelayUs);
            int rMx = UsbControl(fd, 0xA1, 0x83, 0x0200, fuIdx, b, 2, 100);
            int16_t mx = static_cast<int16_t>(b[0] | (b[1] << 8));
            usleep(ctlDelayUs);
            int rRs = UsbControl(fd, 0xA1, 0x84, 0x0200, fuIdx, b, 2, 100);
            int16_t rs = static_cast<int16_t>(b[0] | (b[1] << 8));
            qRangeRc = (rMn >= 2 && rMx >= 2 && rRs >= 2) ? 6 : -1;
            if (qRangeRc > 0 && mx > mn && rs > 0) { qMin = mn; qMax = mx; qRes = rs; }
            usleep(ctlDelayUs);
            int crc = UsbControl(fd, 0xA1, 0x81, 0x0200, fuIdx, b, 2, 100);
            qCurRc = crc;
            if (crc >= 2) qCur = static_cast<int16_t>(b[0] | (b[1] << 8));
            usleep(ctlDelayUs);
        }
        {
            std::lock_guard<std::mutex> lk(g_st.mu);
            g_st.volMinDb = qMin;
            g_st.volMaxDb = qMax;
            g_st.volResDb = qRes;
            g_st.volRangeRc = qRangeRc;
            g_st.volCurDb.store(qCur);
            g_st.volCurRc.store(qCurRc);
        }
        {
            std::lock_guard<std::mutex> lk(g_st.mu);
            hasCachedVol = g_st.hasCachedVol;
            cachedVolPct = g_st.cachedVolPercent;
            cachedVolMuted = g_st.cachedVolMuted;
        }
        if (!hasCachedVol && g_sysVol.loaded.load() && g_sysVol.lastPercent.load() >= 0) {
            hasCachedVol = true;
            cachedVolPct = g_sysVol.lastPercent.load();
            cachedVolMuted = g_sysVol.lastMuted.load();
        }
        auto sendFuMute = [&](uint8_t mb) {
            int mr = UsbControl(fd, 0x21, 0x01, 0x0100, fuIdx, &mb, 1, 80);
            if (mr < 0 && errno == EPIPE) {
                usleep(ctlDelayUs);
                int r1 = UsbControl(fd, 0x21, 0x01, 0x0101, fuIdx, &mb, 1, 80);
                int e1 = (r1 < 0) ? errno : 0;
                if (!(r1 < 0 && (e1 == EBUSY || e1 == ETIMEDOUT || e1 == ENODEV || e1 == ESHUTDOWN || e1 == EBADF))) {
                    usleep(ctlDelayUs);
                    UsbControl(fd, 0x21, 0x01, 0x0102, fuIdx, &mb, 1, 80);
                }
            }
        };
        if (hasCachedVol) {
            int pct = std::max(0, std::min(100, cachedVolPct));
            bool shouldMute = cachedVolMuted || (pct == 0);
            uint8_t muteByte = shouldMute ? 1 : 0;
            if (shouldMute) {
                sendFuMute(muteByte);
                usleep(ctlDelayUs);
            }
            int16_t dbVal = (snapVendorId == 0x2fc6 || qMin < 0) ? qMin : static_cast<int16_t>(0x8000);
            if (pct > 0 && qMax > qMin) {
                int32_t span = static_cast<int32_t>(qMax) - static_cast<int32_t>(qMin);
                int32_t raw = static_cast<int32_t>(qMin) + (span * pct) / 100;
                if (qRes > 0) {
                    int32_t steps = (raw - static_cast<int32_t>(qMin) + qRes / 2) / qRes;
                    raw = static_cast<int32_t>(qMin) + steps * qRes;
                }
                raw = std::max<int32_t>(qMin, std::min<int32_t>(qMax, raw));
                dbVal = static_cast<int16_t>(raw);
            }
            uint8_t vbuf[2] = { static_cast<uint8_t>(dbVal & 0xFF), static_cast<uint8_t>((dbVal >> 8) & 0xFF) };
            int rM = UsbControl(fd, 0x21, 0x01, 0x0200, fuIdx, vbuf, 2, 80);
            int mErr = (rM < 0) ? errno : 0;
            int rL = -1, rR = -1;
            if (!(rM < 0 && (mErr == EBUSY || mErr == ETIMEDOUT || mErr == ENODEV || mErr == ESHUTDOWN || mErr == EBADF))) {
                usleep(ctlDelayUs);
                rL = UsbControl(fd, 0x21, 0x01, 0x0201, fuIdx, vbuf, 2, 80);
                int lErr = (rL < 0) ? errno : 0;
                if (!(rL < 0 && (lErr == EBUSY || lErr == ETIMEDOUT || lErr == ENODEV || lErr == ESHUTDOWN || lErr == EBADF))) {
                    usleep(ctlDelayUs);
                    rR = UsbControl(fd, 0x21, 0x01, 0x0202, fuIdx, vbuf, 2, 80);
                }
            }
            if (!shouldMute) {
                usleep(ctlDelayUs);
                sendFuMute(muteByte);
            }
            if (rM >= 0 || rL >= 0 || rR >= 0) {
                g_st.volCurDb.store(dbVal);
                g_st.volCurRc.store(2);
            }
        } else {
            sendFuMute(0);
        }
        {
            uint8_t getCurReq = (uacVer == 2) ? 0x01 : 0x81;
            int mVals[3] = { -1, -1, -1 };
            int vVals[3] = { -99999, -99999, -99999 };
            usleep(ctlDelayUs);
            uint8_t mb0 = 0;
            if (UsbControl(fd, 0xA1, getCurReq, 0x0100, fuIdx, &mb0, 1, 80) >= 1) {
                mVals[0] = static_cast<int>(mb0);
            } else {
                for (uint16_t ch = 1; ch < 3; ch++) {
                    usleep(ctlDelayUs);
                    uint8_t mb = 0;
                    if (UsbControl(fd, 0xA1, getCurReq, static_cast<uint16_t>(0x0100 + ch), fuIdx, &mb, 1, 80) >= 1) {
                        mVals[ch] = static_cast<int>(mb);
                    }
                }
            }
            usleep(ctlDelayUs);
            uint8_t vb0[2] = {0, 0};
            if (UsbControl(fd, 0xA1, getCurReq, 0x0200, fuIdx, vb0, 2, 80) >= 2) {
                vVals[0] = static_cast<int>(static_cast<int16_t>(vb0[0] | (vb0[1] << 8)));
            }
            usleep(ctlDelayUs);
            uint8_t vb1[2] = {0, 0};
            int rv1 = UsbControl(fd, 0xA1, getCurReq, 0x0201, fuIdx, vb1, 2, 80);
            int ev1 = (rv1 < 0) ? errno : 0;
            if (rv1 >= 2) {
                vVals[1] = static_cast<int>(static_cast<int16_t>(vb1[0] | (vb1[1] << 8)));
            }
            if (rv1 >= 2 || ev1 != EPIPE) {
                usleep(ctlDelayUs);
                uint8_t vb2[2] = {0, 0};
                if (UsbControl(fd, 0xA1, getCurReq, 0x0202, fuIdx, vb2, 2, 80) >= 2) {
                    vVals[2] = static_cast<int>(static_cast<int16_t>(vb2[0] | (vb2[1] << 8)));
                }
            }
            std::ostringstream fus;
            fus << "fu=" << static_cast<int>(featureUnitId)
                << " m=" << mVals[0] << '/' << mVals[1] << '/' << mVals[2]
                << " v=" << vVals[0] << '/' << vVals[1] << '/' << vVals[2]
                << " cached=" << (hasCachedVol ? 1 : 0)
                << '(' << cachedVolPct << "%,m=" << (cachedVolMuted ? 1 : 0) << ')';
            fuReadbackStr = fus.str();
        }
        if (allFuIds.size() > 1) {
            for (uint8_t otherFu : allFuIds) {
                if (otherFu == featureUnitId || otherFu == 0) continue;
                usleep(ctlDelayUs);
                uint8_t um = 0;
                uint16_t otherIdx = static_cast<uint16_t>((otherFu << 8) | (acIface & 0xFF));
                UsbControl(fd, 0x21, 0x01, 0x0100, otherIdx, &um, 1, 80);
            }
        }
    }

    {
        std::lock_guard<std::mutex> lk(g_st.mu);
        g_st.activeSampleRate = lockedSr;
        g_st.activeChannels = chosen.channels > 0 ? chosen.channels : static_cast<uint8_t>(inCh);
        g_st.activeBitDepth = static_cast<uint8_t>(chosen.subslotSize * 8);
        g_st.activeSubslotSize = chosen.subslotSize;
        g_st.activeOutEp = chosen.outEp;
    }

    // Determine exact packet rate via USBDEVFS_GET_SPEED (avoid FS UAC2 8x slow-motion)
    {
        int rawUsbSpeed = (fd >= 0) ? ioctl(fd, USBDEVFS_GET_SPEED, nullptr) : -1;
        uint32_t rawUsbCaps = 0;
#ifdef USBDEVFS_FORBID_SUSPEND
        if (fd >= 0) ioctl(fd, USBDEVFS_FORBID_SUSPEND, nullptr);
#endif
#ifdef USBDEVFS_GET_CAPABILITIES
        if (fd >= 0) ioctl(fd, USBDEVFS_GET_CAPABILITIES, &rawUsbCaps);
#endif
        bool isHighSpeed = DetectUsbHighSpeed(fd, uacVer, chosen, static_cast<uint32_t>(inSr));
        const uint8_t safeInterval = static_cast<uint8_t>(std::max<int>(1, std::min<int>(4, chosen.outInterval)));
        const uint32_t pktsPerSec = isHighSpeed ? (8000u >> (safeInterval - 1)) : 1000u;
        const uint8_t outCh = chosen.channels > 0 ? chosen.channels : static_cast<uint8_t>(inCh);
        const uint8_t subslot = chosen.subslotSize;
        const size_t frameBytes = static_cast<size_t>(outCh) * subslot;
        const char* outFmtName = (subslot == 4) ? "s32" : ((subslot == 3) ? "s24" : "s16");

        std::ostringstream altSum;
        for (size_t i = 0; i < altSettingsSnap.size(); i++) {
            const auto& a = altSettingsSnap[i];
            if (i > 0) altSum << ';';
            altSum << 'i' << static_cast<int>(a.ifaceId)
                   << 'a' << static_cast<int>(a.altSetting)
                   << ':' << static_cast<int>(a.subslotSize) << "B/"
                   << static_cast<int>(a.bitResolution) << "b/bm="
                   << std::hex << a.bmFormats << "/ep=" << static_cast<int>(a.outEp)
                   << std::dec << "/mp=" << static_cast<int>(a.outMaxPacket)
                   << "/iv=" << static_cast<int>(a.outInterval)
                   << "/fb=" << std::hex << static_cast<int>(a.fbEp) << std::dec;
        }

        // Update metadata for JS polling
        {
            std::lock_guard<std::mutex> lk(g_direct.mu);
            g_direct.codec = cName ? cName : "pcm";
            g_direct.inFormat = SampleFmtName(inFmt);
            g_direct.outFormat = outFmtName;
            g_direct.inSampleRate = static_cast<uint32_t>(inSr);
            g_direct.lockedSampleRate = lockedSr;
            g_direct.inChannels = outCh;
            g_direct.inBits = static_cast<uint8_t>(bitsRaw);
            g_direct.outBits = static_cast<uint8_t>(subslot * 8);
            g_direct.activeAlt = chosen.altSetting;
            g_direct.duration = durSec;
            g_direct.altSummary = altSum.str();
            g_direct.acTopoSummary = acTopoSnap;
            g_direct.fuReadback = fuReadbackStr;
            g_direct.prevSampleRate = prevSr;
            g_direct.clockValid = clockValid;
            g_direct.usbSpeed = rawUsbSpeed;
            g_direct.isHighSpeed = isHighSpeed;
            g_direct.usbCaps = rawUsbCaps;
            g_direct.pktsPerSec = pktsPerSec;
            g_direct.outEp = chosen.outEp;
            g_direct.outInterval = chosen.outInterval;
            g_direct.outMaxPacket = chosen.outMaxPacket;
            g_direct.fbEp = chosen.fbEp;
            g_direct.subslotSize = chosen.subslotSize;
            g_direct.bitResolution = chosen.bitResolution;
            g_direct.bmFormats = chosen.bmFormats;
            g_direct.fbRateHz.store(static_cast<double>(lockedSr));
            g_direct.framesSent.store(static_cast<uint64_t>(std::max(0.0, startSec) * lockedSr));
        }

        // Ring buffer ~5.0s capacity (clamped 512KB..8MB, strictly aligned to frameBytes)
        const size_t ringCapRaw = std::min<size_t>(8 * 1024 * 1024, std::max<size_t>(512 * 1024, static_cast<size_t>(lockedSr) * frameBytes * 5));
        const size_t ringCap = (ringCapRaw / frameBytes) * frameBytes;
        g_direct.ring.Reset(ringCap, frameBytes);

        pkt = g_ff.av_packet_alloc();
        frame = g_ff.av_frame_alloc();
        if (!pkt || !frame) {
            setDiagForMe("failed", "av_packet_alloc/av_frame_alloc failed");
            cleanupFf();
            releaseAudioIfaces(true);
            maybeRestartHid();
            return;
        }

        // Raise ISO thread priority ahead of UI/compositor jitter
        setpriority(PRIO_PROCESS, 0, -16);

        // 3) Launch FFmpeg decode thread (writes lossless PCM into ring buffer)
        std::atomic<bool> decStop{false};
        std::atomic<bool> decFailed{false};
        auto recordPcmStats = [&](const std::vector<uint8_t>& buf) {
            if (buf.empty() || frameBytes == 0 || g_direct.generation.load() != myGen) return;
            g_direct.decFramesDecoded.fetch_add(static_cast<uint64_t>(buf.size() / frameBytes));
            uint32_t localPeak = 0;
            const size_t step = static_cast<size_t>(subslot) * 8;
            for (size_t off = 0; off + subslot <= buf.size(); off += step) {
                int64_t sv = 0;
                if (subslot == 4) {
                    uint32_t u = static_cast<uint32_t>(buf[off])
                        | (static_cast<uint32_t>(buf[off + 1]) << 8)
                        | (static_cast<uint32_t>(buf[off + 2]) << 16)
                        | (static_cast<uint32_t>(buf[off + 3]) << 24);
                    sv = static_cast<int32_t>(u);
                } else if (subslot == 3) {
                    uint32_t u = (static_cast<uint32_t>(buf[off]) << 8)
                        | (static_cast<uint32_t>(buf[off + 1]) << 16)
                        | (static_cast<uint32_t>(buf[off + 2]) << 24);
                    sv = static_cast<int32_t>(u);
                } else {
                    uint16_t u = static_cast<uint16_t>(buf[off]) | (static_cast<uint16_t>(buf[off + 1]) << 8);
                    sv = static_cast<int16_t>(u);
                }
                if (sv < 0) sv = -sv;
                uint32_t av = static_cast<uint32_t>(sv > 0xFFFFFFFFLL ? 0xFFFFFFFFLL : sv);
                if (av > localPeak) localPeak = av;
            }
            uint32_t curPeak = g_direct.pcmPeakAbs.load();
            while (localPeak > curPeak && !g_direct.pcmPeakAbs.compare_exchange_weak(curPeak, localPeak)) {
                // retry
            }
        };
        std::thread decThread([&] {
            setpriority(PRIO_PROCESS, 0, -8);
            std::vector<uint8_t> packBuf;
            bool readEof = false;
            int consecReadErr = 0;
            const size_t seekResumePrebuf = static_cast<size_t>(lockedSr) * frameBytes * 8 / 100; // ~80ms
            bool awaitingSeekPrebuf = false;
            auto maybeFinishSeekPrebuf = [&] {
                if (awaitingSeekPrebuf && !g_direct.seekPending.load() && (g_direct.ring.Available() >= seekResumePrebuf || readEof)) {
                    awaitingSeekPrebuf = false;
                    g_direct.seeking.store(false);
                    g_direct.activeSeekTargetUs.store(-1);
                }
            };
            while (!decStop.load() && !aborted()) {
                if (g_direct.seekPending.exchange(false)) {
                    int64_t tUs = g_direct.seekTargetUs.load();
                    if (tUs < 0) tUs = 0;
                    g_direct.activeSeekTargetUs.store(tUs);
                    g_direct.seeking.store(true);
                    g_direct.ring.ClearData();
                    g_direct.eofReached.store(false);
                    g_direct.framesSent.store(static_cast<uint64_t>((static_cast<double>(tUs) / 1000000.0) * lockedSr));
                    g_ff.avformat_seek_file(fmt, -1, INT64_MIN, tUs, tUs, 0);
                    g_ff.avcodec_flush_buffers(decCtx);
                    g_direct.ring.ClearData();
                    readEof = false;
                    consecReadErr = 0;
                    g_direct.eofReached.store(false);
                    g_direct.framesSent.store(static_cast<uint64_t>((static_cast<double>(tUs) / 1000000.0) * lockedSr));
                    awaitingSeekPrebuf = true;
                }
                if (readEof) {
                    maybeFinishSeekPrebuf();
                    if (g_direct.loopFile.load()) {
                        while (!decStop.load() && !aborted() && !g_direct.seekPending.load() && g_direct.loopFile.load() && g_direct.ring.Available() > 0) {
                            usleep(5000);
                        }
                        if (decStop.load() || aborted() || g_direct.seekPending.load()) continue;
                        if (!g_direct.loopFile.load()) {
                            g_direct.ring.SetEof();
                            continue;
                        }
                        g_ff.avformat_seek_file(fmt, -1, INT64_MIN, 0, 0, 0);
                        g_ff.avcodec_flush_buffers(decCtx);
                        if (g_direct.generation.load() == myGen) {
                            g_direct.eofReached.store(false);
                            g_direct.framesSent.store(0);
                        }
                        readEof = false;
                        consecReadErr = 0;
                        continue;
                    }
                    g_direct.ring.SetEof();
                    usleep(15000);
                    continue;
                }
                int rr = g_ff.av_read_frame(fmt, pkt);
                if (rr < 0) {
                    if (rr == ff_off::kErrEof) {
                        consecReadErr = 0;
                        g_ff.avcodec_send_packet(decCtx, nullptr);
                        while (!decStop.load() && !aborted() && !g_direct.seekPending.load()) {
                            int fr = g_ff.avcodec_receive_frame(decCtx, frame);
                            if (fr < 0) break;
                            PackFrameToPcm(frame, subslot, outCh, packBuf);
                            g_ff.av_frame_unref(frame);
                            if (!packBuf.empty()) {
                                recordPcmStats(packBuf);
                                g_direct.ring.WriteBlocking(packBuf.data(), packBuf.size(), decStop, g_direct.seekPending);
                                maybeFinishSeekPrebuf();
                            }
                        }
                        readEof = true;
                        maybeFinishSeekPrebuf();
                        if (!g_direct.loopFile.load()) g_direct.ring.SetEof();
                        continue;
                    }
                    if (g_direct.generation.load() == myGen) {
                        g_direct.decReadErrCount.fetch_add(1);
                    }
                    consecReadErr++;
                    if (consecReadErr > 50) {
                        decFailed.store(true);
                        setDiagForMe("failed", "av_read_frame error: " + FfErrStr(rr));
                        readEof = true;
                        g_direct.ring.SetEof();
                        break;
                    }
                    usleep(10000);
                    continue;
                }
                consecReadErr = 0;
                int sIdx = ReadField<int32_t>(pkt, ff_off::kPktStreamIdx);
                if (sIdx == audioIdx) {
                    if (g_ff.avcodec_send_packet(decCtx, pkt) >= 0) {
                        while (!decStop.load() && !aborted() && !g_direct.seekPending.load()) {
                            int fr = g_ff.avcodec_receive_frame(decCtx, frame);
                            if (fr < 0) break;
                            PackFrameToPcm(frame, subslot, outCh, packBuf);
                            g_ff.av_frame_unref(frame);
                            if (!packBuf.empty()) {
                                recordPcmStats(packBuf);
                                if (!g_direct.ring.WriteBlocking(packBuf.data(), packBuf.size(), decStop, g_direct.seekPending)) {
                                    break;
                                }
                                maybeFinishSeekPrebuf();
                            }
                        }
                    }
                }
                g_ff.av_packet_unref(pkt);
            }
            g_direct.seeking.store(false);
            g_direct.activeSeekTargetUs.store(-1);
        });

        // Prebuffer ~120ms (or EOF for very short tracks) before submitting ISO stream
        const size_t targetPrebuf = static_cast<size_t>(lockedSr) * frameBytes * 12 / 100;
        for (int wait = 0; wait < 250 && !aborted(); wait++) {
            if (g_direct.ring.Available() >= targetPrebuf || g_direct.ring.IsEof()) break;
            usleep(10000);
        }
        if (aborted()) {
            decStop.store(true);
            g_direct.ring.Abort();
            if (decThread.joinable()) decThread.join();
            cleanupFf();
            releaseAudioIfaces(false);
            maybeRestartHid();
            return;
        }

        // 4) Keep every ISO URB strictly inside one 4KB page (<= 3584 B) and total in-flight TRBs <= 128 (< 256 xHCI segment)
        const uint32_t maxFramesPerPkt = std::max<uint32_t>(1, (lockedSr / pktsPerSec) + 4);
        const size_t nominalPktBytes = std::max<size_t>(frameBytes, static_cast<size_t>((lockedSr + pktsPerSec - 1) / pktsPerSec + 1) * frameBytes);
        int kPktsPerUrb = (pktsPerSec >= 4000) ? 16 : ((pktsPerSec >= 2000) ? 8 : 4);
        while (kPktsPerUrb > 4 && static_cast<size_t>(kPktsPerUrb) * nominalPktBytes > 3584) {
            kPktsPerUrb /= 2;
        }
        int kNumIsoUrbs = (pktsPerSec >= 4000) ? (128 / kPktsPerUrb) : 8;
        if (kNumIsoUrbs > 12) kNumIsoUrbs = 12;
        if (kNumIsoUrbs < 6) kNumIsoUrbs = 6;
        {
            std::lock_guard<std::mutex> lk(g_direct.mu);
            g_direct.urbPkts = kPktsPerUrb;
            g_direct.urbCount = kNumIsoUrbs;
        }
        size_t actualMaxPerPkt = static_cast<size_t>(maxFramesPerPkt) * frameBytes;
        if (chosen.outMaxPacket > 0 && actualMaxPerPkt > chosen.outMaxPacket) {
            actualMaxPerPkt = chosen.outMaxPacket;
        }
        long sysPage = sysconf(_SC_PAGESIZE);
        const size_t pageSz = (sysPage >= 4096) ? static_cast<size_t>(sysPage) : 4096;
        const size_t minSlotBytes = std::max<size_t>(actualMaxPerPkt * static_cast<size_t>(kPktsPerUrb), frameBytes * static_cast<size_t>(kPktsPerUrb));
        const size_t slotMapBytes = ((minSlotBytes + pageSz - 1) / pageSz) * pageSz;
        const size_t isoUrbStructSz = sizeof(struct usbdevfs_urb) + sizeof(struct usbdevfs_iso_packet_desc) * kPktsPerUrb;
        struct IsoUrbHolder {
            std::vector<uint8_t> urbMem;
            std::vector<uint8_t> dataBuf;
            uint8_t* mmapPtr = nullptr;
            size_t mmapLen = 0;
            uint8_t* bufPtr = nullptr;
            size_t bufCap = 0;
            struct usbdevfs_urb* urb = nullptr;
            bool inFlight = false;
            bool hasAudioData = false;
        };
        std::vector<IsoUrbHolder*> isoSlots(kNumIsoUrbs, nullptr);
        bool usingMmap = false;
        int mmapErrno = 0;
        std::string isoMemMode = "heap";
        if ((rawUsbCaps & USBDEVFS_CAP_MMAP) != 0 && fd >= 0) {
            usingMmap = true;
            for (int i = 0; i < kNumIsoUrbs; i++) {
                auto* h = new IsoUrbHolder();
                h->urbMem.assign(isoUrbStructSz, 0);
                h->urb = reinterpret_cast<struct usbdevfs_urb*>(h->urbMem.data());
                void* mp = mmap(nullptr, slotMapBytes, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
                if (mp == MAP_FAILED || !mp) {
                    mmapErrno = errno;
                    usingMmap = false;
                    isoSlots[i] = h;
                    break;
                }
                h->mmapPtr = static_cast<uint8_t*>(mp);
                h->mmapLen = slotMapBytes;
                h->bufPtr = h->mmapPtr;
                h->bufCap = slotMapBytes;
                memset(h->bufPtr, 0, slotMapBytes);
                isoSlots[i] = h;
            }
            if (!usingMmap) {
                for (int i = 0; i < kNumIsoUrbs; i++) {
                    if (isoSlots[i] && isoSlots[i]->mmapPtr) {
                        munmap(isoSlots[i]->mmapPtr, isoSlots[i]->mmapLen);
                        isoSlots[i]->mmapPtr = nullptr;
                        isoSlots[i]->mmapLen = 0;
                    }
                    if (!isoSlots[i]) {
                        auto* h = new IsoUrbHolder();
                        h->urbMem.assign(isoUrbStructSz, 0);
                        h->urb = reinterpret_cast<struct usbdevfs_urb*>(h->urbMem.data());
                        isoSlots[i] = h;
                    }
                    isoSlots[i]->dataBuf.assign(slotMapBytes, 0);
                    isoSlots[i]->bufPtr = isoSlots[i]->dataBuf.data();
                    isoSlots[i]->bufCap = isoSlots[i]->dataBuf.size();
                }
                isoMemMode = "heap";
            } else {
                isoMemMode = "mmap";
            }
        } else {
            for (int i = 0; i < kNumIsoUrbs; i++) {
                auto* h = new IsoUrbHolder();
                h->urbMem.assign(isoUrbStructSz, 0);
                h->dataBuf.assign(slotMapBytes, 0);
                h->bufPtr = h->dataBuf.data();
                h->bufCap = h->dataBuf.size();
                h->urb = reinterpret_cast<struct usbdevfs_urb*>(h->urbMem.data());
                isoSlots[i] = h;
            }
        }
        {
            std::lock_guard<std::mutex> lk(g_direct.mu);
            g_direct.isoMemMode = isoMemMode;
            g_direct.mmapErrno = mmapErrno;
        }

        const int kNumFbUrbs = (chosen.fbEp != 0) ? 2 : 0;
        const size_t fbUrbStructSz = sizeof(struct usbdevfs_urb) + sizeof(struct usbdevfs_iso_packet_desc);
        struct FbUrbHolder {
            std::vector<uint8_t> urbMem;
            struct usbdevfs_urb* urb = nullptr;
            uint8_t buf[8] = {0};
            bool inFlight = false;
        };
        std::vector<FbUrbHolder*> fbSlots(kNumFbUrbs, nullptr);
        for (int i = 0; i < kNumFbUrbs; i++) {
            auto* h = new FbUrbHolder();
            h->urbMem.assign(fbUrbStructSz, 0);
            h->urb = reinterpret_cast<struct usbdevfs_urb*>(h->urbMem.data());
            fbSlots[i] = h;
        }

        struct DirectHidUrbHolder {
            struct usbdevfs_urb urb;
            std::vector<uint8_t> buf;
            bool inFlight = false;
        };
        DirectHidUrbHolder* hidSlot = nullptr;
        std::unordered_map<uint8_t, std::vector<uint8_t>> hidPrevByReport;
        uint8_t hidHeldReportId = 0;
        uint16_t hidHeldVol = 0;
        std::string hidHeldRaw;
        auto hidHeldStart = std::chrono::steady_clock::now();
        auto hidLastRepeat = hidHeldStart;

        double fbFracAcc = 0.0;
        const double srMinClamp = static_cast<double>(lockedSr) * 0.99;
        const double srMaxClamp = static_cast<double>(lockedSr) * 1.01;
        bool ringDrainedAtEof = false;
        int tailAudioInFlight = 0;
        uint32_t winPeak = 0;
        uint32_t winPkts = 0;

        auto submitIso = [&](IsoUrbHolder* h) -> bool {
            struct usbdevfs_urb* urb = h->urb;
            memset(urb, 0, isoUrbStructSz);
            urb->type = USBDEVFS_URB_TYPE_ISO;
            urb->endpoint = chosen.outEp;
            urb->flags = USBDEVFS_URB_ISO_ASAP;
            urb->number_of_packets = kPktsPerUrb;
            urb->buffer = h->bufPtr;
            urb->usercontext = h;

            double curHz = g_direct.fbRateHz.load();
            if (curHz < srMinClamp || curHz > srMaxClamp) curHz = static_cast<double>(lockedSr);
            const double framesPerPktF = curHz / static_cast<double>(pktsPerSec);
            const bool isPausedOrSeeking = g_direct.paused.load() || g_direct.seeking.load();

            size_t outOff = 0;
            bool anyAudioBytes = false;
            for (int p = 0; p < kPktsPerUrb; p++) {
                fbFracAcc += framesPerPktF;
                uint32_t frames = static_cast<uint32_t>(std::floor(fbFracAcc));
                fbFracAcc -= static_cast<double>(frames);
                if (frames == 0) frames = 1;
                if (frames > maxFramesPerPkt) frames = maxFramesPerPkt;
                size_t pktBytes = static_cast<size_t>(frames) * frameBytes;
                if (chosen.outMaxPacket > 0 && pktBytes > chosen.outMaxPacket) {
                    frames = chosen.outMaxPacket / static_cast<uint32_t>(frameBytes);
                    pktBytes = static_cast<size_t>(frames) * frameBytes;
                }
                if (outOff + pktBytes > h->bufCap) {
                    pktBytes = ((h->bufCap - outOff) / frameBytes) * frameBytes;
                    frames = static_cast<uint32_t>(pktBytes / frameBytes);
                }
                uint8_t* dst = h->bufPtr + outOff;
                if (isPausedOrSeeking) {
                    memset(dst, 0, pktBytes);
                } else {
                    size_t got = g_direct.ring.ReadNonBlocking(dst, pktBytes);
                    if (got > 0) {
                        anyAudioBytes = true;
                        ringDrainedAtEof = false;
                        if (g_direct.generation.load() == myGen) {
                            uint32_t localIsoPeak = 0;
                            const size_t step = static_cast<size_t>(subslot) * 8;
                            for (size_t off = 0; off + subslot <= got; off += step) {
                                int64_t sv = 0;
                                if (subslot == 4) {
                                    uint32_t u = static_cast<uint32_t>(dst[off])
                                        | (static_cast<uint32_t>(dst[off + 1]) << 8)
                                        | (static_cast<uint32_t>(dst[off + 2]) << 16)
                                        | (static_cast<uint32_t>(dst[off + 3]) << 24);
                                    sv = static_cast<int32_t>(u);
                                } else if (subslot == 3) {
                                    uint32_t u = (static_cast<uint32_t>(dst[off]) << 8)
                                        | (static_cast<uint32_t>(dst[off + 1]) << 16)
                                        | (static_cast<uint32_t>(dst[off + 2]) << 24);
                                    sv = static_cast<int32_t>(u);
                                } else {
                                    uint16_t u = static_cast<uint16_t>(dst[off]) | (static_cast<uint16_t>(dst[off + 1]) << 8);
                                    sv = static_cast<int16_t>(u);
                                }
                                if (sv < 0) sv = -sv;
                                uint32_t av = static_cast<uint32_t>(sv > 0xFFFFFFFFLL ? 0xFFFFFFFFLL : sv);
                                if (av > localIsoPeak) localIsoPeak = av;
                            }
                            uint32_t curIsoPeak = g_direct.isoPeakAbs.load();
                            while (localIsoPeak > curIsoPeak && !g_direct.isoPeakAbs.compare_exchange_weak(curIsoPeak, localIsoPeak)) {
                                // retry
                            }
                            if (localIsoPeak > winPeak) winPeak = localIsoPeak;
                            if (g_direct.recentIsoPeakAbs.load(std::memory_order_relaxed) == 0 && localIsoPeak > 0) {
                                g_direct.recentIsoPeakAbs.store(localIsoPeak);
                            }
                        }
                        if (!g_direct.isoSampleCaptured.load(std::memory_order_relaxed)) {
                            bool hasNonZero = false;
                            for (size_t bi = 0; bi < got; bi++) {
                                if (dst[bi] != 0) { hasNonZero = true; break; }
                            }
                            if (hasNonZero && !g_direct.isoSampleCaptured.exchange(true)) {
                                std::string hex = HexStr(dst, std::min<size_t>(got, 12));
                                std::lock_guard<std::mutex> lk(g_direct.mu);
                                if (g_direct.generation.load() == myGen) {
                                    g_direct.isoSampleHex = hex;
                                }
                            }
                        }
                    } else if (g_direct.generation.load() == myGen) {
                        g_direct.zeroFillPkts.fetch_add(1);
                    }
                    if (got < pktBytes) {
                        memset(dst + got, 0, pktBytes - got);
                        if (g_direct.ring.IsEofAndEmpty()) {
                            ringDrainedAtEof = true;
                        } else if (g_direct.generation.load() == myGen) {
                            g_direct.underruns.fetch_add(1);
                        }
                    }
                    if (got > 0 && g_direct.generation.load() == myGen) {
                        g_direct.framesSent.fetch_add(static_cast<uint64_t>(got / frameBytes));
                    }
                }
                urb->iso_frame_desc[p].length = static_cast<unsigned int>(pktBytes);
                outOff += pktBytes;
            }
            h->hasAudioData = anyAudioBytes;
            urb->buffer_length = static_cast<int>(outOff);
            std::atomic_thread_fence(std::memory_order_release);
            __sync_synchronize();
            if (ioctl(fd, USBDEVFS_SUBMITURB, urb) < 0) return false;
            h->inFlight = true;
            if (anyAudioBytes) tailAudioInFlight++;
            if (g_direct.generation.load() == myGen) {
                g_direct.isoPacketsSent.fetch_add(kPktsPerUrb);
                winPkts += static_cast<uint32_t>(kPktsPerUrb);
                if (winPkts >= std::max<uint32_t>(1, pktsPerSec / 2)) {
                    g_direct.recentIsoPeakAbs.store(winPeak);
                    winPeak = 0;
                    winPkts = 0;
                }
            }
            return true;
        };

        auto submitFb = [&](FbUrbHolder* h) -> bool {
            struct usbdevfs_urb* urb = h->urb;
            memset(urb, 0, fbUrbStructSz);
            memset(h->buf, 0, sizeof(h->buf));
            urb->type = USBDEVFS_URB_TYPE_ISO;
            urb->endpoint = chosen.fbEp;
            urb->flags = USBDEVFS_URB_ISO_ASAP;
            urb->number_of_packets = 1;
            urb->buffer = h->buf;
            urb->buffer_length = static_cast<int>(std::min<uint16_t>(chosen.fbMaxPacket > 0 ? chosen.fbMaxPacket : 4, 8));
            urb->iso_frame_desc[0].length = static_cast<unsigned int>(urb->buffer_length);
            urb->usercontext = h;
            if (ioctl(fd, USBDEVFS_SUBMITURB, urb) < 0) return false;
            h->inFlight = true;
            return true;
        };

        auto submitHid = [&]() -> bool {
            if (!hidClaimedNow || hidEp == 0) return false;
            if (!hidSlot) {
                hidSlot = new DirectHidUrbHolder();
                hidSlot->buf.assign(hidMaxPkt, 0);
            }
            memset(hidSlot->buf.data(), 0, hidSlot->buf.size());
            memset(&hidSlot->urb, 0, sizeof(hidSlot->urb));
            hidSlot->urb.type = USBDEVFS_URB_TYPE_INTERRUPT;
            hidSlot->urb.endpoint = hidEp;
            hidSlot->urb.buffer = hidSlot->buf.data();
            hidSlot->urb.buffer_length = static_cast<int>(hidSlot->buf.size());
            hidSlot->urb.usercontext = hidSlot;
            if (ioctl(fd, USBDEVFS_SUBMITURB, &hidSlot->urb) < 0) {
                delete hidSlot;
                hidSlot = nullptr;
                return false;
            }
            hidSlot->inFlight = true;
            return true;
        };

        bool submittedAny = false;
        for (int i = 0; i < kNumIsoUrbs && !aborted(); i++) {
            if (!submitIso(isoSlots[i])) {
                if (i == 0 && usingMmap) {
                    for (int s = 0; s < kNumIsoUrbs; s++) {
                        if (isoSlots[s] && isoSlots[s]->mmapPtr) {
                            munmap(isoSlots[s]->mmapPtr, isoSlots[s]->mmapLen);
                            isoSlots[s]->mmapPtr = nullptr;
                            isoSlots[s]->mmapLen = 0;
                        }
                        isoSlots[s]->dataBuf.assign(slotMapBytes, 0);
                        isoSlots[s]->bufPtr = isoSlots[s]->dataBuf.data();
                        isoSlots[s]->bufCap = isoSlots[s]->dataBuf.size();
                    }
                    usingMmap = false;
                    {
                        std::lock_guard<std::mutex> lk(g_direct.mu);
                        g_direct.isoMemMode = "heap-fb";
                    }
                    if (submitIso(isoSlots[0])) {
                        submittedAny = true;
                        continue;
                    }
                }
                setDiagForMe("failed", "initial ISO submit failed errno=" + std::to_string(errno));
                break;
            }
            submittedAny = true;
        }
        for (int i = 0; i < kNumFbUrbs && submittedAny && !aborted(); i++) {
            submitFb(fbSlots[i]);
        }
        if (submittedAny && !aborted() && hidClaimedNow) {
            submitHid();
            SetHidMode("direct-unified");
        }

        if (submittedAny && !aborted()) {
            setDiagForMe("playing", "");
        }

        bool fdGone = false;
        int fbConsecErr = 0;
        bool fbDisabled = false;
        int hidRetryCount = 0;
        auto lastHidRetryAt = std::chrono::steady_clock::now();
        while (submittedAny && !aborted()) {
            if (hidClaimedNow && !hidSlot && !fdGone && hidRetryCount < 10) {
                auto nowRetry = std::chrono::steady_clock::now();
                if (std::chrono::duration_cast<std::chrono::milliseconds>(nowRetry - lastHidRetryAt).count() >= 200) {
                    lastHidRetryAt = nowRetry;
                    hidRetryCount++;
                    if (submitHid()) hidRetryCount = 0;
                }
            }
            struct pollfd pfd;
            pfd.fd = fd;
            pfd.events = POLLOUT | POLLIN | POLLERR;
            pfd.revents = 0;
            poll(&pfd, 1, 20);
            MaybeRepeatHeldVolume(hidHeldVol, hidHeldRaw, devName, hidHeldStart, hidLastRepeat);
            int reapedAny = 0;
            while (!aborted()) {
                void* reapedPtr = nullptr;
                if (ioctl(fd, USBDEVFS_REAPURBNDELAY, &reapedPtr) != 0) {
                    int re = errno;
                    if (re == ENODEV || re == EBADF || re == ESHUTDOWN || re == ENXIO) {
                        fdGone = true;
                        bool firstDisc = !g_st.hidDisconnected.exchange(true);
                        setDiagForMe("failed", "usb device disconnected during ISO");
                        if (firstDisc) EmitUsbDisconnected(re, devName);
                    }
                    break;
                }
                if (!reapedPtr) break;
                reapedAny++;
                struct usbdevfs_urb* rUrb = static_cast<struct usbdevfs_urb*>(reapedPtr);

                if (hidSlot && hidSlot->inFlight && rUrb == &hidSlot->urb) {
                    hidSlot->inFlight = false;
                    if (rUrb->status == -EPIPE) {
                        unsigned int epArg = hidEp;
                        ioctl(fd, USBDEVFS_CLEAR_HALT, &epArg);
                    } else if (rUrb->status == 0 && rUrb->actual_length > 0) {
                        g_st.hidPacketCount.fetch_add(1);
                        ProcessHidReport(hidSlot->buf.data(), static_cast<size_t>(rUrb->actual_length), devName, hidMappings, hidPrevByReport, hidHeldReportId, hidHeldVol, hidHeldRaw, hidHeldStart, hidLastRepeat);
                    }
                    if (!aborted() && rUrb->status != -ENODEV && rUrb->status != -ESHUTDOWN) {
                        submitHid();
                    }
                    continue;
                }

                FbUrbHolder* hitFb = nullptr;
                for (FbUrbHolder* f : fbSlots) {
                    if (f && f->inFlight && rUrb == f->urb) { hitFb = f; break; }
                }
                if (hitFb) {
                    hitFb->inFlight = false;
                    int act = rUrb->iso_frame_desc[0].actual_length;
                    int fbPktSt = rUrb->iso_frame_desc[0].status;
                    if (rUrb->status != 0 || fbPktSt != 0) {
                        fbConsecErr++;
                        if (g_direct.generation.load() == myGen) {
                            g_direct.fbErrCount.fetch_add(1);
                            g_direct.lastFbStatus.store(rUrb->status != 0 ? rUrb->status : fbPktSt);
                        }
                        if (fbConsecErr >= 16) fbDisabled = true;
                    } else if (act >= 3) {
                        fbConsecErr = 0;
                        double candHz = 0.0;
                        if (act >= 4) {
                            uint32_t raw = static_cast<uint32_t>(hitFb->buf[0])
                                | (static_cast<uint32_t>(hitFb->buf[1]) << 8)
                                | (static_cast<uint32_t>(hitFb->buf[2]) << 16)
                                | (static_cast<uint32_t>(hitFb->buf[3]) << 24);
                            if (isHighSpeed) {
                                candHz = (static_cast<double>(raw) / 65536.0) * 8000.0;
                            }
                            if (candHz < srMinClamp || candHz > srMaxClamp) {
                                candHz = (static_cast<double>(raw) / 65536.0) * static_cast<double>(pktsPerSec);
                            }
                            if (candHz < srMinClamp || candHz > srMaxClamp) {
                                double alt1014 = (static_cast<double>(raw & 0xFFFFFFu) / 16384.0) * 1000.0;
                                if (alt1014 >= srMinClamp && alt1014 <= srMaxClamp) candHz = alt1014;
                            }
                        } else {
                            uint32_t raw = static_cast<uint32_t>(hitFb->buf[0])
                                | (static_cast<uint32_t>(hitFb->buf[1]) << 8)
                                | (static_cast<uint32_t>(hitFb->buf[2]) << 16);
                            candHz = (static_cast<double>(raw) / 16384.0) * 1000.0;
                        }
                        if (candHz >= srMinClamp && candHz <= srMaxClamp && g_direct.generation.load() == myGen) {
                            g_direct.fbRateHz.store(candHz);
                            g_direct.fbPackets.fetch_add(1);
                        }
                    }
                    if (!aborted() && !fbDisabled) submitFb(hitFb);
                    continue;
                }

                IsoUrbHolder* hitIso = nullptr;
                for (IsoUrbHolder* s : isoSlots) {
                    if (s && s->inFlight && rUrb == s->urb) { hitIso = s; break; }
                }
                if (hitIso) {
                    hitIso->inFlight = false;
                    if (g_direct.generation.load() == myGen) {
                        g_direct.isoUrbsCompleted.fetch_add(1);
                        g_direct.lastIsoUrbStatus.store(rUrb->status);
                        g_direct.lastIsoStartFrame.store(rUrb->start_frame);
                        if (rUrb->status != 0) {
                            g_direct.isoUrbErrCount.fetch_add(1);
                        }
                        uint32_t sumAct = 0;
                        uint32_t sumReq = 0;
                        for (int p = 0; p < rUrb->number_of_packets; p++) {
                            const auto& pd = rUrb->iso_frame_desc[p];
                            sumAct += pd.actual_length;
                            sumReq += pd.length;
                            g_direct.lastIsoActualLen.store(pd.actual_length);
                            g_direct.lastIsoReqLen.store(pd.length);
                            if (pd.status == 0) {
                                g_direct.isoPktOkCount.fetch_add(1);
                            } else {
                                g_direct.isoPktErrCount.fetch_add(1);
                                g_direct.lastIsoPktStatus.store(pd.status);
                            }
                        }
                        g_direct.lastUrbTotalActual.store(sumAct);
                        g_direct.lastUrbTotalReq.store(sumReq);
                    }
                    if (hitIso->hasAudioData && tailAudioInFlight > 0) tailAudioInFlight--;
                    if (ringDrainedAtEof && tailAudioInFlight == 0 && g_direct.ring.IsEofAndEmpty() && g_direct.generation.load() == myGen) {
                        if (decFailed.load()) {
                            goto stream_done;
                        }
                        g_direct.eofReached.store(true);
                    }
                    if (rUrb->status == -ENODEV || rUrb->status == -ESHUTDOWN) {
                        fdGone = true;
                        setDiagForMe("failed", "usb device disconnected during ISO");
                        bool firstDisc = !g_st.hidDisconnected.exchange(true);
                        if (firstDisc) EmitUsbDisconnected(-rUrb->status, devName);
                        goto stream_done;
                    }
                    if (!aborted() && !submitIso(hitIso)) {
                        setDiagForMe("failed", "ISO resubmit failed errno=" + std::to_string(errno));
                        goto stream_done;
                    }
                }
            }
            if (fdGone || (reapedAny == 0 && (pfd.revents & (POLLHUP | POLLNVAL)))) {
                fdGone = true;
                bool firstDisc = !g_st.hidDisconnected.exchange(true);
                setDiagForMe("failed", "usb device disconnected during ISO");
                if (firstDisc) EmitUsbDisconnected(ENODEV, devName);
                break;
            }
            if (decFailed.load() && ringDrainedAtEof && tailAudioInFlight == 0) {
                break;
            }
        }

stream_done:
        for (IsoUrbHolder* h : isoSlots) {
            if (h && h->inFlight) ioctl(fd, USBDEVFS_DISCARDURB, h->urb);
        }
        for (FbUrbHolder* h : fbSlots) {
            if (h && h->inFlight) ioctl(fd, USBDEVFS_DISCARDURB, h->urb);
        }
        if (hidSlot && hidSlot->inFlight) {
            ioctl(fd, USBDEVFS_DISCARDURB, &hidSlot->urb);
        }
        for (int tries = 0; tries < 60 && !fdGone; tries++) {
            bool anyLeft = (hidSlot && hidSlot->inFlight);
            for (IsoUrbHolder* h : isoSlots) if (h && h->inFlight) anyLeft = true;
            for (FbUrbHolder* h : fbSlots) if (h && h->inFlight) anyLeft = true;
            if (!anyLeft) break;
            void* p = nullptr;
            if (ioctl(fd, USBDEVFS_REAPURBNDELAY, &p) != 0) {
                int re = errno;
                if (re == ENODEV || re == EBADF || re == ESHUTDOWN || re == ENXIO) {
                    fdGone = true;
                    break;
                }
                usleep(2000);
                continue;
            }
            if (!p) continue;
            struct usbdevfs_urb* rp = static_cast<struct usbdevfs_urb*>(p);
            if (hidSlot && hidSlot->inFlight && rp == &hidSlot->urb) hidSlot->inFlight = false;
            for (FbUrbHolder* h : fbSlots) if (h && h->inFlight && rp == h->urb) h->inFlight = false;
            for (IsoUrbHolder* h : isoSlots) if (h && h->inFlight && rp == h->urb) h->inFlight = false;
        }
        for (IsoUrbHolder* h : isoSlots) {
            if (h && (!h->inFlight || fdGone)) {
                if (h->mmapPtr) {
                    munmap(h->mmapPtr, h->mmapLen);
                    h->mmapPtr = nullptr;
                    h->mmapLen = 0;
                }
                delete h;
            }
        }
        for (FbUrbHolder* h : fbSlots) {
            if (h && (!h->inFlight || fdGone)) delete h;
        }
        if (hidSlot && (!hidSlot->inFlight || fdGone)) {
            delete hidSlot;
            hidSlot = nullptr;
        }

        decStop.store(true);
        g_direct.ring.Abort();
        if (decThread.joinable()) decThread.join();
        cleanupFf();
        bool failedExit = false;
        {
            std::lock_guard<std::mutex> lk(g_direct.mu);
            if (g_direct.generation.load() == myGen) {
                failedExit = (g_direct.state == "failed");
            }
        }
        releaseAudioIfaces(failedExit);
        {
            std::lock_guard<std::mutex> lk(g_direct.mu);
            if (g_direct.generation.load() == myGen && (g_direct.state == "playing" || g_direct.state == "starting")) {
                g_direct.state = "stopped";
            }
        }
        maybeRestartHid();
        return;
    }
}

void CloseExclusiveLocked() {
    StopIsoLocked(true);
    g_st.hidStop.store(true);
    if (g_st.hidThread.joinable()) g_st.hidThread.join();
    {
        std::lock_guard<std::mutex> tlk(g_st.hidTsfnMu);
        if (g_st.hidTsfn) {
            napi_release_threadsafe_function(g_st.hidTsfn, napi_tsfn_release);
            g_st.hidTsfn = nullptr;
        }
    }
    if (g_st.fd >= 0 && g_st.hidClaimed.load() && g_st.hidInterface >= 0) {
        ReleaseIface(g_st.fd, g_st.hidInterface, true);
    }
    g_st.hidClaimed.store(false);
    {
        std::lock_guard<std::mutex> lk(g_st.urbDispatchMu);
        g_st.pendingHidReapedUrb = nullptr;
        g_st.pendingIsoReapedUrbs.clear();
    }
    ResetHidDiag();
    if (g_st.open && !g_st.externalFd && g_usb.closePipe) {
        g_usb.closePipe(&g_st.pipe);
    }
    g_st.open = false;
    g_st.externalFd = false;
    g_st.fd = -1;
    g_st.keepAcClaimed.store(false);
    g_st.acClaimed.store(false);
    g_st.asClaimed.store(false);
    g_st.acKernelBusy.store(false);
    g_st.acClaimErrno.store(0);
    g_st.directAudioBusy.store(false);
    g_st.lastSetVolRc.store(-999);
    g_st.lastSetVolErrno.store(0);
    g_st.volRangeRc = -999;
    g_st.volCurRc.store(-999);
    g_st.volCurDb.store(0);
    g_st.cfgDescRc = -999;
    g_st.cfgDescErrno = 0;
    g_st.acInterfaceHint = -1;
    g_st.lastClaimStage.clear();
    if (!g_st.activeFifoPath.empty()) {
        unlink(g_st.activeFifoPath.c_str());
        g_st.activeFifoPath.clear();
    }
    g_st.uacVersion = 0;
    g_st.acInterface = -1;
    g_st.clockId = 0;
    g_st.clockSelectorId = 0;
    g_st.clockSelectorPin = 1;
    g_st.featureUnitId = 0;
    g_st.allFeatureUnitIds.clear();
    g_st.acTopoSummary.clear();
    g_st.sampleRates.clear();
    g_st.altSettings.clear();
    g_st.hidMappings.clear();
    g_st.hidCandidates.clear();
    g_st.hidInterface = -1;
    g_st.hidEp = 0;
    g_st.deviceName.clear();
    g_st.productName.clear();
    g_st.hasCachedVol = false;
    g_st.cachedVolPercent = 100;
    g_st.cachedVolMuted = false;
}

// ---- ISO PCM Streaming Thread ----
void IsoThreadLoop(int fd, std::string fifoPath, int uacVersion, uint8_t outEp, uint32_t sampleRate, uint8_t channels, uint8_t subslotSize, uint8_t outInterval, uint16_t maxPkt) {
    bool isHighSpeed = (uacVersion == 2 && outInterval >= 1 && outInterval <= 4)
        || (static_cast<uint32_t>(sampleRate) * channels * subslotSize > static_cast<uint32_t>(maxPkt) * 1000u);
    uint8_t safeIv = static_cast<uint8_t>(std::max<int>(1, std::min<int>(4, outInterval)));
    uint32_t pktsPerSec = isHighSpeed ? (8000u >> (safeIv - 1)) : 1000u;
    if (pktsPerSec == 0) pktsPerSec = 1000;

    const int kNumUrbs = 8;
    const int kPktsPerUrb = (pktsPerSec >= 4000) ? 16 : 8;
    const size_t frameBytesOut = static_cast<size_t>(channels) * subslotSize;
    const size_t frameBytesIn = static_cast<size_t>(channels) * 4; // S32_LE from mpv --ao=pcm
    const size_t maxBytesPerPkt = std::max<size_t>(frameBytesOut, static_cast<size_t>((sampleRate / pktsPerSec) + 4) * frameBytesOut);
    const size_t urbBufSize = maxBytesPerPkt * kPktsPerUrb;

    struct UrbSlot {
        std::vector<uint8_t> urbMem;
        std::vector<uint8_t> dataBuf;
        bool inFlight = false;
    };
    std::vector<UrbSlot*> slots(kNumUrbs, nullptr);
    size_t urbStructSize = sizeof(struct usbdevfs_urb) + sizeof(struct usbdevfs_iso_packet_desc) * kPktsPerUrb;
    for (int i = 0; i < kNumUrbs; i++) {
        auto* s = new UrbSlot();
        s->urbMem.assign(urbStructSize, 0);
        s->dataBuf.assign(urbBufSize, 0);
        slots[i] = s;
    }

    int fifoFd = -1;
    std::vector<uint8_t> inBuf(frameBytesIn * 512, 0);
    std::vector<uint8_t> partialCarry;
    partialCarry.reserve(frameBytesIn);
    uint64_t fracAcc = 0;

    auto fillAndSubmit = [&](UrbSlot* slot) -> bool {
        struct usbdevfs_urb* urb = reinterpret_cast<struct usbdevfs_urb*>(slot->urbMem.data());
        memset(urb, 0, urbStructSize);
        urb->type = USBDEVFS_URB_TYPE_ISO;
        urb->endpoint = outEp;
        urb->flags = USBDEVFS_URB_ISO_ASAP;
        urb->number_of_packets = kPktsPerUrb;
        urb->buffer = slot->dataBuf.data();
        urb->usercontext = slot;

        size_t outOff = 0;
        for (int p = 0; p < kPktsPerUrb; p++) {
            uint32_t frames = sampleRate / pktsPerSec;
            fracAcc += (sampleRate % pktsPerSec);
            if (fracAcc >= pktsPerSec) {
                frames += 1;
                fracAcc -= pktsPerSec;
            }
            size_t needIn = frames * frameBytesIn;
            if (inBuf.size() < needIn) inBuf.resize(needIn);
            size_t got = 0;
            if (!partialCarry.empty()) {
                size_t copyCarry = std::min(partialCarry.size(), needIn);
                memcpy(inBuf.data(), partialCarry.data(), copyCarry);
                got = copyCarry;
                if (copyCarry < partialCarry.size()) {
                    partialCarry.erase(partialCarry.begin(), partialCarry.begin() + static_cast<ptrdiff_t>(copyCarry));
                } else {
                    partialCarry.clear();
                }
            }
            if (fifoFd >= 0) {
                while (got < needIn && !g_st.isoStop.load()) {
                    ssize_t r = read(fifoFd, inBuf.data() + got, needIn - got);
                    if (r > 0) got += static_cast<size_t>(r);
                    else break;
                }
            }
            size_t rem = frameBytesIn > 0 ? (got % frameBytesIn) : 0;
            if (rem > 0) {
                partialCarry.assign(inBuf.data() + (got - rem), inBuf.data() + got);
                got -= rem;
            }
            if (got < needIn) {
                memset(inBuf.data() + got, 0, needIn - got);
                g_st.isoUnderruns.fetch_add(1);
            }

            size_t pktBytes = frames * frameBytesOut;
            if (outOff + pktBytes > slot->dataBuf.size()) break;
            uint8_t* dst = slot->dataBuf.data() + outOff;
            if (subslotSize == 4) {
                memcpy(dst, inBuf.data(), pktBytes);
            } else if (subslotSize == 3) {
                for (uint32_t f = 0; f < frames * channels; f++) {
                    dst[f * 3 + 0] = inBuf[f * 4 + 1];
                    dst[f * 3 + 1] = inBuf[f * 4 + 2];
                    dst[f * 3 + 2] = inBuf[f * 4 + 3];
                }
            } else {
                for (uint32_t f = 0; f < frames * channels; f++) {
                    dst[f * 2 + 0] = inBuf[f * 4 + 2];
                    dst[f * 2 + 1] = inBuf[f * 4 + 3];
                }
            }
            urb->iso_frame_desc[p].length = static_cast<unsigned int>(pktBytes);
            outOff += pktBytes;
            g_st.isoFramesSent.fetch_add(frames);
        }
        urb->buffer_length = static_cast<int>(outOff);
        if (ioctl(fd, USBDEVFS_SUBMITURB, urb) < 0) {
            return false;
        }
        slot->inFlight = true;
        return true;
    };

    if (!fifoPath.empty()) {
        fifoFd = open(fifoPath.c_str(), O_RDONLY | O_NONBLOCK);
    }

    bool fdGone = false;
    for (int i = 0; i < kNumUrbs && !g_st.isoStop.load(); i++) {
        if (!fillAndSubmit(slots[i])) break;
    }

    while (!g_st.isoStop.load()) {
        if (fifoFd < 0 && !fifoPath.empty()) {
            fifoFd = open(fifoPath.c_str(), O_RDONLY | O_NONBLOCK);
        }
        // Drain any ISO URBs reaped by the HID thread in int-urb mode
        std::vector<struct usbdevfs_urb*> handedOff;
        {
            std::lock_guard<std::mutex> lk(g_st.urbDispatchMu);
            if (!g_st.pendingIsoReapedUrbs.empty()) {
                handedOff.swap(g_st.pendingIsoReapedUrbs);
            }
        }
        auto findIsoSlot = [&](void* ptr) -> UrbSlot* {
            for (int i = 0; i < kNumUrbs; i++) {
                if (slots[i] && slots[i]->inFlight && ptr == slots[i]->urbMem.data()) return slots[i];
            }
            return nullptr;
        };
        for (struct usbdevfs_urb* hUrb : handedOff) {
            UrbSlot* slot = findIsoSlot(hUrb);
            if (slot) {
                slot->inFlight = false;
                if (!fillAndSubmit(slot)) {
                    g_st.isoStop.store(true);
                    break;
                }
            }
        }
        if (g_st.isoStop.load()) break;

        struct pollfd pfd;
        pfd.fd = fd;
        pfd.events = POLLOUT | POLLERR;
        pfd.revents = 0;
        int pr = poll(&pfd, 1, 50);
        if (pr <= 0) continue;
        int reapedAny = 0;
        while (!g_st.isoStop.load()) {
            void* reapedPtr = nullptr;
            if (ioctl(fd, USBDEVFS_REAPURBNDELAY, &reapedPtr) != 0) {
                int re = errno;
                if (re == ENODEV || re == EBADF || re == ESHUTDOWN || re == ENXIO) {
                    fdGone = true;
                    g_st.hidDisconnected.store(true);
                    g_st.isoStop.store(true);
                }
                break;
            }
            if (!reapedPtr) break;
            reapedAny++;
            struct usbdevfs_urb* rUrb = static_cast<struct usbdevfs_urb*>(reapedPtr);
            if (reinterpret_cast<uintptr_t>(rUrb->usercontext) == kHidUrbTag) {
                std::lock_guard<std::mutex> lk(g_st.urbDispatchMu);
                g_st.pendingHidReapedUrb = rUrb;
                g_st.urbDispatchCv.notify_all();
                continue;
            }
            UrbSlot* slot = findIsoSlot(rUrb);
            if (slot) {
                slot->inFlight = false;
                if (!fillAndSubmit(slot)) {
                    g_st.isoStop.store(true);
                    break;
                }
            }
        }
        if (reapedAny == 0 && (pfd.revents & (POLLHUP | POLLNVAL))) {
            fdGone = true;
            g_st.hidDisconnected.store(true);
            g_st.isoStop.store(true);
            break;
        }
    }

    for (int i = 0; i < kNumUrbs; i++) {
        if (slots[i] && slots[i]->inFlight) {
            struct usbdevfs_urb* urb = reinterpret_cast<struct usbdevfs_urb*>(slots[i]->urbMem.data());
            ioctl(fd, USBDEVFS_DISCARDURB, urb);
        }
    }
    for (int tries = 0; tries < 60 && !fdGone; tries++) {
        bool anyLeft = false;
        for (int i = 0; i < kNumUrbs; i++) {
            if (slots[i] && slots[i]->inFlight) { anyLeft = true; break; }
        }
        if (!anyLeft) break;
        void* p = nullptr;
        if (ioctl(fd, USBDEVFS_REAPURBNDELAY, &p) != 0) {
            int re = errno;
            if (re == ENODEV || re == EBADF || re == ESHUTDOWN || re == ENXIO) {
                fdGone = true;
                break;
            }
            usleep(2000);
            continue;
        }
        if (!p) continue;
        struct usbdevfs_urb* rUrb = static_cast<struct usbdevfs_urb*>(p);
        if (reinterpret_cast<uintptr_t>(rUrb->usercontext) == kHidUrbTag) {
            std::lock_guard<std::mutex> lk(g_st.urbDispatchMu);
            g_st.pendingHidReapedUrb = rUrb;
            g_st.urbDispatchCv.notify_all();
        } else {
            for (int i = 0; i < kNumUrbs; i++) {
                if (slots[i] && slots[i]->inFlight && p == slots[i]->urbMem.data()) {
                    slots[i]->inFlight = false;
                    break;
                }
            }
        }
    }
    for (int i = 0; i < kNumUrbs; i++) {
        if (slots[i] && (!slots[i]->inFlight || fdGone)) {
            delete slots[i];
        }
    }
    if (fifoFd >= 0) close(fifoFd);
}

// ---- Async permission request context ----
struct PermReqCtx {
    napi_deferred deferred = nullptr;
    napi_threadsafe_function tsfn = nullptr;
    std::string deviceName;
};

struct PermResultMsg {
    OH_UsbManager_ErrorCode err = OH_USBMANAGER_SUCCESS;
    bool granted = false;
    std::string deviceName;
    napi_deferred deferred = nullptr;
};

void PermTsfnCallJs(napi_env env, napi_value, void*, void* data) {
    PermResultMsg* msg = static_cast<PermResultMsg*>(data);
    if (env && msg && msg->deferred) {
        std::ostringstream o;
        o << "{\"ok\":" << (msg->err == OH_USBMANAGER_SUCCESS ? "true" : "false")
          << ",\"errorCode\":" << static_cast<int>(msg->err)
          << ",\"granted\":" << (msg->granted ? "true" : "false")
          << ",\"alreadyGranted\":false"
          << ",\"deviceName\":\"" << EscapeJson(msg->deviceName) << "\"}";
        napi_value res = MakeString(env, o.str());
        napi_resolve_deferred(env, msg->deferred, res);
    }
    delete msg;
}

void OnUsbPermissionCallback(OH_UsbManager_ErrorCode errorCode, bool result, void* userContext) {
    PermReqCtx* ctx = static_cast<PermReqCtx*>(userContext);
    if (!ctx) return;
    PermResultMsg* msg = new PermResultMsg{errorCode, result, ctx->deviceName, ctx->deferred};
    if (ctx->tsfn) {
        if (napi_call_threadsafe_function(ctx->tsfn, msg, napi_tsfn_blocking) != napi_ok) {
            delete msg;
        }
        napi_release_threadsafe_function(ctx->tsfn, napi_tsfn_release);
    } else {
        delete msg;
    }
    delete ctx;
}

// ---- NAPI exports ----
napi_value ListUsbAudioDevices(napi_env env, napi_callback_info) {
    if (!EnsureUsbLoaded()) {
        std::ostringstream o;
        o << "{\"ok\":false,\"devices\":[],\"error\":\"" << EscapeJson(g_usb_load_err) << "\"}";
        return MakeString(env, o.str());
    }
    OH_UsbManager_UsbDevice* devs = nullptr;
    uint32_t count = 0;
    OH_UsbManager_ErrorCode rc = g_usb.getDeviceList(&devs, &count);
    if (rc != OH_USBMANAGER_SUCCESS) {
        std::ostringstream o;
        o << "{\"ok\":false,\"rc\":" << static_cast<int>(rc) << ",\"devices\":[]}";
        return MakeString(env, o.str());
    }

    std::ostringstream o;
    o << "{\"ok\":true,\"totalUsb\":" << count << ",\"devices\":[";
    bool first = true;
    for (uint32_t i = 0; i < count && devs; i++) {
        const auto& d = devs[i];
        bool hasAc = false, hasAs = false, hasHid = false;
        int acIface = -1, hidIface = -1;
        uint8_t hidEp = 0, hidInterval = 0;
        uint16_t hidMaxPkt = 0;
        std::vector<HidCandidate> hidList;
        std::ostringstream asArr;
        asArr << "[";
        bool firstAs = true;

        for (uint32_t c = 0; c < d.configCount && d.configs; c++) {
            const auto& cfg = d.configs[c];
            for (uint32_t j = 0; j < cfg.interfaceCount && cfg.interfaces; j++) {
                const auto& iface = cfg.interfaces[j];
                if (iface.clazz == 0x01 && iface.subClass == 0x01) {
                    hasAc = true;
                    acIface = iface.id;
                } else if (iface.clazz == 0x01 && iface.subClass == 0x02 && iface.alternateSetting > 0) {
                    hasAs = true;
                    uint8_t outEp = 0, fbEp = 0, outInt = 1;
                    uint16_t outMax = 0;
                    for (uint32_t e = 0; e < iface.endpointCount && iface.endpoints; e++) {
                        const auto& ep = iface.endpoints[e];
                        if ((ep.attributes & 0x03) == 0x01) {
                            if ((ep.address & 0x80) == 0 && outEp == 0) {
                                outEp = ep.address; outMax = ep.maxPacketSize; outInt = ep.interval;
                            } else if ((ep.address & 0x80) != 0 && fbEp == 0) {
                                fbEp = ep.address;
                            }
                        }
                    }
                    if (!firstAs) asArr << ",";
                    firstAs = false;
                    asArr << "{\"id\":" << static_cast<int>(iface.id)
                          << ",\"alt\":" << static_cast<int>(iface.alternateSetting)
                          << ",\"protocol\":" << static_cast<int>(iface.protocol)
                          << ",\"outEp\":" << static_cast<int>(outEp)
                          << ",\"outMaxPacket\":" << static_cast<int>(outMax)
                          << ",\"outInterval\":" << static_cast<int>(outInt)
                          << ",\"fbEp\":" << static_cast<int>(fbEp) << "}";
                } else if (iface.clazz == 0x03) {
                    for (uint32_t e = 0; e < iface.endpointCount && iface.endpoints; e++) {
                        const auto& ep = iface.endpoints[e];
                        if ((ep.address & 0x80) != 0 && (ep.attributes & 0x03) == 0x03) {
                            hidList.push_back(HidCandidate{iface.id, ep.address, ep.maxPacketSize, ep.interval, 0});
                            break;
                        }
                    }
                }
            }
        }
        asArr << "]";

        if (!hidList.empty()) {
            std::sort(hidList.begin(), hidList.end(), [](const HidCandidate& a, const HidCandidate& b) {
                int pa = (a.maxPacket > 0 && a.maxPacket <= 16) ? 0 : 1;
                int pb = (b.maxPacket > 0 && b.maxPacket <= 16) ? 0 : 1;
                if (pa != pb) return pa < pb;
                return a.ifaceId < b.ifaceId;
            });
            hasHid = true;
            hidIface = hidList[0].ifaceId;
            hidEp = hidList[0].ep;
            hidMaxPkt = hidList[0].maxPacket;
            hidInterval = hidList[0].interval;
        }
        std::ostringstream hidArr;
        hidArr << "[";
        for (size_t h = 0; h < hidList.size(); h++) {
            if (h > 0) hidArr << ",";
            hidArr << "{\"id\":" << hidList[h].ifaceId
                   << ",\"ep\":" << static_cast<int>(hidList[h].ep)
                   << ",\"maxPacket\":" << static_cast<int>(hidList[h].maxPacket)
                   << ",\"interval\":" << static_cast<int>(hidList[h].interval) << "}";
        }
        hidArr << "]";

        if (!hasAc && !hasAs) continue;
        std::string devName = d.name ? d.name : "";
        bool hasPerm = false;
        if (!devName.empty() && g_usb.hasPermission) {
            g_usb.hasPermission(devName.c_str(), &hasPerm);
        }
        if (!first) o << ",";
        first = false;
        o << "{\"deviceName\":\"" << EscapeJson(devName) << "\""
          << ",\"busNum\":" << static_cast<int>(d.busNum)
          << ",\"devAddress\":" << static_cast<int>(d.devAddress)
          << ",\"vendorId\":" << static_cast<int>(d.vendorId)
          << ",\"productId\":" << static_cast<int>(d.productId)
          << ",\"manufacturerName\":\"" << EscapeJson(d.manufacturerName ? d.manufacturerName : "") << "\""
          << ",\"productName\":\"" << EscapeJson(d.productName ? d.productName : "") << "\""
          << ",\"hasPermission\":" << (hasPerm ? "true" : "false")
          << ",\"hasAudioControl\":" << (hasAc ? "true" : "false")
          << ",\"hasAudioStreaming\":" << (hasAs ? "true" : "false")
          << ",\"audioControlInterface\":" << acIface
          << ",\"audioStreamingInterfaces\":" << asArr.str()
          << ",\"hasHid\":" << (hasHid ? "true" : "false")
          << ",\"hidInterfaceId\":" << hidIface
          << ",\"hidEndpoint\":" << static_cast<int>(hidEp)
          << ",\"hidMaxPacket\":" << static_cast<int>(hidMaxPkt)
          << ",\"hidInterval\":" << static_cast<int>(hidInterval)
          << ",\"hidInterfaces\":" << hidArr.str()
          << "}";
    }
    o << "]}";
    if (devs) g_usb.freeDeviceList(devs, count);
    return MakeString(env, o.str());
}

napi_value RequestUsbPermission(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    std::string devName = argc >= 1 ? ReadString(env, argv[0]) : "";

    napi_deferred deferred = nullptr;
    napi_value promise = nullptr;
    napi_create_promise(env, &deferred, &promise);

    if (!EnsureUsbLoaded()) {
        std::ostringstream o;
        o << "{\"ok\":false,\"errorCode\":-1,\"granted\":false,\"error\":\"" << EscapeJson(g_usb_load_err) << "\"}";
        napi_resolve_deferred(env, deferred, MakeString(env, o.str()));
        return promise;
    }
    if (devName.empty()) {
        napi_resolve_deferred(env, deferred, MakeString(env, "{\"ok\":false,\"errorCode\":-2,\"granted\":false,\"error\":\"deviceName empty\"}"));
        return promise;
    }

    bool already = false;
    if (g_usb.hasPermission && g_usb.hasPermission(devName.c_str(), &already) == OH_USBMANAGER_SUCCESS && already) {
        std::ostringstream o;
        o << "{\"ok\":true,\"errorCode\":0,\"granted\":true,\"alreadyGranted\":true,\"deviceName\":\"" << EscapeJson(devName) << "\"}";
        napi_resolve_deferred(env, deferred, MakeString(env, o.str()));
        return promise;
    }

    napi_value resourceName = MakeString(env, "ohos_usb_perm");
    napi_threadsafe_function tsfn = nullptr;
    if (napi_create_threadsafe_function(env, nullptr, nullptr, resourceName, 0, 1, nullptr, nullptr, nullptr, PermTsfnCallJs, &tsfn) != napi_ok) {
        napi_resolve_deferred(env, deferred, MakeString(env, "{\"ok\":false,\"errorCode\":-3,\"granted\":false,\"error\":\"create TSFN failed\"}"));
        return promise;
    }

    PermReqCtx* ctx = new PermReqCtx{deferred, tsfn, devName};
    OH_UsbManager_ErrorCode rc = g_usb.requestPermission(devName.c_str(), OnUsbPermissionCallback, ctx);
    if (rc != OH_USBMANAGER_SUCCESS) {
        napi_release_threadsafe_function(tsfn, napi_tsfn_abort);
        delete ctx;
        std::ostringstream o;
        o << "{\"ok\":false,\"errorCode\":" << static_cast<int>(rc) << ",\"granted\":false,\"deviceName\":\"" << EscapeJson(devName) << "\"}";
        napi_resolve_deferred(env, deferred, MakeString(env, o.str()));
    }
    return promise;
}


std::string FinishOpenExclusiveLocked(napi_env env, napi_value jsHidCb, const std::string& devName, const std::string& prodName, uint16_t vendorId, uint16_t productId, int32_t fd, bool claimAc) {
#ifdef USBDEVFS_FORBID_SUSPEND
    if (fd >= 0) ioctl(fd, USBDEVFS_FORBID_SUSPEND, nullptr);
#endif
    g_st.acKernelBusy.store(false);
    g_st.keepAcClaimed.store(claimAc);
    g_st.cfgDescRc = -999;
    g_st.cfgDescErrno = 0;
    g_st.lastClaimStage.clear();
    // Read + parse the USB Configuration Descriptor (with retries), then claim AC first, then query.
    ReadAndParseConfigDescriptorLocked(fd);
    if (claimAc && g_st.acInterface >= 0) {
        EnsureAcClaimedLocked(false);
    }
    QuerySampleRates(fd, g_st);
    QueryFeatureUnitVolumeRange(fd, g_st);

    // Prioritize low-packet-size HID interfaces (Consumer Control is typically 1..8 bytes, Vendor HID is 64 bytes)
    std::sort(g_st.hidCandidates.begin(), g_st.hidCandidates.end(), [](const HidCandidate& a, const HidCandidate& b) {
        int pa = (a.maxPacket > 0 && a.maxPacket <= 16) ? 0 : 1;
        int pb = (b.maxPacket > 0 && b.maxPacket <= 16) ? 0 : 1;
        if (pa != pb) return pa < pb;
        return a.ifaceId < b.ifaceId;
    });

    // Claim the best HID interface: fetch GET_DESCRIPTOR(0x2200) FIRST, before SET_IDLE!
    g_st.hidMappings.clear();
    ResetHidDiag();
    HidCandidate chosenHid{};
    bool hidClaimedOk = false;
    std::vector<HidConsumerMapping> chosenMappings;
    HidCandidate fallbackHid{};
    bool hasFallback = false;

    for (const auto& cand : g_st.hidCandidates) {
        if (cand.ifaceId < 0 || cand.ep == 0) continue;
        if (DisconnectAndClaim(fd, static_cast<unsigned int>(cand.ifaceId)) != 0) {
            g_st.hidLastErrno.store(errno);
            continue;
        }
        unsigned int epArg = cand.ep;
        ioctl(fd, USBDEVFS_CLEAR_HALT, &epArg);

        uint16_t wantLen = (cand.descLen > 0 && cand.descLen <= 1024) ? cand.descLen : 256;
        uint8_t rptDesc[1024] = {0};
        int rn = UsbControl(fd, 0x81, 0x06, 0x2200, static_cast<uint16_t>(cand.ifaceId), rptDesc, wantLen, 150);
        if (rn < 0 && (errno == EOVERFLOW || errno == EPIPE) && wantLen != 1024) {
            rn = UsbControl(fd, 0x81, 0x06, 0x2200, static_cast<uint16_t>(cand.ifaceId), rptDesc, sizeof(rptDesc), 150);
        }
        std::vector<HidConsumerMapping> parsedMap;
        if (rn > 0) {
            ParseHidReportDescriptor(rptDesc, static_cast<size_t>(rn), parsedMap);
        }
        if (!parsedMap.empty()) {
            chosenHid = cand;
            chosenMappings = std::move(parsedMap);
            hidClaimedOk = true;
            break;
        }
        if (!hasFallback) {
            fallbackHid = cand;
            hasFallback = true;
        }
        if (g_st.hidCandidates.size() > 1) {
            ReleaseIface(fd, cand.ifaceId, true);
        } else {
            chosenHid = cand;
            hidClaimedOk = true;
        }
    }

    if (!hidClaimedOk && hasFallback) {
        if (DisconnectAndClaim(fd, static_cast<unsigned int>(fallbackHid.ifaceId)) == 0) {
            unsigned int epArg = fallbackHid.ep;
            ioctl(fd, USBDEVFS_CLEAR_HALT, &epArg);
            chosenHid = fallbackHid;
            hidClaimedOk = true;
        } else {
            g_st.hidLastErrno.store(errno);
        }
    }

    if (jsHidCb) {
        napi_valuetype vt = napi_undefined;
        napi_typeof(env, jsHidCb, &vt);
        if (vt == napi_function) {
            napi_value resName = MakeString(env, "ohos_usb_hid");
            std::lock_guard<std::mutex> tlk(g_st.hidTsfnMu);
            if (g_st.hidTsfn) {
                napi_release_threadsafe_function(g_st.hidTsfn, napi_tsfn_release);
                g_st.hidTsfn = nullptr;
            }
            napi_create_threadsafe_function(env, jsHidCb, nullptr, resName, 0, 1, nullptr, nullptr, nullptr, HidTsfnCallJs, &g_st.hidTsfn);
        }
    }
    EnsureSysVolMonitorStarted();
    if (g_st.acClaimed.load()) {
        NotifySysVolAcChanged();
    }

    if (hidClaimedOk && chosenHid.ifaceId >= 0 && chosenHid.ep != 0) {
        g_st.hidInterface = chosenHid.ifaceId;
        g_st.hidEp = chosenHid.ep;
        g_st.hidMaxPacket = chosenHid.maxPacket > 0 ? chosenHid.maxPacket : 8;
        g_st.hidInterval = chosenHid.interval;
        g_st.hidDescLen = chosenHid.descLen;
        g_st.hidMappings = std::move(chosenMappings);
        g_st.hidClaimed.store(true);
        SetHidMode("starting");
        // Best-effort SET_IDLE(0,0) AFTER GET_DESCRIPTOR(0x2200), then proven-working non-fatal GET_REPORT warm-up
        int idleRc = UsbControl(fd, 0x21, 0x0A, 0x0000, static_cast<uint16_t>(g_st.hidInterface), nullptr, 0, 100);
        g_st.hidSetIdleRc.store(idleRc);
        uint8_t probeBuf[16] = {0};
        uint16_t probeLen = static_cast<uint16_t>(std::min<uint16_t>(g_st.hidMaxPacket > 0 ? g_st.hidMaxPacket : 8, sizeof(probeBuf)));
        int grRc = UsbControl(fd, 0xA1, 0x01, 0x0100, static_cast<uint16_t>(g_st.hidInterface), probeBuf, probeLen, 100);
        g_st.hidGetReportRc.store(grRc);

        g_st.hidStop.store(false);
        g_st.hidThread = std::thread(HidThreadLoop, fd, g_st.hidInterface, g_st.hidEp, g_st.hidMaxPacket, devName, g_st.hidMappings);
    } else if (!g_st.hidCandidates.empty()) {
        SetHidMode("claim-failed");
    }

    std::ostringstream rs;
    rs << "[";
    for (size_t i = 0; i < g_st.sampleRates.size(); i++) {
        if (i > 0) rs << ",";
        rs << g_st.sampleRates[i];
    }
    rs << "]";
    std::string mode, lastHex, nonZeroHex;
    GetHidDiagStrings(mode, lastHex, nonZeroHex);

    std::ostringstream o;
    o << "{\"ok\":true"
      << ",\"deviceName\":\"" << EscapeJson(devName) << "\""
      << ",\"productName\":\"" << EscapeJson(prodName) << "\""
      << ",\"vendorId\":" << static_cast<int>(vendorId)
      << ",\"productId\":" << static_cast<int>(productId)
      << ",\"uacVersion\":" << g_st.uacVersion
      << ",\"sampleRates\":" << rs.str()
      << ",\"altSettingsCount\":" << g_st.altSettings.size()
      << ",\"acInterface\":" << g_st.acInterface
      << ",\"cfgDescRc\":" << g_st.cfgDescRc
      << ",\"cfgDescErrno\":" << g_st.cfgDescErrno
      << ",\"claimStage\":\"" << EscapeJson(g_st.lastClaimStage) << "\""
      << ",\"hasClockSource\":" << (g_st.clockId != 0 ? "true" : "false")
      << ",\"clockId\":" << static_cast<int>(g_st.clockId)
      << ",\"hasFeatureUnit\":" << (g_st.featureUnitId != 0 ? "true" : "false")
      << ",\"featureUnitId\":" << static_cast<int>(g_st.featureUnitId)
      << ",\"acClaimed\":" << (g_st.acClaimed.load() ? "true" : "false")
      << ",\"keepAcClaimed\":" << (g_st.keepAcClaimed.load() ? "true" : "false")
      << ",\"volMinDb\":" << static_cast<int>(g_st.volMinDb)
      << ",\"volMaxDb\":" << static_cast<int>(g_st.volMaxDb)
      << ",\"volResDb\":" << static_cast<int>(g_st.volResDb)
      << ",\"volCurDb\":" << static_cast<int>(g_st.volCurDb.load())
      << ",\"volRangeRc\":" << g_st.volRangeRc
      << ",\"volCurRc\":" << g_st.volCurRc.load()
      << ",\"hidClaimed\":" << (g_st.hidClaimed.load() ? "true" : "false")
      << ",\"hidInterfaceId\":" << g_st.hidInterface
      << ",\"hidEndpoint\":" << static_cast<int>(g_st.hidEp)
      << ",\"hidUsageCount\":" << g_st.hidMappings.size()
      << ",\"hidMode\":\"" << EscapeJson(mode) << "\""
      << ",\"hidSetIdleRc\":" << g_st.hidSetIdleRc.load()
      << ",\"hidGetReportRc\":" << g_st.hidGetReportRc.load()
      << ",\"hidDisconnected\":" << (g_st.hidDisconnected.load() ? "true" : "false")
      << ",\"hidLastErrno\":" << g_st.hidLastErrno.load()
      << ",\"externalFd\":" << (g_st.externalFd ? "true" : "false")
      << ",\"fd\":" << fd << "}";
    return o.str();
}

napi_value OpenExclusiveDeviceWithFd(napi_env env, napi_callback_info info) {
    size_t argc = 7;
    napi_value argv[7];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    if (argc < 5) {
        return MakeString(env, "{\"ok\":false,\"error\":\"invalid arguments\"}");
    }
    std::string devName = ReadString(env, argv[0]);
    std::string prodName = ReadString(env, argv[1]);
    int64_t vid = 0, pid = 0, fd64 = -1;
    napi_get_value_int64(env, argv[2], &vid);
    napi_get_value_int64(env, argv[3], &pid);
    napi_get_value_int64(env, argv[4], &fd64);
    napi_value jsHidCb = (argc >= 6) ? argv[5] : nullptr;
    bool claimAc = false;
    if (argc >= 7) {
        napi_valuetype vt = napi_undefined;
        napi_typeof(env, argv[6], &vt);
        if (vt == napi_boolean) napi_get_value_bool(env, argv[6], &claimAc);
    }
    if (fd64 < 0) {
        return MakeString(env, "{\"ok\":false,\"error\":\"invalid fd\"}");
    }

    std::unique_lock<std::mutex> lk(g_st.mu);
    for (int attempt = 0; attempt < 2; attempt++) {
        bool directActive = false;
        {
            std::lock_guard<std::mutex> dlk(g_direct.mu);
            directActive = (g_direct.state == "starting" || g_direct.state == "playing");
        }
        if (g_st.open && g_st.deviceName == devName && g_st.fd == static_cast<int32_t>(fd64) && !g_st.hidDisconnected.load() && directActive) {
            std::ostringstream o;
            o << "{\"ok\":true,\"alreadyOpen\":true,\"directBusy\":true,\"deviceName\":\"" << EscapeJson(g_st.deviceName) << "\"}";
            return MakeString(env, o.str());
        }
        if (g_st.open && g_st.deviceName == devName && g_st.fd == static_cast<int32_t>(fd64) && !g_st.hidDisconnected.load() && !g_st.directAudioBusy.load()) {
            break;
        }
        lk.unlock();
        StopDirectExternal();
        lk.lock();
    }
    if (g_st.open && g_st.deviceName == devName && g_st.fd == static_cast<int32_t>(fd64) && !g_st.hidDisconnected.load()) {
        if (claimAc) {
            g_st.keepAcClaimed.store(true);
            if (!g_st.acClaimed.load()) EnsureAcClaimedLocked(true);
        }
        std::ostringstream rs;
        rs << "[";
        for (size_t i = 0; i < g_st.sampleRates.size(); i++) {
            if (i > 0) rs << ",";
            rs << g_st.sampleRates[i];
        }
        rs << "]";
        std::string mode, lastHex, nonZeroHex;
        GetHidDiagStrings(mode, lastHex, nonZeroHex);
        std::ostringstream o;
        o << "{\"ok\":true,\"alreadyOpen\":true,\"deviceName\":\"" << EscapeJson(g_st.deviceName)
          << "\",\"productName\":\"" << EscapeJson(g_st.productName)
          << "\",\"vendorId\":" << static_cast<int>(g_st.vendorId)
          << ",\"productId\":" << static_cast<int>(g_st.productId)
          << ",\"uacVersion\":" << g_st.uacVersion
          << ",\"sampleRates\":" << rs.str()
          << ",\"altSettingsCount\":" << g_st.altSettings.size()
          << ",\"hasClockSource\":" << (g_st.clockId != 0 ? "true" : "false")
          << ",\"clockId\":" << static_cast<int>(g_st.clockId)
          << ",\"hasFeatureUnit\":" << (g_st.featureUnitId != 0 ? "true" : "false")
          << ",\"featureUnitId\":" << static_cast<int>(g_st.featureUnitId)
          << ",\"acClaimed\":" << (g_st.acClaimed.load() ? "true" : "false")
          << ",\"keepAcClaimed\":" << (g_st.keepAcClaimed.load() ? "true" : "false")
          << ",\"volMinDb\":" << static_cast<int>(g_st.volMinDb)
          << ",\"volMaxDb\":" << static_cast<int>(g_st.volMaxDb)
          << ",\"volResDb\":" << static_cast<int>(g_st.volResDb)
          << ",\"volCurDb\":" << static_cast<int>(g_st.volCurDb.load())
          << ",\"volRangeRc\":" << g_st.volRangeRc
          << ",\"volCurRc\":" << g_st.volCurRc.load()
          << ",\"hidClaimed\":" << (g_st.hidClaimed.load() ? "true" : "false")
          << ",\"hidInterfaceId\":" << g_st.hidInterface
          << ",\"hidEndpoint\":" << static_cast<int>(g_st.hidEp)
          << ",\"hidUsageCount\":" << g_st.hidMappings.size()
          << ",\"hidMode\":\"" << EscapeJson(mode) << "\""
          << ",\"hidDisconnected\":" << (g_st.hidDisconnected.load() ? "true" : "false")
          << ",\"hidKernelRebound\":" << (g_st.hidKernelRebound.load() ? "true" : "false")
          << ",\"externalFd\":true"
          << ",\"fd\":" << g_st.fd << "}";
        return MakeString(env, o.str());
    }
    CloseExclusiveLocked();

    g_st.open = true;
    g_st.externalFd = true;
    g_st.pipe = OH_UsbManager_UsbPipe{0, 0};
    g_st.fd = static_cast<int32_t>(fd64);
    g_st.vendorId = static_cast<uint16_t>(vid & 0xFFFF);
    g_st.productId = static_cast<uint16_t>(pid & 0xFFFF);
    g_st.deviceName = devName;
    g_st.productName = prodName;
    g_st.hidCandidates.clear();
    return MakeString(env, FinishOpenExclusiveLocked(env, jsHidCb, devName, prodName, g_st.vendorId, g_st.productId, g_st.fd, claimAc));
}

napi_value OpenExclusiveDevice(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    std::string devName = argc >= 1 ? ReadString(env, argv[0]) : "";
    napi_value jsHidCb = (argc >= 2) ? argv[1] : nullptr;
    bool claimAc = false;
    if (argc >= 3) {
        napi_valuetype vt = napi_undefined;
        napi_typeof(env, argv[2], &vt);
        if (vt == napi_boolean) napi_get_value_bool(env, argv[2], &claimAc);
    }

    if (!EnsureUsbLoaded() || !g_usb.connectDevice || !g_usb.getFileDescriptor) {
        return MakeString(env, "{\"ok\":false,\"error\":\"OH_UsbManager connect symbols unavailable\"}");
    }

    std::unique_lock<std::mutex> lk(g_st.mu);
    for (int attempt = 0; attempt < 2; attempt++) {
        bool directActive = false;
        {
            std::lock_guard<std::mutex> dlk(g_direct.mu);
            directActive = (g_direct.state == "starting" || g_direct.state == "playing");
        }
        if (g_st.open && g_st.deviceName == devName && !g_st.hidDisconnected.load() && directActive) {
            std::ostringstream o;
            o << "{\"ok\":true,\"alreadyOpen\":true,\"directBusy\":true,\"deviceName\":\"" << EscapeJson(g_st.deviceName) << "\",\"acClaimed\":" << (g_st.acClaimed.load() ? "true" : "false") << ",\"hidClaimed\":" << (g_st.hidClaimed.load() ? "true" : "false") << "}";
            return MakeString(env, o.str());
        }
        if (g_st.open && g_st.deviceName == devName && !g_st.hidDisconnected.load() && !g_st.directAudioBusy.load()) {
            break;
        }
        lk.unlock();
        StopDirectExternal();
        lk.lock();
    }

    if (g_st.open && g_st.deviceName == devName && !g_st.hidDisconnected.load()) {
        if (claimAc) {
            g_st.keepAcClaimed.store(true);
            if (!g_st.acClaimed.load()) {
                EnsureAcClaimedLocked(true);
            }
        }
        std::ostringstream rs;
        rs << "[";
        for (size_t i = 0; i < g_st.sampleRates.size(); i++) {
            if (i > 0) rs << ",";
            rs << g_st.sampleRates[i];
        }
        rs << "]";
        std::string mode, lastHex, nonZeroHex;
        GetHidDiagStrings(mode, lastHex, nonZeroHex);
        std::ostringstream o;
        o << "{\"ok\":true,\"alreadyOpen\":true,\"deviceName\":\"" << EscapeJson(g_st.deviceName)
          << "\",\"productName\":\"" << EscapeJson(g_st.productName)
          << "\",\"uacVersion\":" << g_st.uacVersion
          << ",\"sampleRates\":" << rs.str()
          << ",\"altSettingsCount\":" << g_st.altSettings.size()
          << ",\"hasClockSource\":" << (g_st.clockId != 0 ? "true" : "false")
          << ",\"clockId\":" << static_cast<int>(g_st.clockId)
          << ",\"hasFeatureUnit\":" << (g_st.featureUnitId != 0 ? "true" : "false")
          << ",\"featureUnitId\":" << static_cast<int>(g_st.featureUnitId)
          << ",\"acClaimed\":" << (g_st.acClaimed.load() ? "true" : "false")
      << ",\"keepAcClaimed\":" << (g_st.keepAcClaimed.load() ? "true" : "false")
          << ",\"volMinDb\":" << static_cast<int>(g_st.volMinDb)
          << ",\"volMaxDb\":" << static_cast<int>(g_st.volMaxDb)
          << ",\"volResDb\":" << static_cast<int>(g_st.volResDb)
          << ",\"volCurDb\":" << static_cast<int>(g_st.volCurDb.load())
          << ",\"volRangeRc\":" << g_st.volRangeRc
          << ",\"volCurRc\":" << g_st.volCurRc.load()
          << ",\"hidClaimed\":" << (g_st.hidClaimed.load() ? "true" : "false")
          << ",\"hidEndpoint\":" << static_cast<int>(g_st.hidEp)
          << ",\"hidUsageCount\":" << g_st.hidMappings.size()
          << ",\"hidMode\":\"" << EscapeJson(mode) << "\""
          << ",\"hidDisconnected\":" << (g_st.hidDisconnected.load() ? "true" : "false")
          << ",\"hidKernelRebound\":" << (g_st.hidKernelRebound.load() ? "true" : "false")
          << ",\"hidSetIdleRc\":" << g_st.hidSetIdleRc.load()
          << ",\"hidGetReportRc\":" << g_st.hidGetReportRc.load()
          << ",\"fd\":" << g_st.fd << "}";
        return MakeString(env, o.str());
    }
    CloseExclusiveLocked();

    OH_UsbManager_UsbDevice* devs = nullptr;
    uint32_t count = 0;
    if (g_usb.getDeviceList(&devs, &count) != OH_USBMANAGER_SUCCESS || !devs) {
        return MakeString(env, "{\"ok\":false,\"error\":\"GetUsbDeviceList failed\"}");
    }
    int foundIdx = -1;
    uint16_t vendorId = 0, productId = 0;
    int acHint = -1;
    std::vector<HidCandidate> hidCandidates;
    std::string prodName;
    for (uint32_t i = 0; i < count; i++) {
        const auto& d = devs[i];
        std::string n = d.name ? d.name : "";
        if (n == devName) {
            foundIdx = static_cast<int>(i);
            vendorId = d.vendorId;
            productId = d.productId;
            prodName = d.productName ? d.productName : "";
            for (uint32_t c = 0; c < d.configCount && d.configs; c++) {
                const auto& cfg = d.configs[c];
                for (uint32_t j = 0; j < cfg.interfaceCount && cfg.interfaces; j++) {
                    const auto& iface = cfg.interfaces[j];
                    if (iface.clazz == 0x01 && iface.subClass == 0x01 && acHint < 0) {
                        acHint = static_cast<int>(iface.id);
                    }
                    if (iface.clazz == 0x03) {
                        for (uint32_t e = 0; e < iface.endpointCount && iface.endpoints; e++) {
                            const auto& ep = iface.endpoints[e];
                            if ((ep.address & 0x80) != 0 && (ep.attributes & 0x03) == 0x03) {
                                hidCandidates.push_back(HidCandidate{iface.id, ep.address, ep.maxPacketSize, ep.interval, 0});
                                break;
                            }
                        }
                    }
                }
            }
            break;
        }
    }
    if (foundIdx < 0) {
        g_usb.freeDeviceList(devs, count);
        return MakeString(env, "{\"ok\":false,\"error\":\"usb device not found\"}");
    }

    OH_UsbManager_UsbPipe pipe{0, 0};
    OH_UsbManager_ErrorCode rc = g_usb.connectDevice(&devs[foundIdx], &pipe);
    g_usb.freeDeviceList(devs, count);
    if (rc != OH_USBMANAGER_SUCCESS) {
        std::ostringstream o;
        o << "{\"ok\":false,\"rc\":" << static_cast<int>(rc) << ",\"error\":\"ConnectDevice failed\"}";
        return MakeString(env, o.str());
    }

    int32_t fd = -1;
    rc = g_usb.getFileDescriptor(&pipe, &fd);
    if (rc != OH_USBMANAGER_SUCCESS || fd < 0) {
        if (g_usb.closePipe) g_usb.closePipe(&pipe);
        std::ostringstream o;
        o << "{\"ok\":false,\"rc\":" << static_cast<int>(rc) << ",\"error\":\"GetFileDescriptor failed\"}";
        return MakeString(env, o.str());
    }

    g_st.open = true;
    g_st.pipe = pipe;
    g_st.fd = fd;
    g_st.vendorId = vendorId;
    g_st.productId = productId;
    g_st.deviceName = devName;
    g_st.productName = prodName;
    g_st.hidCandidates = hidCandidates;
    g_st.hidInterface = -1;
    g_st.hidEp = 0;
    g_st.hidMaxPacket = 8;
    g_st.hidInterval = 4;
    g_st.externalFd = false;
    g_st.hidDescLen = 0;
    g_st.acInterfaceHint = acHint;
    return MakeString(env, FinishOpenExclusiveLocked(env, jsHidCb, devName, prodName, vendorId, productId, fd, claimAc));
}

napi_value StartPcmIsoStream(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value argv[4];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    std::string fifoPath = argc >= 1 ? ReadString(env, argv[0]) : "";
    int64_t sr = 48000, ch = 2, bits = 32;
    if (argc >= 2) napi_get_value_int64(env, argv[1], &sr);
    if (argc >= 3) napi_get_value_int64(env, argv[2], &ch);
    if (argc >= 4) napi_get_value_int64(env, argv[3], &bits);
    if (sr <= 0) sr = 48000;
    if (ch <= 0 || ch > 8) ch = 2;
    if (bits <= 0) bits = 32;

    StopDirectExternal();
    std::lock_guard<std::mutex> lk(g_st.mu);
    if (!g_st.open || g_st.fd < 0) {
        return MakeString(env, "{\"ok\":false,\"stage\":\"not_open\",\"error\":\"exclusive device not opened\"}");
    }
    StopIsoLocked();

    const AltSettingInfo* best = SelectBestPcmAlt(g_st.altSettings, g_st.uacVersion, static_cast<uint8_t>(ch), static_cast<uint8_t>(bits), static_cast<uint32_t>(sr), g_st.fd, g_st.vendorId);
    if (!best) {
        return MakeString(env, "{\"ok\":false,\"stage\":\"no_altsetting\",\"error\":\"no valid PCM AudioStreaming altSetting found (DSD filtered)\"}");
    }

    if (g_st.acInterface >= 0) {
        if (DisconnectAndClaim(g_st.fd, static_cast<unsigned int>(g_st.acInterface)) == 0) {
            g_st.acClaimed.store(true);
            g_st.acKernelBusy.store(false);
        } else {
            int e = errno;
            std::ostringstream o;
            o << "{\"ok\":false,\"stage\":\"claim_ac\",\"errno\":" << e << ",\"error\":\"" << EscapeJson(strerror(e)) << "\"}";
            return MakeString(env, o.str());
        }
    }

    if (DisconnectAndClaim(g_st.fd, static_cast<unsigned int>(best->ifaceId)) != 0) {
        int e = errno;
        StopIsoLocked();
        std::ostringstream o;
        o << "{\"ok\":false,\"stage\":\"claim_as\",\"errno\":" << e << ",\"error\":\"" << EscapeJson(strerror(e)) << "\"}";
        return MakeString(env, o.str());
    }
    g_st.asClaimed.store(true);
    g_st.activeAsInterface = best->ifaceId;

    struct usbdevfs_setinterface si;
    si.interface = static_cast<unsigned int>(best->ifaceId);
    si.altsetting = static_cast<unsigned int>(best->altSetting);
    if (ioctl(g_st.fd, USBDEVFS_SETINTERFACE, &si) != 0) {
        int e = errno;
        StopIsoLocked();
        std::ostringstream o;
        o << "{\"ok\":false,\"stage\":\"set_interface\",\"errno\":" << e << ",\"error\":\"" << EscapeJson(strerror(e)) << "\"}";
        return MakeString(env, o.str());
    }
    g_st.activeAltSetting = best->altSetting;

    // Lock DAC hardware sample rate
    if (g_st.uacVersion == 2 && g_st.clockId != 0 && g_st.acInterface >= 0) {
        uint8_t rateBytes[4] = {
            static_cast<uint8_t>(sr & 0xFF),
            static_cast<uint8_t>((sr >> 8) & 0xFF),
            static_cast<uint8_t>((sr >> 16) & 0xFF),
            static_cast<uint8_t>((sr >> 24) & 0xFF),
        };
        uint16_t wIndex = static_cast<uint16_t>((g_st.clockId << 8) | (g_st.acInterface & 0xFF));
        UsbControl(g_st.fd, 0x21, 0x01, 0x0100, wIndex, rateBytes, 4, 500);
    } else {
        uint8_t rateBytes[3] = {
            static_cast<uint8_t>(sr & 0xFF),
            static_cast<uint8_t>((sr >> 8) & 0xFF),
            static_cast<uint8_t>((sr >> 16) & 0xFF),
        };
        UsbControl(g_st.fd, 0x22, 0x01, 0x0100, best->outEp, rateBytes, 3, 500);
    }

    if (!fifoPath.empty()) {
        unlink(fifoPath.c_str());
        mkfifo(fifoPath.c_str(), 0600);
    }

    g_st.activeSampleRate = static_cast<uint32_t>(sr);
    g_st.activeChannels = static_cast<uint8_t>(best->channels > 0 ? best->channels : ch);
    g_st.activeBitDepth = best->bitResolution > 0 ? best->bitResolution : static_cast<uint8_t>(bits);
    g_st.activeSubslotSize = (best->subslotSize >= 2 && best->subslotSize <= 4) ? best->subslotSize : 4;
    g_st.activeOutEp = best->outEp;
    g_st.activeFifoPath = fifoPath;
    g_st.isoFramesSent.store(0);
    g_st.isoUnderruns.store(0);
    g_st.isoStop.store(false);
    g_st.legacyIsoActive.store(true);

    g_st.isoThread = std::thread(
        IsoThreadLoop,
        g_st.fd,
        fifoPath,
        g_st.uacVersion,
        best->outEp,
        g_st.activeSampleRate,
        g_st.activeChannels,
        g_st.activeSubslotSize,
        best->outInterval,
        best->outMaxPacket
    );

    std::ostringstream o;
    o << "{\"ok\":true"
      << ",\"sampleRate\":" << g_st.activeSampleRate
      << ",\"channels\":" << static_cast<int>(g_st.activeChannels)
      << ",\"bitDepth\":" << static_cast<int>(g_st.activeBitDepth)
      << ",\"subslotSize\":" << static_cast<int>(g_st.activeSubslotSize)
      << ",\"altSetting\":" << g_st.activeAltSetting
      << ",\"outEp\":" << static_cast<int>(g_st.activeOutEp)
      << ",\"fifoPath\":\"" << EscapeJson(fifoPath) << "\"}";
    return MakeString(env, o.str());
}

napi_value StopPcmIsoStream(napi_env env, napi_callback_info) {
    std::lock_guard<std::mutex> lk(g_st.mu);
    StopIsoLocked();
    return MakeString(env, "{\"ok\":true}");
}

napi_value ClaimAudioControl(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    bool claim = false;
    if (argc >= 1) napi_get_value_bool(env, argv[0], &claim);

    std::lock_guard<std::mutex> lk(g_st.mu);
    g_st.keepAcClaimed.store(claim);
    bool ok = false;
    if (claim) {
        ok = EnsureAcClaimedLocked(true);
        EnsureSysVolMonitorStarted();
        if (ok && g_st.acClaimed.load()) {
            NotifySysVolAcChanged();
        }
        if (ok && g_st.acClaimed.load() && g_st.hasCachedVol) {
            int rcM = -1, errM = 0, rcMu = 0, errMu = 0;
            int16_t dbV = 0;
            ApplyHwVolumeLocked(g_st.cachedVolPercent, true, g_st.cachedVolMuted, rcM, errM, rcMu, errMu, dbV);
        }
    } else {
        if (!g_st.asClaimed.load() && !g_st.directAudioBusy.load() && g_st.acClaimed.load() && g_st.fd >= 0 && g_st.acInterface >= 0) {
            ReleaseIface(g_st.fd, g_st.acInterface, true);
            g_st.acClaimed.store(false);
            g_st.acKernelBusy.store(false);
        }
        ok = true;
    }
    std::ostringstream o;
    o << "{\"ok\":" << (ok ? "true" : "false")
      << ",\"stage\":\"" << EscapeJson(g_st.lastClaimStage) << "\""
      << ",\"open\":" << (g_st.open ? "true" : "false")
      << ",\"acInterface\":" << g_st.acInterface
      << ",\"altSettingsCount\":" << g_st.altSettings.size()
      << ",\"uacVersion\":" << g_st.uacVersion
      << ",\"cfgDescRc\":" << g_st.cfgDescRc
      << ",\"cfgDescErrno\":" << g_st.cfgDescErrno
      << ",\"acClaimed\":" << (g_st.acClaimed.load() ? "true" : "false")
      << ",\"acClaimErrno\":" << g_st.acClaimErrno.load()
      << ",\"volMinDb\":" << static_cast<int>(g_st.volMinDb)
      << ",\"volMaxDb\":" << static_cast<int>(g_st.volMaxDb)
      << ",\"volResDb\":" << static_cast<int>(g_st.volResDb)
      << ",\"volCurDb\":" << static_cast<int>(g_st.volCurDb.load())
      << ",\"volRangeRc\":" << g_st.volRangeRc
      << ",\"volCurRc\":" << g_st.volCurRc.load() << "}";
    return MakeString(env, o.str());
}

napi_value SetHardwareVolume(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    int64_t percent = 100;
    if (argc >= 1) napi_get_value_int64(env, argv[0], &percent);
    percent = std::max<int64_t>(0, std::min<int64_t>(100, percent));
    bool hasMutedArg = false;
    bool muted = (percent == 0);
    if (argc >= 2) {
        napi_valuetype vt = napi_undefined;
        napi_typeof(env, argv[1], &vt);
        if (vt == napi_boolean) {
            napi_get_value_bool(env, argv[1], &muted);
            hasMutedArg = true;
        }
    }

    std::lock_guard<std::mutex> lk(g_st.mu);
    if (!g_st.open || g_st.fd < 0 || g_st.featureUnitId == 0 || g_st.acInterface < 0) {
        g_st.cachedVolPercent = static_cast<int>(percent);
        g_st.cachedVolMuted = muted;
        g_st.hasCachedVol = true;
        return MakeString(env, "{\"ok\":false,\"supported\":false}");
    }
    if (!g_st.acClaimed.load() && g_st.keepAcClaimed.load()) {
        EnsureAcClaimedLocked(true);
    }
    if (!g_st.acClaimed.load() && g_st.acKernelBusy.load()) {
        g_st.cachedVolPercent = static_cast<int>(percent);
        g_st.cachedVolMuted = muted;
        g_st.hasCachedVol = true;
        int ce = g_st.acClaimErrno.load();
        g_st.lastSetVolRc.store(-1);
        g_st.lastSetVolErrno.store(ce != 0 ? ce : EBUSY);
        std::ostringstream o;
        o << "{\"ok\":false,\"supported\":true,\"acClaimed\":false,\"acClaimErrno\":" << ce
          << ",\"reason\":\"ac_owned_by_kernel\",\"percent\":"
          << percent << ",\"muted\":" << (muted ? "true" : "false") << "}";
        return MakeString(env, o.str());
    }
    bool prevMuted = g_st.cachedVolMuted;
    int rcMaster = -1, errnoMaster = 0, rcMute = 0, errnoMute = 0;
    int16_t dbVal = 0;
    bool ok = ApplyHwVolumeLocked(static_cast<int>(percent), hasMutedArg || prevMuted, muted, rcMaster, errnoMaster, rcMute, errnoMute, dbVal);
    g_st.lastSetVolRc.store(rcMaster);
    g_st.lastSetVolErrno.store(errnoMaster);
    g_st.cachedVolPercent = static_cast<int>(percent);
    g_st.cachedVolMuted = muted;
    g_st.hasCachedVol = true;
    std::ostringstream o;
    o << "{\"ok\":" << (ok ? "true" : "false")
      << ",\"supported\":true"
      << ",\"acClaimed\":" << (g_st.acClaimed.load() ? "true" : "false")
      << ",\"acClaimErrno\":" << g_st.acClaimErrno.load()
      << ",\"keepAcClaimed\":" << (g_st.keepAcClaimed.load() ? "true" : "false")
      << ",\"reason\":\"" << ((!ok && !g_st.acClaimed.load()) ? "ac_owned_by_kernel" : "") << "\""
      << ",\"dbVal\":" << static_cast<int>(dbVal)
      << ",\"rc\":" << rcMaster
      << ",\"rcMaster\":" << rcMaster
      << ",\"errnoMaster\":" << errnoMaster
      << ",\"rcMute\":" << rcMute
      << ",\"errnoMute\":" << errnoMute
      << ",\"percent\":" << percent
      << ",\"muted\":" << (muted ? "true" : "false") << "}";
    return MakeString(env, o.str());
}

napi_value CloseExclusiveDevice(napi_env env, napi_callback_info) {
    StopDirectExternal();
    std::lock_guard<std::mutex> lk(g_st.mu);
    CloseExclusiveLocked();
    return MakeString(env, "{\"ok\":true}");
}

napi_value ProbeFfDecoder(napi_env env, napi_callback_info) {
    bool ok = EnsureFfLoaded();
    std::lock_guard<std::mutex> lk(g_ff_mu);
    std::ostringstream o;
    o << "{\"ok\":" << (ok ? "true" : "false")
      << ",\"loaded\":" << (g_ff.loaded ? "true" : "false")
      << ",\"symbolsOk\":" << (g_ff.symbolsOk ? "true" : "false")
      << ",\"error\":\"" << EscapeJson(g_ff.error) << "\"}";
    return MakeString(env, o.str());
}

napi_value DirectPlayUrl(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    std::string url = argc >= 1 ? ReadString(env, argv[0]) : "";
    std::string headersJson = argc >= 2 ? ReadString(env, argv[1]) : "";
    double startSec = 0.0;
    if (argc >= 3) {
        napi_valuetype vt = napi_undefined;
        napi_typeof(env, argv[2], &vt);
        if (vt == napi_number) napi_get_value_double(env, argv[2], &startSec);
    }
    if (!std::isfinite(startSec) || startSec < 0.0) startSec = 0.0;
    if (url.empty()) {
        return MakeString(env, "{\"ok\":false,\"error\":\"url empty\"}");
    }
    if (!EnsureFfLoaded()) {
        std::ostringstream o;
        o << "{\"ok\":false,\"error\":\"" << EscapeJson(g_ff.error) << "\"}";
        return MakeString(env, o.str());
    }
    {
        std::lock_guard<std::mutex> lk(g_st.mu);
        if (!g_st.open || g_st.fd < 0) {
            return MakeString(env, "{\"ok\":false,\"error\":\"exclusive usb device not open\"}");
        }
    }

    // Hand off previous direct worker & standalone HID thread to the new worker OFF the JS main thread!
    int myGen = g_direct.generation.fetch_add(1) + 1;
    g_direct.activeStartGen.store(myGen);
    g_direct.stop.store(true);
    g_direct.ring.Abort();

    std::thread prevMain;
    {
        std::lock_guard<std::mutex> lk(g_direct.mu);
        if (g_direct.mainThread.joinable()) prevMain = std::move(g_direct.mainThread);
        ResetDirectMetaLocked();
        g_direct.state = "starting";
    }
    g_direct.stop.store(false);

    std::thread prevHid;
    {
        std::lock_guard<std::mutex> lk(g_st.mu);
        g_st.hidStop.store(true);
        if (g_st.hidThread.joinable()) prevHid = std::move(g_st.hidThread);
    }

    {
        std::lock_guard<std::mutex> lk(g_direct.mu);
        g_direct.mainThread = std::thread(DirectPlaybackWorker, myGen, url, headersJson, startSec, std::move(prevMain), std::move(prevHid));
    }
    return MakeString(env, "{\"ok\":true,\"starting\":true}");
}

napi_value DirectSetPaused(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    bool paused = false;
    if (argc >= 1) napi_get_value_bool(env, argv[0], &paused);
    g_direct.paused.store(paused);
    return MakeString(env, paused ? "{\"ok\":true,\"paused\":true}" : "{\"ok\":true,\"paused\":false}");
}

napi_value DirectSeek(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    double sec = 0.0;
    if (argc >= 1) napi_get_value_double(env, argv[0], &sec);
    if (!std::isfinite(sec) || sec < 0.0) sec = 0.0;
    const int64_t targetUs = static_cast<int64_t>(sec * 1000000.0);
    if (g_direct.seekPending.load() || g_direct.seeking.load()) {
        int64_t curTarget = g_direct.seekPending.load() ? g_direct.seekTargetUs.load() : g_direct.activeSeekTargetUs.load();
        const int64_t diffUs = (targetUs >= curTarget) ? (targetUs - curTarget) : (curTarget - targetUs);
        if (curTarget >= 0 && diffUs < 150000) {
            std::ostringstream o;
            o << "{\"ok\":true,\"coalesced\":true,\"targetSec\":" << sec << "}";
            return MakeString(env, o.str());
        }
    }
    uint32_t srSnap = 0;
    {
        std::lock_guard<std::mutex> lk(g_direct.mu);
        srSnap = g_direct.lockedSampleRate;
    }
    g_direct.seekTargetUs.store(targetUs);
    g_direct.seeking.store(true);
    if (srSnap > 0) {
        g_direct.framesSent.store(static_cast<uint64_t>(sec * static_cast<double>(srSnap)));
    }
    g_direct.ring.ClearData();
    g_direct.seekPending.store(true);
    g_direct.ring.NotifySeek();
    std::ostringstream o;
    o << "{\"ok\":true,\"targetSec\":" << sec << "}";
    return MakeString(env, o.str());
}

napi_value DirectSetLoop(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    bool loop = false;
    if (argc >= 1) napi_get_value_bool(env, argv[0], &loop);
    g_direct.loopFile.store(loop);
    return MakeString(env, loop ? "{\"ok\":true,\"loop\":true}" : "{\"ok\":true,\"loop\":false}");
}

napi_value DirectStop(napi_env env, napi_callback_info) {
    // Non-blocking stop on JS main thread: worker exits in background, releases AC/AS, and restarts standalone HID
    // because activeStartGen is NOT bumped. Next DirectPlayUrl/CloseExclusiveDevice joins it cleanly.
    g_direct.generation.fetch_add(1);
    g_direct.stop.store(true);
    g_direct.ring.Abort();
    SetDirectDiag("stopped", "");
    return MakeString(env, "{\"ok\":true}");
}

napi_value GetDirectStatus(napi_env env, napi_callback_info) {
    bool acClaimed = g_st.acClaimed.load();
    bool asClaimed = g_st.asClaimed.load();
    int16_t curDb = g_st.volCurDb.load();
    int curRc = g_st.volCurRc.load();
    std::lock_guard<std::mutex> lk(g_direct.mu);
    uint64_t sent = g_direct.framesSent.load();
    double timePos = (g_direct.lockedSampleRate > 0) ? (static_cast<double>(sent) / static_cast<double>(g_direct.lockedSampleRate)) : 0.0;
    std::ostringstream o;
    o << "{\"state\":\"" << EscapeJson(g_direct.state) << "\""
      << ",\"timePos\":" << timePos
      << ",\"duration\":" << g_direct.duration
      << ",\"paused\":" << (g_direct.paused.load() ? "true" : "false")
      << ",\"eofReached\":" << (g_direct.eofReached.load() ? "true" : "false")
      << ",\"codec\":\"" << EscapeJson(g_direct.codec) << "\""
      << ",\"inSampleRate\":" << g_direct.inSampleRate
      << ",\"inFormat\":\"" << EscapeJson(g_direct.inFormat) << "\""
      << ",\"inChannels\":" << static_cast<int>(g_direct.inChannels)
      << ",\"inBits\":" << static_cast<int>(g_direct.inBits)
      << ",\"lockedSampleRate\":" << g_direct.lockedSampleRate
      << ",\"outFormat\":\"" << EscapeJson(g_direct.outFormat) << "\""
      << ",\"outBits\":" << static_cast<int>(g_direct.outBits)
      << ",\"activeAlt\":" << static_cast<int>(g_direct.activeAlt)
      << ",\"usbSpeed\":" << g_direct.usbSpeed
      << ",\"isHighSpeed\":" << (g_direct.isHighSpeed ? "true" : "false")
      << ",\"usbCaps\":" << g_direct.usbCaps
      << ",\"urbPkts\":" << g_direct.urbPkts
      << ",\"urbCount\":" << g_direct.urbCount
      << ",\"pktsPerSec\":" << g_direct.pktsPerSec
      << ",\"outEp\":" << static_cast<int>(g_direct.outEp)
      << ",\"outInterval\":" << static_cast<int>(g_direct.outInterval)
      << ",\"outMaxPacket\":" << static_cast<int>(g_direct.outMaxPacket)
      << ",\"fbEp\":" << static_cast<int>(g_direct.fbEp)
      << ",\"subslotSize\":" << static_cast<int>(g_direct.subslotSize)
      << ",\"bitResolution\":" << static_cast<int>(g_direct.bitResolution)
      << ",\"bmFormats\":" << g_direct.bmFormats
      << ",\"altSummary\":\"" << EscapeJson(g_direct.altSummary) << "\""
      << ",\"acTopoSummary\":\"" << EscapeJson(g_direct.acTopoSummary) << "\""
      << ",\"prevSampleRate\":" << g_direct.prevSampleRate
      << ",\"clockValid\":" << g_direct.clockValid
      << ",\"mmapErrno\":" << g_direct.mmapErrno
      << ",\"fuReadback\":\"" << EscapeJson(g_direct.fuReadback) << "\""
      << ",\"isoSampleHex\":\"" << EscapeJson(g_direct.isoSampleHex) << "\""
      << ",\"isoMemMode\":\"" << EscapeJson(g_direct.isoMemMode) << "\""
      << ",\"fbRateHz\":" << g_direct.fbRateHz.load()
      << ",\"fbPackets\":" << g_direct.fbPackets.load()
      << ",\"fbErrCount\":" << g_direct.fbErrCount.load()
      << ",\"lastFbStatus\":" << g_direct.lastFbStatus.load()
      << ",\"isoPacketsSent\":" << g_direct.isoPacketsSent.load()
      << ",\"isoUrbsCompleted\":" << g_direct.isoUrbsCompleted.load()
      << ",\"isoUrbErrCount\":" << g_direct.isoUrbErrCount.load()
      << ",\"isoPktOkCount\":" << g_direct.isoPktOkCount.load()
      << ",\"isoPktErrCount\":" << g_direct.isoPktErrCount.load()
      << ",\"lastIsoUrbStatus\":" << g_direct.lastIsoUrbStatus.load()
      << ",\"lastIsoPktStatus\":" << g_direct.lastIsoPktStatus.load()
      << ",\"lastIsoStartFrame\":" << g_direct.lastIsoStartFrame.load()
      << ",\"lastIsoActualLen\":" << g_direct.lastIsoActualLen.load()
      << ",\"lastIsoReqLen\":" << g_direct.lastIsoReqLen.load()
      << ",\"lastUrbTotalActual\":" << g_direct.lastUrbTotalActual.load()
      << ",\"lastUrbTotalReq\":" << g_direct.lastUrbTotalReq.load()
      << ",\"zeroFillPkts\":" << g_direct.zeroFillPkts.load()
      << ",\"decFramesDecoded\":" << g_direct.decFramesDecoded.load()
      << ",\"decReadErrCount\":" << g_direct.decReadErrCount.load()
      << ",\"ringAvailBytes\":" << g_direct.ring.Available()
      << ",\"pcmPeakAbs\":" << g_direct.pcmPeakAbs.load()
      << ",\"isoPeakAbs\":" << g_direct.isoPeakAbs.load()
      << ",\"recentIsoPeakAbs\":" << g_direct.recentIsoPeakAbs.load()
      << ",\"underruns\":" << g_direct.underruns.load()
      << ",\"hwVolumeDb\":" << (curRc >= 0 ? std::to_string(static_cast<double>(curDb) / 256.0) : "null")
      << ",\"acClaimed\":" << (acClaimed ? "true" : "false")
      << ",\"asClaimed\":" << (asClaimed ? "true" : "false")
      << ",\"lastDirectError\":\"" << EscapeJson(g_direct.lastError) << "\""
      << "}";
    return MakeString(env, o.str());
}

napi_value GetStatus(napi_env env, napi_callback_info) {
    std::lock_guard<std::mutex> lk(g_st.mu);
    std::string mode, lastHex, nonZeroHex;
    GetHidDiagStrings(mode, lastHex, nonZeroHex);
    std::ostringstream o;
    o << "{\"ok\":true"
      << ",\"usbLibLoaded\":" << (EnsureUsbLoaded() ? "true" : "false")
      << ",\"open\":" << (g_st.open ? "true" : "false")
      << ",\"fd\":" << g_st.fd
      << ",\"deviceName\":\"" << EscapeJson(g_st.deviceName) << "\""
      << ",\"productName\":\"" << EscapeJson(g_st.productName) << "\""
      << ",\"uacVersion\":" << g_st.uacVersion
      << ",\"hasFeatureUnit\":" << (g_st.featureUnitId != 0 ? "true" : "false")
      << ",\"featureUnitId\":" << static_cast<int>(g_st.featureUnitId)
      << ",\"acClaimed\":" << (g_st.acClaimed.load() ? "true" : "false")
      << ",\"acClaimErrno\":" << g_st.acClaimErrno.load()
      << ",\"acInterface\":" << g_st.acInterface
      << ",\"altSettingsCount\":" << g_st.altSettings.size()
      << ",\"cfgDescRc\":" << g_st.cfgDescRc
      << ",\"cfgDescErrno\":" << g_st.cfgDescErrno
      << ",\"lastClaimStage\":\"" << EscapeJson(g_st.lastClaimStage) << "\""
      << ",\"lastSetVolRc\":" << g_st.lastSetVolRc.load()
      << ",\"lastSetVolErrno\":" << g_st.lastSetVolErrno.load()
      << ",\"keepAcClaimed\":" << (g_st.keepAcClaimed.load() ? "true" : "false")
      << ",\"volMinDb\":" << static_cast<int>(g_st.volMinDb)
      << ",\"volMaxDb\":" << static_cast<int>(g_st.volMaxDb)
      << ",\"volResDb\":" << static_cast<int>(g_st.volResDb)
      << ",\"volCurDb\":" << static_cast<int>(g_st.volCurDb.load())
      << ",\"volRangeRc\":" << g_st.volRangeRc
      << ",\"volCurRc\":" << g_st.volCurRc.load()
      << ",\"hidClaimed\":" << (g_st.hidClaimed.load() ? "true" : "false")
      << ",\"hidEndpoint\":" << static_cast<int>(g_st.hidEp)
      << ",\"hidUsageCount\":" << g_st.hidMappings.size()
      << ",\"hidMode\":\"" << EscapeJson(mode) << "\""
      << ",\"hidEventCount\":" << g_st.hidEventCount.load()
      << ",\"hidReadCalls\":" << g_st.hidReadCalls.load()
      << ",\"hidPacketCount\":" << g_st.hidPacketCount.load()
      << ",\"hidErrorCount\":" << g_st.hidErrorCount.load()
      << ",\"hidLastErrno\":" << g_st.hidLastErrno.load()
      << ",\"hidLastUrbStatus\":" << g_st.hidLastUrbStatus.load()
      << ",\"hidSetIdleRc\":" << g_st.hidSetIdleRc.load()
      << ",\"hidGetReportRc\":" << g_st.hidGetReportRc.load()
      << ",\"hidDisconnected\":" << (g_st.hidDisconnected.load() ? "true" : "false")
      << ",\"hidKernelRebound\":" << (g_st.hidKernelRebound.load() ? "true" : "false")
      << ",\"hidLastRawHex\":\"" << EscapeJson(lastHex) << "\""
      << ",\"hidNonZeroRawHex\":\"" << EscapeJson(nonZeroHex) << "\""
      << ",\"streaming\":" << (g_st.asClaimed.load() ? "true" : "false")
      << ",\"activeSampleRate\":" << g_st.activeSampleRate
      << ",\"activeBitDepth\":" << static_cast<int>(g_st.activeBitDepth)
      << ",\"isoFramesSent\":" << g_st.isoFramesSent.load()
      << ",\"isoUnderruns\":" << g_st.isoUnderruns.load()
      << ",\"sysVolLoaded\":" << (g_sysVol.loaded.load() ? "true" : "false")
      << ",\"sysVolRegistered\":" << (g_sysVol.registered.load() ? "true" : "false")
      << ",\"sysVolInitRc\":" << g_sysVol.initRc.load()
      << ",\"sysVolRegRc\":" << g_sysVol.regRc.load()
      << ",\"sysVolLevel\":" << g_sysVol.lastLevel.load()
      << ",\"sysVolMax\":" << g_sysVol.lastMax.load()
      << ",\"sysVolPercent\":" << g_sysVol.lastPercent.load()
      << ",\"sysVolMuted\":" << (g_sysVol.lastMuted.load() ? "true" : "false")
      << ",\"sysVolCbCount\":" << g_sysVol.cbCount.load()
      << ",\"sysVolApplyCount\":" << g_sysVol.applyCount.load()
      << "}";
    return MakeString(env, o.str());
}

// ---- HarmonyOS OH_AudioRoutingManager output device enumeration (USB / BT / NearLink / Wired / Speaker) ----
struct OhosDeviceArray {
    uint32_t size;
    void** descriptors;
};

struct OhosRouteApi {
    std::mutex mu;
    bool tried = false;
    void* lib = nullptr;
    int32_t (*getRoutingMgr)(void**) = nullptr;
    int32_t (*getDevices)(void*, int32_t, OhosDeviceArray**) = nullptr;
    int32_t (*getAvailableDevices)(void*, int32_t, OhosDeviceArray**) = nullptr;
    int32_t (*getPreferredOut)(void*, int32_t, OhosDeviceArray**) = nullptr;
    int32_t (*releaseDevices)(void*, OhosDeviceArray*) = nullptr;
    int32_t (*getRole)(void*, int32_t*) = nullptr;
    int32_t (*getType)(void*, int32_t*) = nullptr;
    int32_t (*getId)(void*, uint32_t*) = nullptr;
    int32_t (*getName)(void*, char**) = nullptr;
    int32_t (*getDisplayName)(void*, char**) = nullptr;
    int32_t (*getAddress)(void*, char**) = nullptr;
    int32_t (*getSampleRates)(void*, uint32_t**, uint32_t*) = nullptr;
    int32_t (*getSessionMgr)(void**) = nullptr;
    int32_t (*activateSession)(void*, const void*) = nullptr;
    int32_t (*setDefaultOut)(void*, int32_t) = nullptr;
    bool ok = false;
};

OhosRouteApi g_route;

bool EnsureRouteLoaded() {
    std::lock_guard<std::mutex> lk(g_route.mu);
    if (g_route.tried) return g_route.ok;
    g_route.tried = true;
    g_route.lib = g_sysVol.lib;
    if (!g_route.lib) g_route.lib = dlopen("libohaudio.so", RTLD_NOW | RTLD_LOCAL);
    if (!g_route.lib) g_route.lib = dlopen("/system/lib64/ndk/libohaudio.so", RTLD_NOW | RTLD_LOCAL);
    if (!g_route.lib) return false;
    g_route.getRoutingMgr = reinterpret_cast<decltype(g_route.getRoutingMgr)>(dlsym(g_route.lib, "OH_AudioManager_GetAudioRoutingManager"));
    g_route.getDevices = reinterpret_cast<decltype(g_route.getDevices)>(dlsym(g_route.lib, "OH_AudioRoutingManager_GetDevices"));
    g_route.getAvailableDevices = reinterpret_cast<decltype(g_route.getAvailableDevices)>(dlsym(g_route.lib, "OH_AudioRoutingManager_GetAvailableDevices"));
    g_route.getPreferredOut = reinterpret_cast<decltype(g_route.getPreferredOut)>(dlsym(g_route.lib, "OH_AudioRoutingManager_GetPreferredOutputDevice"));
    g_route.releaseDevices = reinterpret_cast<decltype(g_route.releaseDevices)>(dlsym(g_route.lib, "OH_AudioRoutingManager_ReleaseDevices"));
    g_route.getRole = reinterpret_cast<decltype(g_route.getRole)>(dlsym(g_route.lib, "OH_AudioDeviceDescriptor_GetDeviceRole"));
    g_route.getType = reinterpret_cast<decltype(g_route.getType)>(dlsym(g_route.lib, "OH_AudioDeviceDescriptor_GetDeviceType"));
    g_route.getId = reinterpret_cast<decltype(g_route.getId)>(dlsym(g_route.lib, "OH_AudioDeviceDescriptor_GetDeviceId"));
    g_route.getName = reinterpret_cast<decltype(g_route.getName)>(dlsym(g_route.lib, "OH_AudioDeviceDescriptor_GetDeviceName"));
    g_route.getDisplayName = reinterpret_cast<decltype(g_route.getDisplayName)>(dlsym(g_route.lib, "OH_AudioDeviceDescriptor_GetDeviceDisplayName"));
    g_route.getAddress = reinterpret_cast<decltype(g_route.getAddress)>(dlsym(g_route.lib, "OH_AudioDeviceDescriptor_GetDeviceAddress"));
    g_route.getSampleRates = reinterpret_cast<decltype(g_route.getSampleRates)>(dlsym(g_route.lib, "OH_AudioDeviceDescriptor_GetDeviceSampleRates"));
    g_route.getSessionMgr = reinterpret_cast<decltype(g_route.getSessionMgr)>(dlsym(g_route.lib, "OH_AudioManager_GetAudioSessionManager"));
    g_route.activateSession = reinterpret_cast<decltype(g_route.activateSession)>(dlsym(g_route.lib, "OH_AudioSessionManager_ActivateAudioSession"));
    g_route.setDefaultOut = reinterpret_cast<decltype(g_route.setDefaultOut)>(dlsym(g_route.lib, "OH_AudioSessionManager_SetDefaultOutputDevice"));
    g_route.ok = (g_route.getRoutingMgr && g_route.getDevices && g_route.releaseDevices && g_route.getType);
    return g_route.ok;
}

bool IsMusicPlaybackDeviceType(int32_t t) {
    switch (t) {
        case 2:  // AUDIO_DEVICE_TYPE_SPEAKER
        case 3:  // AUDIO_DEVICE_TYPE_WIRED_HEADSET
        case 4:  // AUDIO_DEVICE_TYPE_WIRED_HEADPHONES
        case 8:  // AUDIO_DEVICE_TYPE_BLUETOOTH_A2DP
        case 22: // AUDIO_DEVICE_TYPE_USB_HEADSET
        case 23: // AUDIO_DEVICE_TYPE_DISPLAY_PORT
        case 25: // AUDIO_DEVICE_TYPE_USB_DEVICE
        case 27: // AUDIO_DEVICE_TYPE_HDMI
        case 28: // AUDIO_DEVICE_TYPE_LINE_DIGITAL
        case 31: // AUDIO_DEVICE_TYPE_NEARLINK
            return true;
        default:
            return false;
    }
}

const char* OhosDeviceTypeName(int32_t t) {
    switch (t) {
        case 31: return "星闪耳机";
        case 8: return "蓝牙耳机";
        case 22:
        case 25: return "USB 声卡";
        case 3:
        case 4: return "有线耳机";
        case 23:
        case 27:
        case 28: return "数字输出";
        case 2: return "本机扬声器";
        default: return "音频输出";
    }
}

std::string SanitizeStableSegment(const std::string& s) {
    std::string out;
    out.reserve(s.size());
    for (char c : s) {
        if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_') {
            out.push_back(c);
        } else if (c == ' ' || c == ':' || c == '.') {
            if (!out.empty() && out.back() != '-') out.push_back('-');
        }
    }
    while (!out.empty() && out.back() == '-') out.pop_back();
    if (out.size() > 40) out.resize(40);
    return out;
}

napi_value ListOutputDevices(napi_env env, napi_callback_info) {
    if (!EnsureRouteLoaded()) {
        return MakeString(env, "{\"ok\":false,\"devices\":[],\"error\":\"libohaudio routing unavailable\"}");
    }
    void* routingMgr = nullptr;
    if (g_route.getRoutingMgr(&routingMgr) != 0 || !routingMgr) {
        return MakeString(env, "{\"ok\":false,\"devices\":[],\"error\":\"GetAudioRoutingManager failed\"}");
    }

    struct PrefKey { uint32_t id; int32_t type; std::string name; };
    std::vector<PrefKey> prefs;
    if (g_route.getPreferredOut) {
        OhosDeviceArray* parr = nullptr;
        if (g_route.getPreferredOut(routingMgr, 1, &parr) == 0 && parr) {
            for (uint32_t i = 0; i < parr->size && parr->descriptors; i++) {
                void* d = parr->descriptors[i];
                if (!d) continue;
                uint32_t id = 0; int32_t tp = 0; char* nm = nullptr;
                if (g_route.getId) g_route.getId(d, &id);
                g_route.getType(d, &tp);
                if (g_route.getName) g_route.getName(d, &nm);
                prefs.push_back(PrefKey{id, tp, nm ? nm : ""});
            }
            g_route.releaseDevices(routingMgr, parr);
        }
    }

    struct OutDevInfo {
        uint32_t id = 0;
        int32_t type = 0;
        std::string name;
        std::string displayName;
        std::string address;
        std::string stableKey;
        uint32_t maxRate = 0;
        bool isUsb = false;
        bool direct = false;
        bool preferred = false;
    };
    std::vector<OutDevInfo> collected;
    auto ingestArray = [&](OhosDeviceArray* arr) {
        if (!arr) return;
        for (uint32_t i = 0; i < arr->size && arr->descriptors; i++) {
            void* d = arr->descriptors[i];
            if (!d) continue;
            if (g_route.getRole) {
                int32_t role = 0;
                if (g_route.getRole(d, &role) == 0 && role != 0 && role != 2) continue;
            }
            int32_t tp = 0;
            g_route.getType(d, &tp);
            if (!IsMusicPlaybackDeviceType(tp)) continue; // skip call/earpiece/hearing-aid/accessory/mic/invalid
            uint32_t id = 0;
            if (g_route.getId) g_route.getId(d, &id);
            char* nmPtr = nullptr; char* dnPtr = nullptr; char* adPtr = nullptr;
            if (g_route.getName) g_route.getName(d, &nmPtr);
            if (g_route.getDisplayName) g_route.getDisplayName(d, &dnPtr);
            if (g_route.getAddress) g_route.getAddress(d, &adPtr);
            std::string nm = nmPtr ? nmPtr : "";
            std::string dn = dnPtr ? dnPtr : "";
            std::string ad = adPtr ? adPtr : "";
            bool dup = false;
            for (const auto& ex : collected) {
                if (ex.type == tp && ((id != 0 && ex.id == id) || (!ad.empty() && ex.address == ad) || (ad.empty() && nm == ex.name && dn == ex.displayName))) {
                    dup = true;
                    break;
                }
            }
            if (dup) continue;
            uint32_t maxSr = 0;
            if (g_route.getSampleRates) {
                uint32_t* rates = nullptr; uint32_t rCnt = 0;
                if (g_route.getSampleRates(d, &rates, &rCnt) == 0 && rates) {
                    for (uint32_t r = 0; r < rCnt; r++) {
                        if (rates[r] > maxSr) maxSr = rates[r];
                    }
                }
            }
            OutDevInfo info;
            info.id = id;
            info.type = tp;
            info.name = nm;
            info.displayName = dn;
            info.address = ad;
            std::string seg = SanitizeStableSegment(!ad.empty() ? ad : (!nm.empty() ? nm : dn));
            if (seg.empty()) seg = "default";
            info.stableKey = "ohaudio/type:" + std::to_string(tp) + "/" + seg;
            info.maxRate = maxSr;
            info.isUsb = (tp == 22 || tp == 25);
            info.direct = info.isUsb || tp == 23 || tp == 27 || tp == 28;
            for (const auto& pk : prefs) {
                if ((id != 0 && pk.id == id) || (pk.type == tp && pk.name == nm)) {
                    info.preferred = true;
                    break;
                }
            }
            collected.push_back(std::move(info));
        }
    };

    if (g_route.getAvailableDevices) {
        OhosDeviceArray* arr2 = nullptr;
        if (g_route.getAvailableDevices(routingMgr, 1 /* AUDIO_DEVICE_USAGE_MEDIA_OUTPUT */, &arr2) == 0 && arr2) {
            ingestArray(arr2);
            g_route.releaseDevices(routingMgr, arr2);
        }
    }
    {
        OhosDeviceArray* arr1 = nullptr;
        if (g_route.getDevices(routingMgr, 1 /* AUDIO_DEVICE_FLAG_OUTPUT */, &arr1) == 0 && arr1) {
            ingestArray(arr1);
            g_route.releaseDevices(routingMgr, arr1);
        }
    }

    std::ostringstream o;
    o << "{\"ok\":true,\"devices\":[";
    for (size_t i = 0; i < collected.size(); i++) {
        const auto& d = collected[i];
        if (i > 0) o << ",";
        o << "{\"id\":" << d.id
          << ",\"type\":" << d.type
          << ",\"typeName\":\"" << EscapeJson(OhosDeviceTypeName(d.type)) << "\""
          << ",\"name\":\"" << EscapeJson(d.name) << "\""
          << ",\"displayName\":\"" << EscapeJson(d.displayName) << "\""
          << ",\"address\":\"" << EscapeJson(d.address) << "\""
          << ",\"stableKey\":\"" << EscapeJson(d.stableKey) << "\""
          << ",\"maxSampleRate\":" << d.maxRate
          << ",\"isUsb\":" << (d.isUsb ? "true" : "false")
          << ",\"direct\":" << (d.direct ? "true" : "false")
          << ",\"preferred\":" << (d.preferred ? "true" : "false") << "}";
    }
    o << "]}";
    return MakeString(env, o.str());
}

napi_value SelectOutputDevice(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    std::string key = argc >= 1 ? ReadString(env, argv[0]) : "auto";
    if (!EnsureRouteLoaded() || !g_route.getSessionMgr || !g_route.setDefaultOut) {
        return MakeString(env, "{\"ok\":false,\"error\":\"setDefaultOut unavailable\"}");
    }
    int32_t devType = 1000; // AUDIO_DEVICE_TYPE_DEFAULT
    if (key.find("ohaudio/type:2/") == 0) devType = 2; // SPEAKER
    void* sessMgr = nullptr;
    int32_t src = g_route.getSessionMgr(&sessMgr);
    if (src != 0 || !sessMgr) {
        std::ostringstream o;
        o << "{\"ok\":false,\"rc\":" << src << ",\"appliedType\":" << devType << "}";
        return MakeString(env, o.str());
    }
    if (g_route.activateSession) {
        int32_t strategy = 0; // CONCURRENCY_DEFAULT
        g_route.activateSession(sessMgr, &strategy);
    }
    int32_t rc = g_route.setDefaultOut(sessMgr, devType);
    std::ostringstream o;
    o << "{\"ok\":" << (rc == 0 ? "true" : "false") << ",\"rc\":" << rc << ",\"appliedType\":" << devType << "}";
    return MakeString(env, o.str());
}

} // namespace

void RegisterUsbDacExports(napi_env env, napi_value exports) {
    napi_add_env_cleanup_hook(env, ShutdownSysVolMonitor, nullptr);
    auto reg = [&](const char* name, napi_callback cb) {
        napi_value fn = nullptr;
        napi_create_function(env, name, NAPI_AUTO_LENGTH, cb, nullptr, &fn);
        napi_set_named_property(env, exports, name, fn);
    };
    reg("usbListAudioDevices", ListUsbAudioDevices);
    reg("usbRequestPermission", RequestUsbPermission);
    reg("usbOpenExclusive", OpenExclusiveDevice);
    reg("usbOpenExclusiveWithFd", OpenExclusiveDeviceWithFd);
    reg("usbStartPcmIsoStream", StartPcmIsoStream);
    reg("usbStopPcmIsoStream", StopPcmIsoStream);
    reg("usbClaimAudioControl", ClaimAudioControl);
    reg("usbSetHardwareVolume", SetHardwareVolume);
    reg("usbCloseExclusive", CloseExclusiveDevice);
    reg("usbGetStatus", GetStatus);
    reg("usbProbeFf", ProbeFfDecoder);
    reg("usbDirectPlayUrl", DirectPlayUrl);
    reg("usbDirectSetPaused", DirectSetPaused);
    reg("usbDirectSeek", DirectSeek);
    reg("usbDirectSetLoop", DirectSetLoop);
    reg("usbDirectStop", DirectStop);
    reg("usbGetDirectStatus", GetDirectStatus);
    reg("usbListOutputDevices", ListOutputDevices);
    reg("usbSelectOutputDevice", SelectOutputDevice);
}
