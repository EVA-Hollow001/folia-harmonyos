import React, { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { hifiEngine, useHifiEngineStore } from '../../../../../services/hifi/hifiEngine';
import { useAudioSettingsStore } from '../../../../../stores/useAudioSettingsStore';
import { useHifiSettingsStore } from '../../../../../stores/useHifiSettingsStore';
import type { HifiDevice } from '../../../../../types/hifi';
import { Button, Group, Row, Select, Toggle } from '../../kit';
import HifiDsdRows from './HifiDsdRows';
import { HIFI_PLATFORM, O, OUTPUT } from './options';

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

const IS_LINUX = HIFI_PLATFORM === 'linux';
const IS_OHOS = HIFI_PLATFORM === 'openharmony';

/** mpv's own value for "follow the system default". */
const AUTO_DEVICE = 'auto';

type ListState = 'idle' | 'loading' | 'loaded';

export const HifiOutputGroup: React.FC = () => {
    const { t } = useTranslation();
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
        busy: boolean;
        msg: string;
    }>({ loaded: false, devices: [], directModeEnabled: false, hidClaimed: false, open: false, busy: false, msg: '' });
    const noMpv = runtime !== null && !runtime.available;

    const invokeHarmony = async <T,>(action: string, payload?: Record<string, unknown>): Promise<T | null> => {
        const fn = (window as unknown as { electron?: { ohosHarmony?: { invoke?: (a: string, p?: Record<string, unknown>) => Promise<T> } } }).electron?.ohosHarmony?.invoke;
        if (!fn) return null;
        try {
            return await fn(action, payload);
        } catch {
            return null;
        }
    };

    const refreshUsbDac = async () => {
        if (!IS_OHOS) return;
        const res = await invokeHarmony<{
            ok?: boolean;
            list?: { devices?: typeof usbDacState.devices };
            status?: { directModeEnabled?: boolean; hidClaimed?: boolean; open?: boolean; error?: string };
        }>('usbDacList');
        if (!res) return;
        setUsbDacState(prev => ({
            ...prev,
            loaded: true,
            devices: Array.isArray(res.list?.devices) ? res.list!.devices! : [],
            directModeEnabled: Boolean(res.status?.directModeEnabled),
            hidClaimed: Boolean(res.status?.hidClaimed),
            open: Boolean(res.status?.open),
        }));
    };

    const requestUsbAuth = async (deviceName?: string) => {
        setUsbDacState(prev => ({ ...prev, busy: true, msg: '正在拉起系统 USB 授权弹窗…' }));
        const res = await invokeHarmony<{ ok?: boolean; granted?: boolean; alreadyGranted?: boolean; error?: string; errorCode?: number }>('usbDacRequestPermission', deviceName ? { deviceName } : {});
        const msg = res?.granted
            ? (res.alreadyGranted ? '已获得 USB 声卡独占访问授权' : '授权成功！已启用 HID 按键联动监听')
            : (res?.error || `未授权（错误码 ${res?.errorCode ?? '未知'}）`);
        setUsbDacState(prev => ({ ...prev, busy: false, msg }));
        await refreshUsbDac();
    };

    const toggleUsbDirect = async (next: boolean) => {
        const firstDev = usbDacState.devices[0]?.deviceName;
        setUsbDacState(prev => ({ ...prev, busy: true, msg: next ? '正在申请 USB 硬件独占授权…' : '正在释放 USB 独占…' }));
        const res = await invokeHarmony<{ ok?: boolean; directModeEnabled?: boolean; error?: string }>('usbDacSetDirectMode', { enabled: next, deviceName: firstDev });
        setUsbDacState(prev => ({
            ...prev,
            busy: false,
            directModeEnabled: Boolean(res?.directModeEnabled),
            msg: res?.ok ? (next ? '已开启 USB 硬件直通与 HID 联动' : '已切回系统音频模式') : (res?.error || '切换失败'),
        }));
        await refreshUsbDac();
    };

    const releaseUsb = async () => {
        await invokeHarmony('usbDacRelease');
        setUsbDacState(prev => ({ ...prev, directModeEnabled: false, hidClaimed: false, open: false, msg: '已释放 USB 声卡并归还系统' }));
        await refreshUsbDac();
    };

    const handleToggleExclusive = (checked: boolean) => {
        settings.setExclusive(checked);
        if (IS_OHOS && checked && usbDacState.devices.length > 0 && !usbDacState.devices[0].hasPermission) {
            void requestUsbAuth(usbDacState.devices[0].deviceName);
        }
    };

    const refresh = async () => {
        setListState('loading');
        await hifiEngine.listDevices();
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
        if (IS_OHOS && settings.enabled && !usbDacState.loaded) {
            void refreshUsbDac();
        }
    }, [listState, noMpv, settings.enabled, usbDacState.loaded]);

    // mpv lists 'auto' itself; it is drawn once, first, under the app's own name.
    const listed = devices.filter(device => device.name !== AUTO_DEVICE);

    // 鸿蒙下自动刷新设备标签，并将旧版易变 ohaudio/dev:<id> 键无缝迁移到稳定键。
    useEffect(() => {
        if (!IS_OHOS || listState !== 'loaded' || listed.length === 0) return;
        const current = settings.audioDevice;
        if (current === AUTO_DEVICE) return;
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
                : (oldLabel.includes('USB') || directTarget ? directTarget : undefined);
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
    if (settings.audioDevice !== AUTO_DEVICE && !listed.some(device => device.name === settings.audioDevice)) {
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

    // The search asks the same (OUTPUT.available).
    if (!settings.enabled) return null;

    return (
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
            {IS_OHOS && (
                <>
                    <Row
                        label="外置 USB DAC 独占授权与 HID 联动"
                        hint={usbDacState.msg || (usbDacState.devices.length > 0
                            ? `${usbDacState.devices[0].productName || usbDacState.devices[0].deviceName} (${String((usbDacState.devices[0].vendorId || 0).toString(16)).padStart(4, '0')}:${String((usbDacState.devices[0].productId || 0).toString(16)).padStart(4, '0')}) · ${usbDacState.devices[0].hasPermission ? '已授权' : '未授权'}${usbDacState.devices[0].hasHid ? (usbDacState.hidClaimed ? ' · HID 按键已连接' : ' · 含 HID 按键') : ''}`
                            : '未检测到可枚举的 USB Audio 设备（仍可通过系统默认音频播放）')}
                    >
                        <Button onClick={() => void requestUsbAuth(usbDacState.devices[0]?.deviceName)} disabled={usbDacState.busy || usbDacState.devices.length === 0}>
                            申请 USB 独占授权
                        </Button>
                        {usbDacState.open && (
                            <Button variant="quiet" onClick={() => void releaseUsb()} disabled={usbDacState.busy}>
                                释放 USB
                            </Button>
                        )}
                    </Row>
                    <Row
                        sub
                        label="USB 硬件直通（UAC + HID 按键）"
                        hint="开启后尝试接管 USB DAC 的 UAC/HID 接口以实现物理按键联动与硬件直通；若机型或内核拒绝独占将自动回退系统音频。"
                    >
                        <Toggle checked={usbDacState.directModeEnabled} onChange={v => void toggleUsbDirect(v)} disabled={usbDacState.busy || usbDacState.devices.length === 0} />
                    </Row>
                </>
            )}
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
    );
};

export default HifiOutputGroup;
