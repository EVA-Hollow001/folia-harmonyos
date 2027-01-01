import React, { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { loadNativeSmtcStatus, useNativeSmtcStatusStore } from '../../../../systemMediaControls/useNativeSmtc';
import {
    NATIVE_SMTC_COVER_SIZES,
    nativeSmtcCoverSizeAvailable,
    readNativeSmtcCoverSize,
    useDesktopSettingsStore,
    type NativeSmtcCoverSize,
} from '../../../../../stores/useDesktopSettingsStore';
import { Button, Group, Reveal, Row, Segmented, Status, Toggle, option, type SettingsGroupDef } from '../../kit';
import { invokeOhosHarmony, isOpenHarmonyRuntime } from '../../../../ohos/OhosHarmonyCastButton';

// src/components/modal/settings/pages/desktop/SystemMediaControlsGroup.tsx
// 桌面页的「系统媒体控制」一组（Windows 桌面版才有，#1506）：由 Folia 自己登记 SMTC 的开关（替代 Chromium 的，
// 重启后生效），和交给 SMTC 的封面尺寸。这次运行实际用的是哪一份由主进程报来（useNativeSmtcStatusStore）。

const IS_WINDOWS_DESKTOP = typeof window !== 'undefined' && window.electron?.platform === 'win32';
const IS_OHOS_DESKTOP = typeof window !== 'undefined' && window.electron?.platform === 'openharmony';

export const SYSTEM_MEDIA_CONTROLS: SettingsGroupDef = {
    id: 'systemMediaControls',
    titleKey: 'options.systemMediaControls',
    electronOnly: true,
    available: () => IS_WINDOWS_DESKTOP || IS_OHOS_DESKTOP,
};

export const SYSTEM_MEDIA_CONTROLS_OPTIONS = {
    nativeSmtc: option(SYSTEM_MEDIA_CONTROLS, 'nativeSmtc', 'options.nativeSmtc'),
    nativeSmtcCoverSize: option(SYSTEM_MEDIA_CONTROLS, 'nativeSmtcCoverSize', 'options.nativeSmtcCoverSize'),
};

const O = SYSTEM_MEDIA_CONTROLS_OPTIONS;

const coverSizeLabel = (size: NativeSmtcCoverSize, originalLabel: string): string => (
    size === 'original' ? originalLabel : `${size}px`
);

export const SystemMediaControlsGroup: React.FC = () => {
    const { t } = useTranslation();
    const { nativeSmtc, coverSize, setNativeSmtc, setCoverSize } = useDesktopSettingsStore(useShallow(state => ({
        nativeSmtc: state.nativeSmtc,
        coverSize: state.nativeSmtcCoverSize,
        setNativeSmtc: state.handleToggleNativeSmtc,
        setCoverSize: state.handleSetNativeSmtcCoverSize,
    })));
    const status = useNativeSmtcStatusStore(state => state.status);

    useEffect(() => {
        void loadNativeSmtcStatus();
    }, []);

    if (IS_OHOS_DESKTOP || isOpenHarmonyRuntime()) {
        return (
            <Group def={SYSTEM_MEDIA_CONTROLS}>
                <Row label="AVSession 媒体播控卡片" hint="锁屏、控制中心与蓝牙耳机实时同步当前曲目、喜欢与循环状态">
                    <Status tone="ok">已同步</Status>
                </Row>
                <Row label="AVCastPicker 官方音频投放" hint="弹出鸿蒙原生「投播至」设备卡片，直切音箱 / 耳机 / 大屏">
                    <Button onClick={() => void invokeOhosHarmony('openCastPicker')}>打开投放卡片</Button>
                </Row>
                <Row label="Continuable 跨设备接续" hint="已启用应用接续，携带当前曲目与进度跨设备流转">
                    <Status tone="ok">已就绪</Status>
                </Row>
                {IS_OHOS_DESKTOP && (
                    <Row label="屏幕高刷与 LTPO 帧率" hint="打开系统刷新率设置页（支持最高 144Hz）">
                        <Button onClick={() => void invokeOhosHarmony('openRefreshRateSettings')}>高刷设置</Button>
                    </Row>
                )}
            </Group>
        );
    }

    if (!IS_WINDOWS_DESKTOP) return null;
    // 这次启动时存着的和现在的不一样：要重启。
    const waitsForRestart = status !== null && status.requested !== nativeSmtc;
    const runningNative = status?.active === true;
    // 启动时开着，但这台电脑上探不到 WinRT：这次运行照旧用 Chromium 的。
    const unavailable = status !== null && status.requested && !status.active && nativeSmtc;
    const failed = runningNative && status.registered === false && nativeSmtc;

    return (
        <Group def={SYSTEM_MEDIA_CONTROLS}>
            <Row option={O.nativeSmtc} hint={t('options.nativeSmtcDesc')} note={t('options.nativeSmtcNote')}>
                {runningNative && status.registered !== null && (
                    <Status tone={status.registered ? 'ok' : 'error'}>
                        {t(status.registered ? 'options.nativeSmtcRegistered' : 'options.nativeSmtcFailed')}
                    </Status>
                )}
                {unavailable && <Status tone="error">{t('options.nativeSmtcUnavailable')}</Status>}
                <Toggle checked={nativeSmtc} onChange={setNativeSmtc} />
            </Row>
            <Reveal when={waitsForRestart}>
                <Row sub notice={t('options.nativeSmtcRestartNotice')} />
            </Reveal>
            <Reveal when={unavailable}>
                <Row sub notice={t('options.nativeSmtcUnavailableNotice')} />
            </Reveal>
            <Reveal when={failed}>
                <Row sub notice={t('options.nativeSmtcFailedNotice')} />
            </Reveal>
            <Reveal when={nativeSmtcCoverSizeAvailable(nativeSmtc)}>
                <Row sub option={O.nativeSmtcCoverSize} hint={t('options.nativeSmtcCoverSizeDesc')}>
                    <Segmented
                        value={String(coverSize)}
                        options={NATIVE_SMTC_COVER_SIZES.map(size => ({
                            value: String(size),
                            label: coverSizeLabel(size, t('options.nativeSmtcCoverSizeOriginal')),
                        }))}
                        onChange={(value) => {
                            const size = readNativeSmtcCoverSize(value);
                            if (size) setCoverSize(size);
                        }}
                    />
                </Row>
            </Reveal>
        </Group>
    );
};

export default SystemMediaControlsGroup;
