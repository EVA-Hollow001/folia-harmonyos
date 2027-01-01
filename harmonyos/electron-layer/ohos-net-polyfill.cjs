// HarmonyOS main-process globalThis.fetch polyfill.
// Node 24.11.1 in CPF-Electron OHOS disables WebAssembly, causing undici's global fetch to throw
// `ReferenceError: WebAssembly is not defined` on every request (breaking bilibili and other mods).
// Routes ready-time fetches through `electron.net.fetch`, and provides a pure node:http/https
// fallback for the brief window before `app.isReady()`.
'use strict';

const http = require('node:http');
const https = require('node:https');
const zlib = require('node:zlib');
const { Readable } = require('node:stream');
const { app, net } = require('electron');

let installed = false;

function hasHeaderCaseInsensitive(headers, targetLower) {
  if (!headers) return false;
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return headers.has(targetLower);
  }
  if (Array.isArray(headers)) {
    return headers.some((pair) => Array.isArray(pair) && String(pair[0] || '').toLowerCase() === targetLower);
  }
  if (typeof headers === 'object') {
    return Object.keys(headers).some((k) => k.toLowerCase() === targetLower);
  }
  return false;
}

function normalizeHeadersToObject(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    headers.forEach((v, k) => { out[k] = v; });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && pair.length >= 2) {
        out[String(pair[0])] = String(pair[1]);
      }
    }
    return out;
  }
  if (typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (v !== undefined && v !== null) out[k] = String(v);
    }
  }
  return out;
}

function createSimpleHeaders(rawHeaders) {
  const map = new Map();
  const setCookies = [];
  for (const [k, v] of Object.entries(rawHeaders || {})) {
    const lk = k.toLowerCase();
    if (lk === 'set-cookie') {
      if (Array.isArray(v)) setCookies.push(...v.map(String));
      else if (v !== undefined) setCookies.push(String(v));
      map.set(lk, Array.isArray(v) ? v.join(', ') : String(v));
    } else if (Array.isArray(v)) {
      map.set(lk, v.join(', '));
    } else if (v !== undefined) {
      map.set(lk, String(v));
    }
  }
  return {
    get(name) {
      const val = map.get(String(name || '').toLowerCase());
      return val === undefined ? null : val;
    },
    has(name) {
      return map.has(String(name || '').toLowerCase());
    },
    getSetCookie() {
      return setCookies.slice();
    },
    entries() {
      return map.entries();
    },
    forEach(cb) {
      for (const [k, v] of map.entries()) cb(v, k, this);
    },
    [Symbol.iterator]() {
      return map.entries();
    },
  };
}

