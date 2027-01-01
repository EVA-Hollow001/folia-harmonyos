// 鸿蒙 7（API 26）全量原生 NDK + HMS 能力桥：libohos_native_kit.so
// 仅静态链接 libc.so，所有系统库均通过 dlopen/dlsym 运行时安全加载，绝不因缺符号崩溃。
#include <dlfcn.h>
#include <math.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <napi/native_api.h>

// ===== 最小 ABI 结构定义（与 OpenHarmony / HMS SDK API 26 头文件严格一致）=====
typedef struct {
    int32_t vibratorId;
    int32_t usage; // 5=TOUCH, 6=MEDIA, 7=PHYSICAL_FEEDBACK
} OhosVibratorAttr;

typedef struct {
    uint64_t displayId;
    int32_t windowId;
    bool showing;
    const char* label;
} OhosMainWindowInfo;

typedef struct {
    uint32_t hdrFormatLength;
    uint32_t* hdrFormats;
} OhosHdrFormat;

typedef struct {
    uint32_t colorSpaceLength;
    uint32_t* colorSpaces;
} OhosColorSpace;

#ifndef OH_DISPLAY_NAME_LENGTH
#define OH_DISPLAY_NAME_LENGTH 32
#endif

typedef struct {
    uint32_t id;
    char name[OH_DISPLAY_NAME_LENGTH + 1];
    bool isAlive;
    int32_t width;
    int32_t height;
    int32_t physicalWidth;
    int32_t physicalHeight;
    uint32_t refreshRate;
    uint32_t availableWidth;
    uint32_t availableHeight;
    float densityDPI;
    float densityPixels;
    float scaledDensity;
    float xDPI;
    float yDPI;
    int32_t rotation;
    int32_t state;
    int32_t orientation;
    OhosHdrFormat* hdrFormat;
    OhosColorSpace* colorSpace;
} OhosDisplayInfo;

typedef struct {
    uint32_t displaysLength;
    OhosDisplayInfo* displaysInfo;
} OhosDisplaysInfo;

typedef struct {
    int32_t min;
    int32_t max;
    int32_t expected;
} OhosSoloistRange;

typedef struct {
    int32_t red;
    int32_t green;
    int32_t blue;
    int32_t alpha;
} OhosGcpColor;

typedef struct {
    OhosGcpColor color;
    int32_t colorSpace;
    int64_t timestamp;
} OhosGcpPickedColorInfo;

// ===== 运行时符号句柄 =====
static void* g_dev_lib = NULL;
static void* g_disp_lib = NULL;
static void* g_win_lib = NULL;
static void* g_vib_lib = NULL;
static void* g_dm_lib = NULL;
static void* g_pb_lib = NULL;
static void* g_solo_lib = NULL;
static void* g_fast_lib = NULL;
static void* g_gcp_lib = NULL;
static void* g_as_lib = NULL;
static void* g_sensor_lib = NULL;
static void* g_nb_lib = NULL;

static int32_t g_cached_win_id = -1;
static bool g_keep_screen_on = false;
static bool g_privacy_mode = false;
static bool g_status_bar_visible = true;
static bool g_nav_bar_visible = true;
static float g_brightness = -1.0f;

static void* g_soloist = NULL;
static int32_t g_solo_min = 60;
static int32_t g_solo_max = 120;
static int32_t g_solo_exp = 120;

static pthread_mutex_t g_pick_mu = PTHREAD_MUTEX_INITIALIZER;
static bool g_has_picked_color = false;
static int32_t g_pick_r = 0, g_pick_g = 0, g_pick_b = 0, g_pick_a = 255;
static int64_t g_pick_ts = 0;
static int32_t g_pick_code = -1;

static void* load_sym(void** lib_slot, const char* so_name, const char* sym_name) {
    if (!*lib_slot) {
        *lib_slot = dlopen(so_name, RTLD_LAZY | RTLD_LOCAL);
    }
    if (!*lib_slot) return NULL;
    return dlsym(*lib_slot, sym_name);
}

static const char* safe_call_str(const char* sym_name) {
    typedef const char* (*fn_t)(void);
    fn_t fn = (fn_t)load_sym(&g_dev_lib, "libdeviceinfo_ndk.z.so", sym_name);
    if (!fn) return "";
    const char* s = fn();
    return s ? s : "";
}

static int32_t safe_call_int(const char* sym_name) {
    typedef int32_t (*fn_t)(void);
    fn_t fn = (fn_t)load_sym(&g_dev_lib, "libdeviceinfo_ndk.z.so", sym_name);
    if (!fn) return 0;
    return fn();
}

static void json_escape(char* dst, size_t dst_sz, const char* src) {
    if (!dst || dst_sz == 0) return;
    if (!src) { dst[0] = '\0'; return; }
    size_t j = 0;
    for (size_t i = 0; src[i] != '\0' && j + 2 < dst_sz; i++) {
        unsigned char c = (unsigned char)src[i];
        if (c == '"' || c == '\\') {
            if (j + 3 >= dst_sz) break;
            dst[j++] = '\\';
            dst[j++] = (char)c;
        } else if (c == '\n' || c == '\r' || c == '\t') {
            dst[j++] = ' ';
        } else if (c >= 0x20) {
            dst[j++] = (char)c;
        }
    }
    dst[j] = '\0';
}

static napi_value make_utf8(napi_env env, const char* s) {
    napi_value out = NULL;
    napi_create_string_utf8(env, s ? s : "", NAPI_AUTO_LENGTH, &out);
    return out;
}

