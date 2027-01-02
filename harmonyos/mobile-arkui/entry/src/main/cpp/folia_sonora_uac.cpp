// Native C++ user-space USB Audio Class (UAC1 / UAC2) direct exclusive engine.
// Takes over AC, AS, and HID interfaces via Linux usbdevfs ioctls on the fd granted by
// usbManager.getFileDescriptor(pipe), streams bit-perfect PCM from mpv `ao=pcm` FIFO over
// async Isochronous OUT URBs with Feedback IN rate tracking, directly writes UAC2/UAC1
// Feature Unit hardware volume (SET_CUR / GET_CUR), and monitors HID Interrupt IN buttons.
// Hands all interfaces cleanly back to snd-usb-audio / usbhid on close via USBDEVFS_CONNECT.

#include <errno.h>
#include <fcntl.h>
#include <hilog/log.h>
#include <linux/usbdevice_fs.h>
#include <napi/native_api.h>
#include <ohaudio/native_audio_session_base.h>
#include <ohaudio/native_audio_session_manager.h>
#include <poll.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#undef LOG_DOMAIN
#undef LOG_TAG
#define LOG_DOMAIN 0x0000
#define LOG_TAG "FoliaSonoraUac"

#ifndef F_SETPIPE_SZ
#define F_SETPIPE_SZ 1031
#endif

#define UAC_LOGI(...) OH_LOG_Print(LOG_APP, LOG_INFO, LOG_DOMAIN, LOG_TAG, __VA_ARGS__)
#define UAC_LOGW(...) OH_LOG_Print(LOG_APP, LOG_WARN, LOG_DOMAIN, LOG_TAG, __VA_ARGS__)
#define UAC_LOGE(...) OH_LOG_Print(LOG_APP, LOG_ERROR, LOG_DOMAIN, LOG_TAG, __VA_ARGS__)

namespace {

constexpr int kNumIsoOutUrbs = 6;
constexpr int kNumFbInUrbs = 2;
constexpr size_t kRingCapacityBytes = 2 * 1024 * 1024; // 2MB deadlock-safe buffer

int64_t MonotonicMs() {
    using namespace std::chrono;
    return duration_cast<milliseconds>(steady_clock::now().time_since_epoch()).count();
}

struct UacAltSetting {
    int interfaceId = -1;
    int altSetting = 0;
    int channels = 2;
    int subslotSize = 4;
    int bitResolution = 24;
    uint8_t epOutAddr = 0;
    uint16_t epOutMaxPacket = 0;
    uint8_t epOutInterval = 1;
    int syncType = 1; // 1=async, 2=adaptive, 3=sync
    uint8_t epFbAddr = 0;
    uint16_t epFbMaxPacket = 4;
    uint8_t epFbInterval = 4;
    std::vector<int32_t> uac1Rates;
};

struct UacTopology {
    int uacVersion = 0; // 1 or 2
    int acIfaceId = -1;
    int clockSourceId = -1;
    int featureUnitId = -1;
    bool hasMasterVol = false;
    bool hasChannelVol = false;
    bool hasMute = false;
    int asIfaceId = -1;
    std::vector<UacAltSetting> alts;
    int hidIfaceId = -1;
    uint8_t hidEpInAddr = 0;
    uint16_t hidEpInMaxPkt = 8;
};

struct HidReportBits {
    bool parsed = false;
    bool usesReportId = false;
    uint8_t consumerReportId = 0;
    bool arrayMode = false;
    int volUpBit = 0;
    int volDownBit = 1;
    int muteBit = 2;
    int playPauseBit = 4;
    int nextBit = 5;
    int prevBit = 6;
};

struct SpscRing {
    std::vector<uint8_t> buf;
    mutable std::mutex mu_;
    size_t writeIdx = 0;
    size_t readIdx = 0;

    explicit SpscRing(size_t cap) : buf(cap, 0) {}

    size_t capacity() const { return buf.size(); }

    size_t available() const {
        std::lock_guard<std::mutex> lk(mu_);
        return writeIdx - readIdx;
    }

    size_t freeSpace() const {
        std::lock_guard<std::mutex> lk(mu_);
        return buf.size() - (writeIdx - readIdx);
    }

    void clear() {
        std::lock_guard<std::mutex> lk(mu_);
        readIdx = writeIdx;
    }

    size_t write(const uint8_t* src, size_t len) {
        if (!src || len == 0) return 0;
        std::lock_guard<std::mutex> lk(mu_);
        const size_t cap = buf.size();
        const size_t avail = writeIdx - readIdx;
        const size_t space = cap - avail;
        const size_t n = std::min(len, space);
        if (n == 0) return 0;
        const size_t pos = writeIdx % cap;
        const size_t first = std::min(n, cap - pos);
        std::memcpy(buf.data() + pos, src, first);
        if (n > first) {
            std::memcpy(buf.data(), src + first, n - first);
        }
        writeIdx += n;
        return n;
    }

    void writeOverwrite(const uint8_t* src, size_t len) {
        if (!src || len == 0) return;
        std::lock_guard<std::mutex> lk(mu_);
        const size_t cap = buf.size();
        if (cap == 0) return;
        if (len >= cap) {
            std::memcpy(buf.data(), src + (len - cap), cap);
            readIdx = 0;
            writeIdx = cap;
            return;
        }
        const size_t avail = writeIdx - readIdx;
        const size_t space = cap - avail;
        if (len > space) {
            readIdx += (len - space);
        }
        const size_t pos = writeIdx % cap;
        const size_t first = std::min(len, cap - pos);
        std::memcpy(buf.data() + pos, src, first);
        if (len > first) {
            std::memcpy(buf.data(), src + first, len - first);
        }
        writeIdx += len;
    }

    size_t read(uint8_t* dst, size_t len) {
        if (!dst || len == 0) return 0;
        std::lock_guard<std::mutex> lk(mu_);
        const size_t cap = buf.size();
        const size_t avail = writeIdx - readIdx;
        const size_t n = std::min(len, avail);
        if (n == 0) return 0;
        const size_t pos = readIdx % cap;
        const size_t first = std::min(n, cap - pos);
        std::memcpy(dst, buf.data() + pos, first);
        if (n > first) {
            std::memcpy(dst + first, buf.data(), n - first);
        }
        readIdx += n;
        return n;
    }
};

struct UrbSlot {
    std::vector<uint8_t> urbStorage;
    std::vector<uint8_t> dataBuf;
    bool inFlight = false;
    int kind = 0; // 1=iso_out, 2=fb_in, 3=hid_in

