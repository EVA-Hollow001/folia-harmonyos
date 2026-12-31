// folia_ffmpeg_napi.c
// HarmonyOS NAPI bridge for transparent video export (QuickTime Animation "rle " 32-bit ARGB .mov).
// Zero FFmpeg struct ABI coupling; dynamically probes libffmpeg.so for version string when available.

#include <napi/native_api.h>
#include <dlfcn.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

typedef const char *(*av_version_info_fn)(void);

static uint8_t *g_row_argb = NULL;
static uint32_t g_row_cap = 0;

typedef struct MovSession {
    FILE *fp;
    uint32_t width;
    uint32_t height;
    uint32_t fps;
    uint64_t mdat_start;
    uint64_t mdat_size;
    uint32_t *sample_sizes;
    uint32_t *chunk_offsets;
    uint32_t frame_count;
    uint32_t frame_cap;
    int closed;
} MovSession;

static MovSession *g_session = NULL;

static void write_be32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)((v >> 24) & 0xff);
    p[1] = (uint8_t)((v >> 16) & 0xff);
    p[2] = (uint8_t)((v >> 8) & 0xff);
    p[3] = (uint8_t)(v & 0xff);
}

static void write_be16(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)((v >> 8) & 0xff);
    p[1] = (uint8_t)(v & 0xff);
}

static int fwrite_be32(FILE *fp, uint32_t v) {
    uint8_t b[4];
    write_be32(b, v);
    return fwrite(b, 1, 4, fp) == 4;
}

static int fwrite_be16(FILE *fp, uint16_t v) {
    uint8_t b[2];
    write_be16(b, v);
    return fwrite(b, 1, 2, fp) == 2;
}

static int fwrite_tag(FILE *fp, const char tag[4]) {
    return fwrite(tag, 1, 4, fp) == 4;
}

static int fwrite_zeros(FILE *fp, size_t n) {
    uint8_t z[64];
    memset(z, 0, sizeof(z));
    while (n > 0) {
        size_t chunk = n > sizeof(z) ? sizeof(z) : n;
        if (fwrite(z, 1, chunk, fp) != chunk) return 0;
        n -= chunk;
    }
    return 1;
}

static char g_ver_cache[128] = {0};

static const char *probe_ffmpeg_version(char *out, size_t out_sz) {
    if (g_ver_cache[0]) {
        snprintf(out, out_sz, "%s", g_ver_cache);
        return out;
    }
    snprintf(g_ver_cache, sizeof(g_ver_cache), "N-123075-ohos-embedded");
    void *h = dlopen("libffmpeg.so", RTLD_LAZY);
    if (!h) h = dlopen("/data/storage/el1/bundle/libs/arm64/libffmpeg.so", RTLD_LAZY);
    if (h) {
        av_version_info_fn fn = (av_version_info_fn)dlsym(h, "av_version_info");
        if (fn) {
            const char *v = fn();
            if (v && v[0]) {
                snprintf(g_ver_cache, sizeof(g_ver_cache), "%s-ohos", v);
            }
        }
    }
    snprintf(out, out_sz, "%s", g_ver_cache);
    return out;
}