static int32_t find_main_window_id(void) {
    if (g_cached_win_id > 0) return g_cached_win_id;
    typedef int32_t (*get_all_fn)(OhosMainWindowInfo** infoList, size_t* size);
    typedef void (*rel_all_fn)(OhosMainWindowInfo* infoList);
    get_all_fn get_all = (get_all_fn)load_sym(&g_win_lib, "libnative_window_manager.so", "OH_WindowManager_GetAllMainWindowInfo");
    rel_all_fn rel_all = (rel_all_fn)load_sym(&g_win_lib, "libnative_window_manager.so", "OH_WindowManager_ReleaseAllMainWindowInfo");
    if (!get_all) return -1;
    OhosMainWindowInfo* list = NULL;
    size_t count = 0;
    int32_t rc = get_all(&list, &count);
    int32_t found = -1;
    if (rc == 0 && list && count > 0) {
        for (size_t i = 0; i < count; i++) {
            if (list[i].windowId > 0 && list[i].showing) {
                found = list[i].windowId;
                break;
            }
        }
        if (found <= 0 && list[0].windowId > 0) {
            found = list[0].windowId;
        }
    }
    if (list && rel_all) rel_all(list);
    if (found > 0) g_cached_win_id = found;
    return found;
}

static void soloist_noop_cb(long long ts, long long target_ts, void* data) {
    (void)ts; (void)target_ts; (void)data;
}

static void on_color_picked(void* user_data, OhosGcpPickedColorInfo info, const int32_t code) {
    (void)user_data;
    pthread_mutex_lock(&g_pick_mu);
    g_pick_code = code;
    if (code == 0) {
        g_pick_r = info.color.red;
        g_pick_g = info.color.green;
        g_pick_b = info.color.blue;
        g_pick_a = info.color.alpha;
        g_pick_ts = info.timestamp;
        g_has_picked_color = true;
    }
    pthread_mutex_unlock(&g_pick_mu);
}

// ===== 1. 设备信息 =====
static napi_value fn_get_device_info(napi_env env, napi_callback_info info) {
    (void)info;
    char market[128], model[128], brand[64], osfull[160], hw[128], dtype[64], abi[64], dispver[128];
    json_escape(market, sizeof(market), safe_call_str("OH_GetMarketName"));
    json_escape(model, sizeof(model), safe_call_str("OH_GetProductModel"));
    json_escape(brand, sizeof(brand), safe_call_str("OH_GetBrand"));
    json_escape(osfull, sizeof(osfull), safe_call_str("OH_GetOSFullName"));
    json_escape(hw, sizeof(hw), safe_call_str("OH_GetHardwareModel"));
    json_escape(dtype, sizeof(dtype), safe_call_str("OH_GetDeviceType"));
    json_escape(abi, sizeof(abi), safe_call_str("OH_GetAbiList"));
    json_escape(dispver, sizeof(dispver), safe_call_str("OH_GetDisplayVersion"));
    int32_t sdk = safe_call_int("OH_GetSdkApiVersion");

    char buf[1536];
    snprintf(buf, sizeof(buf),
        "{\"ok\":true,\"brand\":\"%s\",\"marketName\":\"%s\",\"productModel\":\"%s\","
        "\"hardwareModel\":\"%s\",\"deviceType\":\"%s\",\"osFullName\":\"%s\","
        "\"displayVersion\":\"%s\",\"abiList\":\"%s\",\"sdkApiVersion\":%d}",
        brand, market, model, hw, dtype, osfull, dispver, abi, sdk);
    return make_utf8(env, buf);
}

// ===== 2. 显示信息（含 HDR/色域/折叠状态）=====
static napi_value fn_get_display_info(napi_env env, napi_callback_info info) {
    (void)info;
    typedef int32_t (*create_prim_fn)(OhosDisplayInfo**);
    typedef void (*destroy_disp_fn)(OhosDisplayInfo*);
    typedef bool (*is_fold_fn)(void);
    typedef int32_t (*fold_mode_fn)(int32_t*);

    create_prim_fn create_prim = (create_prim_fn)load_sym(&g_disp_lib, "libnative_display_manager.so", "OH_NativeDisplayManager_CreatePrimaryDisplay");
    destroy_disp_fn destroy_disp = (destroy_disp_fn)load_sym(&g_disp_lib, "libnative_display_manager.so", "OH_NativeDisplayManager_DestroyDisplay");
    is_fold_fn is_fold = (is_fold_fn)load_sym(&g_disp_lib, "libnative_display_manager.so", "OH_NativeDisplayManager_IsFoldable");
    fold_mode_fn get_fold = (fold_mode_fn)load_sym(&g_disp_lib, "libnative_display_manager.so", "OH_NativeDisplayManager_GetFoldDisplayMode");

    bool foldable = is_fold ? is_fold() : false;
    int32_t fold_mode = 0;
    if (foldable && get_fold) get_fold(&fold_mode);

    if (!create_prim || !destroy_disp) {
        return make_utf8(env, "{\"ok\":false,\"error\":\"display manager unavailable\"}");
    }
    OhosDisplayInfo* di = NULL;
    int32_t rc = create_prim(&di);
    if (rc != 0 || !di) {
        char ebuf[160];
        snprintf(ebuf, sizeof(ebuf), "{\"ok\":false,\"rc\":%d,\"foldable\":%s}", rc, foldable ? "true" : "false");
        return make_utf8(env, ebuf);
    }
    char esc_name[96];
    json_escape(esc_name, sizeof(esc_name), di->name);
    char buf[1024];
    snprintf(buf, sizeof(buf),
        "{\"ok\":true,\"id\":%u,\"name\":\"%s\",\"width\":%d,\"height\":%d,"
        "\"physicalWidth\":%d,\"physicalHeight\":%d,\"refreshRate\":%u,"
        "\"availableWidth\":%u,\"availableHeight\":%u,\"densityDPI\":%.2f,"
        "\"densityPixels\":%.2f,\"rotation\":%d,\"orientation\":%d,"
        "\"foldable\":%s,\"foldMode\":%d,\"hdrCount\":%u,\"colorSpaceCount\":%u}",
        di->id, esc_name, di->width, di->height,
        di->physicalWidth, di->physicalHeight, di->refreshRate,
        di->availableWidth, di->availableHeight, di->densityDPI,
        di->densityPixels, di->rotation, di->orientation,
        foldable ? "true" : "false", fold_mode,
        di->hdrFormat ? di->hdrFormat->hdrFormatLength : 0u,
        di->colorSpace ? di->colorSpace->colorSpaceLength : 0u);
    destroy_disp(di);
    return make_utf8(env, buf);
}