    struct usbdevfs_urb* urb() {
        return reinterpret_cast<struct usbdevfs_urb*>(urbStorage.data());
    }
};

UacTopology ParseConfigDescriptor(const uint8_t* raw, size_t len) {
    UacTopology t;
    int curIface = -1;
    int curAlt = 0;
    int curClass = -1;
    int curSubClass = -1;
    int curProto = -1;
    int activeUacVer = 0;
    int activeAsVer = 0;
    bool hasCurAs = false;
    bool curAsIsPcm = false;
    UacAltSetting curAs;

    auto commitAlt = [&]() {
        if (hasCurAs && curAsIsPcm && curAs.altSetting > 0 && curAs.epOutAddr != 0) {
            if (t.asIfaceId < 0) t.asIfaceId = curAs.interfaceId;
            t.alts.push_back(curAs);
        }
        hasCurAs = false;
        curAsIsPcm = false;
    };

    size_t off = 0;
    while (off + 2 <= len) {
        uint8_t dLen = raw[off];
        uint8_t dType = raw[off + 1];
        if (dLen < 2 || off + dLen > len) break;

        if (dType == 0x04 && dLen >= 9) {
            commitAlt();
            curIface = raw[off + 2];
            curAlt = raw[off + 3];
            curClass = raw[off + 5];
            curSubClass = raw[off + 6];
            curProto = raw[off + 7];
            if (curClass == 0x01 && curSubClass == 0x01) {
                activeUacVer = (curProto == 0x20) ? 2 : 1;
                if (t.acIfaceId < 0) {
                    t.acIfaceId = curIface;
                    t.uacVersion = activeUacVer;
                }
            } else if (curClass == 0x01 && curSubClass == 0x02) {
                activeAsVer = (curProto == 0x20) ? 2 : (activeUacVer > 0 ? activeUacVer : 1);
                curAs = UacAltSetting();
                curAs.interfaceId = curIface;
                curAs.altSetting = curAlt;
                hasCurAs = true;
            } else if (curClass == 0x03 && t.hidIfaceId < 0) {
                t.hidIfaceId = curIface;
            }
        } else if (dType == 0x24 && curClass == 0x01 && curSubClass == 0x01 && dLen >= 7) {
            uint8_t sub = raw[off + 2];
            if (sub == 0x0a && activeUacVer == 2 && dLen >= 8 && t.clockSourceId < 0) {
                t.clockSourceId = raw[off + 3];
            } else if (sub == 0x06) {
                int fuId = raw[off + 3];
                bool mVol = false, cVol = false, mute = false;
                if (activeUacVer == 2 && dLen >= 9) {
                    uint8_t bma0 = raw[off + 5];
                    mute = (bma0 & 0x03) != 0;
                    mVol = (bma0 & 0x0c) != 0;
                    if (dLen >= 13) cVol = (raw[off + 9] & 0x0c) != 0;
                } else if (activeUacVer == 1 && dLen >= 7) {
                    uint8_t csz = raw[off + 5];
                    if (csz > 0 && 6 + csz <= dLen) {
                        uint8_t c0 = raw[off + 6];
                        mute = (c0 & 0x01) != 0;
                        mVol = (c0 & 0x02) != 0;
                        if (6 + csz < dLen) cVol = (raw[off + 6 + csz] & 0x02) != 0;
                    }
                }
                bool prevHas = t.hasMasterVol || t.hasChannelVol;
                bool found = mVol || cVol;
                if (t.featureUnitId < 0 || (!prevHas && found)) {
                    t.uacVersion = activeUacVer;
                    t.acIfaceId = curIface;
                    t.featureUnitId = fuId;
                    t.hasMasterVol = mVol;
                    t.hasChannelVol = cVol;
                    t.hasMute = mute;
                }
            }
        } else if (dType == 0x24 && curClass == 0x01 && curSubClass == 0x02 && hasCurAs && dLen >= 6) {
            uint8_t sub = raw[off + 2];
            if (sub == 0x01) {
                if (activeAsVer == 2 && dLen >= 16) {
                    uint32_t fmts = static_cast<uint32_t>(raw[off + 6]) |
                                    (static_cast<uint32_t>(raw[off + 7]) << 8) |
                                    (static_cast<uint32_t>(raw[off + 8]) << 16) |
                                    (static_cast<uint32_t>(raw[off + 9]) << 24);
                    curAsIsPcm = (fmts & 0x01u) != 0 && (fmts & 0x80000000u) == 0;
                    if (raw[off + 10] > 0) curAs.channels = raw[off + 10];
                } else if (activeAsVer == 1 && dLen >= 7) {
                    uint16_t tag = static_cast<uint16_t>(raw[off + 5]) | (static_cast<uint16_t>(raw[off + 6]) << 8);
                    curAsIsPcm = (tag == 1);
                }
            } else if (sub == 0x02) {
                if (activeAsVer == 2 && dLen >= 6) {
                    curAs.subslotSize = raw[off + 4];
                    curAs.bitResolution = raw[off + 5];
                } else if (activeAsVer == 1 && dLen >= 8) {
                    if (raw[off + 4] > 0) curAs.channels = raw[off + 4];
                    curAs.subslotSize = raw[off + 5];
                    curAs.bitResolution = raw[off + 6];
                    int nSr = raw[off + 7];
                    for (int fi = 0; fi < nSr && 8 + fi * 3 + 2 < dLen; fi++) {
                        int32_t sr = static_cast<int32_t>(raw[off + 8 + fi * 3]) |
                                     (static_cast<int32_t>(raw[off + 9 + fi * 3]) << 8) |
                                     (static_cast<int32_t>(raw[off + 10 + fi * 3]) << 16);
                        if (sr > 0) curAs.uac1Rates.push_back(sr);
                    }
                }
            }
        } else if (dType == 0x05 && dLen >= 7 && curClass == 0x01 && curSubClass == 0x02 && hasCurAs) {
            uint8_t epAddr = raw[off + 2];
            uint8_t bmAttr = raw[off + 3];
            uint16_t maxPkt = static_cast<uint16_t>(raw[off + 4]) | (static_cast<uint16_t>(raw[off + 5]) << 8);
            uint8_t interval = raw[off + 6];
            if ((bmAttr & 0x03) == 0x01) {
                if ((epAddr & 0x80) == 0 && curAs.epOutAddr == 0) {
                    curAs.epOutAddr = epAddr;
                    curAs.epOutMaxPacket = maxPkt;
                    curAs.epOutInterval = interval > 0 ? interval : 1;
                    curAs.syncType = (bmAttr >> 2) & 0x03;
                } else if ((epAddr & 0x80) != 0 && curAs.epFbAddr == 0) {
                    curAs.epFbAddr = epAddr;
                    curAs.epFbMaxPacket = maxPkt > 0 ? maxPkt : 4;
                    curAs.epFbInterval = interval > 0 ? interval : 4;
                }
            }
        } else if (dType == 0x05 && dLen >= 7 && curClass == 0x03 && curIface == t.hidIfaceId) {
            uint8_t epAddr = raw[off + 2];
            uint8_t bmAttr = raw[off + 3];
            uint16_t maxPkt = static_cast<uint16_t>(raw[off + 4]) | (static_cast<uint16_t>(raw[off + 5]) << 8);
            if ((bmAttr & 0x03) == 0x03 && (epAddr & 0x80) != 0 && t.hidEpInAddr == 0) {
                t.hidEpInAddr = epAddr;
                t.hidEpInMaxPkt = maxPkt > 0 ? maxPkt : 8;
            }
        }
        off += dLen;
    }
    commitAlt();
    return t;
}

HidReportBits ParseHidReportDesc(const uint8_t* raw, size_t len) {
    HidReportBits info;
    info.volUpBit = -1;
    info.volDownBit = -1;
    info.muteBit = -1;
    info.playPauseBit = -1;
    info.nextBit = -1;
    info.prevBit = -1;

    uint32_t usagePage = 0;
    uint8_t reportId = 0;
    uint32_t reportSize = 0;
    uint32_t reportCount = 0;
    int bitOff[256] = {0};
    std::vector<uint32_t> usages;
    bool inConsumer = false;

    size_t i = 0;
    while (i < len) {
        uint8_t p = raw[i];
        if (p == 0xfe) {
            if (i + 2 >= len) break;
            i += 3 + raw[i + 1];
            continue;
        }
        size_t sz = (p & 0x03) == 3 ? 4 : (p & 0x03);
        uint8_t itemType = (p >> 2) & 0x03;
        uint8_t tag = (p >> 4) & 0x0f;
        if (i + 1 + sz > len) break;
        uint32_t val = 0;
        for (size_t k = 0; k < sz; k++) val |= static_cast<uint32_t>(raw[i + 1 + k]) << (k * 8);

        if (itemType == 1) {
            if (tag == 0x0) usagePage = val;
            else if (tag == 0x7) reportSize = val;
            else if (tag == 0x8) { reportId = static_cast<uint8_t>(val); info.usesReportId = true; }
            else if (tag == 0x9) reportCount = val;
        } else if (itemType == 2) {
            if (tag == 0x0) usages.push_back(val);
        } else if (itemType == 0) {
            if (tag == 0x0a && usagePage == 0x0c) inConsumer = true;
            else if (tag == 0x0c) inConsumer = false;
            else if (tag == 0x08) {
                bool isConst = (val & 0x01) != 0;
                bool isVar = (val & 0x02) != 0;
                int curBit = bitOff[reportId];
                if (!isConst && (usagePage == 0x0c || inConsumer)) {
                    info.parsed = true;
                    if (info.consumerReportId == 0) info.consumerReportId = reportId;
                    if (!isVar) {
                        info.arrayMode = true;
                    } else if (reportSize == 1) {
                        for (size_t u = 0; u < usages.size() && u < reportCount; u++) {
                            int bp = curBit + static_cast<int>(u);
                            if (usages[u] == 0xe9 && info.volUpBit < 0) info.volUpBit = bp;
                            else if (usages[u] == 0xea && info.volDownBit < 0) info.volDownBit = bp;
                            else if (usages[u] == 0xe2 && info.muteBit < 0) info.muteBit = bp;
                            else if (usages[u] == 0xcd && info.playPauseBit < 0) info.playPauseBit = bp;
                            else if (usages[u] == 0xb5 && info.nextBit < 0) info.nextBit = bp;
                            else if (usages[u] == 0xb6 && info.prevBit < 0) info.prevBit = bp;
                        }
                    }
                }
                bitOff[reportId] += static_cast<int>(reportSize * reportCount);
            }
            usages.clear();
        }
        i += 1 + sz;
    }
    return info;
}

std::string DecodeHidPacket(const uint8_t* pkt, int len, const HidReportBits& info) {
    if (len <= 0) return "";
    int off = 0;
    if (info.usesReportId) {
        if (info.consumerReportId > 0 && pkt[0] != info.consumerReportId) return "";
        off = 1;
    }
    if (off >= len) return "";
    auto bitSet = [&](int bp) -> bool {
        if (bp < 0) return false;
        int bi = off + (bp >> 3);
        if (bi >= len) return false;
        return ((pkt[bi] >> (bp & 7)) & 1) != 0;
    };
    if (bitSet(info.volUpBit)) return "vol_up";
    if (bitSet(info.volDownBit)) return "vol_down";
    if (bitSet(info.muteBit)) return "mute";
    if (bitSet(info.playPauseBit)) return "play_pause";
    if (bitSet(info.nextBit)) return "next";
    if (bitSet(info.prevBit)) return "prev";
    if (info.arrayMode) {
        for (int i = off; i < len; i++) {
            if (pkt[i] == 0xe9) return "vol_up";
            if (pkt[i] == 0xea) return "vol_down";
            if (pkt[i] == 0xe2) return "mute";
            if (pkt[i] == 0xcd) return "play_pause";
            if (pkt[i] == 0xb5) return "next";
            if (pkt[i] == 0xb6) return "prev";
        }
    }
    return "";
}

double DecodeDb88(uint8_t lo, uint8_t hi) {
    int32_t raw = (static_cast<int32_t>(hi) << 8) | static_cast<int32_t>(lo);
    if (raw >= 0x8000) raw -= 0x10000;
    return static_cast<double>(raw) / 256.0;
}

void EncodeDb88(double db, uint8_t out[2]) {
    double clamped = std::max(-127.99, std::min(127.99, db));
    int32_t raw = static_cast<int32_t>(std::llround(clamped * 256.0));
    uint16_t u = static_cast<uint16_t>(raw & 0xffff);
    out[0] = static_cast<uint8_t>(u & 0xff);
    out[1] = static_cast<uint8_t>((u >> 8) & 0xff);
}

int UsbControlIoctl(int fd, uint8_t bmReqType, uint8_t bReq, uint16_t wVal, uint16_t wIdx,
                    uint8_t* data, uint16_t wLen, uint32_t timeoutMs) {
    if (fd < 0) return -EBADF;
    struct usbdevfs_ctrltransfer ctrl;
    std::memset(&ctrl, 0, sizeof(ctrl));
    ctrl.bRequestType = bmReqType;
    ctrl.bRequest = bReq;
    ctrl.wValue = wVal;
    ctrl.wIndex = wIdx;
    ctrl.wLength = wLen;
    ctrl.timeout = timeoutMs;
    ctrl.data = data;
    int rc = ioctl(fd, USBDEVFS_CONTROL, &ctrl);
    if (rc < 0) {
        return -errno;
    }
    return rc;
}

bool DisconnectKernelDriver(int fd, int ifno) {
    struct usbdevfs_ioctl cmd;
    std::memset(&cmd, 0, sizeof(cmd));
    cmd.ifno = ifno;
    cmd.ioctl_code = USBDEVFS_DISCONNECT;
    cmd.data = nullptr;
    int rc = ioctl(fd, USBDEVFS_IOCTL, &cmd);
    if (rc < 0 && errno != ENODATA) {
        UAC_LOGW("DISCONNECT iface=#%{public}d errno=%{public}d (%{public}s)", ifno, errno, std::strerror(errno));
        return false;
    }
    return true;
}

void ReconnectKernelDriver(int fd, int ifno) {
    struct usbdevfs_ioctl cmd;
    std::memset(&cmd, 0, sizeof(cmd));
    cmd.ifno = ifno;
    cmd.ioctl_code = USBDEVFS_CONNECT;
    cmd.data = nullptr;
    int rc = ioctl(fd, USBDEVFS_IOCTL, &cmd);
    if (rc < 0) {
        UAC_LOGW("CONNECT iface=#%{public}d errno=%{public}d (%{public}s)", ifno, errno, std::strerror(errno));
    }
}

class UsbUacDirectEngine {
public:
    struct OpenStatus {
        bool ok = false;
        std::string message;
        int uacVersion = 0;
        int featureUnitId = -1;
        int clockSourceId = -1;
        bool hasHardwareVolume = false;
        double minDb = -64.0;
        double maxDb = 0.0;
        double resDb = 0.5;
        double currentDb = -12.0;
        std::vector<int32_t> supportedRates;
        int activeAlt = 0;
        int subslotSize = 4;
        int bitResolution = 24;
        bool hasHidMonitor = false;
    };

    struct StreamConfigStatus {
        bool ok = false;
        int actualRateHz = 0;
        int altSetting = 0;
        int subslotSize = 4;
        int bitResolution = 24;
        std::string message;
    };

    struct PollSnapshot {
        bool active = false;
        bool unplugged = false;
        bool streaming = false;
        int actualRateHz = 0;
        double currentDb = -12.0;
        double minDb = -64.0;
        double maxDb = 0.0;
        int64_t underruns = 0;
        int64_t packetsSent = 0;
        int feedbackRateHz = 0;
        std::vector<std::string> hidEvents;
    };