function nodeHttpFetch(urlStr, opts, redirectsLeft) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (e) {
      reject(e);
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      reject(new TypeError(`Unsupported protocol: ${parsed.protocol}`));
      return;
    }
    const mod = parsed.protocol === 'https:' ? https : http;
    const method = String((opts && opts.method) || 'GET').toUpperCase();
    const reqHeaders = normalizeHeadersToObject(opts && opts.headers);
    const signal = opts && opts.signal;

    if (signal && signal.aborted) {
      const err = new Error('The operation was aborted.');
      err.name = 'AbortError';
      reject(err);
      return;
    }

    let settled = false;
    let resRef = null;
    const settleResolve = (v) => { if (!settled) { settled = true; resolve(v); } };
    const settleReject = (e) => { if (!settled) { settled = true; reject(e); } };
    const cleanupAbort = () => {
      if (signal && typeof signal.removeEventListener === 'function') {
        try { signal.removeEventListener('abort', onAbort); } catch (_) {}
      }
    };

    const req = mod.request(parsed, { method, headers: reqHeaders }, (res) => {
      resRef = res;
      res.once('close', cleanupAbort);
      const status = res.statusCode || 0;
      const loc = res.headers && res.headers.location;
      const redirectMode = (opts && opts.redirect) || 'follow';
      if (loc && [301, 302, 303, 307, 308].includes(status) && redirectMode === 'follow' && redirectsLeft > 0) {
        cleanupAbort();
        res.resume();
        let nextUrl;
        let nextParsed;
        try {
          nextUrl = new URL(loc, parsed).href;
          nextParsed = new URL(nextUrl);
        } catch (e) {
          settleReject(e);
          return;
        }
        const nextOpts = { ...opts };
        let nextHeaders = { ...reqHeaders };
        if (nextParsed.origin !== parsed.origin) {
          const cleanHeaders = {};
          for (const [hk, hv] of Object.entries(nextHeaders)) {
            const lk = hk.toLowerCase();
            if (lk === 'cookie' || lk === 'authorization' || lk === 'proxy-authorization') continue;
            cleanHeaders[hk] = hv;
          }
          nextHeaders = cleanHeaders;
        }
        if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
          nextOpts.method = 'GET';
          delete nextOpts.body;
          const cleanHeaders = {};
          for (const [hk, hv] of Object.entries(nextHeaders)) {
            const lk = hk.toLowerCase();
            if (lk === 'content-length' || lk === 'content-type') continue;
            cleanHeaders[hk] = hv;
          }
          nextHeaders = cleanHeaders;
        }
        nextOpts.headers = nextHeaders;
        nodeHttpFetch(nextUrl, nextOpts, redirectsLeft - 1).then(settleResolve, settleReject);
        return;
      }

      const headers = createSimpleHeaders(res.headers);
      const encoding = String((res.headers && res.headers['content-encoding']) || '').toLowerCase().trim();
      let bodyStream = res;
      let streamErr = null;
      let resEnded = false;
      if (status !== 204 && status !== 304 && method !== 'HEAD') {
        let decompressor = null;
        if (encoding === 'gzip' || encoding === 'x-gzip') decompressor = zlib.createGunzip();
        else if (encoding === 'deflate') decompressor = zlib.createInflate();
        else if (encoding === 'br' && typeof zlib.createBrotliDecompress === 'function') decompressor = zlib.createBrotliDecompress();
        if (decompressor) {
          decompressor.on('error', (err) => {
            if (!streamErr) streamErr = err;
          });
          res.on('error', (err) => {
            if (!streamErr) streamErr = err;
            decompressor.destroy(err);
          });
          res.pipe(decompressor);
          bodyStream = decompressor;
        } else {
          res.on('error', (err) => {
            if (!streamErr) streamErr = err;
          });
        }
      } else {
        res.on('error', () => {});
      }
      bodyStream.once('end', () => { resEnded = true; });

      let bodyUsed = false;
      let cachedWebBody = null;
      const readBuffer = () => new Promise((resBuf, rejBuf) => {
        if (bodyUsed) {
          rejBuf(new TypeError('Body has already been consumed.'));
          return;
        }
        if (streamErr) {
          bodyUsed = true;
          rejBuf(streamErr);
          return;
        }
        bodyUsed = true;
        const chunks = [];
        let settled = false;
        const fail = (err) => {
          if (settled) return;
          settled = true;
          rejBuf(err || new Error('Response stream aborted before end'));
        };
        bodyStream.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        bodyStream.once('end', () => {
          resEnded = true;
          if (settled) return;
          settled = true;
          resBuf(Buffer.concat(chunks));
        });
        bodyStream.once('error', fail);
        bodyStream.once('close', () => {
          if (!resEnded && !settled) fail(streamErr || new Error('Response stream closed prematurely'));
        });
      });

      settleResolve({
        ok: status >= 200 && status < 300,
        status,
        statusText: res.statusMessage || '',
        url: urlStr,
        headers,
        get body() {
          if (cachedWebBody === null && typeof Readable.toWeb === 'function') {
            cachedWebBody = Readable.toWeb(bodyStream);
          }
          return cachedWebBody;
        },
        get bodyUsed() { return bodyUsed; },
        async arrayBuffer() {
          const buf = await readBuffer();
          return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        },
        async text() {
          return (await readBuffer()).toString('utf8');
        },
        async json() {
          return JSON.parse((await readBuffer()).toString('utf8'));
        },
      });
    });

    req.setTimeout(30000, () => {
      const err = new Error('nodeHttpFetch timeout (30s)');
      err.code = 'ETIMEDOUT';
      try { if (resRef) resRef.destroy(err); } catch (_) {}
      req.destroy(err);
      settleReject(err);
    });

    const onAbort = () => {
      const err = new Error('The operation was aborted.');
      err.name = 'AbortError';
      try { if (resRef) resRef.destroy(err); } catch (_) {}
      req.destroy(err);
      settleReject(err);
    };
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
      req.once('error', cleanupAbort);
    }

    req.on('error', (err) => settleReject(err));

    const body = opts && opts.body;
    if (body !== undefined && body !== null && method !== 'GET' && method !== 'HEAD') {
      if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
        const hasCt = Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type');
        if (!hasCt) {
          req.setHeader('Content-Type', 'application/x-www-form-urlencoded;charset=UTF-8');
        }
        req.write(body.toString());
      } else if (typeof body === 'string' || Buffer.isBuffer(body)) {
        req.write(body);
      } else if (body instanceof ArrayBuffer) {
        req.write(Buffer.from(body));
      } else if (ArrayBuffer.isView(body)) {
        req.write(Buffer.from(body.buffer, body.byteOffset, body.byteLength));
      } else if (typeof body.toString === 'function') {
        req.write(body.toString());
      }
    }
    req.end();
  });
}

function install() {
  if (installed) return;
  installed = true;

  if (typeof globalThis.__ohosOrigNodeFetch === 'undefined') {
    globalThis.__ohosOrigNodeFetch = globalThis.fetch;
  }

  globalThis.fetch = async function ohosFetch(input, init) {
    const target = input instanceof URL ? input.href : input;
    const opts = init ? { ...init } : {};

    const hasCookieHeader = hasHeaderCaseInsensitive(opts.headers, 'cookie')
      || (input && typeof input === 'object' && hasHeaderCaseInsensitive(input.headers, 'cookie'));

    if (!opts.credentials && hasCookieHeader) {
      opts.credentials = 'omit';
    } else if (!opts.credentials) {
      const urlStr = typeof target === 'string' ? target : (target && target.url ? String(target.url) : '');
      if (/^https?:\/\//i.test(urlStr) && !/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(urlStr)) {
        opts.credentials = 'omit';
      }
    }

    if (app.isReady() && net && typeof net.fetch === 'function') {
      return await net.fetch(target, opts);
    }

    const urlStr = typeof target === 'string' ? target : (target && target.url ? String(target.url) : String(target));
    const fallbackOpts = { ...opts };
    if (input && typeof input === 'object') {
      if (!fallbackOpts.headers && input.headers) fallbackOpts.headers = input.headers;
      if (!fallbackOpts.method && input.method) fallbackOpts.method = input.method;
      if (!fallbackOpts.redirect && input.redirect) fallbackOpts.redirect = input.redirect;
      if (!fallbackOpts.signal && input.signal) fallbackOpts.signal = input.signal;
      if (fallbackOpts.body === undefined && input.body !== undefined) fallbackOpts.body = input.body;
    }
    return await nodeHttpFetch(urlStr, fallbackOpts, 10);
  };

  console.info('[ohos-net-polyfill] globalThis.fetch routed to electron.net.fetch (+ node:http/https pre-ready fallback)');
}

module.exports = { install, nodeHttpFetch };