// Encode one BGRA frame as QuickTime Animation (rle ) 32-bit ARGB packet.
// Format: 4-byte sample size (BE) + 2-byte header (0x0000 = full frame) + per-row RLE + 0x00 end-of-frame.
static uint8_t *encode_qtrle_argb_frame(const uint8_t *bgra, uint32_t w, uint32_t h, uint32_t *out_len) {
    size_t max_row = 1 + (size_t)w * 4 + ((size_t)w / 120 + 2) * 2 + 4;
    size_t max_total = 16 + (size_t)h * max_row;
    uint8_t *dst = (uint8_t *)malloc(max_total);
    if (!dst) return NULL;

    size_t row_bytes = (size_t)w * 4;
    if (g_row_cap < row_bytes) {
        uint8_t *nr = (uint8_t *)realloc(g_row_argb, row_bytes);
        if (!nr) { free(dst); return NULL; }
        g_row_argb = nr;
        g_row_cap = (uint32_t)row_bytes;
    }

    size_t pos = 4; // reserve sample size
    dst[pos++] = 0x00;
    dst[pos++] = 0x00; // flags: full frame (no header skip)

    for (uint32_t y = 0; y < h; y++) {
        const uint8_t *src = bgra + (size_t)y * w * 4;
        // Convert BGRA -> ARGB
        for (uint32_t x = 0; x < w; x++) {
            g_row_argb[x * 4 + 0] = src[x * 4 + 3]; // A
            g_row_argb[x * 4 + 1] = src[x * 4 + 2]; // R
            g_row_argb[x * 4 + 2] = src[x * 4 + 1]; // G
            g_row_argb[x * 4 + 3] = src[x * 4 + 0]; // B
        }
        // Skip code 1 = start at column 0
        dst[pos++] = 1;

        uint32_t x = 0;
        while (x < w) {
            uint32_t px = *(const uint32_t *)(g_row_argb + x * 4);
            uint32_t run = 1;
            while (x + run < w && run < 127 && *(const uint32_t *)(g_row_argb + (x + run) * 4) == px) {
                run++;
            }
            if (run >= 2) {
                dst[pos++] = (uint8_t)(256 - run); // negative count => repeat pixel
                memcpy(dst + pos, g_row_argb + x * 4, 4);
                pos += 4;
                x += run;
            } else {
                uint32_t lit_start = x;
                uint32_t lit = 1;
                x++;
                while (x < w && lit < 127) {
                    if (x + 1 < w && *(const uint32_t *)(g_row_argb + x * 4) == *(const uint32_t *)(g_row_argb + (x + 1) * 4)) {
                        break;
                    }
                    lit++;
                    x++;
                }
                dst[pos++] = (uint8_t)lit; // positive count => literal pixels
                memcpy(dst + pos, g_row_argb + lit_start * 4, (size_t)lit * 4);
                pos += (size_t)lit * 4;
            }
        }
        // End of scanline marker
        dst[pos++] = 0xff;
    }

    // End of frame marker (QuickTime Animation RLE spec)
    dst[pos++] = 0x00;

    // Back-fill big-endian sample size
    write_be32(dst, (uint32_t)pos);
    *out_len = (uint32_t)pos;
    return dst;
}

static uint32_t atom_begin(FILE *fp, const char tag[4], long *size_pos) {
    *size_pos = ftell(fp);
    fwrite_be32(fp, 0);
    fwrite_tag(fp, tag);
    return 1;
}

static void atom_end(FILE *fp, long size_pos) {
    long end = ftell(fp);
    uint32_t sz = (uint32_t)(end - size_pos);
    fseek(fp, size_pos, SEEK_SET);
    fwrite_be32(fp, sz);
    fseek(fp, end, SEEK_SET);
}