    OpenStatus Open(int fd, const uint8_t* rawDesc, size_t descLen, const std::string& fifoPath) {
        Close();
        OpenStatus st;
        if (fd < 0 || !rawDesc || descLen < 18 || fifoPath.empty()) {
            st.message = "参数无效（fd 或描述符为空）";
            return st;
        }

        topo_ = ParseConfigDescriptor(rawDesc, descLen);
        UAC_LOGI("Parsed UAC topo: ver=%{public}d ac=#%{public}d clk=%{public}d fu=%{public}d mVol=%{public}d cVol=%{public}d as=#%{public}d alts=%{public}zu hid=#%{public}d epIn=0x%{public}x",
                 topo_.uacVersion, topo_.acIfaceId, topo_.clockSourceId, topo_.featureUnitId,
                 topo_.hasMasterVol ? 1 : 0, topo_.hasChannelVol ? 1 : 0,
                 topo_.asIfaceId, topo_.alts.size(), topo_.hidIfaceId, topo_.hidEpInAddr);

        if (topo_.acIfaceId < 0 || topo_.asIfaceId < 0 || topo_.alts.empty()) {
            st.message = "未解析到有效的 UAC PCM 等时输出接口";
            return st;
        }

        // Check device speed to compute accurate microframe period (125us vs 1ms)
        int speed = ioctl(fd, USBDEVFS_GET_SPEED, nullptr);
        if (speed < 0) {
            UAC_LOGW("USBDEVFS_GET_SPEED failed errno=%{public}d (%{public}s)", errno, std::strerror(errno));
            // Proceed assuming High-Speed (3) for modern UAC2 dongles
            highSpeed_ = (topo_.uacVersion == 2);
        } else {
            highSpeed_ = (speed >= 3);
        }
        UAC_LOGI("USB fd=%{public}d speed=%{public}d highSpeed=%{public}d", fd, speed, highSpeed_ ? 1 : 0);

        // Detach kernel drivers & claim AC, AS, and optional HID
        fd_ = fd;
        if (!ClaimInterfaceInternal(topo_.acIfaceId, claimedAc_)) {
            int err = lastClaimErrno_;
            RollbackAndClear();
            st.message = std::string("接管 AC 接口 #") + std::to_string(topo_.acIfaceId) +
                         " 失败 (errno=" + std::to_string(err) + " " + std::strerror(err) + ")";
            return st;
        }
        if (!ClaimInterfaceInternal(topo_.asIfaceId, claimedAs_)) {
            int err = lastClaimErrno_;
            RollbackAndClear();
            st.message = std::string("接管 AS 接口 #") + std::to_string(topo_.asIfaceId) +
                         " 失败 (errno=" + std::to_string(err) + " " + std::strerror(err) + ")";
            return st;
        }
        if (topo_.hidIfaceId >= 0) {
            if (ClaimInterfaceInternal(topo_.hidIfaceId, claimedHid_)) {
                FetchHidReportDescriptor();
            }
        }

        // Select best default stereo PCM alt-setting (preferring 24/32-bit)
        int bestIdx = SelectBestAltIndex(24, 2);
        if (bestIdx < 0) {
            RollbackAndClear();
            st.message = "未找到可用的立体声 PCM AltSetting";
            return st;
        }
        activeAltIdx_ = bestIdx;

        // Probe clock rates & hardware volume Feature Unit directly over EP0!
        QueryClockRates();
        if (supportedRates_.empty()) {
            supportedRates_ = {44100, 48000, 88200, 96000, 176400, 192000};
        }
        ProbeAndVerifyVolume();

        // Activate initial alt-setting and clock rate (default 48kHz or first supported)
        int initRate = std::find(supportedRates_.begin(), supportedRates_.end(), 48000) != supportedRates_.end()
                           ? 48000
                           : supportedRates_[0];
        if (!ApplyAltAndClockLocked(activeAltIdx_, initRate)) {
            RollbackAndClear();
            st.message = "激活 USB 等时接口/时钟失败";
            return st;
        }

        // Create persistent non-blocking FIFO anchor so mpv ao=pcm never blocks on open()
        fifoPath_ = fifoPath;
        unlink(fifoPath_.c_str());
        if (mkfifo(fifoPath_.c_str(), 0600) != 0) {
            int err = errno;
            RollbackAndClear();
            st.message = std::string("创建 PCM FIFO 失败 (errno=") + std::to_string(err) + ")";
            return st;
        }
        fifoFd_ = open(fifoPath_.c_str(), O_RDWR | O_NONBLOCK);
        if (fifoFd_ < 0) {
            int err = errno;
            unlink(fifoPath_.c_str());
            RollbackAndClear();
            st.message = std::string("打开 PCM FIFO 失败 (errno=") + std::to_string(err) + ")";
            return st;
        }
        // Raise kernel pipe buffer to absorb mpv decode bursts without blocking ao=pcm fwrite()
        fcntl(fifoFd_, F_SETPIPE_SZ, 131072);

        ring_ = std::make_unique<SpscRing>(kRingCapacityBytes);
        stopReq_.store(false);
        streaming_.store(false);
        unplugged_.store(false);
        flushReq_.store(false);
        fadeResetReq_.store(true);
        pendingPauseFlush_.store(false);
        reconfigReq_.store(false);
        lastUsbDrainMs_.store(MonotonicMs());
        unblockUntilMs_.store(0);
        unblockDiscard_.store(false);
        lastVolWriteMs_.store(0);
        isoStalled_.store(false);
        isoSubmitErrCount_ = 0;
        fbSubmitErrCount_ = 0;
        hidSubmitErrCount_ = 0;
        isoReapErrLogCount_ = 0;
        underruns_.store(0);
        packetsSent_.store(0);
        feedbackRateHz_.store(initRate);
        active_.store(true);

        fifoThread_ = std::thread(&UsbUacDirectEngine::FifoReaderLoop, this);
        usbThread_ = std::thread(&UsbUacDirectEngine::UsbRtLoop, this);

        st.ok = true;
        st.message = hasHwVolume_
                         ? "用户态 UAC 直驱独占已激活（硬件音量直控 + 等时直通）"
                         : "用户态 UAC 直驱独占已激活（等时直通）";
        st.uacVersion = topo_.uacVersion;
        st.featureUnitId = topo_.featureUnitId;
        st.clockSourceId = topo_.clockSourceId;
        st.hasHardwareVolume = hasHwVolume_;
        st.minDb = minDb_;
        st.maxDb = maxDb_;
        st.resDb = resDb_;
        st.currentDb = currentDb_.load();
        st.supportedRates = supportedRates_;
        st.activeAlt = topo_.alts[activeAltIdx_].altSetting;
        st.subslotSize = topo_.alts[activeAltIdx_].subslotSize;
        st.bitResolution = topo_.alts[activeAltIdx_].bitResolution;
        st.hasHidMonitor = claimedHid_ && topo_.hidEpInAddr != 0;
        return st;
    }

    StreamConfigStatus ConfigureStream(int sampleRateHz, int channels, int inputBits) {
        StreamConfigStatus out;
        if (!active_.load() || fd_ < 0 || unplugged_.load()) {
            out.message = "USB UAC 直驱未激活";
            return out;
        }
        int targetRate = PickClosestSupportedRate(sampleRateHz > 0 ? sampleRateHz : actualRateHz_.load());
        int targetAltIdx = SelectBestAltIndex(inputBits > 0 ? inputBits : 24, channels > 0 ? channels : 2);
        if (targetAltIdx < 0) targetAltIdx = activeAltIdx_;

        if (targetAltIdx == activeAltIdx_ && targetRate == actualRateHz_.load()) {
            out.ok = true;
            out.actualRateHz = targetRate;
            out.altSetting = topo_.alts[activeAltIdx_].altSetting;
            out.subslotSize = topo_.alts[activeAltIdx_].subslotSize;
            out.bitResolution = topo_.alts[activeAltIdx_].bitResolution;
            out.message = "采样率与格式已匹配";
            return out;
        }

        // Drain FIFO and pause ISO submits briefly inside USB thread while reconfiguring alt-setting & clock
        unblockDiscard_.store(true, std::memory_order_release);
        unblockUntilMs_.store(MonotonicMs() + 200, std::memory_order_release);
        pendingReconfigAltIdx_.store(targetAltIdx);
        pendingReconfigRate_.store(targetRate);
        reconfigDone_.store(false);
        reconfigOk_.store(false);
        reconfigReq_.store(true);

        for (int w = 0; w < 75 && !reconfigDone_.load() && !stopReq_.load() && !unplugged_.load(); w++) {
            usleep(2000);
        }

        if (reconfigOk_.load()) {
            out.ok = true;
            out.actualRateHz = actualRateHz_.load();
            out.altSetting = topo_.alts[activeAltIdx_].altSetting;
            out.subslotSize = topo_.alts[activeAltIdx_].subslotSize;
            out.bitResolution = topo_.alts[activeAltIdx_].bitResolution;
            out.message = "已切换 USB 时钟与等时格式";
        } else {
            out.ok = false;
            out.actualRateHz = actualRateHz_.load();
            out.message = "切换 USB 时钟/AltSetting 失败";
        }
        return out;
    }

    void SetStreaming(bool playing) {
        if (playing) {
            pendingPauseFlush_.store(false);
            streaming_.store(true);
        } else {
            streaming_.store(false);
            pendingPauseFlush_.store(true);
        }
    }

    void FlushPcm() {
        fadeResetReq_.store(true);
        flushReq_.store(true);
        if (ring_) ring_->clear();
    }

    void UnblockFifo(bool discard, int durationMs) {
        int clamped = std::max(50, std::min(1000, durationMs));
        unblockDiscard_.store(discard, std::memory_order_release);
        unblockUntilMs_.store(MonotonicMs() + clamped, std::memory_order_release);
        if (discard) {
            flushReq_.store(true, std::memory_order_release);
            if (ring_) ring_->clear();
        }
    }

    std::pair<bool, double> SetHardwareVolumeDb(double db) {
        if (!active_.load() || !hasHwVolume_ || fd_ < 0 || unplugged_.load()) {
            return {false, currentDb_.load()};
        }
        lastVolWriteMs_.store(MonotonicMs(), std::memory_order_relaxed);
        double clamped = std::max(minDb_, std::min(maxDb_, db));
        if (resDb_ > 0.0) {
            clamped = std::round(clamped / resDb_) * resDb_;
            clamped = std::max(minDb_, std::min(maxDb_, clamped));
        }
        uint8_t payload[2];
        EncodeDb88(clamped, payload);
        bool anyOk = false;
        std::lock_guard<std::mutex> lk(ctrlMu_);
        for (int ch : activeVolChannels_) {
            uint16_t wVal = static_cast<uint16_t>((0x02u << 8) | (ch & 0xff));
            uint16_t wIdx = static_cast<uint16_t>((topo_.featureUnitId << 8) | (topo_.acIfaceId & 0xff));
            int rc = UsbControlIoctl(fd_, 0x21, 0x01, wVal, wIdx, payload, 2, 180);
            if (rc >= 0) {
                anyOk = true;
            } else {
                UAC_LOGW("SET_CUR vol ch=%{public}d db=%{public}.2f rc=%{public}d", ch, clamped, rc);
            }
        }
        if (anyOk) {
            currentDb_.store(clamped);
            lastVolWriteMs_.store(MonotonicMs(), std::memory_order_relaxed);
            UAC_LOGI("SET_CUR hwVol -> %{public}.2f dB (ok=1)", clamped);
        }
        return {anyOk, currentDb_.load()};
    }

    bool GetHardwareVolumeDb(double& curOut, double& minOut, double& maxOut, double& resOut) {
        if (!active_.load() || !hasHwVolume_ || fd_ < 0 || unplugged_.load()) return false;
        int ch = activeVolChannels_.empty() ? 0 : activeVolChannels_[0];
        uint16_t wVal = static_cast<uint16_t>((0x02u << 8) | (ch & 0xff));
        uint16_t wIdx = static_cast<uint16_t>((topo_.featureUnitId << 8) | (topo_.acIfaceId & 0xff));
        uint8_t buf[2] = {0, 0};
        std::lock_guard<std::mutex> lk(ctrlMu_);
        int req = (topo_.uacVersion == 2) ? 0x01 : 0x81;
        int rc = UsbControlIoctl(fd_, 0xa1, req, wVal, wIdx, buf, 2, 180);
        if (rc >= 2) {
            double db = DecodeDb88(buf[0], buf[1]);
            currentDb_.store(db);
            curOut = db;
            minOut = minDb_;
            maxOut = maxDb_;
            resOut = resDb_;
            return true;
        }
        return false;
    }

