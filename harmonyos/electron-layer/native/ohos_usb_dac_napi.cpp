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
#include <sys/stat.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

namespace {

// ---- Dynamic libohusb_manager.so loader ----
struct OhUsbApi {
    void* lib = nullptr;
    OH_UsbManager_ErrorCode (*getDeviceList)(OH_UsbManager_UsbDevice**, uint32_t*) = nullptr;
    void (*freeDeviceList)(OH_UsbManager_UsbDevice*, uint32_t) = nullptr;
    OH_UsbManager_ErrorCode (*hasPermission)(const char*, bool*) = nullptr;
    OH_UsbManager_ErrorCode (*requestPermission)(const char*, OH_UsbManager_PermissionCallback, void*) = nullptr;
    OH_UsbManager_ErrorCode (*connectDevice)(const OH_UsbManager_UsbDevice*, OH_UsbManager_UsbPipe*) = nullptr;
    OH_UsbManager_ErrorCode (*getFileDescriptor)(const OH_UsbManager_UsbPipe*, int32_t*) = nullptr;
    OH_UsbManager_ErrorCode (*closePipe)(const OH_UsbManager_UsbPipe*) = nullptr;
};

OhUsbApi g_usb;
bool g_usb_loaded = false;
std::string g_usb_load_err;

bool EnsureUsbLoaded() {
    if (g_usb_loaded) return g_usb.lib != nullptr;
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
        return false;
    }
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
    uint8_t channels = 2;
    uint8_t subslotSize = 2;
    uint8_t bitResolution = 16;
    uint8_t outEp = 0;
    uint16_t outMaxPacket = 0;
    uint8_t outInterval = 1;
    uint8_t fbEp = 0;
    std::vector<uint32_t> uac1Rates;
};

struct HidConsumerMapping {
    uint8_t reportId = 0; // 0 if no report IDs used
    bool isArray = false;
    uint16_t bitOffset = 0;
    uint16_t bitSize = 1;
    uint16_t usage = 0;
};

struct ExclusiveState {
    std::mutex mu;
    bool open = false;
    OH_UsbManager_UsbPipe pipe{0, 0};
    int32_t fd = -1;
    std::string deviceName;
    std::string productName;
    int uacVersion = 0; // 1 or 2
    int acInterface = -1;
    uint8_t clockId = 0;
    uint8_t featureUnitId = 0;
    std::vector<uint32_t> sampleRates;
    std::vector<AltSettingInfo> altSettings;

    // HID state
    int hidInterface = -1;
    uint8_t hidEp = 0;
    uint16_t hidMaxPacket = 8;
    uint8_t hidInterval = 4;
    bool hidClaimed = false;
    std::vector<HidConsumerMapping> hidMappings;
    std::atomic<bool> hidStop{false};
    std::thread hidThread;
    napi_threadsafe_function hidTsfn = nullptr;
    std::atomic<uint64_t> hidEventCount{0};

    // ISO stream state
    bool acClaimed = false;
    bool asClaimed = false;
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
};

ExclusiveState g_st;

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

void ReleaseIface(int fd, int iface) {
    if (fd >= 0 && iface >= 0) {
        unsigned int u = static_cast<unsigned int>(iface);
        ioctl(fd, USBDEVFS_RELEASEINTERFACE, &u);
    }
}

