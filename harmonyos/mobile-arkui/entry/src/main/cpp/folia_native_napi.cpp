// folia_native_napi.cpp
// 鸿蒙手机版 Folia 原生 NAPI 桥接层
// 通过 dlopen 动态挂载 libmpv.so 与 libmnn_napi.so：
// - 提供 getNativeCapabilities() 自检
// - 提供完整的 mpv 异步事件驱动控制（create/setOption/init/cmd/observe/unobserve/getPropAsync/setPropAsync/destroy）
// - 提供 MNN 模型推理异步接口（mnnIsa/mnnBuildHtdemucs/mnnBuildBeatThis/mnnInputShape/mnnRun/mnnFree）

#include <napi/native_api.h>
#include <hilog/log.h>
#include <dlfcn.h>
#include <atomic>
#include <cerrno>
#include <charconv>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <mutex>
#include <sstream>
#include <string>
#include <system_error>
#include <thread>
#include <type_traits>
#include <vector>

#undef LOG_DOMAIN
#undef LOG_TAG
#define LOG_DOMAIN 0x0001
#define LOG_TAG "FoliaNative"

void RegisterUsbDacExports(napi_env env, napi_value exports);
void RegisterSonoraUacExports(napi_env env, napi_value exports);

// Export exact ABI-compatible implementations of std::__n1::__from_chars_floating_point<float/double>
// required by prebuilt libmpv.so (verified against libmpv_napi.so ARM64 indirect return via x8:
// offset 0 = value, offset 8 = __last, offset 16 = std::errc).
namespace std {
inline namespace __n1 {

template <class _Tp>
struct __from_chars_result {
    _Tp __value;
    const char* __last;
    errc __ec;
};

template <class _Tp>
__attribute__((visibility("default"), used))
__from_chars_result<_Tp>
__from_chars_floating_point(const char* __first, const char* __last, chars_format __fmt) {
    __from_chars_result<_Tp> __res{};
    __res.__last = __first;
    __res.__ec = errc::invalid_argument;
    if (!__first || !__last || __first >= __last) return __res;
    unsigned char c0 = static_cast<unsigned char>(*__first);
    if (c0 == ' ' || c0 == '\t' || c0 == '\n' || c0 == '\r' || c0 == '\f' || c0 == '\v' || c0 == '+') {
        return __res;
    }
    size_t len = static_cast<size_t>(__last - __first);
    if (len > 512) len = 512;
    std::string tmp(__first, len);
    const bool hexOnly = (__fmt == chars_format::hex);
    std::string parseBuf;
    size_t prefixAdjust = 0;
    if (hexOnly) {
        if (tmp[0] == '-') {
            parseBuf = "-0x" + tmp.substr(1);
        } else {
            parseBuf = "0x" + tmp;
        }
        prefixAdjust = 2;
    } else {
        parseBuf = tmp;
    }
    errno = 0;
    char* endptr = nullptr;
    _Tp val{};
    if constexpr (std::is_same_v<_Tp, float>) {
        val = std::strtof(parseBuf.c_str(), &endptr);
    } else {
        val = std::strtod(parseBuf.c_str(), &endptr);
    }
    if (!endptr || endptr == parseBuf.c_str() ||
        (hexOnly && static_cast<size_t>(endptr - parseBuf.c_str()) <= prefixAdjust + (tmp[0] == '-' ? 1 : 0))) {
        return __res;
    }
    size_t consumed = static_cast<size_t>(endptr - parseBuf.c_str()) - prefixAdjust;
    __res.__value = val;
    __res.__last = __first + consumed;
    __res.__ec = (errno == ERANGE) ? errc::result_out_of_range : errc{};
    return __res;
}

template __attribute__((visibility("default"), used))
__from_chars_result<float>
__from_chars_floating_point<float>(const char*, const char*, chars_format);

template __attribute__((visibility("default"), used))
__from_chars_result<double>
__from_chars_floating_point<double>(const char*, const char*, chars_format);

} // inline namespace __n1
} // namespace std