// ===== 3. 多屏 / 外接屏枚举 =====
static napi_value fn_get_all_displays(napi_env env, napi_callback_info info) {
    (void)info;
    typedef int32_t (*create_all_fn)(OhosDisplaysInfo**);
    typedef void (*destroy_all_fn)(OhosDisplaysInfo*);
    create_all_fn create_all = (create_all_fn)load_sym(&g_disp_lib, "libnative_display_manager.so", "OH_NativeDisplayManager_CreateAllDisplays");
    destroy_all_fn destroy_all = (destroy_all_fn)load_sym(&g_disp_lib, "libnative_display_manager.so", "OH_NativeDisplayManager_DestroyAllDisplays");
    if (!create_all || !destroy_all) {
        return make_utf8(env, "{\"ok\":false,\"count\":0,\"displays\":[]}");
    }
    OhosDisplaysInfo* all = NULL;
    int32_t rc = create_all(&all);
    if (rc != 0 || !all || !all->displaysInfo) {
        if (all) destroy_all(all);
        char ebuf[128];
        snprintf(ebuf, sizeof(ebuf), "{\"ok\":false,\"rc\":%d,\"count\":0,\"displays\":[]}", rc);
        return make_utf8(env, ebuf);
    }
    char buf[1536];
    int pos = snprintf(buf, sizeof(buf), "{\"ok\":true,\"count\":%u,\"displays\":[", all->displaysLength);
    if (pos < 0 || pos >= (int)sizeof(buf) - 4) pos = 0;
    for (uint32_t i = 0; i < all->displaysLength && pos < (int)sizeof(buf) - 4; i++) {
        OhosDisplayInfo* d = &all->displaysInfo[i];
        char en[80];
        json_escape(en, sizeof(en), d->name);
        size_t rem = sizeof(buf) - (size_t)pos;
        if (rem <= 4) break;
        int w = snprintf(buf + pos, rem,
            "%s{\"id\":%u,\"name\":\"%s\",\"width\":%d,\"height\":%d,\"refreshRate\":%u,\"alive\":%s}",
            i ? "," : "", d->id, en, d->width, d->height, d->refreshRate, d->isAlive ? "true" : "false");
        if (w < 0 || pos + w >= (int)sizeof(buf) - 4) break;
        pos += w;
    }
    if (pos < (int)sizeof(buf) - 3) {
        snprintf(buf + pos, sizeof(buf) - (size_t)pos, "]}");
    } else {
        buf[sizeof(buf) - 3] = ']';
        buf[sizeof(buf) - 2] = '}';
        buf[sizeof(buf) - 1] = '\0';
    }
    destroy_all(all);
    return make_utf8(env, buf);
}

// ===== 4. 窗口状态与原生控制 =====
static napi_value fn_get_window_state(napi_env env, napi_callback_info info) {
    (void)info;
    int32_t wid = find_main_window_id();
    char buf[448];
    snprintf(buf, sizeof(buf),
        "{\"ok\":true,\"windowId\":%d,\"keepScreenOn\":%s,\"privacyMode\":%s,\"statusBarVisible\":%s,\"navBarVisible\":%s,\"brightness\":%.3f}",
        wid,
        g_keep_screen_on ? "true" : "false",
        g_privacy_mode ? "true" : "false",
        g_status_bar_visible ? "true" : "false",
        g_nav_bar_visible ? "true" : "false",
        g_brightness);
    return make_utf8(env, buf);
}

static napi_value fn_set_keep_screen_on(napi_env env, napi_callback_info info) {
    size_t argc = 1; napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
    bool on = false; if (argc >= 1) napi_get_value_bool(env, argv[0], &on);
    int32_t wid = find_main_window_id();
    typedef int32_t (*fn_t)(int32_t, bool);
    fn_t fn = (fn_t)load_sym(&g_win_lib, "libnative_window_manager.so", "OH_WindowManager_SetWindowKeepScreenOn");
    int32_t rc = -1;
    if (fn && wid > 0) {
        rc = fn(wid, on);
        if (rc != 0) {
            g_cached_win_id = -1;
            int32_t nwid = find_main_window_id();
            if (nwid > 0 && nwid != wid) { wid = nwid; rc = fn(wid, on); }
        }
        if (rc == 0) g_keep_screen_on = on;
    }
    char buf[192];
    snprintf(buf, sizeof(buf), "{\"ok\":%s,\"rc\":%d,\"windowId\":%d,\"keepScreenOn\":%s}",
        rc == 0 ? "true" : "false", rc, wid, on ? "true" : "false");
    return make_utf8(env, buf);
}

static napi_value fn_set_privacy_mode(napi_env env, napi_callback_info info) {
    size_t argc = 1; napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
    bool on = false; if (argc >= 1) napi_get_value_bool(env, argv[0], &on);
    int32_t wid = find_main_window_id();
    typedef int32_t (*fn_t)(int32_t, bool);
    fn_t fn = (fn_t)load_sym(&g_win_lib, "libnative_window_manager.so", "OH_WindowManager_SetWindowPrivacyMode");
    int32_t rc = -1;
    if (fn && wid > 0) {
        rc = fn(wid, on);
        if (rc != 0) {
            g_cached_win_id = -1;
            int32_t nwid = find_main_window_id();
            if (nwid > 0 && nwid != wid) { wid = nwid; rc = fn(wid, on); }
        }
        if (rc == 0) g_privacy_mode = on;
    }
    char buf[192];
    snprintf(buf, sizeof(buf), "{\"ok\":%s,\"rc\":%d,\"windowId\":%d,\"privacyMode\":%s}",
        rc == 0 ? "true" : "false", rc, wid, on ? "true" : "false");
    return make_utf8(env, buf);
}

