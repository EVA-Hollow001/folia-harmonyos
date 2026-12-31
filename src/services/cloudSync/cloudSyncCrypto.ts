// src/services/cloudSync/cloudSyncCrypto.ts
// 零依赖双端通用加密与二进制工具：Base64 分块转换、RFC 1321 MD5、SHA1/SHA256、
// HMAC-SHA1（华为云 OBS / 115 OSS V1）、HMAC-SHA256（S3 AWS4）与 multipart/form-data 构造。

export function bytesToBase64(bytes: Uint8Array): string {
    const CHUNK = 0x8000;
    const parts: string[] = [];
    for (let i = 0; i < bytes.length; i += CHUNK) {
        const sub = bytes.subarray(i, Math.min(i + CHUNK, bytes.length));
        parts.push(String.fromCharCode(...sub));
    }
    return btoa(parts.join(''));
}

export function base64ToBytes(b64: string): Uint8Array {
    const bin = atob(String(b64 || '').replace(/\s+/g, ''));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
        out[i] = bin.charCodeAt(i);
    }
    return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export async function sha1Hex(bytes: Uint8Array): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-1', toArrayBuffer(bytes));
    return bytesToHex(new Uint8Array(digest));
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', toArrayBuffer(bytes));
    return bytesToHex(new Uint8Array(digest));
}

export function bytesToHex(bytes: Uint8Array): string {
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
        out += bytes[i].toString(16).padStart(2, '0');
    }
    return out;
}

export async function hmacSha1Base64(key: string, message: string): Promise<string> {
    const enc = new TextEncoder();
    const cryptoKey = await crypto.subtle.importKey(
        'raw',
        toArrayBuffer(enc.encode(key)),
        { name: 'HMAC', hash: 'SHA-1' },
        false,
        ['sign'],
    );
    const sig = await crypto.subtle.sign('HMAC', cryptoKey, toArrayBuffer(enc.encode(message)));
    return bytesToBase64(new Uint8Array(sig));
}

export async function hmacSha256(keyBytes: Uint8Array, msgBytes: Uint8Array): Promise<Uint8Array> {
    const cryptoKey = await crypto.subtle.importKey(
        'raw',
        toArrayBuffer(keyBytes),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
    );
    const sig = await crypto.subtle.sign('HMAC', cryptoKey, toArrayBuffer(msgBytes));
    return new Uint8Array(sig);
}

// 标准 RFC 1321 MD5（供百度网盘 block_list 与夸克网盘秒传哈希校验使用）
const MD5_S: number[] = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
const MD5_K: number[] = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0);

function rotl(x: number, n: number): number {
    return ((x << n) | (x >>> (32 - n))) >>> 0;
}

function toLeHex(val: number): string {
    let s = '';
    for (let i = 0; i < 4; i++) {
        s += ((val >>> (i * 8)) & 0xff).toString(16).padStart(2, '0');
    }
    return s;
}

export function md5Hex(input: Uint8Array): string {
    const bitLen = input.length * 8;
    const padLen = ((56 - ((input.length + 1) % 64)) + 64) % 64;
    const total = input.length + 1 + padLen + 8;
    const buf = new Uint8Array(total);
    buf.set(input, 0);
    buf[input.length] = 0x80;
    const view = new DataView(buf.buffer);
    view.setUint32(total - 8, bitLen >>> 0, true);
    view.setUint32(total - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

    let a0 = 0x67452301;
    let b0 = 0xefcdab89;
    let c0 = 0x98badcfe;
    let d0 = 0x10325476;

    for (let offset = 0; offset < total; offset += 64) {
        let A = a0;
        let B = b0;
        let C = c0;
        let D = d0;
        const M = new Uint32Array(16);
        for (let i = 0; i < 16; i++) {
            M[i] = view.getUint32(offset + i * 4, true);
        }
        for (let i = 0; i < 64; i++) {
            let F = 0;
            let g = 0;
            if (i < 16) {
                F = (B & C) | ((~B) & D);
                g = i;
            } else if (i < 32) {
                F = (D & B) | ((~D) & C);
                g = (5 * i + 1) % 16;
            } else if (i < 48) {
                F = B ^ C ^ D;
                g = (3 * i + 5) % 16;
            } else {
                F = C ^ (B | (~D));
                g = (7 * i) % 16;
            }
            F = (F + A + MD5_K[i] + M[g]) >>> 0;
            A = D;
            D = C;
            C = B;
            B = (B + rotl(F, MD5_S[i])) >>> 0;
        }
        a0 = (a0 + A) >>> 0;
        b0 = (b0 + B) >>> 0;
        c0 = (c0 + C) >>> 0;
        d0 = (d0 + D) >>> 0;
    }
    return toLeHex(a0) + toLeHex(b0) + toLeHex(c0) + toLeHex(d0);
}

export function buildMultipartFormData(
    fieldName: string,
    fileName: string,
    fileBytes: Uint8Array,
    mimeType = 'application/octet-stream',
): { body: Uint8Array; contentType: string } {
    const boundary = `----FoliaSyncBoundary${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
    const enc = new TextEncoder();
    const safeField = String(fieldName || 'file').replace(/[\r\n"\\]/g, '_');
    const safeFileName = String(fileName || 'backup.bin').replace(/[\r\n"\\]/g, '_');
    const head = enc.encode(
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${safeField}"; filename="${safeFileName}"\r\n` +
        `Content-Type: ${mimeType}\r\n\r\n`,
    );
    const tail = enc.encode(`\r\n--${boundary}--\r\n`);
    const body = new Uint8Array(head.length + fileBytes.length + tail.length);
    body.set(head, 0);
    body.set(fileBytes, head.length);
    body.set(tail, head.length + fileBytes.length);
    return {
        body,
        contentType: `multipart/form-data; boundary=${boundary}`,
    };
}
