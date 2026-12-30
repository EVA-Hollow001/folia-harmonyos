import type { DualTheme } from '../../types';
import { openAIEndpointOf } from '../../utils/openAIEndpoint';

// src/services/mobile/harmonyMobileHost.ts
// 鸿蒙手机版（ArkUI Web）的轻量宿主能力：
// - AI 设置持久化（localStorage + PreferencesVault 双写）
// - 通过原生 foliaMobile.httpFetch 直连 OpenAI 兼容 / Gemini 端点（拉取模型、测试连接、生成歌词主题与分词）
// - QQ / 酷狗动态 API 地址读写（供 web/qq.ts 与 web/kugou.ts 实时读取）

export const MOBILE_QQ_API_BASE_KEY = 'folia_mobile_qq_api_base';
export const MOBILE_KUGOU_API_BASE_KEY = 'folia_mobile_kugou_api_base';
export const MOBILE_AI_SETTINGS_KEY = 'folia_mobile_ai_settings_v1';

type FoliaMobileHttpResponse = {
    ok: boolean;
    status: number;
    headers: Record<string, string>;
    body: string;
    isBase64: boolean;
    error?: string;
};

type FoliaMobileBridgeApi = {
    platform?: string;
    httpFetch?: (req: {
        url: string;
        method?: string;
        headers?: Record<string, string>;
        body?: string;
        responseType?: string;
        timeoutMs?: number;
    }) => Promise<FoliaMobileHttpResponse>;
    vaultGet?: (key: string) => Promise<string | null>;
    vaultSet?: (key: string, value: string) => Promise<boolean>;
    pickLocalAudio?: (maxSelect?: number) => Promise<unknown[]>;
};

const getBridge = (): FoliaMobileBridgeApi | undefined => (
    typeof window !== 'undefined'
        ? (window as unknown as { foliaMobile?: FoliaMobileBridgeApi }).foliaMobile
        : undefined
);

export const isHarmonyMobile = (): boolean => getBridge()?.platform === 'openharmony-mobile';

type StoredMobileAiSettings = {
    AI_PROVIDER: string;
    AI_PROVIDER_PRESET: string;
    GEMINI_API_KEY: string;
    GEMINI_API_MODEL: string;
    OPENAI_API_KEY: string;
    OPENAI_API_URL: string;
    OPENAI_API_MODEL: string;
    OPENAI_API_TEMPERATURE: string;
    OPENAI_API_STREAM: boolean;
    OPENAI_API_KEY_ENDPOINT: string | null;
    USE_SYSTEM_PROXY_FOR_AI: boolean;
};

const DEFAULT_AI_SETTINGS: StoredMobileAiSettings = {
    AI_PROVIDER: 'openai',
    AI_PROVIDER_PRESET: 'openai',
    GEMINI_API_KEY: '',
    GEMINI_API_MODEL: '',
    OPENAI_API_KEY: '',
    OPENAI_API_URL: '',
    OPENAI_API_MODEL: '',
    OPENAI_API_TEMPERATURE: '0.7',
    OPENAI_API_STREAM: false,
    OPENAI_API_KEY_ENDPOINT: null,
    USE_SYSTEM_PROXY_FOR_AI: false,
};

const readStored = (): StoredMobileAiSettings => {
    if (typeof window === 'undefined') return { ...DEFAULT_AI_SETTINGS };
    try {
        const raw = localStorage.getItem(MOBILE_AI_SETTINGS_KEY);
        if (!raw) return { ...DEFAULT_AI_SETTINGS };
        const parsed = JSON.parse(raw) as Partial<StoredMobileAiSettings>;
        return { ...DEFAULT_AI_SETTINGS, ...parsed };
    } catch {
        return { ...DEFAULT_AI_SETTINGS };
    }
};

const writeStored = (next: StoredMobileAiSettings): void => {
    if (typeof window === 'undefined') return;
    const raw = JSON.stringify(next);
    try {
        localStorage.setItem(MOBILE_AI_SETTINGS_KEY, raw);
    } catch {
        // ignore quota errors
    }
    const bridge = getBridge();
    if (bridge?.vaultSet) {
        void bridge.vaultSet(MOBILE_AI_SETTINGS_KEY, raw).catch(() => undefined);
    }
};

export const readMobileSourceApiBase = (key: string): string => {
    if (typeof window === 'undefined') return '';
    try {
        return (localStorage.getItem(key) || '').trim().replace(/\/+$/, '');
    } catch {
        return '';
    }
};

