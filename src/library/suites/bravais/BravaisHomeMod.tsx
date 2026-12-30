import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { Theme } from '../../../types';
import type { FoliumHomeTabDef } from '../../../mods/folium/contract';
import type { FoliumRegistryEntry } from '../../../mods/runtime/registry';
import { resolveFoliumLabel } from '../../../mods/params/params';
import type { BravaisLayer, BravaisSeamModel } from './bravaisLayer';
import type { BravaisHomeTool } from './bravaisHomeModels';
import type { BravaisHomeChrome } from './useBravaisHomeChrome';
import { useBravaisLayerRegistration } from './useBravaisLayerRegistration';

// src/library/suites/bravais/BravaisHomeMod.tsx
// 把非场景带面板插件注册为 Bravais 首页层：
// 沿用上一页 Bravais 墙的封面条目（preservedItems），确保切入插件时左右两侧专辑墙完整保留、
// 缝平滑推开并执行原生 3D 绕 Y 轴翻牌转场。

const NO_KEYS: ReadonlySet<string> = new Set();
const noop = () => undefined;

export const BravaisHomeMod: React.FC<{
    chrome: BravaisHomeChrome;
    isInteractive: boolean;
    entry: FoliumRegistryEntry<FoliumHomeTabDef>;
    theme: Theme;
    isDaylight: boolean;
    locale: string;
    preservedItems: BravaisLayer['items'];
    onClose: () => void;
}> = ({ chrome, isInteractive, entry, theme, isDaylight, locale, preservedItems, onClose }) => {
    const { t } = useTranslation();
    const label = resolveFoliumLabel(entry.def.label, locale, entry.name);
    const layerKey = `home:mod:${entry.id}`;
    const tools = useMemo<BravaisHomeTool[]>(
        () => [chrome.searchTool, ...chrome.appTools],
        [chrome.appTools, chrome.searchTool],
    );
    const seam = useMemo<BravaisSeamModel>(() => ({
        title: chrome.title,
        crumb: chrome.title,
        meta: label,
        tabs: chrome.tabs,
        onSelectTab: chrome.onSelectTab,
        home: {
            tools,
            menuLabel: t('libraryBravaisHome.more'),
            pageToolsLabel: t('libraryBravaisHome.pageTools'),
            scan: chrome.scan,
            search: chrome.search,
            modPanel: {
                id: entry.id,
                modId: entry.modId,
                label,
                mount: entry.def.mount,
                theme,
                isDaylight,
                locale,
                onClose,
            },
        },
    }), [
        chrome.onSelectTab,
        chrome.scan,
        chrome.search,
        chrome.tabs,
        chrome.title,
        entry.def.mount,
        entry.id,
        entry.modId,
        isDaylight,
        label,
        locale,
        onClose,
        t,
        theme,
        tools,
    ]);
    const wall = useMemo(() => ({ filterKey: layerKey }), [layerKey]);
    const home = useMemo(() => ({ cycleTab: chrome.cycleTab }), [chrome.cycleTab]);
    const layer = useMemo<BravaisLayer>(() => ({
        key: layerKey,
        sessionKey: 'home',
        surface: 'home',
        mode: 'infinite',
        items: preservedItems,
        seam,
        isInteractive,
        focusedEntryKey: null,
        nowPlayingKey: null,
        queuedKeys: NO_KEYS,
        onOpenItem: noop,
        onBack: onClose,
        onDone: onClose,
        wall,
        home,
    }), [home, isInteractive, layerKey, onClose, preservedItems, seam, wall]);
    useBravaisLayerRegistration('home', layer);
    return null;
};

export default BravaisHomeMod;