static napi_value fn_set_window_brightness(napi_env env, napi_callback_info info) {
    size_t argc = 1; napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
    double val = -1.0; if (argc >= 1) napi_get_value_double(env, argv[0], &val);
    if (!isfinite(val)) val = -1.0;
    if (val >= 0.0 && val < 0.05) val = 0.05;
    if (val > 1.0) val = 1.0;
    if (val < 0.0) val = -1.0;
    int32_t wid = find_main_window_id();
    typedef int32_t (*fn_t)(int32_t, float);
    fn_t fn = (fn_t)load_sym(&g_win_lib, "libnative_window_manager.so", "OH_WindowManager_SetWindowBrightness");
    int32_t rc = -1;
    if (fn && wid > 0) {
        rc = fn(wid, (float)val);
        if (rc != 0) {
            g_cached_win_id = -1;
            int32_t nwid = find_main_window_id();
            if (nwid > 0 && nwid != wid) { wid = nwid; rc = fn(wid, (float)val); }
        }
        if (rc == 0) g_brightness = (float)val;
    }
    char buf[192];
    snprintf(buf, sizeof(buf), "{\"ok\":%s,\"rc\":%d,\"windowId\":%d,\"brightness\":%.3f}",
        rc == 0 ? "true" : "false", rc, wid, val);
    return make_utf8(env, buf);
}

static napi_value fn_set_status_bar_visible(napi_env env, napi_callback_info info) {
    size_t argc = 1; napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
    bool on = true; if (argc >= 1) napi_get_value_bool(env, argv[0], &on);
    int32_t wid = find_main_window_id();
    typedef int32_t (*fn_t)(int32_t, bool, bool);
    fn_t fn = (fn_t)load_sym(&g_win_lib, "libnative_window_manager.so", "OH_WindowManager_SetWindowStatusBarEnabled");
    int32_t rc = -1;
    if (fn && wid > 0) {
        rc = fn(wid, on, true);
        if (rc != 0) {
            g_cached_win_id = -1;
            int32_t nwid = find_main_window_id();
            if (nwid > 0 && nwid != wid) { wid = nwid; rc = fn(wid, on, true); }
        }
        if (rc == 0) g_status_bar_visible = on;
    }
    char buf[192];
    snprintf(buf, sizeof(buf), "{\"ok\":%s,\"rc\":%d,\"windowId\":%d,\"visible\":%s}",
        rc == 0 ? "true" : "false", rc, wid, on ? "true" : "false");
    return make_utf8(env, buf);
}

static napi_value fn_set_nav_bar_visible(napi_env env, napi_callback_info info) {
    size_t argc = 1; napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
    bool on = true; if (argc >= 1) napi_get_value_bool(env, argv[0], &on);
    int32_t wid = find_main_window_id();
    typedef int32_t (*fn_t)(int32_t, bool, bool);
    fn_t fn = (fn_t)load_sym(&g_win_lib, "libnative_window_manager.so", "OH_WindowManager_SetWindowNavigationBarEnabled");
    int32_t rc = -1;
    if (fn && wid > 0) {
        rc = fn(wid, on, true);
        if (rc != 0) {
            g_cached_win_id = -1;
            int32_t nwid = find_main_window_id();
            if (nwid > 0 && nwid != wid) { wid = nwid; rc = fn(wid, on, true); }
        }
        if (rc == 0) g_nav_bar_visible = on;
    }
    char buf[192];
    snprintf(buf, sizeof(buf), "{\"ok\":%s,\"rc\":%d,\"windowId\":%d,\"visible\":%s}",
        rc == 0 ? "true" : "false", rc, wid, on ? "true" : "false");
    return make_utf8(env, buf);
}

static napi_value fn_get_window_density(napi_env env, napi_callback_info info) {
    (void)info;
    int32_t wid = find_main_window_id();
    typedef int32_t (*get_fn)(int32_t, const void**);
    typedef int32_t (*get_val_fn)(const void*, float*);
    typedef int32_t (*rel_fn)(const void*);
    get_fn get_copy = (get_fn)load_sym(&g_win_lib, "libnative_window_manager.so", "OH_WindowManager_GetDensityInfoCopy");
    get_val_fn get_def = (get_val_fn)load_sym(&g_win_lib, "libnative_window_manager.so", "OH_WindowManager_DensityInfo_GetDefaultDensity");
    get_val_fn get_sys = (get_val_fn)load_sym(&g_win_lib, "libnative_window_manager.so", "OH_WindowManager_DensityInfo_GetSystemDensity");
    get_val_fn get_cus = (get_val_fn)load_sym(&g_win_lib, "libnative_window_manager.so", "OH_WindowManager_DensityInfo_GetCustomDensity");
    rel_fn rel = (rel_fn)load_sym(&g_win_lib, "libnative_window_manager.so", "OH_WindowManager_DensityInfo_Release");
    if (!get_copy || wid <= 0) {
        return make_utf8(env, "{\"ok\":false}");
    }
    const void* dinfo = NULL;
    int32_t rc = get_copy(wid, &dinfo);
    if (rc != 0 || !dinfo) {
        g_cached_win_id = -1;
        int32_t nwid = find_main_window_id();
        if (nwid > 0 && nwid != wid) {
            wid = nwid;
            dinfo = NULL;
            rc = get_copy(wid, &dinfo);
        }
    }
    if (rc != 0 || !dinfo) {
        char ebuf[128];
        snprintf(ebuf, sizeof(ebuf), "{\"ok\":false,\"rc\":%d,\"windowId\":%d}", rc, wid);
        return make_utf8(env, ebuf);
    }
    float defD = 0.0f, sysD = 0.0f, cusD = 0.0f;
    if (get_def) get_def(dinfo, &defD);
    if (get_sys) get_sys(dinfo, &sysD);
    if (get_cus) get_cus(dinfo, &cusD);
    if (rel) rel(dinfo);
    char buf[256];
    snprintf(buf, sizeof(buf), "{\"ok\":true,\"windowId\":%d,\"defaultDensity\":%.2f,\"systemDensity\":%.2f,\"customDensity\":%.2f}",
        wid, defD, sysD, cusD);
    return make_utf8(env, buf);
}