export const writeMobileSourceApiBase = (key: string, value: string): string => {
    const clean = value.trim().replace(/\/+$/, '');
    if (typeof window !== 'undefined') {
        try {
            if (clean) localStorage.setItem(key, clean);
            else localStorage.removeItem(key);
        } catch {
            // ignore
        }
        const bridge = getBridge();
        if (bridge?.vaultSet) {
            void bridge.vaultSet(key, clean).catch(() => undefined);
        }
    }
    return clean;
};

let hydrated = false;
export const hydrateMobileSettingsFromVault = async (): Promise<void> => {
    if (hydrated || !isHarmonyMobile()) return;
    hydrated = true;
    const bridge = getBridge();
    if (!bridge?.vaultGet) return;
    for (const key of [MOBILE_AI_SETTINGS_KEY, MOBILE_QQ_API_BASE_KEY, MOBILE_KUGOU_API_BASE_KEY]) {
        try {
            if (!localStorage.getItem(key)) {
                const v = await bridge.vaultGet(key);
                if (v) localStorage.setItem(key, v);
            }
        } catch {
            // ignore
        }
    }
};

/** 与桌面端 electron.getSettings() 同构的返回视图（绝不暴露明文 API Key）。 */
export const mobileGetSettings = async () => {
    await hydrateMobileSettingsFromVault();
    const s = readStored();
    return {
        AI_PROVIDER: s.AI_PROVIDER,
        AI_PROVIDER_PRESET: s.AI_PROVIDER_PRESET,
        GEMINI_API_MODEL: s.GEMINI_API_MODEL,
        OPENAI_API_URL: s.OPENAI_API_URL,
        OPENAI_API_MODEL: s.OPENAI_API_MODEL,
        OPENAI_API_TEMPERATURE: s.OPENAI_API_TEMPERATURE,
        OPENAI_API_STREAM: s.OPENAI_API_STREAM,
        USE_SYSTEM_PROXY_FOR_AI: s.USE_SYSTEM_PROXY_FOR_AI,
        OPENAI_API_KEY_ENDPOINT: s.OPENAI_API_KEY_ENDPOINT,
        AI_API_KEYS_CONFIGURED: {
            GEMINI_API_KEY: Boolean(s.GEMINI_API_KEY.trim()),
            OPENAI_API_KEY: Boolean(s.OPENAI_API_KEY.trim()),
        },
        ENABLE_UPDATE_CHECK: false,
        ENABLE_AUTO_UPDATE: false,
        UPDATE_CHANNEL: 'realeco' as const,
        DISCORD_RICH_PRESENCE_ENABLED: false,
    };
};

export const mobileSaveSettings = async (key: string, value: unknown) => {
    const s = readStored();
    if (key === 'GEMINI_API_KEY') s.GEMINI_API_KEY = String(value ?? '').trim();
    else if (key === 'OPENAI_API_KEY') {
        const clean = String(value ?? '').trim();
        s.OPENAI_API_KEY = clean;
        s.OPENAI_API_KEY_ENDPOINT = clean ? openAIEndpointOf(s.OPENAI_API_URL || 'https://api.openai.com/v1') : null;
    } else if (key === 'OPENAI_API_URL') s.OPENAI_API_URL = String(value ?? '').trim();
    else if (key === 'OPENAI_API_MODEL') s.OPENAI_API_MODEL = String(value ?? '').trim();
    else if (key === 'GEMINI_API_MODEL') s.GEMINI_API_MODEL = String(value ?? '').trim();
    else if (key === 'OPENAI_API_TEMPERATURE') s.OPENAI_API_TEMPERATURE = String(value ?? '0.7').trim() || '0.7';
    else if (key === 'OPENAI_API_STREAM') s.OPENAI_API_STREAM = value === true;
    else if (key === 'AI_PROVIDER') s.AI_PROVIDER = value === 'gemini' ? 'gemini' : 'openai';
    else if (key === 'AI_PROVIDER_PRESET') s.AI_PROVIDER_PRESET = String(value ?? '');
    else if (key === 'USE_SYSTEM_PROXY_FOR_AI') s.USE_SYSTEM_PROXY_FOR_AI = value === true;
    writeStored(s);
    return mobileGetSettings();
};

const normalizeOpenAiBase = (rawUrl: string): string => {
    const trimmed = rawUrl.trim().replace(/\/+$/, '');
    if (!trimmed) return 'https://api.openai.com/v1';
    try {
        const u = new URL(trimmed);
        let p = u.pathname.replace(/\/+$/, '').replace(/\/(?:chat\/completions|messages)$/, '');
        if (!p || p === '/') p = '/v1';
        u.pathname = p;
        return u.toString().replace(/\/+$/, '');
    } catch {
        return trimmed;
    }
};

