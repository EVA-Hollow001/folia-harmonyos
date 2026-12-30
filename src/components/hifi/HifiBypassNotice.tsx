import React from 'react';
import { AudioWaveform, SlidersHorizontal } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useAudioSettingsStore } from '../../stores/useAudioSettingsStore';
import { useHifiSettingsStore } from '../../stores/useHifiSettingsStore';
import { setStatusMessage } from '../../stores/useStatusMessageStore';
import { useIsHifiEqualizerWebFallback, useIsHifiRoute } from './useHifiSignalPath';

// src/components/hifi/HifiBypassNotice.tsx
// 音频效果器窗口顶上的说明：
// 1. HiFi 路由且开启绕过（默认）：说明内置 libmpv 未编入多段 EQ 滤镜，提供“允许 HiFi 启用 EQ”一键切换。
// 2. HiFi 路由且已允许启用 EQ（但总开关关着）：提示打开右上角开关或任意频段即可切到 32-bit 浮点 Web Audio 链路。
// 3. 已因 EQ 自动切换到 32-bit 浮点 Web Audio 链路：说明当前状态并提供“切回 HiFi 直通”。

const HifiBypassNotice: React.FC = () => {
    const { t } = useTranslation();
    const isHifiRoute = useIsHifiRoute();
    const isHifiEqFallback = useIsHifiEqualizerWebFallback();
    const bypassEqualizer = useHifiSettingsStore(state => state.bypassEqualizer);
    const setBypassEqualizer = useHifiSettingsStore(state => state.setBypassEqualizer);
    const eqEnabled = useAudioSettingsStore(state => state.audioEqualizerSettings.enabled);
    const handleSetAudioEqualizerEnabled = useAudioSettingsStore(state => state.handleSetAudioEqualizerEnabled);

    if (!isHifiRoute && !isHifiEqFallback) {
        return null;
    }

    const handleAllowEq = () => {
        setBypassEqualizer(false);
        if (!eqEnabled) handleSetAudioEqualizerEnabled(true);
        setStatusMessage({ type: 'info', text: '已允许 HiFi 启用均衡器，正在切换至 32-bit 浮点 Web Audio 链路' });
    };

    if (isHifiEqFallback) {
        return (
            <div role="note" className="mb-4 flex items-center gap-3 rounded-xl bg-[color-mix(in_srgb,var(--st-accent)_12%,var(--st-card))] px-4 py-3 shadow-[0_0_0_1px_color-mix(in_srgb,var(--st-accent)_35%,transparent)]">
                <SlidersHorizontal size={16} aria-hidden className="shrink-0 text-[color:var(--st-accent)]" />
                <div className="min-w-0 flex-1">
                    <p className="text-[13px] font-medium leading-5 text-[color:var(--st-accent)]">HiFi · 均衡器模式（32-bit 浮点 Web Audio）</p>
                    <p className="mt-0.5 text-xs leading-[18px] text-[color:var(--st-t2)]">
                        已为 10 段均衡器与 AI 智能 EQ 自动切换至 Web Audio 链路；关闭总开关或切回绕过即可恢复 mpv 直通。
                    </p>
                </div>
                <button
                    type="button"
                    onClick={() => setBypassEqualizer(true)}
                    className="shrink-0 rounded-lg border border-[var(--st-line2)] bg-[var(--st-fill)] px-3 py-1.5 text-xs font-medium text-[color:var(--st-t1)] transition-colors hover:bg-[var(--st-card)]"
                >
                    切回 HiFi 直通
                </button>
            </div>
        );
    }

    if (!bypassEqualizer) {
        return (
            <div role="note" className="mb-4 flex items-center gap-3 rounded-xl bg-[var(--st-card)] px-4 py-3 shadow-[0_0_0_1px_var(--st-line)]">
                <SlidersHorizontal size={16} aria-hidden className="shrink-0 text-[color:var(--st-accent)]" />
                <div className="min-w-0 flex-1">
                    <p className="text-[13px] leading-5">已允许 HiFi 启用均衡器</p>
                    <p className="mt-0.5 text-xs leading-[18px] text-[color:var(--st-t2)]">
                        打开右上角音频处理开关或调整任意频段，将自动无缝切换至 32-bit 浮点 Web Audio 链路生效。
                    </p>
                </div>
                <button
                    type="button"
                    onClick={() => setBypassEqualizer(true)}
                    className="shrink-0 rounded-lg border border-[var(--st-line)] bg-[var(--st-fill)] px-3 py-1.5 text-xs text-[color:var(--st-t2)] transition-colors hover:text-[color:var(--st-t1)]"
                >
                    恢复绕过
                </button>
            </div>
        );
    }

    return (
        <div role="note" className="mb-4 flex items-center gap-3 rounded-xl bg-[var(--st-card)] px-4 py-3 shadow-[0_0_0_1px_var(--st-line)]">
            <AudioWaveform size={16} aria-hidden className="shrink-0 text-[color:var(--st-t2)]" />
            <div className="min-w-0 flex-1">
                <p className="text-[13px] leading-5">{t('hifi.player.bypassNoticeTitle')}</p>
                <p className="mt-0.5 text-xs leading-[18px] text-[color:var(--st-t2)]">
                    内置 libmpv 未编入多段 EQ 滤镜，默认绕过以保持直通；允许后将自动无缝切换至 32-bit 浮点 Web Audio 链路（支持 10 段 EQ 与 AI 智能 EQ）。
                </p>
            </div>
            <button
                type="button"
                onClick={handleAllowEq}
                className="shrink-0 rounded-lg bg-[color-mix(in_srgb,var(--st-accent)_18%,transparent)] px-3 py-1.5 text-xs font-medium text-[color:var(--st-accent)] shadow-[0_0_0_1px_color-mix(in_srgb,var(--st-accent)_40%,transparent)] transition-colors hover:bg-[color-mix(in_srgb,var(--st-accent)_26%,transparent)]"
            >
                允许 HiFi 启用 EQ
            </button>
        </div>
    );
};

export default HifiBypassNotice;