    bool SetHardwareMute(bool muted) {
        if (!active_.load() || !hasHwVolume_ || fd_ < 0 || unplugged_.load()) return false;
        if (topo_.hasMute) {
            uint8_t m = muted ? 1 : 0;
            uint16_t wVal = static_cast<uint16_t>(0x01u << 8);
            uint16_t wIdx = static_cast<uint16_t>((topo_.featureUnitId << 8) | (topo_.acIfaceId & 0xff));
            std::lock_guard<std::mutex> lk(ctrlMu_);
            int rc = UsbControlIoctl(fd_, 0x21, 0x01, wVal, wIdx, &m, 1, 180);
            if (rc >= 0) return true;
        }
        return SetHardwareVolumeDb(muted ? minDb_ : std::max(minDb_ + 20.0, currentDb_.load())).first;
    }

    PollSnapshot PollState() {
        PollSnapshot s;
        s.active = active_.load();
        s.unplugged = unplugged_.load();
        s.streaming = streaming_.load();
        s.actualRateHz = actualRateHz_.load();
        s.currentDb = currentDb_.load();
        s.minDb = minDb_;
        s.maxDb = maxDb_;
        s.underruns = underruns_.load();
        s.packetsSent = packetsSent_.load();
        s.feedbackRateHz = feedbackRateHz_.load();
        {
            std::lock_guard<std::mutex> lk(evtMu_);
            s.hidEvents.swap(pendingHidEvents_);
        }
        return s;
    }

    void Close() {
        if (active_.load() || usbThread_.joinable() || fifoThread_.joinable()) {
            stopReq_.store(true);
            streaming_.store(false);
            if (fifoThread_.joinable()) fifoThread_.join();
            if (usbThread_.joinable()) usbThread_.join();
        }
        RollbackAndClear();
    }

    ~UsbUacDirectEngine() {
        Close();
    }

private:
    bool ClaimInterfaceInternal(int ifno, bool& flag) {
        DisconnectKernelDriver(fd_, ifno);
        int rc = ioctl(fd_, USBDEVFS_CLAIMINTERFACE, &ifno);
        if (rc < 0) {
            lastClaimErrno_ = errno;
            UAC_LOGW("CLAIMINTERFACE #%{public}d failed errno=%{public}d (%{public}s)", ifno, errno, std::strerror(errno));
            return false;
        }
        flag = true;
        UAC_LOGI("CLAIMINTERFACE #%{public}d OK", ifno);
        return true;
    }

    void RollbackAndClear() {
        if (fd_ >= 0) {
            if (claimedAs_ && topo_.asIfaceId >= 0) {
                struct usbdevfs_setinterface si;
                si.interface = static_cast<unsigned int>(topo_.asIfaceId);
                si.altsetting = 0;
                ioctl(fd_, USBDEVFS_SETINTERFACE, &si);
            }
            if (claimedHid_ && topo_.hidIfaceId >= 0) {
                unsigned int n = static_cast<unsigned int>(topo_.hidIfaceId);
                ioctl(fd_, USBDEVFS_RELEASEINTERFACE, &n);
                ReconnectKernelDriver(fd_, topo_.hidIfaceId);
            }
            if (claimedAs_ && topo_.asIfaceId >= 0) {
                unsigned int n = static_cast<unsigned int>(topo_.asIfaceId);
                ioctl(fd_, USBDEVFS_RELEASEINTERFACE, &n);
                ReconnectKernelDriver(fd_, topo_.asIfaceId);
            }
            if (claimedAc_ && topo_.acIfaceId >= 0) {
                unsigned int n = static_cast<unsigned int>(topo_.acIfaceId);
                ioctl(fd_, USBDEVFS_RELEASEINTERFACE, &n);
                ReconnectKernelDriver(fd_, topo_.acIfaceId);
            }
        }
        claimedHid_ = false;
        claimedAs_ = false;
        claimedAc_ = false;
        fd_ = -1; // Owned by ArkTS usbManager.closePipe(pipe)
        if (fifoFd_ >= 0) {
            close(fifoFd_);
            fifoFd_ = -1;
        }
        if (!fifoPath_.empty()) {
            unlink(fifoPath_.c_str());
            fifoPath_.clear();
        }
        ring_.reset();
        active_.store(false);
        hasHwVolume_ = false;
        supportedRates_.clear();
        activeVolChannels_.clear();
    }

    void FetchHidReportDescriptor() {
        if (fd_ < 0 || topo_.hidIfaceId < 0) return;
        uint8_t buf[256] = {0};
        int n = UsbControlIoctl(fd_, 0x81, 0x06, 0x2200, static_cast<uint16_t>(topo_.hidIfaceId), buf, sizeof(buf), 250);
        if (n > 0) {
            hidBits_ = ParseHidReportDesc(buf, static_cast<size_t>(n));
            UAC_LOGI("HID desc len=%{public}d parsed=%{public}d vu=%{public}d vd=%{public}d m=%{public}d pp=%{public}d",
                     n, hidBits_.parsed ? 1 : 0, hidBits_.volUpBit, hidBits_.volDownBit, hidBits_.muteBit, hidBits_.playPauseBit);
        }
    }

    int SelectBestAltIndex(int preferredBits, int preferredCh) const {
        int best = -1;
        int bestScore = -1000000;
        for (size_t i = 0; i < topo_.alts.size(); i++) {
            const auto& a = topo_.alts[i];
            if (a.altSetting <= 0 || a.epOutAddr == 0) continue;
            int sc = 0;
            if (a.channels == preferredCh) sc += 10000;
            else if (a.channels == 2) sc += 8000;
            if (preferredBits >= 24) {
                if (a.bitResolution >= 32 && a.subslotSize == 4) sc += 4000;
                else if (a.bitResolution >= 24 && a.subslotSize == 4) sc += 3600;
                else if (a.bitResolution >= 24 && a.subslotSize == 3) sc += 3200;
                else sc += a.bitResolution * 40;
            } else {
                if (a.bitResolution == 16 && a.subslotSize == 2) sc += 3000;
                else if (a.subslotSize == 4) sc += 2600;
            }
            if (a.syncType == 1) sc += 200;
            if (sc > bestScore) { bestScore = sc; best = static_cast<int>(i); }
        }
        return best;
    }

    void QueryClockRates() {
        supportedRates_.clear();
        if (topo_.uacVersion == 2 && topo_.clockSourceId >= 0) {
            uint8_t buf[256] = {0};
            uint16_t wIdx = static_cast<uint16_t>((topo_.clockSourceId << 8) | (topo_.acIfaceId & 0xff));
            int n = UsbControlIoctl(fd_, 0xa1, 0x02, 0x0100, wIdx, buf, sizeof(buf), 250);
            if (n >= 14) {
                int numSub = static_cast<int>(buf[0]) | (static_cast<int>(buf[1]) << 8);
                for (int i = 0; i < numSub && 2 + i * 12 + 11 < n; i++) {
                    const uint8_t* p = buf + 2 + i * 12;
                    uint32_t mn = static_cast<uint32_t>(p[0]) | (static_cast<uint32_t>(p[1]) << 8) |
                                  (static_cast<uint32_t>(p[2]) << 16) | (static_cast<uint32_t>(p[3]) << 24);
                    uint32_t mx = static_cast<uint32_t>(p[4]) | (static_cast<uint32_t>(p[5]) << 8) |
                                  (static_cast<uint32_t>(p[6]) << 16) | (static_cast<uint32_t>(p[7]) << 24);
                    if (mn == mx && mn >= 44100 && mn <= 384000) {
                        if (std::find(supportedRates_.begin(), supportedRates_.end(), static_cast<int32_t>(mn)) == supportedRates_.end()) {
                            supportedRates_.push_back(static_cast<int32_t>(mn));
                        }
                    } else if (mx > mn && mn >= 44100) {
                        const int32_t stdRates[] = {44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000};
                        for (int32_t r : stdRates) {
                            if (r >= static_cast<int32_t>(mn) && r <= static_cast<int32_t>(mx) &&
                                std::find(supportedRates_.begin(), supportedRates_.end(), r) == supportedRates_.end()) {
                                supportedRates_.push_back(r);
                            }
                        }
                    }
                }
            }
            UAC_LOGI("UAC2 clock rates count=%{public}zu (n=%{public}d)", supportedRates_.size(), n);
        } else if (activeAltIdx_ >= 0 && activeAltIdx_ < static_cast<int>(topo_.alts.size())) {
            supportedRates_ = topo_.alts[activeAltIdx_].uac1Rates;
        }
        std::sort(supportedRates_.begin(), supportedRates_.end());
    }

    int PickClosestSupportedRate(int desired) const {
        if (supportedRates_.empty()) return desired > 0 ? desired : 48000;
        if (std::find(supportedRates_.begin(), supportedRates_.end(), desired) != supportedRates_.end()) {
            return desired;
        }
        bool is441 = (desired % 11025) == 0;
        int best = supportedRates_[0];
        int bestDiff = 100000000;
        for (int32_t r : supportedRates_) {
            bool sameFam = ((r % 11025) == 0) == is441;
            int diff = std::abs(r - desired) + (sameFam ? 0 : 500000);
            if (diff < bestDiff) { bestDiff = diff; best = r; }
        }
        return best;
    }

