import { useEffect, useState } from 'react';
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
    on?: (name: string, fn: (data: unknown) => void) => () => void;
};

const getBridge = (): FoliaMobileBridgeApi | undefined => (
    typeof window !== 'undefined'
        ? (window as unknown as { foliaMobile?: FoliaMobileBridgeApi }).foliaMobile
        : undefined
);

export const isHarmonyMobile = (): boolean => getBridge()?.platform === 'openharmony-mobile';

export const getSafeAreaBottomPx = (): number => {
    if (typeof window === 'undefined' || !isHarmonyMobile()) return 0;
    try {
        const raw = getComputedStyle(document.documentElement).getPropertyValue('--safe-area-bottom').trim();
        const n = parseFloat(raw);
        return Number.isFinite(n) && n > 0 ? n : 0;
    } catch {
        return 0;
    }
};

export const useSafeAreaBottomPx = (): number => {
    const [bottomPx, setBottomPx] = useState<number>(() => getSafeAreaBottomPx());
    useEffect(() => {
        if (!isHarmonyMobile()) return undefined;
        const sync = () => setBottomPx(getSafeAreaBottomPx());
        sync();
        const bridge = getBridge();
        const off = bridge?.on ? bridge.on('safeArea', (data) => {
            if (data && typeof data === 'object' && typeof (data as { bottom?: unknown }).bottom === 'number') {
                const next = (data as { bottom: number }).bottom;
                setBottomPx(Number.isFinite(next) && next > 0 ? next : 0);
            } else {
                sync();
            }
        }) : undefined;
        window.addEventListener('resize', sync);
        return () => {
            off?.();
            window.removeEventListener('resize', sync);
        };
    }, []);
    return bottomPx;
};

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

let hydratePromise: Promise<void> | null = null;
export const hydrateMobileSettingsFromVault = (): Promise<void> => {
    if (!isHarmonyMobile()) return Promise.resolve();
    if (hydratePromise) return hydratePromise;
    const bridge = getBridge();
    if (!bridge?.vaultGet) return Promise.resolve();
    hydratePromise = (async () => {
        let hadError = false;
        for (const key of [MOBILE_AI_SETTINGS_KEY, MOBILE_QQ_API_BASE_KEY, MOBILE_KUGOU_API_BASE_KEY]) {
            try {
                if (!localStorage.getItem(key)) {
                    const v = await bridge.vaultGet!(key);
                    if (v) localStorage.setItem(key, v);
                }
            } catch {
                hadError = true;
            }
        }
        if (hadError) hydratePromise = null;
    })();
    return hydratePromise;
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
    await hydrateMobileSettingsFromVault();
    const s = readStored();
    if (key === 'GEMINI_API_KEY') s.GEMINI_API_KEY = String(value ?? '').trim();
    else if (key === 'OPENAI_API_KEY') {
        const clean = String(value ?? '').trim();
        s.OPENAI_API_KEY = clean;
        s.OPENAI_API_KEY_ENDPOINT = clean ? openAIEndpointOf(s.OPENAI_API_URL || 'https://api.openai.com/v1') : null;
    } else if (key === 'OPENAI_API_URL') {
        s.OPENAI_API_URL = String(value ?? '').trim();
        if (s.OPENAI_API_KEY.trim()) {
            s.OPENAI_API_KEY_ENDPOINT = openAIEndpointOf(s.OPENAI_API_URL || 'https://api.openai.com/v1');
        }
    }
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

const safeJsonParse = <T>(raw: string): T | null => {
    try {
        return JSON.parse(raw) as T;
    } catch {
        return null;
    }
};

export const mobileListAiModels = async (payload: AiConnectionTestPayload): Promise<AiModelListResult> => {
    await hydrateMobileSettingsFromVault();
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
            const data = safeJsonParse<{ models?: Array<{ name?: string; displayName?: string }> }>(res.body);
            if (!data) return { ok: false, errorKind: 'http', status: res.status };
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
        const data = safeJsonParse<{ data?: Array<{ id?: string }> }>(res.body);
        if (!data) return { ok: false, errorKind: 'http', status: res.status };
        const models = (data.data ?? [])
            .map(m => ({ id: String(m.id ?? ''), name: String(m.id ?? '') }))
            .filter(m => m.id.length > 0);
        return models.length ? { ok: true, models } : { ok: false, errorKind: 'empty' };
    } catch {
        return { ok: false, errorKind: 'network' };
    }
};