const nativeRequest = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number }) => {
    const bridge = getBridge();
    if (bridge?.httpFetch) {
        return bridge.httpFetch({
            url,
            method: init.method ?? 'GET',
            headers: init.headers ?? {},
            body: init.body ?? '',
            responseType: 'text',
            timeoutMs: init.timeoutMs ?? 25000,
        });
    }
    const resp = await fetch(url, {
        method: init.method ?? 'GET',
        headers: init.headers,
        body: init.body,
    });
    const text = await resp.text();
    return { ok: resp.ok, status: resp.status, headers: {}, body: text, isBase64: false };
};

const extractJsonBlock = (text: string): unknown => {
    const trimmed = text.trim();
    const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
    const candidate = fence ? fence[1].trim() : trimmed;
    try {
        return JSON.parse(candidate);
    } catch {
        const objStart = candidate.indexOf('{');
        const arrStart = candidate.indexOf('[');
        const start = objStart >= 0 && (arrStart < 0 || objStart < arrStart) ? objStart : arrStart;
        if (start >= 0) {
            const endChar = candidate[start] === '{' ? '}' : ']';
            const end = candidate.lastIndexOf(endChar);
            if (end > start) {
                return JSON.parse(candidate.slice(start, end + 1));
            }
        }
        throw new Error('AI 响应中未找到有效 JSON');
    }
};