    void ProbeAndVerifyVolume() {
        hasHwVolume_ = false;
        activeVolChannels_.clear();
        if (topo_.featureUnitId < 0 || (!topo_.hasMasterVol && !topo_.hasChannelVol)) {
            return;
        }
        int candidates[3] = {0, 1, 2};
        if (!topo_.hasMasterVol) { candidates[0] = 1; candidates[1] = 2; candidates[2] = 0; }
        int workingCh = -1;
        for (int ch : candidates) {
            uint16_t wVal = static_cast<uint16_t>((0x02u << 8) | (ch & 0xff));
            uint16_t wIdx = static_cast<uint16_t>((topo_.featureUnitId << 8) | (topo_.acIfaceId & 0xff));
            if (topo_.uacVersion == 2) {
                uint8_t rbuf[64] = {0};
                int rn = UsbControlIoctl(fd_, 0xa1, 0x02, wVal, wIdx, rbuf, sizeof(rbuf), 220);
                if (rn < 8) rn = UsbControlIoctl(fd_, 0xa1, 0x02, wVal, wIdx, rbuf, 8, 220);
                if (rn >= 8) {
                    double mn = DecodeDb88(rbuf[2], rbuf[3]);
                    double mx = DecodeDb88(rbuf[4], rbuf[5]);
                    double rs = DecodeDb88(rbuf[6], rbuf[7]);
                    if (mx > mn) {
                        minDb_ = mn;
                        maxDb_ = mx;
                        resDb_ = rs > 0.0 ? rs : 0.5;
                        workingCh = ch;
                    }
                }
                uint8_t cbuf[2] = {0, 0};
                int cn = UsbControlIoctl(fd_, 0xa1, 0x01, wVal, wIdx, cbuf, 2, 220);
                if (cn >= 2) {
                    double cur = DecodeDb88(cbuf[0], cbuf[1]);
                    if (cur >= minDb_ - 1.0 && cur <= maxDb_ + 1.0) currentDb_.store(cur);
                    workingCh = ch;
                    break;
                }
                if (workingCh >= 0) break;
            } else {
                uint8_t b[2] = {0, 0};
                int nMin = UsbControlIoctl(fd_, 0xa1, 0x82, wVal, wIdx, b, 2, 220);
                double mn = nMin >= 2 ? DecodeDb88(b[0], b[1]) : -64.0;
                int nMax = UsbControlIoctl(fd_, 0xa1, 0x83, wVal, wIdx, b, 2, 220);
                double mx = nMax >= 2 ? DecodeDb88(b[0], b[1]) : 0.0;
                if (mx > mn) { minDb_ = mn; maxDb_ = mx; workingCh = ch; }
                int nRes = UsbControlIoctl(fd_, 0xa1, 0x84, wVal, wIdx, b, 2, 220);
                if (nRes >= 2) {
                    double rs = DecodeDb88(b[0], b[1]);
                    if (rs > 0.0) resDb_ = rs;
                }
                int nCur = UsbControlIoctl(fd_, 0xa1, 0x81, wVal, wIdx, b, 2, 220);
                if (nCur >= 2) {
                    currentDb_.store(DecodeDb88(b[0], b[1]));
                    workingCh = ch;
                    break;
                }
                if (workingCh >= 0) break;
            }
        }

        if (workingCh == 0) activeVolChannels_ = {0};
        else if (workingCh == 1 || workingCh == 2) activeVolChannels_ = {1, 2};
        else activeVolChannels_ = topo_.hasMasterVol ? std::vector<int>{0} : std::vector<int>{1, 2};

        // Live write-back verification of SET_CUR on Feature Unit
        uint8_t payload[2];
        EncodeDb88(currentDb_.load(), payload);
        uint16_t wVal = static_cast<uint16_t>((0x02u << 8) | (activeVolChannels_[0] & 0xff));
        uint16_t wIdx = static_cast<uint16_t>((topo_.featureUnitId << 8) | (topo_.acIfaceId & 0xff));
        int wrc = UsbControlIoctl(fd_, 0x21, 0x01, wVal, wIdx, payload, 2, 220);
        hasHwVolume_ = (wrc >= 0);
        UAC_LOGI("FU #%{public}d volume probe: ch=%{public}d range=[%{public}.1f..%{public}.1f / %{public}.2f] cur=%{public}.1f SET_CUR rc=%{public}d",
                 topo_.featureUnitId, activeVolChannels_[0], minDb_, maxDb_, resDb_, currentDb_.load(), wrc);
    }

    uint32_t EffectiveMaxPacketBytes(uint16_t rawMaxPkt) const {
        uint32_t base = static_cast<uint32_t>(rawMaxPkt & 0x07ffu);
        uint32_t mult = highSpeed_ ? (1u + static_cast<uint32_t>((rawMaxPkt >> 11) & 0x03u)) : 1u;
        return std::max<uint32_t>(64u, base * mult);
    }

    double PacketsPerSecondForAlt(const UacAltSetting& alt) const {
        if (!highSpeed_) return 1000.0;
        int shift = std::max(0, std::min(6, static_cast<int>(alt.epOutInterval) - 1));
        return 8000.0 / static_cast<double>(1 << shift);
    }

    int IsoPacketsPerUrb() const {
        return highSpeed_ ? 16 : 4; // 2ms/URB @ HS, 4ms/URB @ FS (slashes ioctl rate 2x-4x)
    }

    bool ApplyAltAndClockLocked(int altIdx, int rateHz) {
        if (fd_ < 0 || altIdx < 0 || altIdx >= static_cast<int>(topo_.alts.size())) return false;
        const auto& a = topo_.alts[altIdx];
        struct usbdevfs_setinterface si;
        si.interface = static_cast<unsigned int>(a.interfaceId);
        si.altsetting = static_cast<unsigned int>(a.altSetting);
        if (ioctl(fd_, USBDEVFS_SETINTERFACE, &si) < 0) {
            UAC_LOGE("SETINTERFACE #%d alt=%d failed errno=%d (%s)", a.interfaceId, a.altSetting, errno, std::strerror(errno));
            return false;
        }
        bool clkOk = false;
        if (topo_.uacVersion == 2 && topo_.clockSourceId >= 0) {
            uint8_t buf[4] = {
                static_cast<uint8_t>(rateHz & 0xff),
                static_cast<uint8_t>((rateHz >> 8) & 0xff),
                static_cast<uint8_t>((rateHz >> 16) & 0xff),
                static_cast<uint8_t>((rateHz >> 24) & 0xff)
            };
            uint16_t wIdx = static_cast<uint16_t>((topo_.clockSourceId << 8) | (topo_.acIfaceId & 0xff));
            int rc = UsbControlIoctl(fd_, 0x21, 0x01, 0x0100, wIdx, buf, 4, 250);
            clkOk = (rc >= 0);
            if (clkOk) usleep(15000);
            UAC_LOGI("UAC2 SetClock clk=%{public}d rate=%{public}d rc=%{public}d", topo_.clockSourceId, rateHz, rc);
        } else {
            uint8_t buf[3] = {
                static_cast<uint8_t>(rateHz & 0xff),
                static_cast<uint8_t>((rateHz >> 8) & 0xff),
                static_cast<uint8_t>((rateHz >> 16) & 0xff)
            };
            int rc = UsbControlIoctl(fd_, 0x22, 0x01, 0x0100, a.epOutAddr, buf, 3, 250);
            clkOk = (rc >= 0);
        }
        activeAltIdx_ = altIdx;
        actualRateHz_.store(rateHz);
        feedbackRateHz_.store(rateHz);
        double pktsPerSec = PacketsPerSecondForAlt(a);
        samplesPerPktFp16_.store(static_cast<uint32_t>(std::llround((static_cast<double>(rateHz) / pktsPerSec) * 65536.0)));
        return clkOk || topo_.uacVersion == 1;
    }

    void FifoReaderLoop() {
        uint8_t tmp[16384];
        uint8_t discardBuf[16384];
        while (!stopReq_.load()) {
            const int64_t nowMs = MonotonicMs();
            if (flushReq_.load()) {
                // Drain stale bytes already inside kernel pipe
                while (read(fifoFd_, discardBuf, sizeof(discardBuf)) > 0) {}
                if (ring_) ring_->clear();
                flushReq_.store(false);
            }
            const bool mustDiscard = !streaming_.load() ||
                                     reconfigReq_.load() ||
                                     unplugged_.load() ||
                                     (nowMs < unblockUntilMs_.load() && unblockDiscard_.load());
            if (mustDiscard) {
                ssize_t n = read(fifoFd_, discardBuf, sizeof(discardBuf));
                if (n <= 0) {
                    struct pollfd pfd;
                    pfd.fd = fifoFd_;
                    pfd.events = POLLIN;
                    poll(&pfd, 1, 2);
                }
                continue;
            }
            const bool bypassPace = (nowMs < unblockUntilMs_.load()) ||
                                    isoStalled_.load() ||
                                    (nowMs - lastUsbDrainMs_.load() > 150);
            if (!bypassPace) {
                // Soft high-water pacing (~90ms of stereo S32LE) so mpv keeps smooth real-time cadence
                int sr = std::max(44100, actualRateHz_.load());
                size_t targetHighWater = static_cast<size_t>(sr) * 8 * 90 / 1000;
                if (targetHighWater > kRingCapacityBytes / 2) targetHighWater = kRingCapacityBytes / 2;
                if (ring_ && ring_->available() >= targetHighWater) {
                    usleep(1000);
                    continue;
                }
            }
            struct pollfd pfd;
            pfd.fd = fifoFd_;
            pfd.events = POLLIN;
            int pr = poll(&pfd, 1, 5);
            if (pr > 0 && (pfd.revents & POLLIN)) {
                if (bypassPace) {
                    ssize_t n = read(fifoFd_, tmp, sizeof(tmp));
                    if (n > 0 && ring_) {
                        ring_->writeOverwrite(tmp, static_cast<size_t>(n));
                    }
                } else {
                    size_t want = ring_ ? std::min(sizeof(tmp), ring_->freeSpace()) : sizeof(tmp);
                    if (want == 0) {
                        usleep(1000);
                        continue;
                    }
                    ssize_t n = read(fifoFd_, tmp, want);
                    if (n > 0 && ring_) {
                        ring_->write(tmp, static_cast<size_t>(n));
                    }
                }
            }
        }
    }