// ===== 5. 线性马达多场景触觉反馈 =====
static napi_value fn_vibrate(napi_env env, napi_callback_info info) {
    size_t argc = 2; napi_value argv[2];
    napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
    int32_t ms = 12; if (argc >= 1) napi_get_value_int32(env, argv[0], &ms);
    char style[32] = "light";
    if (argc >= 2) { size_t slen = 0; napi_get_value_string_utf8(env, argv[1], style, sizeof(style), &slen); }
    int32_t usage = 5;
    if (strcmp(style, "tick") == 0) { ms = 6; usage = 5; }
    else if (strcmp(style, "beat") == 0) { ms = 14; usage = 6; }
    else if (strcmp(style, "heavy") == 0) { ms = 28; usage = 7; }
    if (ms < 1) ms = 1;
    if (ms > 100) ms = 100;

    typedef int32_t (*play_fn)(int32_t, OhosVibratorAttr);
    play_fn play = (play_fn)load_sym(&g_vib_lib, "libohvibrator.z.so", "OH_Vibrator_PlayVibration");
    int32_t rc = -1;
    if (play) {
        OhosVibratorAttr attr; attr.vibratorId = 0; attr.usage = usage;
        rc = play(ms, attr);
    }
    char escStyle[64];
    json_escape(escStyle, sizeof(escStyle), style);
    char buf[224];
    snprintf(buf, sizeof(buf), "{\"ok\":%s,\"rc\":%d,\"ms\":%d,\"style\":\"%s\"}",
        rc == 0 ? "true" : "false", rc, ms, escStyle);
    return make_utf8(env, buf);
}

// ===== 6. 超级终端本地设备名 =====
static napi_value fn_get_local_device_name(napi_env env, napi_callback_info info) {
    (void)info;
    typedef int32_t (*fn_t)(char**, unsigned int*);
    fn_t fn = (fn_t)load_sym(&g_dm_lib, "libdevicemanager_ndk.so", "OH_DeviceManager_GetLocalDeviceNameC");
    if (!fn) return make_utf8(env, "{\"ok\":false,\"name\":\"\"}");
    char* raw = NULL;
    unsigned int len = 0;
    int32_t rc = fn(&raw, &len);
    char esc[256] = "";
    if (rc == 0 && raw) {
        json_escape(esc, sizeof(esc), raw);
        free(raw);
    }
    char buf[360];
    snprintf(buf, sizeof(buf), "{\"ok\":%s,\"rc\":%d,\"name\":\"%s\"}", rc == 0 ? "true" : "false", rc, esc);
    return make_utf8(env, buf);
}

// ===== 7. 跨设备剪贴板状态 =====
static napi_value fn_get_pasteboard_info(napi_env env, napi_callback_info info) {
    (void)info;
    typedef void* (*create_fn)(void);
    typedef void (*destroy_fn)(void*);
    typedef bool (*is_remote_fn)(void*);
    typedef int (*get_src_fn)(void*, char*, unsigned int);
    create_fn create = (create_fn)load_sym(&g_pb_lib, "libpasteboard.so", "OH_Pasteboard_Create");
    destroy_fn destroy = (destroy_fn)load_sym(&g_pb_lib, "libpasteboard.so", "OH_Pasteboard_Destroy");
    is_remote_fn is_remote = (is_remote_fn)load_sym(&g_pb_lib, "libpasteboard.so", "OH_Pasteboard_IsRemoteData");
    get_src_fn get_src = (get_src_fn)load_sym(&g_pb_lib, "libpasteboard.so", "OH_Pasteboard_GetDataSource");
    if (!create || !destroy) return make_utf8(env, "{\"ok\":false,\"isRemote\":false,\"source\":\"\"}");
    void* pb = create();
    if (!pb) return make_utf8(env, "{\"ok\":false,\"isRemote\":false,\"source\":\"\"}");
    bool remote = is_remote ? is_remote(pb) : false;
    char src[160] = "";
    if (get_src && get_src(pb, src, sizeof(src)) == 0) {
        src[sizeof(src) - 1] = '\0';
    } else {
        src[0] = '\0';
    }
    char esc[200]; json_escape(esc, sizeof(esc), src);
    destroy(pb);
    char buf[320];
    snprintf(buf, sizeof(buf), "{\"ok\":true,\"isRemote\":%s,\"source\":\"%s\"}", remote ? "true" : "false", esc);
    return make_utf8(env, buf);
}