void ParseConfigDescriptor(const std::vector<uint8_t>& buf, ExclusiveState& st) {
    st.uacVersion = 0;
    st.acInterface = -1;
    st.clockId = 0;
    st.featureUnitId = 0;
    st.altSettings.clear();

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
        } else if (type == 0x24 && curClass == 0x01 && curSubClass == 0x01 && len >= 4) {
            uint8_t subType = buf[pos + 2];
            if (curProtocol == 0x20) {
                if (subType == 0x0A && len >= 8 && st.clockId == 0) { // CLOCK_SOURCE
                    st.clockId = buf[pos + 3];
                } else if (subType == 0x06 && len >= 6 && st.featureUnitId == 0) { // FEATURE_UNIT
                    st.featureUnitId = buf[pos + 3];
                }
            } else {
                if (subType == 0x06 && len >= 6 && st.featureUnitId == 0) {
                    st.featureUnitId = buf[pos + 3];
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
            } else if (subType == 0x01 && curProtocol == 0x20 && len >= 11) { // AS_GENERAL
                info.channels = buf[pos + 10];
            }
        } else if (type == 0x05 && curAltIdx >= 0 && len >= 7) { // Endpoint Descriptor
            uint8_t epAddr = buf[pos + 2];
            uint8_t attr = buf[pos + 3];
            uint16_t maxPkt = buf[pos + 4] | (buf[pos + 5] << 8);
            uint8_t interval = buf[pos + 6];
            AltSettingInfo& info = st.altSettings[curAltIdx];
            if ((attr & 0x03) == 0x01) { // Isochronous
                if ((epAddr & 0x80) == 0 && info.outEp == 0) {
                    info.outEp = epAddr;
                    info.outMaxPacket = maxPkt;
                    info.outInterval = interval;
                } else if ((epAddr & 0x80) != 0 && info.fbEp == 0) {
                    info.fbEp = epAddr;
                }
            }
        }
        pos += len;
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
    napi_threadsafe_function tsfn = g_st.hidTsfn;
    if (tsfn) {
        if (napi_call_threadsafe_function(tsfn, payload, napi_tsfn_nonblocking) != napi_ok) {
            delete payload;
        }
    } else {
        delete payload;
    }
}

