import React from 'react';
import { useTranslation } from 'react-i18next';
import type { ReplayGainInfo, ReplayGainMode } from '../../types';
import { usePlaybackStore } from '../../stores/usePlaybackStore';
import { useHifiSettingsStore } from '../../stores/useHifiSettingsStore';
import { useHifiEngineStore } from '../../services/hifi/hifiEngine';
import { useIsHifiRoute } from '../hifi/useHifiSignalPath';
import { useIsExternalPlayerRoute } from './ExternalPlayerNotice';
import { PanelRow } from './shell/PanelRow';
import { Segments } from './shell/Segments';

// Shared control keeps local and Navidrome ReplayGain presentation and mode selection in sync.
// One row of the song's tab: off, auto, track or album, and under the name what the chosen mode does to the song.
export type ReplayGainValues = Pick<ReplayGainInfo, 'trackGain' | 'albumGain'>;

interface ReplayGainControlProps {
    values?: ReplayGainValues;
    mode: ReplayGainMode;
    onChangeMode: (mode: ReplayGainMode) => void;
}

const formatGain = (gain: number) => `${gain > 0 ? '+' : ''}${gain.toFixed(1)} dB`;

const ReplayGainControl: React.FC<ReplayGainControlProps> = ({
    values,
    mode,
    onChangeMode,
}) => {
    const { t } = useTranslation();
    const appliedDb = usePlaybackStore(state => state.replayGainAppliedDb);
    const estimated = usePlaybackStore(state => state.replayGainEstimated);
    // HiFi 路由下由用户开关决定绕过或实时应用回放增益。
    const isHifiRoute = useIsHifiRoute();
    const hifiReplayGainBackend = useHifiEngineStore(state => state.engine?.replayGainBackend);
    const bypassReplayGain = useHifiSettingsStore(state => state.bypassReplayGain);
    const setBypassReplayGain = useHifiSettingsStore(state => state.setBypassReplayGain);
    // A platform's own player sounds the song on the external route; no gain reaches it either.
    const isExternalRoute = useIsExternalPlayerRoute();
    const labels: Record<ReplayGainMode, string> = {
        off: t('localMusic.replayGainOff'),
        auto: t('localMusic.replayGainAuto'),
        track: t('localMusic.replayGainTrack'),
        album: t('localMusic.replayGainAlbum'),
    };
    // Track and album read the song's tags (album falls back to track), so without either there is nothing to apply.
    const hasTags = typeof values?.trackGain === 'number' || typeof values?.albumGain === 'number';
    const measured: string[] = [];
    if (typeof values?.trackGain === 'number') {
        measured.push(`${labels.track} ${formatGain(values.trackGain)}`);
    }
    if (typeof values?.albumGain === 'number') {
        measured.push(`${labels.album} ${formatGain(values.albumGain)}`);
    }
    const hifiHint = (() => {
        if (bypassReplayGain) {
            return ['HiFi · 已绕过（保持位精确）', ...measured].join(' · ');
        }
        if (mode === 'off') {
            return ['HiFi · 位精确直通（增益已关）', ...measured].join(' · ');
        }
        if (Math.abs(appliedDb) >= 0.05) {
            const backendSuffix = hifiReplayGainBackend === 'volume-fallback' ? ' · 软件音量' : '';
            const estSuffix = mode === 'auto' && estimated ? ` · ${t('localMusic.replayGainEstimated')}` : '';
            return `HiFi · ${labels[mode]} ${formatGain(appliedDb)}${estSuffix}${backendSuffix}`;
        }
        if (mode === 'track' || mode === 'album') {
            return `HiFi · ${labels[mode]}（优先读取文件内标签）`;
        }
        return 'HiFi · 智能平衡（已启用）';
    })();
    const hint = isHifiRoute ? hifiHint
        : isExternalRoute ? t('status.externalReplayGainBypassed')
        : mode === 'off' ? undefined
        : mode !== 'auto' && !hasTags ? t('localMusic.replayGainUnavailable')
        : `${labels[mode]} ${formatGain(appliedDb)}${mode === 'auto' && estimated ? ` · ${t('localMusic.replayGainEstimated')}` : ''}`;

    return (
        <PanelRow label={t('localMusic.replayGainTitle')} hint={hint}>
            <div className="flex w-full flex-col gap-2">
                {isHifiRoute && (
                    <div className="flex items-center justify-end">
                        <button
                            type="button"
                            onClick={() => setBypassReplayGain(!bypassReplayGain)}
                            className={`rounded-full border px-2.5 py-0.5 text-[11px] transition-colors ${
                                bypassReplayGain
                                    ? 'border-white/20 bg-white/8 text-white/75 hover:bg-white/14'
                                    : 'border-sky-400/45 bg-sky-500/18 text-sky-300 hover:bg-sky-500/26'
                            }`}
                        >
                            {bypassReplayGain ? '已绕过 ReplayGain · 点击启用' : 'HiFi 已启用 · 点击绕过'}
                        </button>
                    </div>
                )}
                <Segments
                    fill
                    value={mode}
                    onChange={onChangeMode}
                    options={(['off', 'auto', 'track', 'album'] as const).map(value => ({ value, label: labels[value] }))}
                />
            </div>
        </PanelRow>
    );
};

export default ReplayGainControl;