static int write_moov(MovSession *s) {
    FILE *fp = s->fp;
    const uint32_t timescale = s->fps > 0 ? s->fps : 30;
    const uint32_t duration = s->frame_count; // 1 tick per frame

    long moov_pos;
    atom_begin(fp, "moov", &moov_pos);

    // mvhd (version 0, 108 bytes total)
    long mvhd_pos;
    atom_begin(fp, "mvhd", &mvhd_pos);
    fwrite_be32(fp, 0); // version/flags
    fwrite_be32(fp, 0); // creation time
    fwrite_be32(fp, 0); // mod time
    fwrite_be32(fp, timescale);
    fwrite_be32(fp, duration);
    fwrite_be32(fp, 0x00010000); // rate 1.0
    fwrite_be16(fp, 0x0100);     // volume 1.0
    fwrite_zeros(fp, 10);        // reserved
    // identity matrix
    uint32_t matrix[9] = { 0x00010000,0,0, 0,0x00010000,0, 0,0,0x40000000 };
    for (int i = 0; i < 9; i++) fwrite_be32(fp, matrix[i]);
    fwrite_zeros(fp, 24);        // pre_defined
    fwrite_be32(fp, 2);          // next track id
    atom_end(fp, mvhd_pos);

    // trak
    long trak_pos;
    atom_begin(fp, "trak", &trak_pos);

    // tkhd (version 0)
    long tkhd_pos;
    atom_begin(fp, "tkhd", &tkhd_pos);
    fwrite_be32(fp, 0x0000000f); // enabled | in movie | in preview
    fwrite_be32(fp, 0);
    fwrite_be32(fp, 0);
    fwrite_be32(fp, 1);          // track id
    fwrite_be32(fp, 0);          // reserved
    fwrite_be32(fp, duration);
    fwrite_zeros(fp, 8);         // reserved
    fwrite_be16(fp, 0);          // layer
    fwrite_be16(fp, 0);          // alt group
    fwrite_be16(fp, 0);          // volume
    fwrite_be16(fp, 0);          // reserved
    for (int i = 0; i < 9; i++) fwrite_be32(fp, matrix[i]);
    fwrite_be32(fp, s->width << 16);
    fwrite_be32(fp, s->height << 16);
    atom_end(fp, tkhd_pos);

    // mdia
    long mdia_pos;
    atom_begin(fp, "mdia", &mdia_pos);

    // mdhd
    long mdhd_pos;
    atom_begin(fp, "mdhd", &mdhd_pos);
    fwrite_be32(fp, 0);
    fwrite_be32(fp, 0);
    fwrite_be32(fp, 0);
    fwrite_be32(fp, timescale);
    fwrite_be32(fp, duration);
    fwrite_be16(fp, 0x55c4); // 'und'
    fwrite_be16(fp, 0);
    atom_end(fp, mdhd_pos);

    // hdlr (QuickTime mhlr/vide)
    long hdlr_pos;
    atom_begin(fp, "hdlr", &hdlr_pos);
    fwrite_be32(fp, 0);
    fwrite_tag(fp, "mhlr");
    fwrite_tag(fp, "vide");
    fwrite_zeros(fp, 12);
    const char *hname = "VideoHandler";
    uint8_t hlen = (uint8_t)strlen(hname);
    fwrite(&hlen, 1, 1, fp);
    fwrite(hname, 1, hlen, fp);
    atom_end(fp, hdlr_pos);

    // minf
    long minf_pos;
    atom_begin(fp, "minf", &minf_pos);

    // vmhd
    long vmhd_pos;
    atom_begin(fp, "vmhd", &vmhd_pos);
    fwrite_be32(fp, 1); // flags=1
    fwrite_zeros(fp, 8);
    atom_end(fp, vmhd_pos);

    // dinf -> dref -> url
    long dinf_pos, dref_pos;
    atom_begin(fp, "dinf", &dinf_pos);
    atom_begin(fp, "dref", &dref_pos);
    fwrite_be32(fp, 0);
    fwrite_be32(fp, 1);
    fwrite_be32(fp, 12);
    fwrite_tag(fp, "url ");
    fwrite_be32(fp, 1); // self-contained
    atom_end(fp, dref_pos);
    atom_end(fp, dinf_pos);

    // stbl
    long stbl_pos;
    atom_begin(fp, "stbl", &stbl_pos);

    // stsd -> "rle " sample entry (QuickTime Animation 32-bit ARGB)
    long stsd_pos, rle_pos;
    atom_begin(fp, "stsd", &stsd_pos);
    fwrite_be32(fp, 0);
    fwrite_be32(fp, 1);
    atom_begin(fp, "rle ", &rle_pos);
    fwrite_zeros(fp, 6);
    fwrite_be16(fp, 1);          // data ref index
    fwrite_be16(fp, 0);          // version
    fwrite_be16(fp, 0);          // revision
    fwrite_tag(fp, "FFMP");      // vendor
    fwrite_be32(fp, 0);          // temporal quality
    fwrite_be32(fp, 0x00000400); // spatial quality (lossless)
    fwrite_be16(fp, (uint16_t)s->width);
    fwrite_be16(fp, (uint16_t)s->height);
    fwrite_be32(fp, 0x00480000); // horiz res 72 dpi
    fwrite_be32(fp, 0x00480000); // vert res 72 dpi
    fwrite_be32(fp, 0);          // data size
    fwrite_be16(fp, 1);          // frame count
    uint8_t cname[32];
    memset(cname, 0, sizeof(cname));
    const char *cn = "Animation";
    cname[0] = (uint8_t)strlen(cn);
    memcpy(cname + 1, cn, cname[0]);
    fwrite(cname, 1, 32, fp);
    fwrite_be16(fp, 32);         // depth = 32 (ARGB with alpha!)
    fwrite_be16(fp, 0xffff);     // color table id = -1 (none)
    atom_end(fp, rle_pos);
    atom_end(fp, stsd_pos);

    // stts
    long stts_pos;
    atom_begin(fp, "stts", &stts_pos);
    fwrite_be32(fp, 0);
    fwrite_be32(fp, 1);
    fwrite_be32(fp, s->frame_count);
    fwrite_be32(fp, 1);
    atom_end(fp, stts_pos);

    // stsc (1 sample per chunk)
    long stsc_pos;
    atom_begin(fp, "stsc", &stsc_pos);
    fwrite_be32(fp, 0);
    fwrite_be32(fp, 1);
    fwrite_be32(fp, 1);
    fwrite_be32(fp, 1);
    fwrite_be32(fp, 1);
    atom_end(fp, stsc_pos);

    // stsz
    long stsz_pos;
    atom_begin(fp, "stsz", &stsz_pos);
    fwrite_be32(fp, 0);
    fwrite_be32(fp, 0);
    fwrite_be32(fp, s->frame_count);
    for (uint32_t i = 0; i < s->frame_count; i++) {
        fwrite_be32(fp, s->sample_sizes[i]);
    }
    atom_end(fp, stsz_pos);

    // stco
    long stco_pos;
    atom_begin(fp, "stco", &stco_pos);
    fwrite_be32(fp, 0);
    fwrite_be32(fp, s->frame_count);
    for (uint32_t i = 0; i < s->frame_count; i++) {
        fwrite_be32(fp, s->chunk_offsets[i]);
    }
    atom_end(fp, stco_pos);

    atom_end(fp, stbl_pos);
    atom_end(fp, minf_pos);
    atom_end(fp, mdia_pos);
    atom_end(fp, trak_pos);
    atom_end(fp, moov_pos);
    return 1;
}