void HidThreadLoop(int fd, uint8_t ep, uint16_t maxPkt, std::string devName, std::vector<HidConsumerMapping> mappings) {
    if (maxPkt == 0 || maxPkt > 256) maxPkt = 64;
    std::vector<uint8_t> buf(maxPkt, 0);
    std::vector<uint8_t> prevBuf;
    bool hasPrev = false;

    // Auto-repeat state for held volume keys (0xE9 / 0xEA): 320ms delay, 110ms interval.
    uint16_t heldVolUsage = 0;
    std::string heldVolRawHex;
    auto heldStart = std::chrono::steady_clock::now();
    auto lastRepeat = heldStart;

    while (!g_st.hidStop.load()) {
        struct usbdevfs_urb urb;
        memset(&urb, 0, sizeof(urb));
        urb.type = USBDEVFS_URB_TYPE_INTERRUPT;
        urb.endpoint = ep;
        urb.buffer = buf.data();
        urb.buffer_length = static_cast<int>(buf.size());

        if (ioctl(fd, USBDEVFS_SUBMITURB, &urb) < 0) {
            if (errno == EINTR) continue;
            usleep(50000);
            continue;
        }

        bool reaped = false;
        while (!g_st.hidStop.load()) {
            struct pollfd pfd;
            pfd.fd = fd;
            pfd.events = POLLOUT | POLLERR;
            pfd.revents = 0;
            int timeoutMs = (heldVolUsage != 0) ? 40 : 150;
            int pr = poll(&pfd, 1, timeoutMs);
            if (pr > 0) {
                void* reapedPtr = nullptr;
                if (ioctl(fd, USBDEVFS_REAPURBNDELAY, &reapedPtr) == 0 && reapedPtr == &urb) {
                    reaped = true;
                    break;
                }
            } else if (heldVolUsage != 0) {
                auto now = std::chrono::steady_clock::now();
                auto heldMs = std::chrono::duration_cast<std::chrono::milliseconds>(now - heldStart).count();
                auto sinceLastMs = std::chrono::duration_cast<std::chrono::milliseconds>(now - lastRepeat).count();
                if (heldMs >= 320 && sinceLastMs >= 110) {
                    const char* actStr = ConsumerUsageToAction(heldVolUsage);
                    if (actStr) EmitHidKey(actStr, heldVolUsage, heldVolRawHex, devName);
                    lastRepeat = now;
                }
            }
        }
        if (!reaped) {
            ioctl(fd, USBDEVFS_DISCARDURB, &urb);
            void* reapedPtr = nullptr;
            for (int i = 0; i < 10; i++) {
                if (ioctl(fd, USBDEVFS_REAPURBNDELAY, &reapedPtr) == 0) break;
                usleep(5000);
            }
            break;
        }

        if (urb.status != 0 || urb.actual_length <= 0) {
            continue;
        }

        size_t act = static_cast<size_t>(urb.actual_length);
        std::string rawHex = HexStr(buf.data(), act);
        bool matchedAny = false;
        uint16_t curHeldVol = 0;

        if (!mappings.empty()) {
            for (const auto& m : mappings) {
                const uint8_t* payload = buf.data();
                size_t pLen = act;
                const uint8_t* prevPayload = prevBuf.data();
                size_t prevLen = prevBuf.size();
                if (m.reportId != 0) {
                    if (act < 2 || buf[0] != m.reportId) continue;
                    payload = buf.data() + 1;
                    pLen = act - 1;
                    if (hasPrev && prevLen >= 2 && prevBuf[0] == m.reportId) {
                        prevPayload = prevBuf.data() + 1;
                        prevLen = prevLen - 1;
                    } else {
                        prevPayload = nullptr;
                        prevLen = 0;
                    }
                }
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
        }

        // Fallback for non-standard 1-3 byte consumer reports when descriptor mapping missed
        if (!matchedAny && act <= 4) {
            uint16_t candidateUsage = 0;
            if (act == 2) candidateUsage = buf[0] | (buf[1] << 8);
            else if (act == 3) candidateUsage = buf[1] | (buf[2] << 8);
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

        if (curHeldVol != 0) {
            if (curHeldVol != heldVolUsage) {
                heldVolUsage = curHeldVol;
                heldVolRawHex = rawHex;
                heldStart = std::chrono::steady_clock::now();
                lastRepeat = heldStart;
            }
        } else {
            heldVolUsage = 0;
            heldVolRawHex.clear();
        }

        if (!matchedAny && (!hasPrev || act != prevBuf.size() || memcmp(buf.data(), prevBuf.data(), act) != 0)) {
            // Only emit non-zero raw diagnostic events
            bool nonZero = false;
            for (size_t i = 0; i < act; i++) if (buf[i] != 0) { nonZero = true; break; }
            if (nonZero) EmitHidKey("raw", 0, rawHex, devName);
        }

        prevBuf.assign(buf.data(), buf.data() + act);
        hasPrev = true;
    }
}

void StopIsoLocked() {
    g_st.isoStop.store(true);
    if (g_st.isoThread.joinable()) g_st.isoThread.join();
    if (g_st.fd >= 0 && g_st.asClaimed && g_st.activeAsInterface >= 0) {
        struct usbdevfs_setinterface si;
        si.interface = static_cast<unsigned int>(g_st.activeAsInterface);
        si.altsetting = 0;
        ioctl(g_st.fd, USBDEVFS_SETINTERFACE, &si);
        ReleaseIface(g_st.fd, g_st.activeAsInterface);
    }
    if (g_st.fd >= 0 && g_st.acClaimed && g_st.acInterface >= 0) {
        ReleaseIface(g_st.fd, g_st.acInterface);
    }
    g_st.asClaimed = false;
    g_st.acClaimed = false;
    g_st.activeAsInterface = -1;
    g_st.activeAltSetting = 0;
    g_st.activeSampleRate = 0;
}

void CloseExclusiveLocked() {
    StopIsoLocked();
    g_st.hidStop.store(true);
    if (g_st.hidThread.joinable()) g_st.hidThread.join();
    if (g_st.hidTsfn) {
        napi_release_threadsafe_function(g_st.hidTsfn, napi_tsfn_release);
        g_st.hidTsfn = nullptr;
    }
    if (g_st.fd >= 0 && g_st.hidClaimed && g_st.hidInterface >= 0) {
        ReleaseIface(g_st.fd, g_st.hidInterface);
    }
    g_st.hidClaimed = false;
    if (g_st.open && g_usb.closePipe) {
        g_usb.closePipe(&g_st.pipe);
    }
    g_st.open = false;
    g_st.fd = -1;
    g_st.deviceName.clear();
    g_st.productName.clear();
}

// ---- ISO PCM Streaming Thread ----
void IsoThreadLoop(int fd, std::string fifoPath, uint8_t outEp, uint32_t sampleRate, uint8_t channels, uint8_t subslotSize, uint8_t outInterval, uint16_t maxPkt) {
    // Determine packets/sec: for Full-Speed interval=1ms (1000 pkt/s), for High-Speed 125us microframes (8000 / 2^(interval-1))
    uint32_t pktsPerSec = 1000;
    if (sampleRate > 48000 || maxPkt > 1023 || outInterval >= 1) {
        // Check if typical HS interval (1 -> 8000, 4 -> 1000)
        if (outInterval >= 1 && outInterval <= 4 && (sampleRate * 4 > maxPkt * 1000 || sampleRate > 96000)) {
            pktsPerSec = 8000u >> (outInterval - 1);
        }
    }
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
    std::vector<UrbSlot> slots(kNumUrbs);
    size_t urbStructSize = sizeof(struct usbdevfs_urb) + sizeof(struct usbdevfs_iso_packet_desc) * kPktsPerUrb;
    for (int i = 0; i < kNumUrbs; i++) {
        slots[i].urbMem.assign(urbStructSize, 0);
        slots[i].dataBuf.assign(urbBufSize, 0);
    }

    int fifoFd = -1;
    std::vector<uint8_t> inBuf(frameBytesIn * 512, 0);
    uint64_t fracAcc = 0;

    auto fillAndSubmit = [&](UrbSlot& slot) -> bool {
        struct usbdevfs_urb* urb = reinterpret_cast<struct usbdevfs_urb*>(slot.urbMem.data());
        memset(urb, 0, urbStructSize);
        urb->type = USBDEVFS_URB_TYPE_ISO;
        urb->endpoint = outEp;
        urb->flags = USBDEVFS_URB_ISO_ASAP;
        urb->number_of_packets = kPktsPerUrb;
        urb->buffer = slot.dataBuf.data();
        urb->usercontext = &slot;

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
            if (fifoFd >= 0) {
                while (got < needIn && !g_st.isoStop.load()) {
                    ssize_t r = read(fifoFd, inBuf.data() + got, needIn - got);
                    if (r > 0) got += static_cast<size_t>(r);
                    else break;
                }
            }
            if (got < needIn) {
                memset(inBuf.data() + got, 0, needIn - got);
                g_st.isoUnderruns.fetch_add(1);
            }

            size_t pktBytes = frames * frameBytesOut;
            if (outOff + pktBytes > slot.dataBuf.size()) break;
            uint8_t* dst = slot.dataBuf.data() + outOff;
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
        slot.inFlight = true;
        return true;
    };

    if (!fifoPath.empty()) {
        fifoFd = open(fifoPath.c_str(), O_RDONLY | O_NONBLOCK);
    }

    for (int i = 0; i < kNumUrbs && !g_st.isoStop.load(); i++) {
        if (!fillAndSubmit(slots[i])) break;
    }

    while (!g_st.isoStop.load()) {
        if (fifoFd < 0 && !fifoPath.empty()) {
            fifoFd = open(fifoPath.c_str(), O_RDONLY | O_NONBLOCK);
        }
        struct pollfd pfd;
        pfd.fd = fd;
        pfd.events = POLLOUT | POLLERR;
        pfd.revents = 0;
        int pr = poll(&pfd, 1, 50);
        if (pr <= 0) continue;
        while (!g_st.isoStop.load()) {
            void* reapedPtr = nullptr;
            if (ioctl(fd, USBDEVFS_REAPURBNDELAY, &reapedPtr) != 0 || !reapedPtr) break;
            struct usbdevfs_urb* rUrb = static_cast<struct usbdevfs_urb*>(reapedPtr);
            UrbSlot* slot = static_cast<UrbSlot*>(rUrb->usercontext);
            if (slot) {
                slot->inFlight = false;
                if (!fillAndSubmit(*slot)) {
                    g_st.isoStop.store(true);
                    break;
                }
            }
        }
    }

    for (int i = 0; i < kNumUrbs; i++) {
        if (slots[i].inFlight) {
            struct usbdevfs_urb* urb = reinterpret_cast<struct usbdevfs_urb*>(slots[i].urbMem.data());
            ioctl(fd, USBDEVFS_DISCARDURB, urb);
        }
    }
    for (int tries = 0; tries < 20; tries++) {
        void* p = nullptr;
        if (ioctl(fd, USBDEVFS_REAPURBNDELAY, &p) != 0) break;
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
        napi_call_threadsafe_function(ctx->tsfn, msg, napi_tsfn_blocking);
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
                } else if (iface.clazz == 0x03 && !hasHid) {
                    for (uint32_t e = 0; e < iface.endpointCount && iface.endpoints; e++) {
                        const auto& ep = iface.endpoints[e];
                        if ((ep.address & 0x80) != 0 && (ep.attributes & 0x03) == 0x03) {
                            hasHid = true;
                            hidIface = iface.id;
                            hidEp = ep.address;
                            hidMaxPkt = ep.maxPacketSize;
                            hidInterval = ep.interval;
                            break;
                        }
                    }
                }
            }
        }
        asArr << "]";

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

napi_value OpenExclusiveDevice(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    std::string devName = argc >= 1 ? ReadString(env, argv[0]) : "";
    napi_value jsHidCb = (argc >= 2) ? argv[1] : nullptr;

    if (!EnsureUsbLoaded() || !g_usb.connectDevice || !g_usb.getFileDescriptor) {
        return MakeString(env, "{\"ok\":false,\"error\":\"OH_UsbManager connect symbols unavailable\"}");
    }

    std::lock_guard<std::mutex> lk(g_st.mu);
    if (g_st.open && g_st.deviceName == devName) {
        std::ostringstream o;
        o << "{\"ok\":true,\"alreadyOpen\":true,\"deviceName\":\"" << EscapeJson(g_st.deviceName)
          << "\",\"productName\":\"" << EscapeJson(g_st.productName)
          << "\",\"uacVersion\":" << g_st.uacVersion
          << ",\"hidClaimed\":" << (g_st.hidClaimed ? "true" : "false")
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
    int hidIface = -1;
    uint8_t hidEp = 0, hidInt = 4;
    uint16_t hidMaxPkt = 8;
    std::string prodName;
    for (uint32_t i = 0; i < count; i++) {
        const auto& d = devs[i];
        std::string n = d.name ? d.name : "";
        if (n == devName) {
            foundIdx = static_cast<int>(i);
            prodName = d.productName ? d.productName : "";
            for (uint32_t c = 0; c < d.configCount && d.configs; c++) {
                const auto& cfg = d.configs[c];
                for (uint32_t j = 0; j < cfg.interfaceCount && cfg.interfaces; j++) {
                    const auto& iface = cfg.interfaces[j];
                    if (iface.clazz == 0x03 && hidIface < 0) {
                        for (uint32_t e = 0; e < iface.endpointCount && iface.endpoints; e++) {
                            const auto& ep = iface.endpoints[e];
                            if ((ep.address & 0x80) != 0 && (ep.attributes & 0x03) == 0x03) {
                                hidIface = iface.id;
                                hidEp = ep.address;
                                hidMaxPkt = ep.maxPacketSize;
                                hidInt = ep.interval;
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
    g_st.deviceName = devName;
    g_st.productName = prodName;
    g_st.hidInterface = hidIface;
    g_st.hidEp = hidEp;
    g_st.hidMaxPacket = hidMaxPkt;
    g_st.hidInterval = hidInt;

    // Read full USB Configuration Descriptor via control transfer
    uint8_t cfgHdr[9] = {0};
    int hn = UsbControl(fd, 0x80, 0x06, 0x0200, 0, cfgHdr, sizeof(cfgHdr), 500);
    if (hn >= 4) {
        uint16_t totalLen = cfgHdr[2] | (cfgHdr[3] << 8);
        if (totalLen >= 9 && totalLen <= 4096) {
            std::vector<uint8_t> cfgBuf(totalLen, 0);
            int bn = UsbControl(fd, 0x80, 0x06, 0x0200, 0, cfgBuf.data(), totalLen, 500);
            if (bn >= 9) {
                cfgBuf.resize(static_cast<size_t>(bn));
                ParseConfigDescriptor(cfgBuf, g_st);
                QuerySampleRates(fd, g_st);
            }
        }
    }

    // Claim HID interface and start interrupt listener thread
    g_st.hidMappings.clear();
    if (hidIface >= 0 && hidEp != 0) {
        if (DisconnectAndClaim(fd, static_cast<unsigned int>(hidIface)) == 0) {
            g_st.hidClaimed = true;
            uint8_t rptDesc[1024] = {0};
            int rn = UsbControl(fd, 0x81, 0x06, 0x2200, static_cast<uint16_t>(hidIface), rptDesc, sizeof(rptDesc), 500);
            if (rn > 0) {
                ParseHidReportDescriptor(rptDesc, static_cast<size_t>(rn), g_st.hidMappings);
            }
            if (jsHidCb) {
                napi_valuetype vt = napi_undefined;
                napi_typeof(env, jsHidCb, &vt);
                if (vt == napi_function) {
                    napi_value resName = MakeString(env, "ohos_usb_hid");
                    napi_create_threadsafe_function(env, jsHidCb, nullptr, resName, 0, 1, nullptr, nullptr, nullptr, HidTsfnCallJs, &g_st.hidTsfn);
                }
            }
            g_st.hidStop.store(false);
            g_st.hidThread = std::thread(HidThreadLoop, fd, hidEp, hidMaxPkt, devName, g_st.hidMappings);
        }
    }

    std::ostringstream rs;
    rs << "[";
    for (size_t i = 0; i < g_st.sampleRates.size(); i++) {
        if (i > 0) rs << ",";
        rs << g_st.sampleRates[i];
    }
    rs << "]";

    std::ostringstream o;
    o << "{\"ok\":true"
      << ",\"deviceName\":\"" << EscapeJson(devName) << "\""
      << ",\"productName\":\"" << EscapeJson(prodName) << "\""
      << ",\"uacVersion\":" << g_st.uacVersion
      << ",\"sampleRates\":" << rs.str()
      << ",\"altSettingsCount\":" << g_st.altSettings.size()
      << ",\"hasClockSource\":" << (g_st.clockId != 0 ? "true" : "false")
      << ",\"clockId\":" << static_cast<int>(g_st.clockId)
      << ",\"hasFeatureUnit\":" << (g_st.featureUnitId != 0 ? "true" : "false")
      << ",\"featureUnitId\":" << static_cast<int>(g_st.featureUnitId)
      << ",\"hidClaimed\":" << (g_st.hidClaimed ? "true" : "false")
      << ",\"hidEndpoint\":" << static_cast<int>(g_st.hidEp)
      << ",\"hidUsageCount\":" << g_st.hidMappings.size()
      << ",\"fd\":" << fd << "}";
    return MakeString(env, o.str());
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

    std::lock_guard<std::mutex> lk(g_st.mu);
    if (!g_st.open || g_st.fd < 0) {
        return MakeString(env, "{\"ok\":false,\"stage\":\"not_open\",\"error\":\"exclusive device not opened\"}");
    }
    StopIsoLocked();

    const AltSettingInfo* best = nullptr;
    for (const auto& a : g_st.altSettings) {
        if (a.outEp == 0) continue;
        if (!best) { best = &a; continue; }
        if (a.channels == ch && best->channels != ch) { best = &a; continue; }
        if (a.channels == ch && best->channels == ch) {
            if (a.bitResolution >= bits && best->bitResolution < bits) best = &a;
            else if (a.subslotSize > best->subslotSize && best->bitResolution < bits) best = &a;
        }
    }
    if (!best) {
        return MakeString(env, "{\"ok\":false,\"stage\":\"no_altsetting\",\"error\":\"no AudioStreaming ISO OUT altSetting found\"}");
    }

    if (g_st.acInterface >= 0) {
        if (DisconnectAndClaim(g_st.fd, static_cast<unsigned int>(g_st.acInterface)) == 0) {
            g_st.acClaimed = true;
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
    g_st.asClaimed = true;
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

    g_st.isoThread = std::thread(
        IsoThreadLoop,
        g_st.fd,
        fifoPath,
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

napi_value SetHardwareVolume(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    int64_t percent = 100;
    if (argc >= 1) napi_get_value_int64(env, argv[0], &percent);
    percent = std::max<int64_t>(0, std::min<int64_t>(100, percent));

    std::lock_guard<std::mutex> lk(g_st.mu);
    if (!g_st.open || g_st.fd < 0 || g_st.featureUnitId == 0 || g_st.acInterface < 0) {
        return MakeString(env, "{\"ok\":false,\"supported\":false}");
    }
    int16_t dbVal = (percent <= 0) ? static_cast<int16_t>(0x8000) : static_cast<int16_t>(((percent - 100) * 60 * 256) / 100);
    uint8_t buf[2] = { static_cast<uint8_t>(dbVal & 0xFF), static_cast<uint8_t>((dbVal >> 8) & 0xFF) };
    uint16_t wIndex = static_cast<uint16_t>((g_st.featureUnitId << 8) | (g_st.acInterface & 0xFF));
    int rc = UsbControl(g_st.fd, 0x21, 0x01, 0x0200, wIndex, buf, 2, 300);
    std::ostringstream o;
    o << "{\"ok\":" << (rc >= 0 ? "true" : "false") << ",\"supported\":true,\"rc\":" << rc << ",\"percent\":" << percent << "}";
    return MakeString(env, o.str());
}

napi_value CloseExclusiveDevice(napi_env env, napi_callback_info) {
    std::lock_guard<std::mutex> lk(g_st.mu);
    CloseExclusiveLocked();
    return MakeString(env, "{\"ok\":true}");
}

napi_value GetStatus(napi_env env, napi_callback_info) {
    std::lock_guard<std::mutex> lk(g_st.mu);
    std::ostringstream o;
    o << "{\"ok\":true"
      << ",\"usbLibLoaded\":" << (EnsureUsbLoaded() ? "true" : "false")
      << ",\"open\":" << (g_st.open ? "true" : "false")
      << ",\"deviceName\":\"" << EscapeJson(g_st.deviceName) << "\""
      << ",\"productName\":\"" << EscapeJson(g_st.productName) << "\""
      << ",\"uacVersion\":" << g_st.uacVersion
      << ",\"hidClaimed\":" << (g_st.hidClaimed ? "true" : "false")
      << ",\"hidEndpoint\":" << static_cast<int>(g_st.hidEp)
      << ",\"hidEventCount\":" << g_st.hidEventCount.load()
      << ",\"streaming\":" << (g_st.asClaimed ? "true" : "false")
      << ",\"activeSampleRate\":" << g_st.activeSampleRate
      << ",\"activeBitDepth\":" << static_cast<int>(g_st.activeBitDepth)
      << ",\"isoFramesSent\":" << g_st.isoFramesSent.load()
      << ",\"isoUnderruns\":" << g_st.isoUnderruns.load()
      << "}";
    return MakeString(env, o.str());
}

napi_value InitModule(napi_env env, napi_value exports) {
    auto reg = [&](const char* name, napi_callback cb) {
        napi_value fn = nullptr;
        napi_create_function(env, name, NAPI_AUTO_LENGTH, cb, nullptr, &fn);
        napi_set_named_property(env, exports, name, fn);
    };
    reg("listUsbAudioDevices", ListUsbAudioDevices);
    reg("requestUsbPermission", RequestUsbPermission);
    reg("openExclusiveDevice", OpenExclusiveDevice);
    reg("startPcmIsoStream", StartPcmIsoStream);
    reg("stopPcmIsoStream", StopPcmIsoStream);
    reg("setHardwareVolume", SetHardwareVolume);
    reg("closeExclusiveDevice", CloseExclusiveDevice);
    reg("getStatus", GetStatus);
    return exports;
}

} // namespace

extern "C" __attribute__((visibility("default")))
napi_value napi_register_module_v1(napi_env env, napi_value exports) {
    return InitModule(env, exports);
}
