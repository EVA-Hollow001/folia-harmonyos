import React, { useEffect, useMemo, useRef } from 'react';
import { FoldHorizontal, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { FoliumMountHost } from '../../../mods/runtime/FoliumMountHost';
import { toFoliumTheme } from '../../../mods/folium/dto';
import { useFoliumPanelContext } from '../../../mods/folium/registries/useFoliumPanelContext';
import type { BravaisLayer, BravaisSeamTab } from './bravaisLayer';
import type { BravaisHomeShortcut } from './bravaisHomeModels';
import type { BravaisSeamLevel } from './bravaisSeamLevel';
import BravaisSeamHomeTools from './BravaisSeamHomeTools';
import './bravaisHomeWide.css';

// src/library/suites/bravais/BravaisSeamHomeMod.tsx
// Bravais 宽信息条（缝）内直接承载的非场景带面板插件：
// 与用户所见的 `Navi` 音源宽信息条保持一致的 76px 竖排书背 + 右侧内容区布局，
// 左右两侧保留 Bravais 海报墙，切换音源 ↔ 插件 / 插件 ↔ 插件时走原生缝宽推开 + 3D 翻牌转场。

const SpineTabs: React.FC<{ title: string; tabs: readonly BravaisSeamTab[]; onSelect?: (key: string) => void }> = ({ title, tabs, onSelect }) => {
    const activeRef = useRef<HTMLButtonElement | null>(null);
    const activeKey = tabs.find(t => t.active)?.key;
    useEffect(() => {
        activeRef.current?.scrollIntoView({ block: 'nearest' });
    }, [activeKey]);
    return (
        <div className="bravais-seam-tabs" role="tablist" aria-label={title} aria-orientation="vertical">
            {tabs.map(tab => (
                <button
                    key={tab.key}
                    ref={tab.active ? activeRef : undefined}
                    type="button"
                    role="tab"
                    aria-selected={tab.active}
                    title={tab.title ?? tab.label}
                    disabled={tab.disabled}
                    data-bravais-tab={tab.key}
                    className={`bravais-seam-home-tab${tab.active ? ' is-active' : ''}`}
                    onClick={() => onSelect?.(tab.key)}
                >
                    {tab.label}
                </button>
            ))}
        </div>
    );
};

const BravaisSeamHomeMod: React.FC<{
    layer: BravaisLayer;
    setLevel: (level: BravaisSeamLevel) => void;
    openShortcut?: (shortcut: BravaisHomeShortcut) => void;
}> = ({ layer, setLevel, openShortcut }) => {
    const { t } = useTranslation();
    const { seam } = layer;
    const home = seam.home;
    const modPanel = home?.modPanel;
    const ctx = useFoliumPanelContext(
        modPanel?.theme ?? {
            name: 'default',
            primaryColor: '#f7f4ee',
            secondaryColor: '#a1a1aa',
            accentColor: '#38bdf8',
            backgroundColor: '#09090b',
            fontStyle: 'sans',
            animationIntensity: 'normal',
        },
        modPanel?.isDaylight ?? false,
        modPanel?.locale ?? 'zh-CN',
    );
    const foliumTheme = useMemo(
        () => (modPanel ? toFoliumTheme(modPanel.theme, modPanel.isDaylight) : null),
        [modPanel],
    );

    if (!home || !modPanel) return null;
    const tabs = seam.tabs ?? [];
    const foldLabel = t('libraryBravais.seamFold');

    return (
        <div
            className="bravais-seam-home bravais-seam-home-wide bravais-seam-home-mod"
            data-bravais-home-seam
            data-bravais-home-wide=""
            data-bravais-home-mod={modPanel.id}
        >
            <div className="bravais-wide-spine" aria-hidden>
                <span className="bravais-wide-spine-head" />
            </div>
            <div className="bravais-wide-rail">
                <div className="bravais-seam-home-title">{seam.title}</div>
                <button
                    type="button"
                    className="bravais-seam-icon"
                    data-bravais-seam-action="hide"
                    onClick={() => setLevel('hidden')}
                    aria-label={foldLabel}
                    title={foldLabel}
                >
                    <FoldHorizontal aria-hidden />
                </button>
                <SpineTabs title={seam.title} tabs={tabs} onSelect={seam.onSelectTab} />
            </div>
            <div className="bravais-wide-page bravais-mod-page">
                <div className="bravais-wide-heading bravais-mod-heading">
                    <span className="min-w-0 truncate">{modPanel.label}</span>
                    <button
                        type="button"
                        className="bravais-mod-close"
                        data-bravais-seam-action="close-mod"
                        aria-label={t('ui.close')}
                        title={t('ui.close')}
                        onClick={modPanel.onClose}
                    >
                        <X size={16} aria-hidden />
                    </button>
                </div>
                <div className="bravais-mod-mount-wrap">
                    <FoliumMountHost
                        key={modPanel.id}
                        modId={modPanel.modId}
                        where={`bravais home mod ${modPanel.id}`}
                        entryKind="home-tab"
                        entryId={modPanel.id}
                        mount={modPanel.mount}
                        ctx={ctx}
                        shadow
                        fill
                        theme={foliumTheme}
                        className="h-full w-full"
                    />
                </div>
            </div>
            <div className="bravais-wide-rail-foot">
                <BravaisSeamHomeTools
                    home={home}
                    compact={false}
                    onExpand={() => setLevel('full')}
                    onOpenShortcut={openShortcut}
                    pageLimit={0}
                    noticeDot
                />
            </div>
        </div>
    );
};

export default BravaisSeamHomeMod;