// ===== 8. LTPO DisplaySoloist 动态可变刷新率 =====
static napi_value fn_set_expected_fps(napi_env env, napi_callback_info info) {
    size_t argc = 3; napi_value argv[3];
    napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
    int32_t minF = 60, maxF = 120, expF = 120;
    if (argc >= 1) napi_get_value_int32(env, argv[0], &minF);
    if (argc >= 2) napi_get_value_int32(env, argv[1], &maxF);
    if (argc >= 3) napi_get_value_int32(env, argv[2], &expF);
    if (minF < 0) minF = 0;
    if (maxF > 120) maxF = 120;
    if (minF > maxF) minF = maxF;
    if (expF < minF) expF = minF;
    if (expF > maxF) expF = maxF;

    typedef void* (*create_fn)(bool);
    typedef int32_t (*set_fn)(void*, OhosSoloistRange*);
    typedef int32_t (*start_fn)(void*, void (*)(long long, long long, void*), void*);
    create_fn create = (create_fn)load_sym(&g_solo_lib, "libnative_display_soloist.so", "OH_DisplaySoloist_Create");
    set_fn set_r = (set_fn)load_sym(&g_solo_lib, "libnative_display_soloist.so", "OH_DisplaySoloist_SetExpectedFrameRateRange");
    start_fn start = (start_fn)load_sym(&g_solo_lib, "libnative_display_soloist.so", "OH_DisplaySoloist_Start");
    if (!create || !set_r) return make_utf8(env, "{\"ok\":false,\"error\":\"display soloist unavailable\"}");
    bool createdNow = false;
    if (!g_soloist) {
        g_soloist = create(false);
        createdNow = (g_soloist != NULL);
    }
    if (!g_soloist) return make_utf8(env, "{\"ok\":false,\"error\":\"create soloist failed\"}");
    OhosSoloistRange r = { minF, maxF, expF };
    int32_t rc = set_r(g_soloist, &r);
    if (createdNow && start) start(g_soloist, soloist_noop_cb, NULL);
    if (rc == 0) { g_solo_min = minF; g_solo_max = maxF; g_solo_exp = expF; }
    char buf[224];
    snprintf(buf, sizeof(buf), "{\"ok\":%s,\"rc\":%d,\"min\":%d,\"max\":%d,\"expected\":%d}",
        rc == 0 ? "true" : "false", rc, minF, maxF, expF);
    return make_utf8(env, buf);
}

static napi_value fn_stop_expected_fps(napi_env env, napi_callback_info info) {
    (void)info;
    typedef int32_t (*stop_fn)(void*);
    typedef void (*destroy_fn)(void*);
    stop_fn stop = (stop_fn)load_sym(&g_solo_lib, "libnative_display_soloist.so", "OH_DisplaySoloist_Stop");
    destroy_fn destroy = (destroy_fn)load_sym(&g_solo_lib, "libnative_display_soloist.so", "OH_DisplaySoloist_Destroy");
    if (g_soloist) {
        if (stop) stop(g_soloist);
        if (destroy) destroy(g_soloist);
        g_soloist = NULL;
    }
    return make_utf8(env, "{\"ok\":true}");
}

// ===== 9. HarmonyOS 7 API 26 FASTKit 调度优化 =====
static napi_value fn_report_perf_scene(napi_env env, napi_callback_info info) {
    size_t argc = 3; napi_value argv[3];
    napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
    int32_t scene = 8, state = 1, dur = 3; // 默认：MEDIA_PLAYBACK / BEGIN / LONG
    if (argc >= 1) napi_get_value_int32(env, argv[0], &scene);
    if (argc >= 2) napi_get_value_int32(env, argv[1], &state);
    if (argc >= 3) napi_get_value_int32(env, argv[2], &dur);

    typedef int32_t (*b_create_fn)(void**);
    typedef void (*b_destroy_fn)(void*);
    typedef int32_t (*b_set_fn)(void*, int32_t);
    typedef int32_t (*b_build_fn)(void*, void**);
    typedef void (*c_destroy_fn)(void*);
    typedef int32_t (*hint_fn)(const void*);

    b_create_fn bc = (b_create_fn)load_sym(&g_fast_lib, "libscheduling_optimization.z.so", "HMS_FAST_PerfHintConfigBuilder_Create");
    b_destroy_fn bd = (b_destroy_fn)load_sym(&g_fast_lib, "libscheduling_optimization.z.so", "HMS_FAST_PerfHintConfigBuilder_Destroy");
    b_set_fn bst = (b_set_fn)load_sym(&g_fast_lib, "libscheduling_optimization.z.so", "HMS_FAST_PerfHintConfigBuilder_SetSceneType");
    b_set_fn bss = (b_set_fn)load_sym(&g_fast_lib, "libscheduling_optimization.z.so", "HMS_FAST_PerfHintConfigBuilder_SetSceneState");
    b_set_fn bsd = (b_set_fn)load_sym(&g_fast_lib, "libscheduling_optimization.z.so", "HMS_FAST_PerfHintConfigBuilder_SetDurationType");
    b_build_fn bb = (b_build_fn)load_sym(&g_fast_lib, "libscheduling_optimization.z.so", "HMS_FAST_PerfHintConfigBuilder_Build");
    c_destroy_fn cd = (c_destroy_fn)load_sym(&g_fast_lib, "libscheduling_optimization.z.so", "HMS_FAST_PerfHintConfig_Destroy");
    hint_fn hf = (hint_fn)load_sym(&g_fast_lib, "libscheduling_optimization.z.so", "HMS_FAST_SchedulingOptimization_PerfHint");

    if (!bc || !bd || !bst || !bss || !bsd || !bb || !cd || !hf) {
        return make_utf8(env, "{\"ok\":false,\"error\":\"fastkit unavailable\"}");
    }
    void* builder = NULL;
    int32_t rc = bc(&builder);
    if (rc != 0 || !builder) {
        char ebuf[128]; snprintf(ebuf, sizeof(ebuf), "{\"ok\":false,\"rc\":%d}", rc);
        return make_utf8(env, ebuf);
    }
    bst(builder, scene); bss(builder, state); bsd(builder, dur);
    void* cfg = NULL;
    rc = bb(builder, &cfg);
    if (rc == 0 && cfg) {
        rc = hf(cfg);
        cd(cfg);
    }
    bd(builder);
    char buf[224];
    snprintf(buf, sizeof(buf), "{\"ok\":%s,\"rc\":%d,\"scene\":%d,\"state\":%d,\"duration\":%d}",
        rc == 0 ? "true" : "false", rc, scene, state, dur);
    return make_utf8(env, buf);
}