namespace {

// ---- libmpv dynamic symbols ----
struct mpv_handle;
enum mpv_format {
    MPV_FORMAT_NONE = 0,
    MPV_FORMAT_STRING = 1,
    MPV_FORMAT_OSD_STRING = 2,
    MPV_FORMAT_FLAG = 3,
    MPV_FORMAT_INT64 = 4,
    MPV_FORMAT_DOUBLE = 5,
    MPV_FORMAT_NODE = 6,
    MPV_FORMAT_NODE_ARRAY = 7,
    MPV_FORMAT_NODE_MAP = 8,
};

struct mpv_node;
struct mpv_node_list {
    int num;
    mpv_node* values;
    char** keys;
};
struct mpv_node {
    union {
        char* string;
        int flag;
        int64_t int64;
        double double_;
        mpv_node_list* list;
        void* ba;
    } u;
    mpv_format format;
};

struct mpv_event_property {
    const char* name;
    mpv_format format;
    void* data;
};

struct mpv_event_log_message {
    const char* prefix;
    const char* level;
    const char* text;
    int log_level;
};

struct mpv_event_start_file {
    int64_t playlist_entry_id;
};

struct mpv_event_end_file {
    int reason;
    int error;
    int64_t playlist_entry_id;
    int64_t playlist_insert_id;
    int playlist_insert_num_entries;
};

struct mpv_event {
    int event_id;
    int error;
    uint64_t reply_userdata;
    void* data;
};

enum mpv_event_id {
    MPV_EVENT_NONE = 0,
    MPV_EVENT_SHUTDOWN = 1,
    MPV_EVENT_LOG_MESSAGE = 2,
    MPV_EVENT_GET_PROPERTY_REPLY = 3,
    MPV_EVENT_SET_PROPERTY_REPLY = 4,
    MPV_EVENT_COMMAND_REPLY = 5,
    MPV_EVENT_START_FILE = 6,
    MPV_EVENT_END_FILE = 7,
    MPV_EVENT_FILE_LOADED = 8,
    MPV_EVENT_IDLE = 11,
    MPV_EVENT_TICK = 14,
    MPV_EVENT_SEEK = 20,
    MPV_EVENT_PLAYBACK_RESTART = 21,
    MPV_EVENT_PROPERTY_CHANGE = 22,
};

struct MpvApi {
    void* lib = nullptr;
    bool symbolsOk = false;
    std::string err;
    mpv_handle* (*create)() = nullptr;
    int (*set_option_string)(mpv_handle*, const char*, const char*) = nullptr;
    int (*initialize)(mpv_handle*) = nullptr;
    int (*command_async)(mpv_handle*, uint64_t, const char**) = nullptr;
    int (*observe_property)(mpv_handle*, uint64_t, const char*, mpv_format) = nullptr;
    int (*unobserve_property)(mpv_handle*, uint64_t) = nullptr;
    int (*get_property_async)(mpv_handle*, uint64_t, const char*, mpv_format) = nullptr;
    int (*set_property)(mpv_handle*, const char*, mpv_format, void*) = nullptr;
    int (*set_property_async)(mpv_handle*, uint64_t, const char*, mpv_format, void*) = nullptr;
    int (*request_log_messages)(mpv_handle*, const char*) = nullptr;
    mpv_event* (*wait_event)(mpv_handle*, double) = nullptr;
    void (*wakeup)(mpv_handle*) = nullptr;
    void (*terminate_destroy)(mpv_handle*) = nullptr;
    const char* (*error_string)(int) = nullptr;
};

MpvApi g_mpv;
std::mutex g_mpv_load_mu;

// Anchor symbols required by prebuilt libmpv.so (std::to_chars overloads) so they are
// exported from libfolia_native.so when linked with -static-libstdc++ -Wl,--export-dynamic.
extern "C" __attribute__((used, visibility("default")))
void folia_libcxx_to_chars_anchor() {
    char buf[64] = "1.5";
    float fv = 1.0f;
    double dv = 1.0;
    std::to_chars(buf, buf + sizeof(buf), fv);
    std::to_chars(buf, buf + sizeof(buf), fv, std::chars_format::general);
    std::to_chars(buf, buf + sizeof(buf), fv, std::chars_format::fixed, 2);
    std::to_chars(buf, buf + sizeof(buf), dv);
    std::to_chars(buf, buf + sizeof(buf), dv, std::chars_format::general);
}

bool EnsureMpvLoaded() {
    std::lock_guard<std::mutex> lk(g_mpv_load_mu);
    if (g_mpv.lib) return g_mpv.symbolsOk;
    // libmpv.so is linked via DT_NEEDED so it shares the same symbol scope as libfolia_native.so.
    g_mpv.lib = dlopen("libmpv.so", RTLD_NOW | RTLD_NOLOAD);
    if (!g_mpv.lib) g_mpv.lib = dlopen("libmpv.so", RTLD_NOW | RTLD_GLOBAL);
    if (!g_mpv.lib) {
        const char* e = dlerror();
        g_mpv.err = e ? e : "dlopen libmpv.so failed";
        OH_LOG_ERROR(LOG_APP, "dlopen libmpv.so failed: %{public}s", g_mpv.err.c_str());
        return false;
    }
    auto loadSym = [&](auto& fn, const char* name) {
        fn = reinterpret_cast<std::remove_reference_t<decltype(fn)>>(dlsym(g_mpv.lib, name));
    };
    loadSym(g_mpv.create, "mpv_create");
    loadSym(g_mpv.set_option_string, "mpv_set_option_string");
    loadSym(g_mpv.initialize, "mpv_initialize");
    loadSym(g_mpv.command_async, "mpv_command_async");
    loadSym(g_mpv.observe_property, "mpv_observe_property");
    loadSym(g_mpv.unobserve_property, "mpv_unobserve_property");
    loadSym(g_mpv.get_property_async, "mpv_get_property_async");
    loadSym(g_mpv.set_property, "mpv_set_property");
    loadSym(g_mpv.set_property_async, "mpv_set_property_async");
    loadSym(g_mpv.request_log_messages, "mpv_request_log_messages");
    loadSym(g_mpv.wait_event, "mpv_wait_event");
    loadSym(g_mpv.wakeup, "mpv_wakeup");
    loadSym(g_mpv.terminate_destroy, "mpv_terminate_destroy");
    loadSym(g_mpv.error_string, "mpv_error_string");

    if (!g_mpv.create || !g_mpv.initialize || !g_mpv.wait_event || !g_mpv.terminate_destroy) {
        g_mpv.err = "missing required mpv symbols";
        g_mpv.symbolsOk = false;
        OH_LOG_ERROR(LOG_APP, "libmpv.so missing required symbols");
        return false;
    }
    g_mpv.symbolsOk = true;
    OH_LOG_INFO(LOG_APP, "libmpv.so loaded successfully");
    return true;
}

// ---- libmnn_napi dynamic symbols ----
struct MnnApi {
    void* lib = nullptr;
    bool symbolsOk = false;
    std::string err;
    const char* (*isa)() = nullptr;
    void (*prefer_fast_cores)() = nullptr;
    void* (*load)(const uint8_t*, size_t, int) = nullptr;
    void* (*hd_build)(const uint8_t*, size_t, int) = nullptr;
    void* (*bt_build)(void*, int) = nullptr;
    void (*free_model)(void*) = nullptr;
    const char* (*error)(void*) = nullptr;
};

MnnApi g_mnn;
std::mutex g_mnn_load_mu;

bool EnsureMnnLoaded() {
    std::lock_guard<std::mutex> lk(g_mnn_load_mu);
    if (g_mnn.lib) return g_mnn.symbolsOk;
    static std::once_flag s_napi_preload_once;
    std::call_once(s_napi_preload_once, [] {
        // Preload libace_napi.z.so globally once so libmnn_napi.so resolves napi_* symbols
        dlopen("libace_napi.z.so", RTLD_NOW | RTLD_GLOBAL);
    });
    g_mnn.lib = dlopen("libmnn_napi.so", RTLD_LAZY);
    if (!g_mnn.lib) {
        const char* e = dlerror();
        OH_LOG_INFO(LOG_APP, "optional libmnn_napi.so unavailable on mobile, using CPU/Web fallback: %{public}s", e ? e : "unknown");
        // 可选加速库未加载不作为启动错误上报
        g_mnn.err.clear();
        return false;
    }
    auto loadSym = [&](auto& fn, const char* name) {
        fn = reinterpret_cast<std::remove_reference_t<decltype(fn)>>(dlsym(g_mnn.lib, name));
    };
    loadSym(g_mnn.isa, "folia_mnn_isa");
    loadSym(g_mnn.prefer_fast_cores, "folia_mnn_prefer_fast_cores");
    loadSym(g_mnn.load, "folia_mnn_load");
    loadSym(g_mnn.hd_build, "folia_hd_build");
    loadSym(g_mnn.bt_build, "folia_bt_build");
    loadSym(g_mnn.free_model, "folia_mnn_free");
    loadSym(g_mnn.error, "folia_mnn_error");
    if (!g_mnn.isa) {
        g_mnn.err = "missing folia_mnn_isa";
        g_mnn.symbolsOk = false;
        return false;
    }
    g_mnn.symbolsOk = true;
    OH_LOG_INFO(LOG_APP, "libmnn_napi.so loaded successfully, isa=%{public}s", g_mnn.isa() ? g_mnn.isa() : "unknown");
    return true;
}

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

std::string NodeToJson(const mpv_node* n) {
    if (!n) return "null";
    switch (n->format) {
        case MPV_FORMAT_STRING:
        case MPV_FORMAT_OSD_STRING:
            return n->u.string ? ("\"" + EscapeJson(n->u.string) + "\"") : "null";
        case MPV_FORMAT_FLAG:
            return n->u.flag ? "true" : "false";
        case MPV_FORMAT_INT64:
            return std::to_string(n->u.int64);
        case MPV_FORMAT_DOUBLE: {
            if (!std::isfinite(n->u.double_)) return "null";
            char buf[64];
            snprintf(buf, sizeof(buf), "%.6f", n->u.double_);
            return buf;
        }
        case MPV_FORMAT_NODE_ARRAY: {
            if (!n->u.list) return "[]";
            std::string s = "[";
            for (int i = 0; i < n->u.list->num; i++) {
                if (i > 0) s += ",";
                s += NodeToJson(&n->u.list->values[i]);
            }
            s += "]";
            return s;
        }
        case MPV_FORMAT_NODE_MAP: {
            if (!n->u.list) return "{}";
            std::string s = "{";
            for (int i = 0; i < n->u.list->num; i++) {
                if (i > 0) s += ",";
                std::string k = (n->u.list->keys && n->u.list->keys[i]) ? n->u.list->keys[i] : "";
                s += "\"" + EscapeJson(k) + "\":" + NodeToJson(&n->u.list->values[i]);
            }
            s += "}";
            return s;
        }
        default:
            return "null";
    }
}

struct MpvCtx {
    std::mutex mu;
    mpv_handle* handle = nullptr;
    napi_threadsafe_function tsfn = nullptr;
    std::thread worker;
    std::atomic<bool> stop{false};
};

void ShutdownMpvCtx(MpvCtx* ctx) {
    if (!ctx) return;
    std::thread toJoin;
    mpv_handle* wakeHandle = nullptr;
    {
        std::lock_guard<std::mutex> lk(ctx->mu);
        ctx->stop.store(true);
        wakeHandle = ctx->handle;
        if (ctx->worker.joinable()) {
            toJoin = std::move(ctx->worker);
        }
    }
    if (wakeHandle && g_mpv.wakeup) {
        g_mpv.wakeup(wakeHandle);
    }
    if (toJoin.joinable()) toJoin.join();

    mpv_handle* handleToDestroy = nullptr;
    napi_threadsafe_function tsfnToRelease = nullptr;
    {
        std::lock_guard<std::mutex> lk(ctx->mu);
        tsfnToRelease = ctx->tsfn;
        ctx->tsfn = nullptr;
        handleToDestroy = ctx->handle;
        ctx->handle = nullptr;
    }
    if (tsfnToRelease) {
        napi_release_threadsafe_function(tsfnToRelease, napi_tsfn_abort);
    }
    if (handleToDestroy && g_mpv.terminate_destroy) {
        g_mpv.terminate_destroy(handleToDestroy);
    }
}

void MpvFinalize(napi_env /*env*/, void* finalize_data, void* /*finalize_hint*/) {
    auto* ctx = static_cast<MpvCtx*>(finalize_data);
    if (!ctx) return;
    ShutdownMpvCtx(ctx);
    delete ctx;
}

void CallJsEvent(napi_env env, napi_value js_cb, void* /*context*/, void* data) {
    auto* json = static_cast<std::string*>(data);
    if (!json) return;
    if (env && js_cb) {
        napi_value str_val = nullptr;
        napi_create_string_utf8(env, json->c_str(), json->size(), &str_val);
        napi_value global = nullptr;
        napi_get_global(env, &global);
        napi_value argv[1] = {str_val};
        napi_call_function(env, global, js_cb, 1, argv, nullptr);
    }
    delete json;
}

void EventLoop(MpvCtx* ctx) {
    while (!ctx->stop.load()) {
        mpv_event* ev = g_mpv.wait_event(ctx->handle, 0.2);
        if (!ev || ev->event_id == MPV_EVENT_NONE) continue;
        std::ostringstream o;
        if (ev->event_id == MPV_EVENT_PROPERTY_CHANGE && ev->data) {
            auto* p = static_cast<mpv_event_property*>(ev->data);
            o << "{\"event\":\"property-change\",\"id\":" << ev->reply_userdata
              << ",\"name\":\"" << EscapeJson(p->name ? p->name : "") << "\"";
            if (p->data) {
                if (p->format == MPV_FORMAT_STRING) {
                    const char* s = *static_cast<char**>(p->data);
                    o << ",\"data\":\"" << EscapeJson(s ? s : "") << "\"";
                } else if (p->format == MPV_FORMAT_FLAG) {
                    o << ",\"data\":" << (*static_cast<int*>(p->data) ? "true" : "false");
                } else if (p->format == MPV_FORMAT_INT64) {
                    o << ",\"data\":" << *static_cast<int64_t*>(p->data);
                } else if (p->format == MPV_FORMAT_DOUBLE) {
                    const double dv = *static_cast<double*>(p->data);
                    if (std::isfinite(dv)) o << ",\"data\":" << dv;
                    else o << ",\"data\":null";
                } else if (p->format == MPV_FORMAT_NODE) {
                    o << ",\"data\":" << NodeToJson(static_cast<mpv_node*>(p->data));
                }
            }
            o << "}";
        } else if (ev->event_id == MPV_EVENT_LOG_MESSAGE && ev->data) {
            auto* l = static_cast<mpv_event_log_message*>(ev->data);
            o << "{\"event\":\"log-message\",\"prefix\":\"" << EscapeJson(l->prefix ? l->prefix : "")
              << "\",\"level\":\"" << EscapeJson(l->level ? l->level : "")
              << "\",\"text\":\"" << EscapeJson(l->text ? l->text : "") << "\"}";
        } else if (ev->event_id == MPV_EVENT_END_FILE && ev->data) {
            auto* ef = static_cast<mpv_event_end_file*>(ev->data);
            o << "{\"event\":\"end-file\",\"reason\":" << ef->reason
              << ",\"error\":" << ef->error
              << ",\"playlist_entry_id\":" << ef->playlist_entry_id << "}";
        } else if (ev->event_id == MPV_EVENT_FILE_LOADED) {
            o << "{\"event\":\"file-loaded\"}";
        } else if (ev->event_id == MPV_EVENT_START_FILE) {
            int64_t peid = 0;
            if (ev->data) {
                peid = static_cast<mpv_event_start_file*>(ev->data)->playlist_entry_id;
            }
            o << "{\"event\":\"start-file\",\"playlist_entry_id\":" << peid << "}";
        } else if (ev->event_id == MPV_EVENT_PLAYBACK_RESTART) {
            o << "{\"event\":\"playback-restart\"}";
        } else if (ev->event_id == MPV_EVENT_SHUTDOWN) {
            o << "{\"event\":\"shutdown\"}";
            if (ctx->tsfn) {
                auto* payload = new std::string(o.str());
                if (napi_call_threadsafe_function(ctx->tsfn, payload, napi_tsfn_nonblocking) != napi_ok) {
                    delete payload;
                }
            }
            break;
        } else {
            continue;
        }
        if (ctx->tsfn) {
            auto* payload = new std::string(o.str());
            if (napi_call_threadsafe_function(ctx->tsfn, payload, napi_tsfn_nonblocking) != napi_ok) {
                delete payload;
            }
        }
    }
}

std::string GetString(napi_env env, napi_value v) {
    size_t len = 0;
    napi_get_value_string_utf8(env, v, nullptr, 0, &len);
    std::string out(len, '\0');
    if (len > 0) napi_get_value_string_utf8(env, v, out.data(), len + 1, &len);
    return out;
}

napi_value GetNativeCapabilities(napi_env env, napi_callback_info) {
    bool mpvOk = EnsureMpvLoaded();
    bool mnnOk = EnsureMnnLoaded();
    bool ffmpegOk = false;
    std::string ffmpegVer;
    void* ffHandle = dlopen("libffmpeg.so", RTLD_LAZY | RTLD_NOLOAD);
    bool shouldClose = false;
    if (!ffHandle) {
        ffHandle = dlopen("libffmpeg.so", RTLD_LAZY);
        shouldClose = (ffHandle != nullptr);
    }
    if (ffHandle) {
        ffmpegOk = true;
        using VersionFn = unsigned (*)();
        auto avcodecVersion = reinterpret_cast<VersionFn>(dlsym(ffHandle, "avcodec_version"));
        if (avcodecVersion) {
            unsigned v = avcodecVersion();
            unsigned maj = (v >> 16) & 0xffu;
            unsigned min = (v >> 8) & 0xffu;
            unsigned mic = v & 0xffu;
            char buf[64];
            std::snprintf(buf, sizeof(buf), "embedded libffmpeg.so (lavc %u.%u.%u)", maj, min, mic);
            ffmpegVer = buf;
        } else {
            ffmpegVer = "embedded libffmpeg.so";
        }
        if (shouldClose) {
            dlclose(ffHandle);
        }
    }
    napi_value obj = nullptr;
    napi_create_object(env, &obj);

    napi_value vMpv = nullptr, vMnn = nullptr, vIsa = nullptr, vMpvErr = nullptr, vMnnErr = nullptr;
    napi_value vFf = nullptr, vFfVer = nullptr;
    napi_get_boolean(env, mpvOk, &vMpv);
    napi_get_boolean(env, mnnOk, &vMnn);
    napi_get_boolean(env, ffmpegOk, &vFf);
    const char* isaStr = (mnnOk && g_mnn.isa && g_mnn.isa()) ? g_mnn.isa() : "fallback";
    napi_create_string_utf8(env, isaStr, NAPI_AUTO_LENGTH, &vIsa);
    napi_create_string_utf8(env, g_mpv.err.c_str(), NAPI_AUTO_LENGTH, &vMpvErr);
    napi_create_string_utf8(env, g_mnn.err.c_str(), NAPI_AUTO_LENGTH, &vMnnErr);
    napi_create_string_utf8(env, ffmpegVer.c_str(), NAPI_AUTO_LENGTH, &vFfVer);

    napi_set_named_property(env, obj, "mpvLoaded", vMpv);
    napi_set_named_property(env, obj, "mnnLoaded", vMnn);
    napi_set_named_property(env, obj, "mnnIsa", vIsa);
    napi_set_named_property(env, obj, "mpvError", vMpvErr);
    napi_set_named_property(env, obj, "mnnError", vMnnErr);
    napi_set_named_property(env, obj, "ffmpegLoaded", vFf);
    napi_set_named_property(env, obj, "ffmpegVersion", vFfVer);
    return obj;
}

napi_value MpvCreate(napi_env env, napi_callback_info) {
    if (!EnsureMpvLoaded()) {
        napi_value nullVal = nullptr;
        napi_get_null(env, &nullVal);
        return nullVal;
    }
    auto* ctx = new MpvCtx();
    ctx->handle = g_mpv.create();
    if (!ctx->handle) {
        delete ctx;
        napi_value nullVal = nullptr;
        napi_get_null(env, &nullVal);
        return nullVal;
    }
    napi_value ext = nullptr;
    napi_create_external(env, ctx, MpvFinalize, nullptr, &ext);
    return ext;
}

napi_value MpvSetOption(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    int rc = -1;
    if (argc >= 3 && g_mpv.set_option_string) {
        MpvCtx* ctx = nullptr;
        napi_get_value_external(env, argv[0], reinterpret_cast<void**>(&ctx));
        if (ctx && ctx->handle) {
            std::string k = GetString(env, argv[1]);
            std::string v = GetString(env, argv[2]);
            rc = g_mpv.set_option_string(ctx->handle, k.c_str(), v.c_str());
        }
    }
    napi_value res = nullptr;
    napi_create_int32(env, rc, &res);
    return res;
}

napi_value MpvInit(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    int rc = -1;
    if (argc >= 2 && g_mpv.initialize) {
        MpvCtx* ctx = nullptr;
        napi_get_value_external(env, argv[0], reinterpret_cast<void**>(&ctx));
        if (ctx && ctx->handle) {
            std::lock_guard<std::mutex> lk(ctx->mu);
            if (ctx->worker.joinable() || ctx->tsfn != nullptr || !ctx->handle) {
                rc = -1;
            } else {
                if (g_mpv.request_log_messages) g_mpv.request_log_messages(ctx->handle, "warn");
                napi_valuetype cbType = napi_undefined;
                napi_typeof(env, argv[1], &cbType);
                if (cbType != napi_function) {
                    rc = -1;
                } else {
                    rc = g_mpv.initialize(ctx->handle);
                    if (rc >= 0) {
                        napi_value resName = nullptr;
                        napi_create_string_utf8(env, "FoliaMpvEvent", NAPI_AUTO_LENGTH, &resName);
                        if (napi_create_threadsafe_function(env, argv[1], nullptr, resName, 0, 1, nullptr, nullptr, nullptr, CallJsEvent, &ctx->tsfn) != napi_ok) {
                            ctx->tsfn = nullptr;
                            rc = -1;
                        } else {
                            ctx->stop.store(false);
                            ctx->worker = std::thread(EventLoop, ctx);
                        }
                    }
                }
            }
        }
    }
    napi_value res = nullptr;
    napi_create_int32(env, rc, &res);
    return res;
}

napi_value MpvCommand(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    int rc = -1;
    if (argc >= 2 && g_mpv.command_async) {
        MpvCtx* ctx = nullptr;
        napi_get_value_external(env, argv[0], reinterpret_cast<void**>(&ctx));
        if (ctx && ctx->handle) {
            bool isArr = false;
            napi_is_array(env, argv[1], &isArr);
            uint32_t len = 0;
            if (isArr) napi_get_array_length(env, argv[1], &len);
            if (isArr && len > 0) {
                std::vector<std::string> args;
                std::vector<const char*> ptrs;
                args.reserve(len);
                ptrs.reserve(len + 1);
                for (uint32_t i = 0; i < len; i++) {
                    napi_value elem = nullptr;
                    napi_get_element(env, argv[1], i, &elem);
                    args.push_back(GetString(env, elem));
                    ptrs.push_back(args.back().c_str());
                }
                ptrs.push_back(nullptr);
                rc = g_mpv.command_async(ctx->handle, 0, ptrs.data());
            }
        }
    }
    napi_value res = nullptr;
    napi_create_int32(env, rc, &res);
    return res;
}

napi_value MpvObserve(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    int rc = -1;
    if (argc >= 3 && g_mpv.observe_property) {
        MpvCtx* ctx = nullptr;
        int64_t id = 0;
        napi_get_value_external(env, argv[0], reinterpret_cast<void**>(&ctx));
        napi_get_value_int64(env, argv[1], &id);
        std::string name = GetString(env, argv[2]);
        if (ctx && ctx->handle) {
            rc = g_mpv.observe_property(ctx->handle, static_cast<uint64_t>(id), name.c_str(), MPV_FORMAT_NODE);
        }
    }
    napi_value res = nullptr;
    napi_create_int32(env, rc, &res);
    return res;
}

napi_value MpvSetPropAsync(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    int rc = -1;
    if (argc >= 3 && g_mpv.set_property_async) {
        MpvCtx* ctx = nullptr;
        napi_get_value_external(env, argv[0], reinterpret_cast<void**>(&ctx));
        std::string name = GetString(env, argv[1]);
        std::string val = GetString(env, argv[2]);
        const char* cval = val.c_str();
        if (ctx && ctx->handle) {
            rc = g_mpv.set_property_async(ctx->handle, 0, name.c_str(), MPV_FORMAT_STRING, &cval);
        }
    }
    napi_value res = nullptr;
    napi_create_int32(env, rc, &res);
    return res;
}

napi_value MpvSetPropStringList(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    int rc = -1;
    if (argc >= 3) {
        MpvCtx* ctx = nullptr;
        napi_get_value_external(env, argv[0], reinterpret_cast<void**>(&ctx));
        std::string name = GetString(env, argv[1]);
        bool isArr = false;
        napi_is_array(env, argv[2], &isArr);
        if (ctx && ctx->handle && isArr) {
            uint32_t len = 0;
            napi_get_array_length(env, argv[2], &len);
            std::vector<std::string> items;
            items.reserve(len);
            for (uint32_t i = 0; i < len; i++) {
                napi_value elem = nullptr;
                napi_get_element(env, argv[2], i, &elem);
                items.push_back(GetString(env, elem));
            }
            if (g_mpv.set_property) {
                std::vector<mpv_node> nodes(len);
                for (uint32_t i = 0; i < len; i++) {
                    nodes[i].format = MPV_FORMAT_STRING;
                    nodes[i].u.string = const_cast<char*>(items[i].c_str());
                }
                mpv_node_list list;
                list.num = static_cast<int>(len);
                list.values = len > 0 ? nodes.data() : nullptr;
                list.keys = nullptr;
                mpv_node root;
                root.format = MPV_FORMAT_NODE_ARRAY;
                root.u.list = &list;
                rc = g_mpv.set_property(ctx->handle, name.c_str(), MPV_FORMAT_NODE, &root);
            } else if (g_mpv.set_property_async) {
                std::string joined;
                for (uint32_t i = 0; i < len; i++) {
                    if (i > 0) joined.push_back(',');
                    joined.append(items[i]);
                }
                const char* cval = joined.c_str();
                rc = g_mpv.set_property_async(ctx->handle, 0, name.c_str(), MPV_FORMAT_STRING, &cval);
            }
        }
    }
    napi_value res = nullptr;
    napi_create_int32(env, rc, &res);
    return res;
}

napi_value MpvDestroy(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    if (argc >= 1) {
        MpvCtx* ctx = nullptr;
        napi_get_value_external(env, argv[0], reinterpret_cast<void**>(&ctx));
        // 幂等关闭底层线程与句柄；内存由 MpvFinalize 在 GC 阶段唯一释放，杜绝 UAF
        ShutdownMpvCtx(ctx);
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

} // namespace

EXTERN_C_START
static napi_value Init(napi_env env, napi_value exports) {
    napi_property_descriptor desc[] = {
        {"getNativeCapabilities", nullptr, GetNativeCapabilities, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"mpvCreate", nullptr, MpvCreate, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"mpvSetOption", nullptr, MpvSetOption, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"mpvInit", nullptr, MpvInit, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"mpvCommand", nullptr, MpvCommand, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"mpvObserve", nullptr, MpvObserve, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"mpvSetPropAsync", nullptr, MpvSetPropAsync, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"mpvSetPropStringList", nullptr, MpvSetPropStringList, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"mpvDestroy", nullptr, MpvDestroy, nullptr, nullptr, nullptr, napi_default, nullptr},
    };
    napi_define_properties(env, exports, sizeof(desc) / sizeof(desc[0]), desc);
    RegisterUsbDacExports(env, exports);
    RegisterSonoraUacExports(env, exports);
    return exports;
}
EXTERN_C_END

static napi_module foliaNativeModule = {
    .nm_version = 1,
    .nm_flags = 0,
    .nm_filename = nullptr,
    .nm_register_func = Init,
    .nm_modname = "folia_native",
    .nm_priv = nullptr,
    .reserved = {0},
};

extern "C" __attribute__((constructor)) void RegisterFoliaNativeModule(void) {
    napi_module_register(&foliaNativeModule);
}