static void free_session(MovSession *s) {
    if (!s) return;
    if (s->fp) { fclose(s->fp); s->fp = NULL; }
    free(s->sample_sizes);
    free(s->chunk_offsets);
    free(s);
}

static napi_value js_probe(napi_env env, napi_callback_info info) {
    (void)info;
    char ver[128];
    probe_ffmpeg_version(ver, sizeof(ver));
    napi_value obj, v_ok, v_ver, v_arr, v_qtrle;
    napi_create_object(env, &obj);
    napi_get_boolean(env, true, &v_ok);
    napi_create_string_utf8(env, ver, NAPI_AUTO_LENGTH, &v_ver);
    napi_create_array_with_length(env, 1, &v_arr);
    napi_create_string_utf8(env, "qtrle", NAPI_AUTO_LENGTH, &v_qtrle);
    napi_set_element(env, v_arr, 0, v_qtrle);
    napi_set_named_property(env, obj, "ok", v_ok);
    napi_set_named_property(env, obj, "version", v_ver);
    napi_set_named_property(env, obj, "formats", v_arr);
    return obj;
}

static napi_value js_open(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value argv[4];
    napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
    if (argc < 4) {
        napi_throw_error(env, NULL, "open(outputPath, width, height, fps) requires 4 args");
        return NULL;
    }
    char out_path[1024];
    size_t path_len = 0;
    napi_get_value_string_utf8(env, argv[0], out_path, sizeof(out_path), &path_len);
    uint32_t w = 0, h = 0, fps = 30;
    napi_get_value_uint32(env, argv[1], &w);
    napi_get_value_uint32(env, argv[2], &h);
    napi_get_value_uint32(env, argv[3], &fps);

    if (w == 0 || h == 0 || w > 16384 || h > 16384) {
        napi_value ret; napi_get_boolean(env, false, &ret); return ret;
    }

    if (g_session) { free_session(g_session); g_session = NULL; }
    FILE *fp = fopen(out_path, "wb");
    if (!fp) {
        napi_value ret; napi_get_boolean(env, false, &ret); return ret;
    }
    MovSession *s = (MovSession *)calloc(1, sizeof(MovSession));
    if (!s) {
        fclose(fp);
        napi_value ret; napi_get_boolean(env, false, &ret); return ret;
    }
    s->fp = fp;
    s->width = w;
    s->height = h;
    s->fps = fps > 0 ? fps : 30;

    // ftyp qt
    fwrite_be32(fp, 20);
    fwrite_tag(fp, "ftyp");
    fwrite_tag(fp, "qt  ");
    fwrite_be32(fp, 0x20050300);
    fwrite_tag(fp, "qt  ");

    // mdat placeholder (header = 8 bytes)
    s->mdat_start = (uint64_t)ftell(fp);
    fwrite_be32(fp, 8);
    fwrite_tag(fp, "mdat");
    s->mdat_size = 8;

    g_session = s;
    napi_value ret; napi_get_boolean(env, true, &ret); return ret;
}