export const mobileListAiModels = async (payload: AiConnectionTestPayload): Promise<AiModelListResult> => {
    const stored = readStored();
    const isGemini = payload.provider === 'gemini';
    const apiKey = payload.apiKey.trim() || (isGemini ? stored.GEMINI_API_KEY : stored.OPENAI_API_KEY).trim();
    if (!apiKey) return { ok: false, errorKind: 'config' };

    try {
        if (isGemini) {
            const res = await nativeRequest(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`, {
                method: 'GET',
                timeoutMs: 20000,
            });
            if (res.status === 401 || res.status === 403) return { ok: false, errorKind: 'auth', status: res.status };
            if (!res.ok) return { ok: false, errorKind: res.status ? 'http' : 'network', status: res.status };
            const data = JSON.parse(res.body) as { models?: Array<{ name?: string; displayName?: string }> };
            const models = (data.models ?? [])
                .map(m => ({ id: String(m.name ?? '').replace(/^models\//, ''), name: String(m.displayName || m.name || '').replace(/^models\//, '') }))
                .filter(m => m.id.length > 0);
            return models.length ? { ok: true, models } : { ok: false, errorKind: 'empty' };
        }

        const base = normalizeOpenAiBase(payload.apiUrl || stored.OPENAI_API_URL || '');
        const res = await nativeRequest(`${base}/models`, {
            method: 'GET',
            headers: { Authorization: `Bearer ${apiKey}` },
            timeoutMs: 20000,
        });
        if (res.status === 401 || res.status === 403) return { ok: false, errorKind: 'auth', status: res.status };
        if (!res.ok) return { ok: false, errorKind: res.status ? 'http' : 'network', status: res.status };
        const data = JSON.parse(res.body) as { data?: Array<{ id?: string }> };
        const models = (data.data ?? [])
            .map(m => ({ id: String(m.id ?? ''), name: String(m.id ?? '') }))
            .filter(m => m.id.length > 0);
        return models.length ? { ok: true, models } : { ok: false, errorKind: 'empty' };
    } catch {
        return { ok: false, errorKind: 'network' };
    }
};

export const mobileTestAiConnection = async (payload: AiConnectionTestPayload): Promise<AiConnectionTestResult> => {
    const start = Date.now();
    const stored = readStored();
    const isGemini = payload.provider === 'gemini';
    const apiKey = payload.apiKey.trim() || (isGemini ? stored.GEMINI_API_KEY : stored.OPENAI_API_KEY).trim();
    if (!apiKey) {
        return { ok: false, durationMs: Date.now() - start, errorKind: 'config', error: '请先填写 API Key' };
    }

    try {
        if (isGemini) {
            const model = (payload.model || stored.GEMINI_API_MODEL || 'gemini-2.0-flash').trim().replace(/^models\//, '');
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
            const res = await nativeRequest(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ contents: [{ parts: [{ text: 'Reply with: ok' }] }] }),
                timeoutMs: 25000,
            });
            const durationMs = Date.now() - start;
            if (!res.ok) {
                return { ok: false, status: res.status, durationMs, model, errorKind: res.status ? 'http' : 'network', error: (res.body || res.error || '请求失败').slice(0, 240) };
            }
            const parsed = JSON.parse(res.body) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
            const text = parsed.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? '';
            return { ok: true, status: res.status, durationMs, model, text: text || 'ok' };
        }

        const base = normalizeOpenAiBase(payload.apiUrl || stored.OPENAI_API_URL || '');
        const model = (payload.model || stored.OPENAI_API_MODEL || 'gpt-4o-mini').trim();
        const res = await nativeRequest(`${base}/chat/completions`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
                model,
                messages: [{ role: 'user', content: 'Reply with: ok' }],
                max_tokens: 16,
            }),
            timeoutMs: 25000,
        });
        const durationMs = Date.now() - start;
        if (!res.ok) {
            return { ok: false, status: res.status, durationMs, model, errorKind: res.status ? 'http' : 'network', error: (res.body || res.error || '请求失败').slice(0, 240) };
        }
        const parsed = JSON.parse(res.body) as { choices?: Array<{ message?: { content?: string } }> };
        const text = parsed.choices?.[0]?.message?.content?.trim() ?? '';
        return { ok: true, status: res.status, durationMs, model, text: text || 'ok' };
    } catch (err) {
        return { ok: false, durationMs: Date.now() - start, errorKind: 'network', error: err instanceof Error ? err.message : String(err) };
    }
};

const callStoredAiText = async (systemPrompt: string, userPrompt: string): Promise<string> => {
    const s = readStored();
    const isGemini = s.AI_PROVIDER === 'gemini';
    const apiKey = (isGemini ? s.GEMINI_API_KEY : s.OPENAI_API_KEY).trim();
    if (!apiKey) throw new Error('API key not configured');

    if (isGemini) {
        const model = (s.GEMINI_API_MODEL || 'gemini-2.0-flash').trim().replace(/^models\//, '');
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
        const res = await nativeRequest(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                systemInstruction: { parts: [{ text: systemPrompt }] },
                contents: [{ parts: [{ text: userPrompt }] }],
            }),
            timeoutMs: 60000,
        });
        if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${(res.body || res.error || '').slice(0, 200)}`);
        const parsed = JSON.parse(res.body) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
        return parsed.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
    }

    const base = normalizeOpenAiBase(s.OPENAI_API_URL || '');
    const model = (s.OPENAI_API_MODEL || 'gpt-4o-mini').trim();
    const temp = Number.parseFloat(s.OPENAI_API_TEMPERATURE || '0.7');
    const res = await nativeRequest(`${base}/chat/completions`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
            model,
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt },
            ],
            temperature: Number.isFinite(temp) ? temp : 0.7,
        }),
        timeoutMs: 60000,
    });
    if (!res.ok) throw new Error(`AI HTTP ${res.status}: ${(res.body || res.error || '').slice(0, 200)}`);
    const parsed = JSON.parse(res.body) as { choices?: Array<{ message?: { content?: string } }> };
    return parsed.choices?.[0]?.message?.content ?? '';
};

export const mobileGenerateThemeFromLyrics = async (
    lyricsText: string,
    options?: { isPureMusic?: boolean; songTitle?: string },
): Promise<DualTheme> => {
    const sys = 'You are a music visual theme designer. Return ONLY valid JSON matching {"dark":{"name":"...","colors":["#hex","#hex","#hex","#hex","#hex"],"mood":"..."},"light":{"name":"...","colors":["#hex","#hex","#hex","#hex","#hex"],"mood":"..."}}.';
    const usr = `Song: ${options?.songTitle || 'Untitled'}\nPureMusic: ${options?.isPureMusic ? 'yes' : 'no'}\nLyrics:\n${lyricsText.slice(0, 2500)}`;
    const text = await callStoredAiText(sys, usr);
    return extractJsonBlock(text) as DualTheme;
};

export const mobileSegmentLyrics = async (lines: string[]): Promise<string[][]> => {
    const sys = 'Segment each lyric line into natural phrase/word tokens. Return ONLY a JSON 2D array of strings with the exact same number of rows as input.';
    const usr = JSON.stringify(lines);
    const text = await callStoredAiText(sys, usr);
    const parsed = extractJsonBlock(text);
    if (!Array.isArray(parsed)) throw new Error('Invalid segmentation response');
    return parsed as string[][];
};