export const mobileTestAiConnection = async (payload: AiConnectionTestPayload): Promise<AiConnectionTestResult> => {
    await hydrateMobileSettingsFromVault();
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
            const parsed = safeJsonParse<{ candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> }>(res.body);
            if (!parsed) {
                return { ok: false, status: res.status, durationMs, model, errorKind: 'http', error: '服务返回非 JSON 响应' };
            }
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
        const parsed = safeJsonParse<{ choices?: Array<{ message?: { content?: string } }> }>(res.body);
        if (!parsed) {
            return { ok: false, status: res.status, durationMs, model, errorKind: 'http', error: '服务返回非 JSON 响应' };
        }
        const text = parsed.choices?.[0]?.message?.content?.trim() ?? '';
        return { ok: true, status: res.status, durationMs, model, text: text || 'ok' };
    } catch (err) {
        return { ok: false, durationMs: Date.now() - start, errorKind: 'network', error: err instanceof Error ? err.message : String(err) };
    }
};

const callStoredAiText = async (systemPrompt: string, userPrompt: string): Promise<string> => {
    await hydrateMobileSettingsFromVault();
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
        const parsed = safeJsonParse<{ candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> }>(res.body);
        if (!parsed) throw new Error('Gemini returned non-JSON response');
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
    const parsed = safeJsonParse<{ choices?: Array<{ message?: { content?: string } }> }>(res.body);
    if (!parsed) throw new Error('AI returned non-JSON response');
    return parsed.choices?.[0]?.message?.content ?? '';
};

const normalizeMobileThemeVariant = (raw: unknown, providerLabel: string): Record<string, unknown> => {
    const obj = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? { ...(raw as Record<string, unknown>) } : {};
    if (Array.isArray(obj.colors)) {
        const colors = obj.colors.map(c => (typeof c === 'string' ? c.trim() : '')).filter(Boolean);
        if (!obj.backgroundColor && colors[0]) obj.backgroundColor = colors[0];
        if (!obj.primaryColor && colors[1]) obj.primaryColor = colors[1];
        if (!obj.accentColor && colors[2]) obj.accentColor = colors[2];
        if (!obj.secondaryColor && colors[3]) obj.secondaryColor = colors[3];
    }
    if (!obj.description && typeof obj.mood === 'string' && obj.mood.trim()) {
        obj.description = obj.mood.trim();
    }
    obj.fontStyle = obj.fontStyle === 'serif' || obj.fontStyle === 'mono' || obj.fontStyle === 'sans' ? obj.fontStyle : 'sans';
    obj.animationIntensity = obj.animationIntensity === 'calm' || obj.animationIntensity === 'chaotic' || obj.animationIntensity === 'normal'
        ? obj.animationIntensity
        : 'normal';
    obj.provider = typeof obj.provider === 'string' && obj.provider.trim() ? obj.provider.trim() : providerLabel;
    return obj;
};

export const mobileGenerateThemeFromLyrics = async (
    lyricsText: string,
    options?: { isPureMusic?: boolean; songTitle?: string },
): Promise<DualTheme> => {
    await hydrateMobileSettingsFromVault();
    const s = readStored();
    const providerLabel = s.AI_PROVIDER === 'gemini' ? 'Google Gemini (Mobile)' : 'OpenAI (Mobile)';
    const sys = [
        'You are a music visual theme designer.',
        'Return ONLY valid JSON matching exactly:',
        '{"light":{"name":"主题中文或英文名","description":"一句简短意境描述","backgroundColor":"#hex","primaryColor":"#hex","accentColor":"#hex","secondaryColor":"#hex","fontStyle":"sans","animationIntensity":"normal","wordColors":[{"word":"关键词","color":"#hex"}],"lyricsIcons":["sparkle"]},"dark":{"name":"主题中文或英文名","description":"一句简短意境描述","backgroundColor":"#hex","primaryColor":"#hex","accentColor":"#hex","secondaryColor":"#hex","fontStyle":"sans","animationIntensity":"normal","wordColors":[{"word":"关键词","color":"#hex"}],"lyricsIcons":["sparkle"]}}',
    ].join(' ');
    const usr = `Song: ${options?.songTitle || 'Untitled'}\nPureMusic: ${options?.isPureMusic ? 'yes' : 'no'}\nLyrics:\n${lyricsText.slice(0, 2500)}`;
    const text = await callStoredAiText(sys, usr);
    const parsed = extractJsonBlock(text);
    const root = (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed as Record<string, unknown> : {};
    return {
        light: normalizeMobileThemeVariant(root.light, providerLabel),
        dark: normalizeMobileThemeVariant(root.dark, providerLabel),
    } as unknown as DualTheme;
};

export const mobileSegmentLyrics = async (lines: string[]): Promise<string[][]> => {
    const sys = 'Segment each lyric line into natural phrase/word tokens. Return ONLY a JSON 2D array of strings with the exact same number of rows as input.';
    const usr = JSON.stringify(lines);
    const text = await callStoredAiText(sys, usr);
    const parsed = extractJsonBlock(text);
    if (!Array.isArray(parsed)) throw new Error('Invalid segmentation response');
    return lines.map((line, i) => {
        const row = parsed[i];
        if (Array.isArray(row) && row.every(item => typeof item === 'string')) {
            return row as string[];
        }
        return [line];
    });
};