// ===== 10. 系统全局取色器（HMS ColorPicker）=====
static napi_value fn_start_color_picker(napi_env env, napi_callback_info info) {
    size_t argc = 2; napi_value argv[2];
    napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
    int32_t x = 600, y = 400;
    if (argc >= 1) napi_get_value_int32(env, argv[0], &x);
    if (argc >= 2) napi_get_value_int32(env, argv[1], &y);
    typedef int32_t (*pick_fn)(int32_t, int32_t, void (*)(void*, OhosGcpPickedColorInfo, const int32_t), void*);
    pick_fn fn = (pick_fn)load_sym(&g_gcp_lib, "libcolorpicker_ndk.z.so", "HMS_GCP_StartColorPickerWithColorValue");
    if (!fn) fn = (pick_fn)load_sym(&g_gcp_lib, "libcolorpicker_ndk.z.so", "HMS_GCP_StartColorPicker");
    if (!fn) return make_utf8(env, "{\"ok\":false,\"error\":\"colorpicker unavailable\"}");
    pthread_mutex_lock(&g_pick_mu);
    g_has_picked_color = false;
    g_pick_code = -1;
    pthread_mutex_unlock(&g_pick_mu);
    int32_t rc = fn(x, y, on_color_picked, NULL);
    char buf[192];
    snprintf(buf, sizeof(buf), "{\"ok\":%s,\"rc\":%d,\"x\":%d,\"y\":%d}", rc == 0 ? "true" : "false", rc, x, y);
    return make_utf8(env, buf);
}

static napi_value fn_get_last_picked_color(napi_env env, napi_callback_info info) {
    (void)info;
    pthread_mutex_lock(&g_pick_mu);
    bool has = g_has_picked_color;
    int32_t code = g_pick_code;
    int32_t r = g_pick_r, g = g_pick_g, b = g_pick_b, a = g_pick_a;
    int64_t ts = g_pick_ts;
    pthread_mutex_unlock(&g_pick_mu);
    char buf[256];
    snprintf(buf, sizeof(buf),
        "{\"ok\":%s,\"code\":%d,\"r\":%d,\"g\":%d,\"b\":%d,\"a\":%d,\"hex\":\"#%02X%02X%02X\",\"ts\":%lld}",
        has ? "true" : "false", code, r, g, b, a,
        r & 0xFF, g & 0xFF, b & 0xFF, (long long)ts);
    return make_utf8(env, buf);
}

// ===== 11. 鸿蒙 7 原生 AudioSuite 音频套件探测 =====
static napi_value fn_probe_audio_suite(napi_env env, napi_callback_info info) {
    (void)info;
    typedef int32_t (*create_fn)(void**);
    typedef int32_t (*destroy_fn)(void*);
    create_fn create = (create_fn)load_sym(&g_as_lib, "libohaudiosuite.so", "OH_AudioSuiteEngine_Create");
    destroy_fn destroy = (destroy_fn)load_sym(&g_as_lib, "libohaudiosuite.so", "OH_AudioSuiteEngine_Destroy");
    if (!create || !destroy) return make_utf8(env, "{\"ok\":false,\"available\":false}");
    void* eng = NULL;
    int32_t rc = create(&eng);
    if (rc == 0 && eng) destroy(eng);
    char buf[160];
    snprintf(buf, sizeof(buf), "{\"ok\":%s,\"available\":%s,\"rc\":%d}",
        rc == 0 ? "true" : "false", (rc == 0) ? "true" : "false", rc);
    return make_utf8(env, buf);
}

// ===== 12. 传感器矩阵探测 =====
static napi_value fn_get_sensors_info(napi_env env, napi_callback_info info) {
    (void)info;
    typedef int32_t (*get_infos_fn)(void**, uint32_t*);
    get_infos_fn fn = (get_infos_fn)load_sym(&g_sensor_lib, "libohsensor.so", "OH_Sensor_GetInfos");
    if (!fn) return make_utf8(env, "{\"ok\":false,\"count\":0}");
    uint32_t count = 0;
    int32_t rc = fn(NULL, &count);
    char buf[160];
    snprintf(buf, sizeof(buf), "{\"ok\":%s,\"rc\":%d,\"count\":%u}", rc == 0 ? "true" : "false", rc, count);
    return make_utf8(env, buf);
}

// ===== 13. HMS NetworkBoost QoE 上报 =====
static napi_value fn_report_network_qoe(napi_env env, napi_callback_info info) {
    size_t argc = 2; napi_value argv[2];
    napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
    int32_t svc = 22, qoe = 0; // 默认：NB_SERVICE_AUDIO (22) + 良好
    if (argc >= 1) napi_get_value_int32(env, argv[0], &svc);
    if (argc >= 2) napi_get_value_int32(env, argv[1], &qoe);
    typedef int32_t (*qoe_fn)(int32_t, int32_t);
    qoe_fn fn = (qoe_fn)load_sym(&g_nb_lib, "libnetwork_boost.so", "HMS_NetworkBoost_ReportQoe");
    if (!fn) return make_utf8(env, "{\"ok\":false,\"error\":\"network_boost unavailable\"}");
    int32_t rc = fn(svc, qoe);
    char buf[160];
    snprintf(buf, sizeof(buf), "{\"ok\":%s,\"rc\":%d,\"serviceType\":%d,\"qoeType\":%d}",
        rc == 0 ? "true" : "false", rc, svc, qoe);
    return make_utf8(env, buf);
}