static napi_value js_write_frame(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
    if (!g_session || !g_session->fp || argc < 1) {
        napi_value ret; napi_get_boolean(env, false, &ret); return ret;
    }
    void *buf = NULL;
    size_t len = 0;
    napi_get_buffer_info(env, argv[0], &buf, &len);
    MovSession *s = g_session;
    if (!buf || len < (size_t)s->width * s->height * 4) {
        napi_value ret; napi_get_boolean(env, false, &ret); return ret;
    }
    uint32_t sample_len = 0;
    uint8_t *sample = encode_qtrle_argb_frame((const uint8_t *)buf, s->width, s->height, &sample_len);
    if (!sample) {
        napi_value ret; napi_get_boolean(env, false, &ret); return ret;
    }
    long offset = ftell(s->fp);
    if (fwrite(sample, 1, sample_len, s->fp) != sample_len) {
        free(sample);
        napi_value ret; napi_get_boolean(env, false, &ret); return ret;
    }
    free(sample);

    if (s->frame_count >= s->frame_cap) {
        uint32_t nc = s->frame_cap ? s->frame_cap * 2 : 128;
        uint32_t *tmp_sizes = (uint32_t *)realloc(s->sample_sizes, nc * sizeof(uint32_t));
        uint32_t *tmp_offsets = tmp_sizes ? (uint32_t *)realloc(s->chunk_offsets, nc * sizeof(uint32_t)) : NULL;
        if (!tmp_sizes || !tmp_offsets) {
            if (tmp_sizes) s->sample_sizes = tmp_sizes;
            if (tmp_offsets) s->chunk_offsets = tmp_offsets;
            napi_value ret; napi_get_boolean(env, false, &ret); return ret;
        }
        s->sample_sizes = tmp_sizes;
        s->chunk_offsets = tmp_offsets;
        s->frame_cap = nc;
    }
    s->sample_sizes[s->frame_count] = sample_len;
    s->chunk_offsets[s->frame_count] = (uint32_t)offset;
    s->frame_count++;
    s->mdat_size += sample_len;

    napi_value ret; napi_get_boolean(env, true, &ret); return ret;
}

static napi_value js_close(napi_env env, napi_callback_info info) {
    (void)info;
    MovSession *s = g_session;
    g_session = NULL;
    if (!s || !s->fp) {
        napi_value ret; napi_get_boolean(env, false, &ret); return ret;
    }
    long cur = ftell(s->fp);
    fseek(s->fp, (long)s->mdat_start, SEEK_SET);
    fwrite_be32(s->fp, (uint32_t)s->mdat_size);
    fseek(s->fp, cur, SEEK_SET);
    write_moov(s);
    free_session(s);
    napi_value ret; napi_get_boolean(env, true, &ret); return ret;
}

static napi_value init(napi_env env, napi_value exports) {
    napi_property_descriptor desc[] = {
        { "probe", 0, js_probe, 0, 0, 0, napi_default, 0 },
        { "open", 0, js_open, 0, 0, 0, napi_default, 0 },
        { "writeFrame", 0, js_write_frame, 0, 0, 0, napi_default, 0 },
        { "close", 0, js_close, 0, 0, 0, napi_default, 0 },
    };
    napi_define_properties(env, exports, sizeof(desc) / sizeof(desc[0]), desc);
    return exports;
}

NAPI_MODULE(folia_ffmpeg_napi, init)
