import React from 'react';
import { useTranslation } from 'react-i18next';
import { Cloud, FileArchive, Trash2 } from 'lucide-react';
import { useModMarketStore } from '../../../../mods/market/useModMarketStore';
import { useDesktopSettingsStore } from '../../../../stores/useDesktopSettingsStore';
import { openSettings } from '../../../../stores/useSettingsModalStore';
import { isHarmonyMobile } from '../../../../services/mobile/harmonyMobileHost';
import {
    mobileInstallModFromPickedZip,
    mobileListMods,
    mobileSetModEnabled,
    mobileUninstallMod,
} from '../../../../services/mobile/mobileModsBridge';
import type { ModRuntimeInfo } from '../../../../mods/types';
import { setStatusMessage } from '../../../../stores/useStatusMessageStore';
import { Button, Group, Row, Toggle, option, type SettingsGroupDef, type SettingsOptionDef } from '../kit';
import { useSettingsPage } from './settingsPageContext';

// src/components/modal/settings/pages/ModsPage.tsx
// The 模组 page: desktop app uses the full mod system; HarmonyOS Mobile shows a lightweight frontend-only mod manager.

const SYSTEM: SettingsGroupDef = { id: 'modSystem', titleKey: 'options.enableModSystem', electronOnly: true };
const MANAGER: SettingsGroupDef = { id: 'modList', titleKey: 'mods.title', electronOnly: true };

const O = {
    enabled: option(SYSTEM, 'enableModSystem', 'options.enableModSystem'),
    community: option(SYSTEM, 'enableCommunityMods', 'options.enableCommunityMods'),
    market: option(MANAGER, 'modMarket', 'mods.market'),
};

export const OPTIONS: SettingsOptionDef[] = Object.values(O);

const MobileModsPage: React.FC = () => {
    const [mods, setMods] = React.useState<ModRuntimeInfo[]>([]);
    const [busy, setBusy] = React.useState(false);

    const refresh = React.useCallback(async () => {
        const res = await mobileListMods();
        setMods(res.mods);
    }, []);

    React.useEffect(() => {
        void refresh();
    }, [refresh]);

    const handleImport = async () => {
        setBusy(true);
        try {
            const res = await mobileInstallModFromPickedZip();
            if (res.ok) {
                setStatusMessage({ type: 'success', text: `模组 ${res.id ?? ''} 导入成功` });
                await refresh();
            } else if (res.error && res.error !== 'cancelled') {
                setStatusMessage({ type: 'error', text: res.error });
            }
        } finally {
            setBusy(false);
        }
    };

    const handleToggle = async (id: string, next: boolean) => {
        const res = await mobileSetModEnabled(id, next);
        setMods(res.mods);
    };

    const handleUninstall = async (id: string) => {
        const res = await mobileUninstallMod(id);
        setMods(res.mods);
        setStatusMessage({ type: 'info', text: `已卸载模组 ${id}` });
    };

    return (
        <>
            <Group def={SYSTEM} foot="手机沙箱无 Node.js 运行时：仅支持纯前端 client.mjs 模组（如频谱扩展、AI EQ、主题视觉类）。依赖桌面 main.cjs 的模组将在导入时被自动拒绝。">
                <Row label="导入本地 .zip 模组" hint="通过鸿蒙系统文件选择器选择纯前端 Folium 模组压缩包">
                    <Button variant="primary" icon={FileArchive} disabled={busy} onClick={() => void handleImport()}>
                        选择模组包
                    </Button>
                </Row>
                <Row label="同步全部设置与模组（云同步 / 局域网快传）" hint="一键从平板局域网直传或 WebDAV / 华为云 OBS / 网盘同步">
                    <Button icon={Cloud} onClick={() => openSettings('options', 'storage')}>
                        前往同步中心
                    </Button>
                </Row>
            </Group>
            <Group def={MANAGER}>
                {mods.length === 0 ? (
                    <Row label="暂未安装手机端模组" hint="点击上方「选择模组包」导入纯前端 .zip 模组" />
                ) : mods.map(mod => (
                    <Row
                        key={mod.id}
                        label={`${mod.name} v${mod.version}`}
                        hint={mod.error || mod.description || mod.id}
                    >
                        <Toggle checked={mod.enabled} onChange={(next) => { void handleToggle(mod.id, next); }} />
                        <Button icon={Trash2} variant="quiet" onClick={() => void handleUninstall(mod.id)} />
                    </Row>
                ))}
            </Group>
        </>
    );
};

const DesktopModsPage: React.FC = () => {
    const { t } = useTranslation();
    const { onOpenModsWindow } = useSettingsPage();
    const enabled = useDesktopSettingsStore(state => state.modSystemEnabled);
    const setEnabled = useDesktopSettingsStore(state => state.handleToggleModSystem);
    const communityEnabled = useDesktopSettingsStore(state => state.modCommunityEnabled);
    const setCommunityEnabled = useDesktopSettingsStore(state => state.handleToggleCommunityMods);
    const updateCount = useModMarketStore(state => state.updateCount);

    return (
        <>
            <Group def={SYSTEM} bare>
                <Row option={O.enabled} hint={t('options.enableModSystemDesc')} note={t('options.enableModSystemDescSub')}>
                    <Toggle checked={enabled} onChange={setEnabled} />
                </Row>
                <Row option={O.community} hint={t('options.enableCommunityModsDesc')}>
                    <Toggle checked={communityEnabled} disabled={!enabled} onChange={(next) => { void setCommunityEnabled(next); }} />
                </Row>
            </Group>

            <Group def={MANAGER}>
                <Row
                    option={O.market}
                    hint={t('mods.marketRowDesc')}
                    note={t('mods.warning')}
                    tag={updateCount > 0 ? t('mods.updatesTag', { count: updateCount }) : undefined}
                    disabled={!enabled}
                    onClick={onOpenModsWindow}
                />
                <Row label="同步全部设置与模组（云同步 / 局域网快传）" hint="支持局域网直传至手机、WebDAV、华为云 OBS、百度/夸克/115 网盘">
                    <Button icon={Cloud} onClick={() => openSettings('options', 'storage')}>
                        前往同步中心
                    </Button>
                </Row>
            </Group>
        </>
    );
};

const ModsPage: React.FC = () => (
    isHarmonyMobile() && !(typeof window !== 'undefined' && window.electron)
        ? <MobileModsPage />
        : <DesktopModsPage />
);

export default ModsPage;