// ===== 14. 统一探针：一次返回所有鸿蒙 7 原生库就绪状态 =====
static napi_value fn_probe_all_harmony7(napi_env env, napi_callback_info info) {
    (void)info;
    int32_t wid = find_main_window_id();
    bool hasDev = load_sym(&g_dev_lib, "libdeviceinfo_ndk.z.so", "OH_GetOSFullName") != NULL;
    bool hasDisp = load_sym(&g_disp_lib, "libnative_display_manager.so", "OH_NativeDisplayManager_CreatePrimaryDisplay") != NULL;
    bool hasWin = load_sym(&g_win_lib, "libnative_window_manager.so", "OH_WindowManager_SetWindowKeepScreenOn") != NULL;
    bool hasVib = load_sym(&g_vib_lib, "libohvibrator.z.so", "OH_Vibrator_PlayVibration") != NULL;
    bool hasDm = load_sym(&g_dm_lib, "libdevicemanager_ndk.so", "OH_DeviceManager_GetLocalDeviceNameC") != NULL;
    bool hasPb = load_sym(&g_pb_lib, "libpasteboard.so", "OH_Pasteboard_Create") != NULL;
    bool hasSolo = load_sym(&g_solo_lib, "libnative_display_soloist.so", "OH_DisplaySoloist_Create") != NULL;
    bool hasFast = load_sym(&g_fast_lib, "libscheduling_optimization.z.so", "HMS_FAST_SchedulingOptimization_PerfHint") != NULL;
    bool hasGcp = load_sym(&g_gcp_lib, "libcolorpicker_ndk.z.so", "HMS_GCP_StartColorPicker") != NULL;
    bool hasAs = load_sym(&g_as_lib, "libohaudiosuite.so", "OH_AudioSuiteEngine_Create") != NULL;
    bool hasSen = load_sym(&g_sensor_lib, "libohsensor.so", "OH_Sensor_GetInfos") != NULL;
    bool hasNb = load_sym(&g_nb_lib, "libnetwork_boost.so", "HMS_NetworkBoost_ReportQoe") != NULL;

    int readyCount = hasDev + hasDisp + hasWin + hasVib + hasDm + hasPb + hasSolo + hasFast + hasGcp + hasAs + hasSen + hasNb;
    char buf[768];
    snprintf(buf, sizeof(buf),
        "{\"ok\":true,\"version\":\"2.0.0\",\"windowId\":%d,\"readyCount\":%d,\"totalCount\":12,"
        "\"soloist\":{\"min\":%d,\"max\":%d,\"expected\":%d},"
        "\"libs\":{\"deviceInfo\":%s,\"displayManager\":%s,\"windowManager\":%s,\"vibrator\":%s,"
        "\"deviceManager\":%s,\"pasteboard\":%s,\"displaySoloist\":%s,\"fastKit\":%s,"
        "\"colorPicker\":%s,\"audioSuite\":%s,\"sensor\":%s,\"networkBoost\":%s}}",
        wid, readyCount, g_solo_min, g_solo_max, g_solo_exp,
        hasDev ? "true" : "false", hasDisp ? "true" : "false", hasWin ? "true" : "false", hasVib ? "true" : "false",
        hasDm ? "true" : "false", hasPb ? "true" : "false", hasSolo ? "true" : "false", hasFast ? "true" : "false",
        hasGcp ? "true" : "false", hasAs ? "true" : "false", hasSen ? "true" : "false", hasNb ? "true" : "false");
    return make_utf8(env, buf);
}

static napi_value init(napi_env env, napi_value exports) {
    napi_property_descriptor descs[] = {
        { "probe", NULL, fn_probe_all_harmony7, NULL, NULL, NULL, napi_default, NULL },
        { "probeAllHarmony7", NULL, fn_probe_all_harmony7, NULL, NULL, NULL, napi_default, NULL },
        { "getDeviceInfo", NULL, fn_get_device_info, NULL, NULL, NULL, napi_default, NULL },
        { "getDisplayInfo", NULL, fn_get_display_info, NULL, NULL, NULL, napi_default, NULL },
        { "getAllDisplays", NULL, fn_get_all_displays, NULL, NULL, NULL, napi_default, NULL },
        { "getWindowState", NULL, fn_get_window_state, NULL, NULL, NULL, napi_default, NULL },
        { "getWindowDensity", NULL, fn_get_window_density, NULL, NULL, NULL, napi_default, NULL },
        { "setKeepScreenOn", NULL, fn_set_keep_screen_on, NULL, NULL, NULL, napi_default, NULL },
        { "setPrivacyMode", NULL, fn_set_privacy_mode, NULL, NULL, NULL, napi_default, NULL },
        { "setWindowBrightness", NULL, fn_set_window_brightness, NULL, NULL, NULL, napi_default, NULL },
        { "setStatusBarVisible", NULL, fn_set_status_bar_visible, NULL, NULL, NULL, napi_default, NULL },
        { "setNavBarVisible", NULL, fn_set_nav_bar_visible, NULL, NULL, NULL, napi_default, NULL },
        { "vibrate", NULL, fn_vibrate, NULL, NULL, NULL, napi_default, NULL },
        { "getLocalDeviceName", NULL, fn_get_local_device_name, NULL, NULL, NULL, napi_default, NULL },
        { "getPasteboardInfo", NULL, fn_get_pasteboard_info, NULL, NULL, NULL, napi_default, NULL },
        { "setExpectedFps", NULL, fn_set_expected_fps, NULL, NULL, NULL, napi_default, NULL },
        { "stopExpectedFps", NULL, fn_stop_expected_fps, NULL, NULL, NULL, napi_default, NULL },
        { "reportPerfScene", NULL, fn_report_perf_scene, NULL, NULL, NULL, napi_default, NULL },
        { "startColorPicker", NULL, fn_start_color_picker, NULL, NULL, NULL, napi_default, NULL },
        { "getLastPickedColor", NULL, fn_get_last_picked_color, NULL, NULL, NULL, napi_default, NULL },
        { "probeAudioSuite", NULL, fn_probe_audio_suite, NULL, NULL, NULL, napi_default, NULL },
        { "getSensorsInfo", NULL, fn_get_sensors_info, NULL, NULL, NULL, napi_default, NULL },
        { "reportNetworkQoe", NULL, fn_report_network_qoe, NULL, NULL, NULL, napi_default, NULL },
    };
    napi_define_properties(env, exports, sizeof(descs) / sizeof(descs[0]), descs);
    return exports;
}

NAPI_MODULE(ohos_native_kit, init)