    void FillIsoOutUrb(UrbSlot& slot, const UacAltSetting& alt, uint32_t& phaseFp16,
                       float& curGain, std::vector<uint8_t>& frameScratch) {
        if (fadeResetReq_.exchange(false, std::memory_order_acq_rel)) {
            curGain = 0.0f;
        }
        const int pktsPerUrb = IsoPacketsPerUrb();
        const int ch = std::max(1, alt.channels);
        const int subslot = std::max(2, std::min(4, alt.subslotSize));
        const int dacFrameBytes = ch * subslot;
        const int srcFrameBytes = 2 * 4; // mpv always sends stereo S32LE into FIFO
        const uint32_t sppFp16 = samplesPerPktFp16_.load(std::memory_order_relaxed);
        const uint32_t maxPktBytes = EffectiveMaxPacketBytes(alt.epOutMaxPacket);
        const uint32_t maxFramesPerPkt = std::max<uint32_t>(1, maxPktBytes / dacFrameBytes);
        const int sr = std::max(44100, actualRateHz_.load(std::memory_order_relaxed));
        const float fadeInStep = 1.0f / static_cast<float>(std::max(64, sr / 200));   // ~5ms
        const float fadeOutStep = 1.0f / static_cast<float>(std::max(64, sr / 300));  // ~3.3ms

        auto packFrames = [&](const uint8_t* src, uint8_t* dst, uint32_t frames, bool applyGain, float targetGain) {
            if (!applyGain) {
                // Bit-Perfect steady-state fast path: zero LSB mutation
                if (ch == 2 && subslot == 4) {
                    std::memcpy(dst, src, frames * dacFrameBytes);
                } else {
                    for (uint32_t f = 0; f < frames; f++) {
                        const uint8_t* sf = src + f * srcFrameBytes;
                        uint8_t* df = dst + f * dacFrameBytes;
                        for (int c = 0; c < ch; c++) {
                            const uint8_t* sample = sf + (c < 2 ? c * 4 : 0);
                            if (subslot == 4) {
                                df[c * 4 + 0] = sample[0];
                                df[c * 4 + 1] = sample[1];
                                df[c * 4 + 2] = sample[2];
                                df[c * 4 + 3] = sample[3];
                            } else if (subslot == 3) {
                                // Pack top 24-bit of S32LE losslessly into 3-byte LE
                                df[c * 3 + 0] = sample[1];
                                df[c * 3 + 1] = sample[2];
                                df[c * 3 + 2] = sample[3];
                            } else {
                                // Pack top 16-bit of S32LE into 2-byte LE
                                df[c * 2 + 0] = sample[2];
                                df[c * 2 + 1] = sample[3];
                            }
                        }
                    }
                }
                return;
            }
            for (uint32_t f = 0; f < frames; f++) {
                if (targetGain > curGain) {
                    curGain = std::min(targetGain, curGain + fadeInStep);
                } else if (targetGain < curGain) {
                    curGain = std::max(targetGain, curGain - fadeOutStep);
                }
                const float g = curGain;
                const uint8_t* sf = src + f * srcFrameBytes;
                uint8_t* df = dst + f * dacFrameBytes;
                for (int c = 0; c < ch; c++) {
                    int32_t s32 = 0;
                    std::memcpy(&s32, sf + (c < 2 ? c * 4 : 0), sizeof(int32_t));
                    int64_t scaled = std::llround(static_cast<double>(s32) * static_cast<double>(g));
                    if (scaled > 2147483647LL) scaled = 2147483647LL;
                    if (scaled < -2147483648LL) scaled = -2147483648LL;
                    uint32_t u = static_cast<uint32_t>(static_cast<int32_t>(scaled));
                    if (subslot == 4) {
                        df[c * 4 + 0] = static_cast<uint8_t>(u & 0xffu);
                        df[c * 4 + 1] = static_cast<uint8_t>((u >> 8) & 0xffu);
                        df[c * 4 + 2] = static_cast<uint8_t>((u >> 16) & 0xffu);
                        df[c * 4 + 3] = static_cast<uint8_t>((u >> 24) & 0xffu);
                    } else if (subslot == 3) {
                        df[c * 3 + 0] = static_cast<uint8_t>((u >> 8) & 0xffu);
                        df[c * 3 + 1] = static_cast<uint8_t>((u >> 16) & 0xffu);
                        df[c * 3 + 2] = static_cast<uint8_t>((u >> 24) & 0xffu);
                    } else {
                        df[c * 2 + 0] = static_cast<uint8_t>((u >> 16) & 0xffu);
                        df[c * 2 + 1] = static_cast<uint8_t>((u >> 24) & 0xffu);
                    }
                }
            }
        };

        struct usbdevfs_urb* u = slot.urb();
        u->type = USBDEVFS_URB_TYPE_ISO;
        u->endpoint = alt.epOutAddr;
        u->flags = USBDEVFS_URB_ISO_ASAP;
        u->number_of_packets = pktsPerUrb;
        u->usercontext = &slot;

        size_t outCursor = 0;
        bool isPlaying = streaming_.load(std::memory_order_relaxed);
        for (int p = 0; p < pktsPerUrb; p++) {
            phaseFp16 += sppFp16;
            uint32_t frames = phaseFp16 >> 16;
            phaseFp16 &= 0xffffu;
            if (frames > maxFramesPerPkt) frames = maxFramesPerPkt;
            size_t pktBytes = frames * dacFrameBytes;
            if (outCursor + pktBytes > slot.dataBuf.size()) {
                frames = static_cast<uint32_t>((slot.dataBuf.size() - outCursor) / dacFrameBytes);
                pktBytes = frames * dacFrameBytes;
            }
            u->iso_frame_desc[p].length = static_cast<unsigned int>(pktBytes);
            u->iso_frame_desc[p].actual_length = 0;
            u->iso_frame_desc[p].status = 0;

            uint8_t* dst = slot.dataBuf.data() + outCursor;
            size_t needSrcBytes = frames * srcFrameBytes;
            if (isPlaying && ring_ && frames > 0) {
                if (frameScratch.size() < needSrcBytes) frameScratch.resize(needSrcBytes);
                size_t got = ring_->read(frameScratch.data(), needSrcBytes);
                uint32_t gotFrames = static_cast<uint32_t>(got / srcFrameBytes);
                if (gotFrames == frames) {
                    if (curGain >= 0.9999f) {
                        curGain = 1.0f;
                        packFrames(frameScratch.data(), dst, frames, false, 1.0f);
                    } else {
                        packFrames(frameScratch.data(), dst, frames, true, 1.0f);
                    }
                } else {
                    underruns_.fetch_add(1, std::memory_order_relaxed);
                    if (gotFrames > 0) {
                        packFrames(frameScratch.data(), dst, gotFrames, true, 0.0f);
                        std::memset(dst + gotFrames * dacFrameBytes, 0, (frames - gotFrames) * dacFrameBytes);
                    } else {
                        std::memset(dst, 0, pktBytes);
                    }
                    curGain = 0.0f;
                }
            } else if (!isPlaying && curGain > 0.0001f && ring_ && frames > 0) {
                if (frameScratch.size() < needSrcBytes) frameScratch.resize(needSrcBytes);
                size_t got = ring_->read(frameScratch.data(), needSrcBytes);
                uint32_t gotFrames = static_cast<uint32_t>(got / srcFrameBytes);
                if (gotFrames > 0) {
                    packFrames(frameScratch.data(), dst, gotFrames, true, 0.0f);
                    if (gotFrames < frames) {
                        std::memset(dst + gotFrames * dacFrameBytes, 0, (frames - gotFrames) * dacFrameBytes);
                        curGain = 0.0f;
                    }
                } else {
                    std::memset(dst, 0, pktBytes);
                    curGain = 0.0f;
                }
                if (curGain <= 0.0001f) {
                    curGain = 0.0f;
                    if (pendingPauseFlush_.exchange(false)) flushReq_.store(true);
                }
            } else {
                curGain = 0.0f;
                if (pendingPauseFlush_.exchange(false)) flushReq_.store(true);
                std::memset(dst, 0, pktBytes);
            }
            outCursor += pktBytes;
        }
        u->buffer = slot.dataBuf.data();
        u->buffer_length = static_cast<int>(outCursor);
    }

    bool SubmitIsoUrb(UrbSlot& slot, const UacAltSetting& alt, uint32_t& phaseFp16,
                      float& curGain, std::vector<uint8_t>& frameScratch) {
        if (fd_ < 0 || stopReq_.load()) return false;
        FillIsoOutUrb(slot, alt, phaseFp16, curGain, frameScratch);
        if (ioctl(fd_, USBDEVFS_SUBMITURB, slot.urb()) == 0) {
            slot.inFlight = true;
            lastUsbDrainMs_.store(MonotonicMs(), std::memory_order_relaxed);
            return true;
        }
        int err = errno;
        if (err == ENODEV || err == ESHUTDOWN) {
            unplugged_.store(true);
        } else {
            uint32_t cnt = ++isoSubmitErrCount_;
            if (cnt <= 8 || (cnt % 200) == 0) {
                UAC_LOGW("SubmitIsoUrb failed ep=0x%{public}x len=%{public}d alt=%{public}d errno=%{public}d (%{public}s) count=%{public}u",
                         alt.epOutAddr, slot.urb()->buffer_length, alt.altSetting, err, std::strerror(err), cnt);
            }
        }
        return false;
    }

    bool SubmitFbUrb(UrbSlot& slot, const UacAltSetting& alt) {
        if (fd_ < 0 || alt.epFbAddr == 0 || stopReq_.load()) return false;
        struct usbdevfs_urb* u = slot.urb();
        u->type = USBDEVFS_URB_TYPE_ISO;
        u->endpoint = alt.epFbAddr;
        u->flags = USBDEVFS_URB_ISO_ASAP;
        u->buffer = slot.dataBuf.data();
        u->buffer_length = static_cast<int>(slot.dataBuf.size());
        u->number_of_packets = 1;
        u->usercontext = &slot;
        u->iso_frame_desc[0].length = static_cast<unsigned int>(slot.dataBuf.size());
        u->iso_frame_desc[0].actual_length = 0;
        u->iso_frame_desc[0].status = 0;
        if (ioctl(fd_, USBDEVFS_SUBMITURB, u) == 0) {
            slot.inFlight = true;
            return true;
        }
        int err = errno;
        if (err == ENODEV || err == ESHUTDOWN) {
            unplugged_.store(true);
        } else if (++fbSubmitErrCount_ <= 5) {
            UAC_LOGW("SubmitFbUrb failed ep=0x%{public}x errno=%{public}d (%{public}s)",
                     alt.epFbAddr, err, std::strerror(err));
        }
        return false;
    }

    bool SubmitHidUrb(UrbSlot& slot) {
        if (fd_ < 0 || !claimedHid_ || topo_.hidEpInAddr == 0 || stopReq_.load()) return false;
        struct usbdevfs_urb* u = slot.urb();
        u->type = USBDEVFS_URB_TYPE_INTERRUPT;
        u->endpoint = topo_.hidEpInAddr;
        u->flags = 0; // Do NOT set SHORT_NOT_OK
        u->buffer = slot.dataBuf.data();
        u->buffer_length = static_cast<int>(slot.dataBuf.size());
        u->usercontext = &slot;
        if (ioctl(fd_, USBDEVFS_SUBMITURB, u) == 0) {
            slot.inFlight = true;
            return true;
        }
        int err = errno;
        if (err == ENODEV || err == ESHUTDOWN) {
            unplugged_.store(true);
        } else if (++hidSubmitErrCount_ <= 5) {
            UAC_LOGW("SubmitHidUrb failed ep=0x%{public}x errno=%{public}d (%{public}s)",
                     topo_.hidEpInAddr, err, std::strerror(err));
        }
        return false;
    }

    void HandleFeedbackPacket(const UrbSlot& slot, const UacAltSetting& alt) {
        const auto* u = reinterpret_cast<const struct usbdevfs_urb*>(slot.urbStorage.data());
        int alen = u->iso_frame_desc[0].actual_length;
        if (u->iso_frame_desc[0].status != 0 || alen < 3) return;
        const uint8_t* p = slot.dataBuf.data();
        double spp = 0.0;
        if (alen >= 4 && highSpeed_) {
            uint32_t fp16 = static_cast<uint32_t>(p[0]) | (static_cast<uint32_t>(p[1]) << 8) |
                            (static_cast<uint32_t>(p[2]) << 16) | (static_cast<uint32_t>(p[3]) << 24);
            spp = static_cast<double>(fp16) / 65536.0;
        } else {
            uint32_t fp14 = static_cast<uint32_t>(p[0]) | (static_cast<uint32_t>(p[1]) << 8) |
                            (static_cast<uint32_t>(p[2]) << 16);
            spp = static_cast<double>(fp14) / 16384.0;
        }
        double pktsPerSec = PacketsPerSecondForAlt(alt);
        double nominalRate = static_cast<double>(actualRateHz_.load());
        double fbRate = spp * pktsPerSec;
        if (nominalRate > 0.0 && fbRate >= nominalRate * 0.98 && fbRate <= nominalRate * 1.02) {
            samplesPerPktFp16_.store(static_cast<uint32_t>(std::llround(spp * 65536.0)), std::memory_order_relaxed);
            feedbackRateHz_.store(static_cast<int>(std::llround(fbRate)), std::memory_order_relaxed);
        }
    }

