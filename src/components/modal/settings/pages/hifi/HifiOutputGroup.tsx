import React, { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { playbackKindOfSong } from '../../../../../services/hifi/hifiEligibility';
import { hifiEngine, useHifiEngineStore } from '../../../../../services/hifi/hifiEngine';
import { useAudioSettingsStore } from '../../../../../stores/useAudioSettingsStore';
import { useHifiSettingsStore } from '../../../../../stores/useHifiSettingsStore';
import { usePlaybackStore } from '../../../../../stores/usePlaybackStore';
import { invokeOhosUsbDac, noteExternalUsbHwVolume, resetUsbHwVolumeDedup, useUsbHwVolumeStore } from '../../../../../stores/useUsbHwVolumeStore';
import { PlayerState } from '../../../../../types';
import type { HifiDevice } from '../../../../../types/hifi';
import ConfirmDialog from '../../../../shared/ConfirmDialog';
import { Button, Group, Row, Select, Toggle, useSettingsKitTheme } from '../../kit';
import HifiDsdRows from './HifiDsdRows';
import { getHifiPlatform, O, OUTPUT } from './options';

// src/components/modal/settings/pages/hifi/HifiOutputGroup.tsx
// The mpv output group, drawn only while mpv is the engine: the device mpv plays to, with its
// refresh button, exclusive mode, software volume and the DSD rows. Reading the devices starts mpv,
// so the list is only read once it is opened or refreshed; until then the saved device keeps the
// name it was chosen under. On Linux the ALSA hw: devices, the ones that skip the sound server, are
// marked, and the hint says that choosing one of them is the bit-perfect path there. Linux has no
// exclusive switch: mpv's PipeWire and PulseAudio outputs always mix, so mpv runs with
// --audio-exclusive=no there; the saved value is left alone. By default mpv plays at 100% and the
// DAC or amplifier sets the loudness; software volume lets the app's slider scale the samples in
// mpv instead, which costs the bit-perfect path.

/** mpv's own value for "follow the system default". */
const AUTO_DEVICE = 'auto';
const NON_MUSIC_OHOS_DEVICE_RE = /^ohaudio\/type:(?:1|7|15|24|26|30)\//;
const isNonMusicOhosDevice = (name: string): boolean => NON_MUSIC_OHOS_DEVICE_RE.test(name);

type ListState = 'idle' | 'loading' | 'loaded';

export const HifiOutputGroup: React.FC = () => {
    const { t } = useTranslation();
    const { isDaylight } = useSettingsKitTheme();
    const platform = getHifiPlatform();
    const IS_LINUX = platform === 'linux';
    const IS_OHOS = platform === 'openharmony';
    const [askingUsbDirectVolume, setAskingUsbDirectVolume] = useState(false);
    const settings = useHifiSettingsStore(useShallow(state => ({
        audioDevice: state.audioDevice,
        audioDeviceLabel: state.audioDeviceLabel,
        setAudioDevice: state.setAudioDevice,
        exclusive: state.exclusive,
        setExclusive: state.setExclusive,
        softwareVolume: state.softwareVolume,
        setSoftwareVolume: state.setSoftwareVolume,
        bypassReplayGain: state.bypassReplayGain,
        setBypassReplayGain: state.setBypassReplayGain,
        bypassEqualizer: state.bypassEqualizer,
        setBypassEqualizer: state.setBypassEqualizer,
        enabled: state.enabled,
        volumeConfirmed: state.volumeConfirmed,
        setVolumeConfirmed: state.setVolumeConfirmed,
    })));
    const eqEnabled = useAudioSettingsStore(state => state.audioEqualizerSettings.enabled);
    const eqFallbackActive = !settings.bypassEqualizer && eqEnabled;
    const devices = useHifiEngineStore(state => state.devices);
    const runtime = useHifiEngineStore(state => state.runtime);
    // Without the engine (a build whose preload has no HiFi) nothing here does anything; the palette asks the same.
    const supported = useHifiEngineStore(state => state.supported);
    // The engine store keeps the last list for the session, so a page opened again starts from it.
    const [listState, setListState] = useState<ListState>(() => (devices.length > 0 ? 'loaded' : 'idle'));
    const [usbDacState, setUsbDacState] = useState<{
        loaded: boolean;
        devices: Array<{
            deviceName: string;
            productName?: string;
            vendorId?: number;
            productId?: number;
            hasPermission?: boolean;
            hasHid?: boolean;
            hidEndpoint?: number;
        }>;
        directModeEnabled: boolean;
        hidClaimed: boolean;
        open: boolean;
        hidMode: string;
        hidReadCalls: number;
        hidPacketCount: number;
        hidEventCount: number;
        hidLastErrno: number;
        hidDisconnected: boolean;
        hidKernelRebound: boolean;
        hidLastRawHex: string;
        acClaimed: boolean;
        acClaimErrno: number;
        lastSetVolRc: number;
        lastSetVolErrno: number;
        volCurDb: number | null;
        ffReady: boolean;
        ffError: string;
        directState: string;
        directLockedRate: number;
        directFbRateHz: number;
        directIsoPackets: number;
        directUnderruns: number;
        directHwDb: number | null;
        directLastError: string;
        lastHidEvent: { action?: string; rawHex?: string; source?: string; at?: number } | null;
        busy: boolean;
        msg: string;
    }>({
        loaded: false,
        devices: [],
        directModeEnabled: false,
        hidClaimed: false,
        open: false,
        hidMode: '',
        hidReadCalls: 0,
        hidPacketCount: 0,
        hidEventCount: 0,
        hidLastErrno: 0,
        hidDisconnected: false,
        hidKernelRebound: false,
        hidLastRawHex: '',
        acClaimed: false,
        acClaimErrno: 0,
        lastSetVolRc: -999,
        lastSetVolErrno: 0,
        volCurDb: null,
        ffReady: false,
        ffError: '',
        directState: 'idle',
        directLockedRate: 0,
        directFbRateHz: 0,
        directIsoPackets: 0,
        directUnderruns: 0,
        directHwDb: null,
        directLastError: '',
        lastHidEvent: null,
        busy: false,
        msg: '',
    });
    const noMpv = runtime !== null && !runtime.available;
    const mountedRef = useRef(true);
    const usbRefreshInFlightRef = useRef(false);
    const msgTimerRef = useRef<number | undefined>(undefined);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            if (msgTimerRef.current !== undefined) {
                window.clearTimeout(msgTimerRef.current);
                msgTimerRef.current = undefined;
            }
        };
    }, []);

    const setTransientMsg = (text: string) => {
        if (msgTimerRef.current !== undefined) {
            window.clearTimeout(msgTimerRef.current);
            msgTimerRef.current = undefined;
        }
        if (!mountedRef.current) return;
        setUsbDacState(prev => ({ ...prev, msg: text }));
        if (text) {
            msgTimerRef.current = window.setTimeout(() => {
                msgTimerRef.current = undefined;
                if (mountedRef.current) {
                    setUsbDacState(prev => (prev.msg === text ? { ...prev, msg: '' } : prev));
                }
            }, 4500);
        }
    };

    const invokeHarmony = invokeOhosUsbDac;

    const refreshUsbDac = async () => {
        if (!IS_OHOS || usbRefreshInFlightRef.current) return;
        usbRefreshInFlightRef.current = true;
        let res: {
            ok?: boolean;
            list?: { devices?: typeof usbDacState.devices };
            status?: {
                directModeEnabled?: boolean;
                hidClaimed?: boolean;
                open?: boolean;
                hidMode?: string;
                hidReadCalls?: number;
                hidPacketCount?: number;
                hidEventCount?: number;
                hidLastErrno?: number;
                hidDisconnected?: boolean;
                hidKernelRebound?: boolean;
                hidLastRawHex?: string;
                acClaimed?: boolean;
                acClaimErrno?: number;
                lastSetVolRc?: number;
                lastSetVolErrno?: number;
                hasFeatureUnit?: boolean;
                deviceName?: string;
                volCurDb?: number;
                volCurRc?: number;
                ffReady?: boolean;
                ffError?: string;
                direct?: {
                    state?: string;
                    lockedSampleRate?: number;
                    fbRateHz?: number;
                    isoPacketsSent?: number;
                    underruns?: number;
                    hwVolumeDb?: number | null;
                    lastDirectError?: string;
                };
                lastHidEvent?: { action?: string; rawHex?: string; source?: string; at?: number } | null;
                error?: string;
            };
        } | null = null;
        try {
            res = await invokeHarmony('usbDacList');
        } finally {
            usbRefreshInFlightRef.current = false;
        }
        if (!res || !mountedRef.current) return;
        const dir = res.status?.direct;
        const nextAcClaimed = Boolean(res.status?.acClaimed);
        const nextOpen = Boolean(res.status?.open);
        const nextHasFu = Boolean(res.status?.hasFeatureUnit);
        const nextDirectEnabled = Boolean(res.status?.directModeEnabled);
        const nextVolDb = typeof res.status?.volCurRc === 'number' && res.status.volCurRc >= 0 && typeof res.status?.volCurDb === 'number'
            ? res.status.volCurDb
            : null;
        useUsbHwVolumeStore.getState().setUsbHwStatus({
            active: nextOpen && nextAcClaimed && nextHasFu,
            acClaimed: nextAcClaimed,
            directModeEnabled: nextDirectEnabled,
            deviceName: String(res.status?.deviceName || ''),
            volCurDb: nextVolDb,
        });
        setUsbDacState(prev => ({
            ...prev,
            loaded: true,
            devices: Array.isArray(res.list?.devices) ? res.list!.devices! : [],
            directModeEnabled: nextDirectEnabled,
            hidClaimed: Boolean(res.status?.hidClaimed),
            open: nextOpen,
            hidMode: String(res.status?.hidMode || ''),
            hidReadCalls: Number(res.status?.hidReadCalls || 0),
            hidPacketCount: Number(res.status?.hidPacketCount || 0),
            hidEventCount: Number(res.status?.hidEventCount || 0),
            hidLastErrno: Number(res.status?.hidLastErrno || 0),
            hidDisconnected: Boolean(res.status?.hidDisconnected),
            hidKernelRebound: Boolean(res.status?.hidKernelRebound),
            hidLastRawHex: String(res.status?.hidLastRawHex || ''),
            acClaimed: nextAcClaimed,
            acClaimErrno: Number(res.status?.acClaimErrno || 0),
            lastSetVolRc: typeof res.status?.lastSetVolRc === 'number' ? res.status.lastSetVolRc : -999,
            lastSetVolErrno: Number(res.status?.lastSetVolErrno || 0),
            volCurDb: nextVolDb,
            ffReady: Boolean(res.status?.ffReady),
            ffError: String(res.status?.ffError || ''),
            directState: String(dir?.state || 'idle'),
            directLockedRate: Number(dir?.lockedSampleRate || 0),
            directFbRateHz: Number(dir?.fbRateHz || 0),
            directIsoPackets: Number(dir?.isoPacketsSent || 0),
            directUnderruns: Number(dir?.underruns || 0),
            directHwDb: typeof dir?.hwVolumeDb === 'number' ? dir.hwVolumeDb : null,
            directLastError: String(dir?.lastDirectError || ''),
            lastHidEvent: res.status?.lastHidEvent || null,
        }));
    };

    const requestUsbAuth = async (deviceName?: string) => {
        setUsbDacState(prev => ({ ...prev, busy: true }));
        setTransientMsg('正在拉起系统 USB 授权弹窗…');
        try {
            const res = await invokeHarmony<{ ok?: boolean; granted?: boolean; alreadyGranted?: boolean; error?: string; errorCode?: number }>('usbDacRequestPermission', deviceName ? { deviceName } : {});
            if (!mountedRef.current) return;
            const msg = res?.granted
                ? (res.alreadyGranted ? '已获得 USB 声卡独占访问授权' : '授权成功！已启用 HID 按键联动监听')
                : (res?.error || `未授权（错误码 ${res?.errorCode ?? '未知'}）`);
            setTransientMsg(msg);
            await refreshUsbDac();
        } finally {
            if (mountedRef.current) setUsbDacState(prev => ({ ...prev, busy: false }));
        }
    };

    const toggleUsbDirect = async (next: boolean, skipVolumeConfirm = false) => {
        if (next && !settings.enabled && !settings.volumeConfirmed && !skipVolumeConfirm) {
            setAskingUsbDirectVolume(true);
            return;
        }
        const playback = usePlaybackStore.getState();
        const activeSong = playback.currentSong;
        const isWebOnlineActive = Boolean(
            next
            && activeSong
            && (playbackKindOfSong(activeSong) === 'online' || (playback.playbackRoute === 'web' && eqFallbackActive))
            && (playback.playerState === PlayerState.PLAYING || playback.playerState === PlayerState.PAUSED || playback.isLoadingToPlay),
        );
        const firstDev = usbDacState.devices[0]?.deviceName;
        setUsbDacState(prev => ({ ...prev, busy: true }));
        setTransientMsg(next ? '正在申请 USB 硬件独占授权…' : '正在释放 USB 独占…');
        try {
            const res = await invokeHarmony<{
                ok?: boolean;
                directModeEnabled?: boolean;
                acClaimed?: boolean;
                acClaimOk?: boolean;
                acYieldedForWeb?: boolean;
                acClaim?: { acClaimed?: boolean };
                status?: { open?: boolean; acClaimed?: boolean; hasFeatureUnit?: boolean; deviceName?: string };
                error?: string;
            }>('usbDacSetDirectMode', { enabled: next, deviceName: firstDev, forWebActive: isWebOnlineActive });
            if (!mountedRef.current) return;
            if (res?.ok && next && !settings.enabled) {
                useHifiSettingsStore.getState().setEnabled(true);
                useHifiSettingsStore.getState().setNavidrome(true);
            }
            if (res?.ok) {
                const resAcClaimed = Boolean(
                    res.acClaimed ?? res.acClaimOk ?? res.acClaim?.acClaimed ?? res.status?.acClaimed ?? false,
                );
                useUsbHwVolumeStore.getState().setUsbHwStatus({
                    directModeEnabled: Boolean(res.directModeEnabled),
                    acClaimed: resAcClaimed,
                    ...(res.status ? {
                        active: Boolean(res.status.open && res.status.acClaimed && res.status.hasFeatureUnit),
                        deviceName: String(res.status.deviceName || ''),
                    } : (isWebOnlineActive || !next ? { active: false } : {})),
                });
            }
            setUsbDacState(prev => ({
                ...prev,
                directModeEnabled: Boolean(res?.directModeEnabled),
            }));
            setTransientMsg(
                res?.ok
                    ? (next
                        ? (isWebOnlineActive
                            ? '已开启 USB 硬件直通与 HID 联动（当前在线播放保持系统音频输出，切至本地/Navidrome 曲目后自动切入独占）'
                            : '已开启 USB 硬件直通与 HID 联动（已自动启用 HiFi 引擎）')
                        : '已切回系统音频模式')
                    : (res?.error || '切换失败'),
            );
            await refreshUsbDac();
        } finally {
            if (mountedRef.current) setUsbDacState(prev => ({ ...prev, busy: false }));
        }
    };

    const testHardwareVolume = async () => {
        const audioSt = useAudioSettingsStore.getState();
        const curVol = Number.isFinite(audioSt.volume) ? audioSt.volume : 1;
        const nextVol = Math.round(Math.max(0.05, Math.min(1, curVol > 0.1 ? curVol - 0.05 : curVol + 0.05)) * 100) / 100;
        const pct = Math.round(nextVol * 100);
        noteExternalUsbHwVolume(nextVol, false);
        audioSt.handleSetVolume(nextVol);
        const res = await invokeHarmony<{ ok?: boolean; dbVal?: number; via?: string; error?: string }>('usbDacSetHardwareVolume', {
            percent: pct,
            muted: false,
        });
        if (!mountedRef.current) return;
        if (res?.ok) {
            const dbText = typeof res.dbVal === 'number' ? `（${(res.dbVal / 256).toFixed(1)}dB）` : '';
            const viaText = res.via === 'mpv-live' ? '（经系统音频引擎）' : '';
            setTransientMsg(`硬件音量已设为 ${pct}%${dbText}${viaText}`);
        } else {
            resetUsbHwVolumeDedup();
            setTransientMsg(`音量测试失败（目标 ${pct}%）：${res?.error || '设备无响应或未接管硬件控音'}`);
        }
        await refreshUsbDac();
    };

    const releaseUsb = async () => {
        await invokeHarmony('usbDacRelease');
        if (!mountedRef.current) return;
        setUsbDacState(prev => ({ ...prev, directModeEnabled: false, hidClaimed: false, open: false }));
        setTransientMsg('已释放 USB 声卡并归还系统');
        await refreshUsbDac();
    };

    const handleToggleExclusive = (checked: boolean) => {
        settings.setExclusive(checked);
        if (IS_OHOS && checked && !usbDacState.busy && usbDacState.devices.length > 0 && !usbDacState.devices[0].hasPermission) {
            void requestUsbAuth(usbDacState.devices[0].deviceName);
        }
    };

    const refresh = async () => {
        setListState('loading');
        await hifiEngine.listDevices();
        if (!mountedRef.current) return;
        setListState('loaded');
        if (IS_OHOS) void refreshUsbDac();
    };

    const ensureLoaded = () => {
        if (listState === 'idle' && !noMpv) {
            void refresh();
        }
    };

    useEffect(() => {
        if (IS_OHOS && settings.enabled && !noMpv && listState === 'idle') {
            void refresh();
        }
        if (IS_OHOS && !usbDacState.loaded) {
            void refreshUsbDac();
        }
    }, [listState, noMpv, settings.enabled, usbDacState.loaded]);

    useEffect(() => {
        if (!IS_OHOS) return;
        const timer = window.setInterval(() => {
            void refreshUsbDac();
        }, 2000);
        return () => window.clearInterval(timer);
    }, []);

    // mpv lists 'auto' itself; it is drawn once, first, under the app's own name.
    // On HarmonyOS also strip non-music/call-only device entries (earpiece, BT SCO, hearing aid, accessory, etc.).
    const listed = devices.filter(device => device.name !== AUTO_DEVICE && (!IS_OHOS || !isNonMusicOhosDevice(device.name)));

    // 鸿蒙下自动刷新设备标签，清理旧的非音乐设备键，并将旧版易变 ohaudio/dev:<id> 键无缝迁移到稳定键。
    useEffect(() => {
        if (!IS_OHOS) return;
        const current = settings.audioDevice;
        if (current === AUTO_DEVICE) return;
        if (isNonMusicOhosDevice(current)) {
            settings.setAudioDevice(AUTO_DEVICE, '');
            return;
        }
        if (listState !== 'loaded' || listed.length === 0) return;
        const matched = listed.find(candidate => candidate.name === current);
        if (matched) {
            const nextLabel = matched.description || matched.name;
            if (settings.audioDeviceLabel !== nextLabel) {
                settings.setAudioDevice(matched.name, nextLabel);
            }
            return;
        }
        if (/^ohaudio\/dev:\d+$/.test(current)) {
            const oldLabel = settings.audioDeviceLabel || '';
            const directTarget = listed.find(candidate => candidate.direct);
            const speakerTarget = listed.find(candidate => candidate.name.startsWith('ohaudio/type:2/') || (candidate.description || '').includes('扬声器'));
            const fallback = oldLabel.includes('扬声器')
                ? speakerTarget
                : (oldLabel.includes('USB') ? directTarget : undefined);
            if (fallback) {
                settings.setAudioDevice(fallback.name, fallback.description || fallback.name);
            } else {
                settings.setAudioDevice(AUTO_DEVICE, '');
            }
        }
    }, [devices, listState, settings.audioDevice, settings.audioDeviceLabel, settings.setAudioDevice]);

    // The marker goes first: a long card name is cut off at the end in the narrow menu, and the
    // marker is what the device hint tells the listener to look for.
    const deviceLabel = (device: HifiDevice) => {
        const name = device.description || device.name;
        if (IS_LINUX && device.direct) return `${t('hifi.settings.deviceDirect')} · ${name}`;
        if (IS_OHOS && device.direct && !name.startsWith('USB')) return `直连/USB · ${name}`;
        return name;
    };

    const options = [
        { value: AUTO_DEVICE, label: t('hifi.settings.deviceAuto') },
        ...listed.map(device => ({ value: device.name, label: deviceLabel(device) })),
    ];
    // Not read yet, or unplugged: the saved device still needs an entry so the list does not
    // look as if the default were in use.
    if (settings.audioDevice !== AUTO_DEVICE
        && (!IS_OHOS || !isNonMusicOhosDevice(settings.audioDevice))
        && !listed.some(device => device.name === settings.audioDevice)) {
        options.push({ value: settings.audioDevice, label: settings.audioDeviceLabel || settings.audioDevice });
    }

    const chooseDevice = (name: string) => {
        const device = listed.find(candidate => candidate.name === name);
        const label = name === AUTO_DEVICE ? '' : device?.description ?? (name === settings.audioDevice ? settings.audioDeviceLabel : '');
        settings.setAudioDevice(name, label);
    };

    const state = noMpv
        ? t('hifi.settings.devicesNeedMpv')
        : listState === 'loading'
            ? t('hifi.settings.devicesLoading')
            : listState === 'loaded' && listed.length === 0
                ? t('hifi.settings.devicesEmpty')
                : undefined;
    // On Linux, with nothing else to say, the hint points at the one choice that skips the sound server.
    const deviceHint = state ?? (IS_LINUX
        ? t('hifi.settings.deviceLinuxHint')
        : IS_OHOS
            ? '检测到外置 USB 声卡时会以稳定标识记住设备；系统层跨设备强切依赖机型支持（不支持时插上 USB 声卡由系统自动优先输出至该声卡）。'
            : undefined);

    // On HarmonyOS keep USB DAC / HID controls visible even when HiFi engine is toggled off.
    if (!settings.enabled && !IS_OHOS) return null;

    const renderOhosUsbDacRows = () => {
        if (!IS_OHOS) return null;
        const dev = usbDacState.devices[0];
        let liveHint = '未检测到可枚举的 USB Audio 设备（仍可通过系统默认音频播放）';
        if (dev) {
            const vidHex = String((dev.vendorId || 0).toString(16)).padStart(4, '0');
            const pidHex = String((dev.productId || 0).toString(16)).padStart(4, '0');
            const parts: string[] = [
                `${dev.productName || dev.deviceName} (${vidHex}:${pidHex})`,
                dev.hasPermission ? '已授权' : '未授权',
            ];
            if (dev.hasHid) {
                if (usbDacState.hidDisconnected) {
                    parts.push('已断开，等待重连');
                } else if (usbDacState.hidClaimed) {
                    parts.push(`HID 监听中(${usbDacState.hidMode || 'init'})`);
                } else if (usbDacState.hidKernelRebound) {
                    parts.push('HID 系统兜底中');
                } else {
                    parts.push('含 HID 按键');
                }
            }
            if (usbDacState.open) {
                parts.push(`轮询 ${usbDacState.hidReadCalls}`);
                parts.push(`收包 ${usbDacState.hidPacketCount}`);
                parts.push(`触发 ${usbDacState.hidEventCount} 键`);
                parts.push(usbDacState.acClaimed ? '硬件控音已接管' : '当前走系统音频');
                if (!usbDacState.acClaimed && usbDacState.acClaimErrno !== 0) {
                    parts.push(`acErr=${usbDacState.acClaimErrno}`);
                }
                if (usbDacState.lastSetVolRc !== -999 && (usbDacState.lastSetVolRc < 0 || usbDacState.lastSetVolErrno !== 0)) {
                    parts.push(`volRc=${usbDacState.lastSetVolRc}/e=${usbDacState.lastSetVolErrno}`);
                }
                if (usbDacState.volCurDb !== null) {
                    parts.push(`硬件 ${(usbDacState.volCurDb / 256).toFixed(1)}dB`);
                }
                if (usbDacState.lastHidEvent?.action) {
                    const hexSuffix = usbDacState.lastHidEvent.rawHex ? `(${usbDacState.lastHidEvent.rawHex})` : '';
                    parts.push(`最近 ${usbDacState.lastHidEvent.action}${hexSuffix}`);
                }
                if (usbDacState.hidLastErrno !== 0 && usbDacState.hidLastErrno !== 110 && usbDacState.hidLastErrno !== 11) {
                    parts.push(`errno=${usbDacState.hidLastErrno}`);
                }
            }
            liveHint = parts.join(' · ');
            if (dev.vendorId === 0x2fc6) {
                if (usbDacState.acClaimed) {
                    liveHint += '。已接管 W2 UAC2 硬件音量（确保 W2 机身菜单 HIDKEY=ON，Folia 音量条与 W2 按键/屏幕 0~100 实时双向同步，且保持比特完美）';
                } else {
                    liveHint += '。当前为鸿蒙共享音频，系统不向 USB 声卡下发硬件音量（W2 屏幕固定 100）；开启下方「USB 硬件直通」即可接管 W2 硬件音量并同步屏幕 0~100';
                }
            }
        }
        const usbHint = [usbDacState.msg, liveHint].filter(Boolean).join(' ｜ ');
        return (
            <>
                {dev && !dev.hasPermission && (
                    <Row
                        sub
                        notice={`检测到外置声卡（${dev.productName || dev.deviceName}），但尚未获得系统 USB 独占授权（重装或重新插拔后鸿蒙会重置权限）。请点击下方「申请 USB 独占授权」并在系统弹窗中点允许，即可接管小尾巴 HID 按键并启用 UAC2 硬件直通。`}
                    />
                )}
                <Row
                    label="外置 USB DAC 独占授权与 HID 联动"
                    hint={usbHint}
                >
                    <Button onClick={() => void requestUsbAuth(dev?.deviceName)} disabled={usbDacState.busy || usbDacState.devices.length === 0}>
                        申请 USB 独占授权
                    </Button>
                    {usbDacState.open && (
                        <Button variant="quiet" onClick={() => void testHardwareVolume()} disabled={usbDacState.busy}>
                            测试硬件音量
                        </Button>
                    )}
                    {usbDacState.open && (
                        <Button variant="quiet" onClick={() => void releaseUsb()} disabled={usbDacState.busy}>
                            释放 USB
                        </Button>
                    )}
                </Row>
                <Row
                    sub
                    label="USB 硬件直通（真·比特完美 UAC2 + HID 按键）"
                    hint={(() => {
                        const dParts: string[] = [
                            usbDacState.ffReady ? '解码器就绪' : `解码器未就绪${usbDacState.ffError ? `(${usbDacState.ffError})` : ''}`,
                            `状态: ${usbDacState.directState}`,
                        ];
                        if (usbDacState.directLockedRate > 0) dParts.push(`实锁 ${(usbDacState.directLockedRate / 1000).toFixed(1)}kHz`);
                        if (usbDacState.directFbRateHz > 0) dParts.push(`异步反馈 ${usbDacState.directFbRateHz.toFixed(1)}Hz`);
                        if (usbDacState.directIsoPackets > 0) dParts.push(`ISO ${usbDacState.directIsoPackets}包/欠载${usbDacState.directUnderruns}`);
                        if (usbDacState.directHwDb !== null) dParts.push(`硬件音量 ${usbDacState.directHwDb.toFixed(1)}dB`);
                        if (usbDacState.directLastError) dParts.push(`错误: ${usbDacState.directLastError}`);
                        return dParts.join(' · ') + '。开启后绕过系统混音器直驱 USB 声卡锁频输出，失败自动回退 ohaudio。';
                    })()}
                >
                    <Toggle checked={usbDacState.directModeEnabled} onChange={v => void toggleUsbDirect(v)} disabled={usbDacState.busy || usbDacState.devices.length === 0} />
                </Row>
            </>
        );
    };

    const usbDirectConfirmDialog = (
        <ConfirmDialog
            isOpen={askingUsbDirectVolume}
            isDaylight={isDaylight}
            title={t('hifi.settings.confirmTitle')}
            description={t('hifi.settings.confirmDesc')}
            confirmText={t('hifi.settings.confirmAction')}
            onConfirm={() => {
                settings.setVolumeConfirmed(true);
                setAskingUsbDirectVolume(false);
                void toggleUsbDirect(true, true);
            }}
            onClose={() => setAskingUsbDirectVolume(false)}
        />
    );

    if (!settings.enabled && IS_OHOS) {
        return (
            <>
                <Group def={{ id: 'ohosUsbDacStandalone', titleKey: 'hifi.settings.groupOutput' }}>
                    {renderOhosUsbDacRows()}
                </Group>
                {usbDirectConfirmDialog}
            </>
        );
    }

    return (
        <>
        <Group def={OUTPUT}>
            {eqFallbackActive && (
                <Row
                    sub
                    notice="当前已启用均衡器（EQ / AI EQ）且未开启“HiFi 下绕过均衡器”，播放正自动走 Web Audio 链路，HiFi 独占输出暂未生效。如需使用外置声卡独占输出，请开启下方“HiFi 下绕过均衡器”或关闭均衡器。"
                />
            )}
            <Row option={O.device} hint={deviceHint} note={IS_LINUX ? t('hifi.settings.deviceDirectNote') : undefined} disabled={!supported}>
                <Button icon={RefreshCw} tip={t('hifi.settings.devicesRefresh')} onClick={() => void refresh()} disabled={listState === 'loading' || noMpv} />
                <Select value={settings.audioDevice} options={options} onChange={chooseDevice} onOpen={ensureLoaded} />
            </Row>
            {!IS_LINUX && (
                <Row
                    option={O.exclusive}
                    hint={IS_OHOS
                        ? '激活鸿蒙原生 AudioSession 独占音频焦点；检测到外置 USB DAC 且未授权时自动弹出系统「允许访问此设备」授权窗。'
                        : t('hifi.settings.exclusiveDesc')}
                    disabled={!supported}
                >
                    <Toggle checked={settings.exclusive} onChange={handleToggleExclusive} />
                </Row>
            )}
            {renderOhosUsbDacRows()}
            <Row option={O.softwareVolume} hint={t('hifi.settings.softwareVolumeDesc')} disabled={!supported}>
                <Toggle checked={settings.softwareVolume} onChange={settings.setSoftwareVolume} />
            </Row>
            <Row
                option={O.bypassReplayGain}
                label="HiFi 下绕过回放增益（ReplayGain）"
                hint="开启后 HiFi 路线完全绕过 ReplayGain，不改动采样值以保持位精确；关闭后将在 HiFi 模式下实时应用单曲 / 专辑 / 智能平衡回放增益。"
                disabled={!supported}
            >
                <Toggle checked={settings.bypassReplayGain} onChange={settings.setBypassReplayGain} />
            </Row>
            <Row
                option={O.bypassEqualizer}
                label="HiFi 下绕过均衡器（EQ）"
                hint="开启后 HiFi 路线绕过均衡器与音效，经 mpv 直通输出；关闭并在音频效果中开启均衡器后，将自动无缝切换至 32-bit 浮点 Web Audio 链路以支持 10 段 EQ 与 AI 智能 EQ（内置 libmpv 未编入多段 EQ 滤镜）。"
                disabled={!supported}
            >
                <Toggle checked={settings.bypassEqualizer} onChange={settings.setBypassEqualizer} />
            </Row>
            <HifiDsdRows />
        </Group>
        {usbDirectConfirmDialog}
        </>
    );
};

export default HifiOutputGroup;
