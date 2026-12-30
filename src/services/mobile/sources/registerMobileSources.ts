// src/services/mobile/sources/registerMobileSources.ts
// 鸿蒙手机版全部免后端音源统一注册入口（在 bootstrap.tsx 中独立调用，不随 Mod 运行时开关被跳过）

import { isHarmonyMobile } from '../harmonyMobileHost';
import { hydrateMobileCookieJar } from './mobileCookieJar';
import { MOBILE_QQ_INTERNAL_ORIGIN, handleMobileQqInternalRequest } from './mobileQqLocalApi';
import { registerMobileBilibiliSource } from './mobileBilibiliSource';
import { registerMobileFnMusicSource } from './mobileFnMusicSource';
import { registerMobileBodianSource } from './mobileBodianSource';
import { registerMobileLxMusicSource } from './mobileLxMusicSource';

let fetchInterceptorInstalled = false;

function installMobileQqFetchInterceptor(): void {
    if (fetchInterceptorInstalled || typeof window === 'undefined' || typeof window.fetch !== 'function') return;
    fetchInterceptorInstalled = true;
    const prevFetch = window.fetch.bind(window);
    window.fetch = function mobileInterceptedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
        const url = typeof input === 'string'
            ? input
            : input instanceof URL
                ? input.toString()
                : input?.url ?? '';
        if (url.startsWith(MOBILE_QQ_INTERNAL_ORIGIN)) {
            return handleMobileQqInternalRequest(url, init);
        }
        return prevFetch(input, init);
    };
}

let registered = false;

export function registerMobileSources(): void {
    if (!isHarmonyMobile() || registered) return;
    registered = true;
    installMobileQqFetchInterceptor();
    void hydrateMobileCookieJar();
    registerMobileBilibiliSource();
    registerMobileFnMusicSource();
    registerMobileBodianSource();
    registerMobileLxMusicSource();
    console.info('[FoliaMobile] registered backend-free sources: qq(internal), bilibili, fnmusic, bodian, lxmusic');
}