    void UsbRtLoop() {
        std::vector<std::unique_ptr<UrbSlot>> isoSlots;
        std::vector<std::unique_ptr<UrbSlot>> fbSlots;
        std::unique_ptr<UrbSlot> hidSlot;
        std::vector<uint8_t> frameScratch(4096, 0);
        uint32_t phaseFp16 = 0;
        float curGain = 0.0f;
        int isoErrStreak = 0;
        int fbErrStreak = 0;
        int hidErrStreak = 0;
        bool fbDisabled = false;
        bool hidDisabled = false;
        int64_t lastVolReadbackMs = MonotonicMs();

        auto allocAndStart = [&]() {
            isoSlots.clear();
            fbSlots.clear();
            if (activeAltIdx_ < 0 || activeAltIdx_ >= static_cast<int>(topo_.alts.size())) return;
            const auto& alt = topo_.alts[activeAltIdx_];
            const int pktsPerUrb = IsoPacketsPerUrb();
            size_t isoUrbSz = sizeof(struct usbdevfs_urb) + pktsPerUrb * sizeof(struct usbdevfs_iso_packet_desc);
            size_t isoBufSz = static_cast<size_t>(EffectiveMaxPacketBytes(alt.epOutMaxPacket)) * pktsPerUrb;
            for (int i = 0; i < kNumIsoOutUrbs; i++) {
                auto s = std::make_unique<UrbSlot>();
                s->kind = 1;
                s->urbStorage.assign(isoUrbSz, 0);
                s->dataBuf.assign(isoBufSz, 0);
                if (!SubmitIsoUrb(*s, alt, phaseFp16, curGain, frameScratch)) {
                    isoErrStreak++;
                }
                isoSlots.push_back(std::move(s));
            }
            if (alt.epFbAddr != 0 && !fbDisabled) {
                size_t fbUrbSz = sizeof(struct usbdevfs_urb) + sizeof(struct usbdevfs_iso_packet_desc);
                size_t fbBufSz = std::max<size_t>(4, alt.epFbMaxPacket & 0x07ffu);
                for (int i = 0; i < kNumFbInUrbs; i++) {
                    auto s = std::make_unique<UrbSlot>();
                    s->kind = 2;
                    s->urbStorage.assign(fbUrbSz, 0);
                    s->dataBuf.assign(fbBufSz, 0);
                    SubmitFbUrb(*s, alt);
                    fbSlots.push_back(std::move(s));
                }
            }
            if (!hidSlot && !hidDisabled && claimedHid_ && topo_.hidEpInAddr != 0) {
                hidSlot = std::make_unique<UrbSlot>();
                hidSlot->kind = 3;
                hidSlot->urbStorage.assign(sizeof(struct usbdevfs_urb), 0);
                hidSlot->dataBuf.assign(std::max<size_t>(8, topo_.hidEpInMaxPkt & 0x07ffu), 0);
                SubmitHidUrb(*hidSlot);
            }
        };

        auto discardStreamUrbs = [&]() {
            for (auto& s : isoSlots) {
                if (s->inFlight) ioctl(fd_, USBDEVFS_DISCARDURB, s->urb());
            }
            for (auto& s : fbSlots) {
                if (s->inFlight) ioctl(fd_, USBDEVFS_DISCARDURB, s->urb());
            }
            // Drain reaped stream URBs briefly
            for (int k = 0; k < 40; k++) {
                bool any = false;
                for (auto& s : isoSlots) if (s->inFlight) any = true;
                for (auto& s : fbSlots) if (s->inFlight) any = true;
                if (!any) break;
                void* reaped = nullptr;
                if (ioctl(fd_, USBDEVFS_REAPURBNDELAY, &reaped) == 0 && reaped != nullptr) {
                    auto* u = reinterpret_cast<struct usbdevfs_urb*>(reaped);
                    auto* sl = reinterpret_cast<UrbSlot*>(u->usercontext);
                    if (sl) sl->inFlight = false;
                } else {
                    usleep(1000);
                }
            }
        };

        allocAndStart();

        while (!stopReq_.load() && !unplugged_.load()) {
            if (reconfigReq_.load()) {
                reconfigReq_.store(false);
                discardStreamUrbs();
                int targetAlt = pendingReconfigAltIdx_.load();
                int targetRate = pendingReconfigRate_.load();
                phaseFp16 = 0;
                curGain = 0.0f;
                isoErrStreak = 0;
                fbErrStreak = 0;
                fbDisabled = false;
                isoStalled_.store(false);
                isoSubmitErrCount_ = 0;
                fbSubmitErrCount_ = 0;
                bool ok = ApplyAltAndClockLocked(targetAlt, targetRate);
                reconfigOk_.store(ok);
                reconfigDone_.store(true);
                if (ring_) ring_->clear();
                allocAndStart();
                continue;
            }

            struct pollfd pfd;
            pfd.fd = fd_;
            pfd.events = POLLOUT | POLLERR | POLLHUP;
            int pr = poll(&pfd, 1, 10);
            if (pr < 0) {
                if (errno == EINTR) continue;
                unplugged_.store(true);
                break;
            }
            if (pfd.revents & (POLLERR | POLLHUP)) {
                unplugged_.store(true);
                break;
            }

            const int pktsPerUrb = IsoPacketsPerUrb();
            while (!stopReq_.load() && !unplugged_.load()) {
                void* reaped = nullptr;
                int rc = ioctl(fd_, USBDEVFS_REAPURBNDELAY, &reaped);
                if (rc < 0) {
                    if (errno == EAGAIN) break;
                    if (errno == ENODEV || errno == ESHUTDOWN) unplugged_.store(true);
                    break;
                }
                if (!reaped) break;
                auto* u = reinterpret_cast<struct usbdevfs_urb*>(reaped);
                auto* sl = reinterpret_cast<UrbSlot*>(u->usercontext);
                if (!sl) continue;
                sl->inFlight = false;

                if (u->status == -ENODEV || u->status == -ESHUTDOWN || u->status == -EPROTO) {
                    unplugged_.store(true);
                    break;
                }

                if (activeAltIdx_ < 0 || activeAltIdx_ >= static_cast<int>(topo_.alts.size())) continue;
                const auto& curAlt = topo_.alts[activeAltIdx_];

                if (sl->kind == 1) {
                    if (u->status == 0) {
                        isoErrStreak = 0;
                        isoStalled_.store(false);
                        lastUsbDrainMs_.store(MonotonicMs(), std::memory_order_relaxed);
                        packetsSent_.fetch_add(pktsPerUrb, std::memory_order_relaxed);
                        SubmitIsoUrb(*sl, curAlt, phaseFp16, curGain, frameScratch);
                    } else {
                        isoErrStreak++;
                        uint32_t lc = ++isoReapErrLogCount_;
                        if (lc <= 8 || (lc % 200) == 0) {
                            UAC_LOGW("ISO OUT reaped status=%{public}d streak=%{public}d", u->status, isoErrStreak);
                        }
                        usleep(2000);
                        if (isoErrStreak >= 40) {
                            isoStalled_.store(true);
                        } else if (!SubmitIsoUrb(*sl, curAlt, phaseFp16, curGain, frameScratch)) {
                            isoErrStreak++;
                        }
                    }
                } else if (sl->kind == 2) {
                    if (u->status == 0) {
                        fbErrStreak = 0;
                        HandleFeedbackPacket(*sl, curAlt);
                        if (!fbDisabled) {
                            SubmitFbUrb(*sl, curAlt);
                        }
                    } else {
                        fbErrStreak++;
                        if (fbErrStreak >= 10) {
                            if (!fbDisabled) {
                                UAC_LOGW("Disabling FB IN after %{public}d consecutive errors (last=%{public}d)", fbErrStreak, u->status);
                                fbDisabled = true;
                            }
                        } else {
                            usleep(2000);
                            SubmitFbUrb(*sl, curAlt);
                        }
                    }
                } else if (sl->kind == 3) {
                    if (u->status == 0) {
                        hidErrStreak = 0;
                        if (u->actual_length > 0) {
                            std::string evt = DecodeHidPacket(sl->dataBuf.data(), u->actual_length, hidBits_);
                            if (!evt.empty()) {
                                UAC_LOGI("HID button evt=%{public}s len=%{public}d", evt.c_str(), u->actual_length);
                                // Directly step hardware Feature Unit volume if vol_up/vol_down
                                if (hasHwVolume_ && (evt == "vol_up" || evt == "vol_down")) {
                                    double step = std::max(resDb_, 1.0);
                                    SetHardwareVolumeDb(currentDb_.load() + (evt == "vol_up" ? step : -step));
                                }
                                std::lock_guard<std::mutex> lk(evtMu_);
                                if (pendingHidEvents_.size() < 16) {
                                    pendingHidEvents_.push_back(evt);
                                }
                            }
                        }
                        if (!hidDisabled) {
                            SubmitHidUrb(*sl);
                        }
                    } else {
                        hidErrStreak++;
                        if (hidErrStreak >= 10) {
                            if (!hidDisabled) {
                                UAC_LOGW("Disabling HID IN after %{public}d consecutive errors (last=%{public}d)", hidErrStreak, u->status);
                                hidDisabled = true;
                            }
                        } else {
                            usleep(5000);
                            SubmitHidUrb(*sl);
                        }
                    }
                }
            }

            // Recover idle ISO slots cleanly without busy-spinning
            if (!stopReq_.load() && !unplugged_.load() && !reconfigReq_.load() &&
                activeAltIdx_ >= 0 && activeAltIdx_ < static_cast<int>(topo_.alts.size())) {
                const auto& curAlt = topo_.alts[activeAltIdx_];
                int inFlightIso = 0;
                for (auto& s : isoSlots) {
                    if (s->inFlight) inFlightIso++;
                }
                if (inFlightIso == 0) {
                    if (isoErrStreak < 40) {
                        for (auto& s : isoSlots) {
                            if (!s->inFlight) {
                                if (SubmitIsoUrb(*s, curAlt, phaseFp16, curGain, frameScratch)) {
                                    inFlightIso++;
                                    isoErrStreak = 0;
                                    isoStalled_.store(false);
                                } else {
                                    isoErrStreak++;
                                }
                            }
                        }
                    }
                    if (inFlightIso == 0) {
                        isoStalled_.store(true);
                        usleep(5000);
                    }
                }
            }

            // Periodic off-thread GET_CUR readback so physical knob changes sync without blocking Main UI Thread
            int64_t loopNow = MonotonicMs();
            if (hasHwVolume_ && !reconfigReq_.load() && !unplugged_.load() &&
                loopNow - lastVolReadbackMs >= 1200 &&
                loopNow - lastVolWriteMs_.load(std::memory_order_relaxed) >= 700) {
                lastVolReadbackMs = loopNow;
                double cur = 0, mn = 0, mx = 0, rs = 0;
                GetHardwareVolumeDb(cur, mn, mx, rs);
            }
        }

        // Discard everything before exiting thread
        if (fd_ >= 0) {
            discardStreamUrbs();
            if (hidSlot && hidSlot->inFlight) {
                ioctl(fd_, USBDEVFS_DISCARDURB, hidSlot->urb());
                for (int k = 0; k < 20 && hidSlot->inFlight; k++) {
                    void* reaped = nullptr;
                    if (ioctl(fd_, USBDEVFS_REAPURBNDELAY, &reaped) == 0 && reaped != nullptr) {
                        auto* u = reinterpret_cast<struct usbdevfs_urb*>(reaped);
                        if (u->usercontext == hidSlot.get()) hidSlot->inFlight = false;
                    } else {
                        usleep(1000);
                    }
                }
            }
        }
    }

    int fd_ = -1;
    int lastClaimErrno_ = 0;
    bool highSpeed_ = true;
    bool claimedAc_ = false;
    bool claimedAs_ = false;
    bool claimedHid_ = false;
    UacTopology topo_;
    HidReportBits hidBits_;
    int activeAltIdx_ = -1;
    std::vector<int32_t> supportedRates_;

    bool hasHwVolume_ = false;
    double minDb_ = -64.0;
    double maxDb_ = 0.0;
    double resDb_ = 0.5;
    std::atomic<double> currentDb_{-12.0};
    std::vector<int> activeVolChannels_;

    std::string fifoPath_;
    int fifoFd_ = -1;
    std::unique_ptr<SpscRing> ring_;
    std::thread fifoThread_;
    std::thread usbThread_;

