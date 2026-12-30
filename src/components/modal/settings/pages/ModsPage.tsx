import React from 'react';
import { useTranslation } from 'react-i18next';
import { Boxes, ChevronDown, ChevronUp, Cloud, FileArchive, SlidersHorizontal, Trash2 } from 'lucide-react';
import { useModMarketStore } from '../../../../mods/market/useModMarketStore';
import { useModsStore } from '../../../../mods/useModsStore';
import { ModSurfaceRenderer } from '../../../../mods/manager/ModSurfaceRenderer';
import { settingsSectionsRegistry } from '../../../../mods/folium/registries/settingsSections';
import { commandsRegistry } from '../../../../mods/folium/registries/commands';
import { useFoliumRegistryEntries } from '../../../../mods/runtime/registry';
import { useFoliumStatusStore } from '../../../../mods/runtime/status';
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
// The 模组 page: desktop app uses the full mod system; HarmonyOS Mobile shows a lightweight frontend-only mod manager
// with inline Folium settings/commands expansion plus access to the full ModsWindow workbench.

const SYSTEM: SettingsGroupDef = { id: 'modSystem', titleKey: 'options.enableModSystem', electronOnly: true };
const MANAGER: SettingsGroupDef = { id: 'modList', titleKey: 'mods.title', electronOnly: true };

const O = {
    enabled: option(SYSTEM, 'enableModSystem', 'options.enableModSystem'),
    community: option(SYSTEM, 'enableCommunityMods', 'options.enableCommunityMods'),
    market: option(MANAGER, 'modMarket', 'mods.market'),
};

export const OPTIONS: SettingsOptionDef[] = Object.values(O);

const MobileModsPage: React.FC = () => {
    const { onOpenModsWindow, theme, isDaylight } = useSettingsPage();
    const [mods, setMods] = React.useState<ModRuntimeInfo[]>([]);
    const [busy, setBusy] = React.useState(false);
    const [expandedId, setExpandedId] = React.useState<string | null>(null);
    const [confirmUninstallId, setConfirmUninstallId] = React.useState<string | null>(null);
    const confirmTimerRef = React.useRef<number | null>(null);

    React.useEffect(() => () => {
        if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current);
    }, []);

    const sections = useFoliumRegistryEntries(settingsSectionsRegistry);
    const commands = useFoliumRegistryEntries(commandsRegistry);
    const issuesByMod = useFoliumStatusStore((state) => state.issues);

    const syncStore = React.useCallback((nextMods: ModRuntimeInfo[]) => {
        setMods(nextMods);
        useModsStore.setState({ mods: nextMods });
    }, []);

    const refresh = React.useCallback(async () => {
        const res = await mobileListMods();
        syncStore(res.mods);
        void useModsStore.getState().refresh();
    }, [syncStore]);

    React.useEffect(() => {
        void refresh();
    }, [refresh]);

    const metaByMod = React.useMemo(() => {
        const map = new Map<string, { sections: number; commands: number; issues: number }>();
        for (const s of sections) {
            const cur = map.get(s.modId) ?? { sections: 0, commands: 0, issues: 0 };
            cur.sections += 1;
            map.set(s.modId, cur);
        }
        for (const c of commands) {
            const cur = map.get(c.modId) ?? { sections: 0, commands: 0, issues: 0 };
            cur.commands += 1;
            map.set(c.modId, cur);
        }
        for (const [id, list] of Object.entries(issuesByMod)) {
            if (Array.isArray(list) && list.length > 0) {
                const cur = map.get(id) ?? { sections: 0, commands: 0, issues: 0 };
                cur.issues += list.length;
                map.set(id, cur);
            }
        }
        return map;
    }, [sections, commands, issuesByMod]);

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
        syncStore(res.mods);
        if (!next && expandedId === id) setExpandedId(null);
    };

    const handleUninstall = async (id: string) => {
        if (confirmUninstallId !== id) {
            setConfirmUninstallId(id);
            if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current);
            confirmTimerRef.current = window.setTimeout(() => {
                confirmTimerRef.current = null;
                setConfirmUninstallId(prev => (prev === id ? null : prev));
            }, 3000);
            return;
        }
        if (confirmTimerRef.current !== null) {
            window.clearTimeout(confirmTimerRef.current);
            confirmTimerRef.current = null;
        }
        setConfirmUninstallId(null);
        const res = await mobileUninstallMod(id);
        syncStore(res.mods);
        if (expandedId === id) setExpandedId(null);
        setStatusMessage({ type: 'info', text: `已卸载模组 ${id}` });
    };

    const toggleExpand = (id: string) => {
        setExpandedId(prev => (prev === id ? null : id));
    };

    return (
        <>
            <Group def={SYSTEM} foot="手机沙箱无 Node.js 运行时：仅支持纯前端 client.mjs 模组（如频谱扩展、AI EQ、主题视觉类）。依赖桌面 main.cjs 的模组将在导入时被自动拒绝。">
                <Row label="打开模组管理与详情工作台" hint="查看全部模组详情、搜索筛选与运行日志">
                    <Button icon={Boxes} onClick={onOpenModsWindow}>
                        打开工作台
                    </Button>
                </Row>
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
                ) : mods.map(mod => {
                    const meta = metaByMod.get(mod.id);
                    const hasSurface = mod.enabled && mod.status === 'loaded' && Boolean(meta && (meta.sections > 0 || meta.commands > 0 || meta.issues > 0));
                    const isExpanded = hasSurface && expandedId === mod.id;
                    const tagText = hasSurface && meta
                        ? (meta.sections > 0 ? '含设置' : meta.commands > 0 ? '含命令' : '有提示')
                        : undefined;
                    return (
                        <React.Fragment key={mod.id}>
                            <Row
                                label={`${mod.name} v${mod.version}`}
                                hint={mod.error || mod.description || mod.id}
                                tag={tagText}
                            >
                                {hasSurface && (
                                    <Button
                                        icon={SlidersHorizontal}
                                        variant="quiet"
                                        onClick={() => toggleExpand(mod.id)}
                                    >
                                        <span className="inline-flex items-center gap-1">
                                            设置
                                            {isExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                                        </span>
                                    </Button>
                                )}
                                <Toggle checked={mod.enabled} onChange={(next) => { void handleToggle(mod.id, next); }} />
                                <Button
                                    icon={Trash2}
                                    variant={confirmUninstallId === mod.id ? 'primary' : 'quiet'}
                                    onClick={() => void handleUninstall(mod.id)}
                                >
                                    {confirmUninstallId === mod.id ? '确认卸载' : undefined}
                                </Button>
                            </Row>
                            {isExpanded && (
                                <div className="px-3.5 pb-3.5 pt-1">
                                    <div className="rounded-2xl border border-white/10 bg-black/15 p-3">
                                        <ModSurfaceRenderer
                                            modId={mod.id}
                                            theme={theme}
                                            isDaylight={isDaylight}
                                        />
                                    </div>
                                </div>
                            )}
                        </React.Fragment>
                    );
                })}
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