    std::atomic<bool> active_{false};
    std::atomic<bool> stopReq_{false};
    std::atomic<bool> streaming_{false};
    std::atomic<bool> unplugged_{false};
    std::atomic<bool> flushReq_{false};
    std::atomic<bool> fadeResetReq_{true};
    std::atomic<bool> pendingPauseFlush_{false};
    std::atomic<bool> reconfigReq_{false};
    std::atomic<bool> reconfigDone_{false};
    std::atomic<bool> reconfigOk_{false};
    std::atomic<int> pendingReconfigAltIdx_{-1};
    std::atomic<int> pendingReconfigRate_{48000};
    std::atomic<int> actualRateHz_{48000};
    std::atomic<int> feedbackRateHz_{48000};
    std::atomic<uint32_t> samplesPerPktFp16_{6 * 65536};
    std::atomic<int64_t> underruns_{0};
    std::atomic<int64_t> packetsSent_{0};
    std::atomic<int64_t> lastUsbDrainMs_{0};
    std::atomic<int64_t> unblockUntilMs_{0};
    std::atomic<bool> unblockDiscard_{false};
    std::atomic<int64_t> lastVolWriteMs_{0};
    std::atomic<bool> isoStalled_{false};
    uint32_t isoSubmitErrCount_ = 0;
    uint32_t fbSubmitErrCount_ = 0;
    uint32_t hidSubmitErrCount_ = 0;
    uint32_t isoReapErrLogCount_ = 0;

    std::mutex ctrlMu_;
    std::mutex evtMu_;
    std::vector<std::string> pendingHidEvents_;
};

std::mutex g_uacMu;
UsbUacDirectEngine g_uac;

void SetBool(napi_env env, napi_value obj, const char* k, bool v) {
    napi_value nv; napi_get_boolean(env, v, &nv); napi_set_named_property(env, obj, k, nv);
}
void SetInt(napi_env env, napi_value obj, const char* k, int32_t v) {
    napi_value nv; napi_create_int32(env, v, &nv); napi_set_named_property(env, obj, k, nv);
}
void SetInt64(napi_env env, napi_value obj, const char* k, int64_t v) {
    napi_value nv; napi_create_int64(env, v, &nv); napi_set_named_property(env, obj, k, nv);
}
void SetDouble(napi_env env, napi_value obj, const char* k, double v) {
    napi_value nv; napi_create_double(env, v, &nv); napi_set_named_property(env, obj, k, nv);
}
void SetStr(napi_env env, napi_value obj, const char* k, const std::string& v) {
    napi_value nv; napi_create_string_utf8(env, v.c_str(), v.size(), &nv); napi_set_named_property(env, obj, k, nv);
}

std::string ReadStr(napi_env env, napi_value v) {
    char buf[512] = {0};
    size_t len = 0;
    if (napi_get_value_string_utf8(env, v, buf, sizeof(buf) - 1, &len) != napi_ok) return "";
    return std::string(buf, len);
}

napi_value UacOpen(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    UsbUacDirectEngine::OpenStatus st;
    if (argc >= 3) {
        int32_t fd = -1;
        napi_get_value_int32(env, args[0], &fd);
        void* data = nullptr;
        size_t len = 0;
        napi_get_arraybuffer_info(env, args[1], &data, &len);
        std::string fifoPath = ReadStr(env, args[2]);
        std::lock_guard<std::mutex> lk(g_uacMu);
        st = g_uac.Open(fd, static_cast<const uint8_t*>(data), len, fifoPath);
    } else {
        st.message = "参数数量不足";
    }
    napi_value obj;
    napi_create_object(env, &obj);
    SetBool(env, obj, "ok", st.ok);
    SetStr(env, obj, "message", st.message);
    SetInt(env, obj, "uacVersion", st.uacVersion);
    SetInt(env, obj, "featureUnitId", st.featureUnitId);
    SetInt(env, obj, "clockSourceId", st.clockSourceId);
    SetBool(env, obj, "hasHardwareVolume", st.hasHardwareVolume);
    SetDouble(env, obj, "minDb", st.minDb);
    SetDouble(env, obj, "maxDb", st.maxDb);
    SetDouble(env, obj, "resDb", st.resDb);
    SetDouble(env, obj, "currentDb", st.currentDb);
    SetInt(env, obj, "activeAltSetting", st.activeAlt);
    SetInt(env, obj, "subslotSize", st.subslotSize);
    SetInt(env, obj, "bitResolution", st.bitResolution);
    SetBool(env, obj, "hasHidMonitor", st.hasHidMonitor);
    napi_value ratesArr;
    napi_create_array_with_length(env, st.supportedRates.size(), &ratesArr);
    for (size_t i = 0; i < st.supportedRates.size(); i++) {
        napi_value rv; napi_create_int32(env, st.supportedRates[i], &rv);
        napi_set_element(env, ratesArr, static_cast<uint32_t>(i), rv);
    }
    napi_set_named_property(env, obj, "supportedRates", ratesArr);
    return obj;
}

napi_value UacConfigureStream(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    int32_t sr = 48000, ch = 2, bits = 24;
    if (argc >= 1) napi_get_value_int32(env, args[0], &sr);
    if (argc >= 2) napi_get_value_int32(env, args[1], &ch);
    if (argc >= 3) napi_get_value_int32(env, args[2], &bits);
    UsbUacDirectEngine::StreamConfigStatus st;
    {
        std::lock_guard<std::mutex> lk(g_uacMu);
        st = g_uac.ConfigureStream(sr, ch, bits);
    }
    napi_value obj;
    napi_create_object(env, &obj);
    SetBool(env, obj, "ok", st.ok);
    SetInt(env, obj, "actualRateHz", st.actualRateHz);
    SetInt(env, obj, "altSetting", st.altSetting);
    SetInt(env, obj, "subslotSize", st.subslotSize);
    SetInt(env, obj, "bitResolution", st.bitResolution);
    SetStr(env, obj, "message", st.message);
    return obj;
}

napi_value UacSetStreaming(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    bool playing = false;
    if (argc >= 1) napi_get_value_bool(env, args[0], &playing);
    g_uac.SetStreaming(playing);
    napi_value undef; napi_get_undefined(env, &undef); return undef;
}

napi_value UacFlushPcm(napi_env env, napi_callback_info /*info*/) {
    g_uac.FlushPcm();
    napi_value undef; napi_get_undefined(env, &undef); return undef;
}

napi_value UacUnblockFifo(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    bool discard = false;
    int32_t durationMs = 220;
    if (argc >= 1) napi_get_value_bool(env, args[0], &discard);
    if (argc >= 2) napi_get_value_int32(env, args[1], &durationMs);
    g_uac.UnblockFifo(discard, durationMs);
    napi_value undef; napi_get_undefined(env, &undef); return undef;
}

napi_value UacSetHardwareVolumeDb(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    double db = -12.0;
    if (argc >= 1) napi_get_value_double(env, args[0], &db);
    auto res = g_uac.SetHardwareVolumeDb(db);
    napi_value obj;
    napi_create_object(env, &obj);
    SetBool(env, obj, "ok", res.first);
    SetDouble(env, obj, "appliedDb", res.second);
    return obj;
}

napi_value UacGetHardwareVolumeDb(napi_env env, napi_callback_info /*info*/) {
    double cur = -12.0, mn = -64.0, mx = 0.0, rs = 0.5;
    bool ok = g_uac.GetHardwareVolumeDb(cur, mn, mx, rs);
    napi_value obj;
    napi_create_object(env, &obj);
    SetBool(env, obj, "ok", ok);
    SetDouble(env, obj, "currentDb", cur);
    SetDouble(env, obj, "minDb", mn);
    SetDouble(env, obj, "maxDb", mx);
    SetDouble(env, obj, "resDb", rs);
    return obj;
}

napi_value UacSetHardwareMute(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    bool muted = false;
    if (argc >= 1) napi_get_value_bool(env, args[0], &muted);
    napi_value out; napi_get_boolean(env, g_uac.SetHardwareMute(muted), &out); return out;
}

napi_value UacPollState(napi_env env, napi_callback_info /*info*/) {
    auto s = g_uac.PollState();
    napi_value obj;
    napi_create_object(env, &obj);
    SetBool(env, obj, "active", s.active);
    SetBool(env, obj, "unplugged", s.unplugged);
    SetBool(env, obj, "streaming", s.streaming);
    SetInt(env, obj, "actualRateHz", s.actualRateHz);
    SetDouble(env, obj, "currentDb", s.currentDb);
    SetDouble(env, obj, "minDb", s.minDb);
    SetDouble(env, obj, "maxDb", s.maxDb);
    SetInt64(env, obj, "underruns", s.underruns);
    SetInt64(env, obj, "packetsSent", s.packetsSent);
    SetInt(env, obj, "feedbackRateHz", s.feedbackRateHz);
    napi_value evArr;
    napi_create_array_with_length(env, s.hidEvents.size(), &evArr);
    for (size_t i = 0; i < s.hidEvents.size(); i++) {
        napi_value sv;
        napi_create_string_utf8(env, s.hidEvents[i].c_str(), s.hidEvents[i].size(), &sv);
        napi_set_element(env, evArr, static_cast<uint32_t>(i), sv);
    }
    napi_set_named_property(env, obj, "pendingHidEvents", evArr);
    return obj;
}

napi_value UacClose(napi_env env, napi_callback_info /*info*/) {
    std::lock_guard<std::mutex> lk(g_uacMu);
    g_uac.Close();
    napi_value undef; napi_get_undefined(env, &undef); return undef;
}


napi_value UacSetExclusiveSession(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    bool wantActive = false;
    if (argc >= 1) {
        napi_get_value_bool(env, args[0], &wantActive);
    }

    bool ok = false;
    OH_AudioSessionManager* mgr = nullptr;
    OH_AudioCommon_Result r = OH_AudioManager_GetAudioSessionManager(&mgr);
    if (r == AUDIOCOMMON_RESULT_SUCCESS && mgr != nullptr) {
        if (wantActive) {
            OH_AudioSessionManager_SetScene(mgr, AUDIO_SESSION_SCENE_MEDIA);
            OH_AudioSession_Strategy strategy;
            strategy.concurrencyMode = CONCURRENCY_PAUSE_OTHERS;
            OH_AudioCommon_Result actRes = OH_AudioSessionManager_ActivateAudioSession(mgr, &strategy);
            ok = (actRes == AUDIOCOMMON_RESULT_SUCCESS);
            UAC_LOGI("ActivateAudioSession(PAUSE_OTHERS) res=%{public}d", static_cast<int>(actRes));
        } else {
            if (OH_AudioSessionManager_IsAudioSessionActivated(mgr)) {
                OH_AudioCommon_Result deactRes = OH_AudioSessionManager_DeactivateAudioSession(mgr);
                ok = (deactRes == AUDIOCOMMON_RESULT_SUCCESS);
                UAC_LOGI("DeactivateAudioSession res=%{public}d", static_cast<int>(deactRes));
            } else {
                ok = true;
            }
        }
    } else {
        UAC_LOGW("GetAudioSessionManager failed res=%{public}d", static_cast<int>(r));
    }

    napi_value out;
    napi_get_boolean(env, ok, &out);
    return out;
}

} // namespace

void RegisterSonoraUacExports(napi_env env, napi_value exports) {
    napi_property_descriptor desc[] = {
        { "uacOpen", nullptr, UacOpen, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "uacConfigureStream", nullptr, UacConfigureStream, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "uacSetStreaming", nullptr, UacSetStreaming, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "uacFlushPcm", nullptr, UacFlushPcm, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "uacUnblockFifo", nullptr, UacUnblockFifo, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "uacSetHardwareVolumeDb", nullptr, UacSetHardwareVolumeDb, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "uacGetHardwareVolumeDb", nullptr, UacGetHardwareVolumeDb, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "uacSetHardwareMute", nullptr, UacSetHardwareMute, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "uacPollState", nullptr, UacPollState, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "uacClose", nullptr, UacClose, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "uacSetExclusiveSession", nullptr, UacSetExclusiveSession, nullptr, nullptr, nullptr, napi_default, nullptr }
    };
    napi_define_properties(env, exports, sizeof(desc) / sizeof(desc[0]), desc);
}
