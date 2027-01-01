import React from 'react';
import { RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import {
    HEX_CARD_MIN_OPACITY_BOUNDS,
    HEX_CARD_MIN_OPACITY_DEFAULT,
    HEX_CARD_MIN_SCALE_BOUNDS,
    HEX_CARD_MIN_SCALE_DEFAULT,
} from '../../../../utils/hexCardFalloff';
import { chooseLibrarySuite, listLibrarySuiteOptions, useActiveLibrarySuiteId } from '../../../../library/app/librarySuiteChoice';
import { isGridLibraryActive, useIsGridLibraryActive } from '../../../../library/app/gridLibraryActive';
import { hasLibrarySuiteChoice } from '../../../../library/registry';
import { omni } from '../../../../services/onlineMusic/omni';
import { useGridViewSettingsStore } from '../../../../stores/useGridViewSettingsStore';
import { useHomeLayoutSettingsStore, type StartupHomeTab } from '../../../../stores/useHomeLayoutSettingsStore';
import { useLibraryStore } from '../../../../stores/useLibraryStore';
import { usePlayerChromeSettingsStore } from '../../../../stores/usePlayerChromeSettingsStore';
import { useOnlineProviderAccountStore } from '../../../../stores/useOnlineProviderAccountStore';
import { setStatusMessage } from '../../../../stores/useStatusMessageStore';
import { SCRATCHPAD_HANDLE_STYLE_LABEL_KEYS, SCRATCHPAD_HANDLE_STYLES, useScratchpadSettingsStore } from '../../../../stores/useScratchpadSettingsStore';
import { useFoliumRegistryEntries } from '../../../../mods/runtime/registry';
import { homeTabsRegistry } from '../../../../mods/folium/registries/homeTabs';
import { resolveFoliumLabel } from '../../../../mods/params/params';
import {
    DEFAULT_SPLASH_CUSTOMIZATION,
    compressImageFileToDataUrl,
    previewSplashOverlay,
    readSplashCustomization,
    writeSplashCustomization,
    type SplashCustomization,
    type SplashMode,
} from '../../../../services/splashCustomization';
import { Button, Chips, Group, PictureChoice, Reveal, Row, Segmented, Slider, Toggle, option, type SettingsGroupDef, type SettingsOptionDef } from '../kit';
import { BRAVAIS_WALL_OPTIONS, BravaisWallGroup } from './BravaisWallGroup';
import { GridCardsPreview, HomeCardStylePicture, ScratchpadHandleStylePicture } from './pictures';

// src/components/modal/settings/pages/HomePage.tsx
// The 主页与歌单 page: which library UI the home screen, collections and artists are browsed in
// (only where the build has more than one), the bravais wall's own settings while it is the one in
// effect, which entries the home screen shows, and, while the grid is the one in effect, how its
// home cards are drawn and the look of the card grid a playlist or album opens into. Every library
// UI reads the entries; the card style, the remembered card and the card grid only the grid
// (isGridLibraryActive), so under another UI they are not drawn and the search leaves them out.
// Last, the scratchpad's group: whether its tab on the left edge shows, how high on the edge it sits, and
// what it looks like while the pointer is away (small and faint; it opens into the full tab on hover).

// The choice of suite is not part of the config export.
const SUITE: SettingsGroupDef = { id: 'librarySuite', titleKey: 'options.librarySuite', available: hasLibrarySuiteChoice };
const HOME: SettingsGroupDef = { id: 'homeScreen', titleKey: 'options.settingsHeadingHome' };
const GRID: SettingsGroupDef = { id: 'gridViewCardSettings', titleKey: 'options.gridViewCardSettings', available: isGridLibraryActive };
const GRID_ONLY = { available: isGridLibraryActive };
const SCRATCHPAD: SettingsGroupDef = { id: 'scratchpadSettings', titleKey: 'options.scratchpadSettings' };

const O = {
    suite: option(SUITE, 'librarySuiteChoice', 'options.librarySuite'),
    startupHomeTab: option(HOME, 'startupHomeTab', 'options.startupHomeTab'),
    splashMode: option(HOME, 'splashMode', 'options.splashMode'),
    tabs: option(HOME, 'homeTabsVisibility', 'options.homeTabsVisibility'),
    tabFolia: option(HOME, 'showHomeTabFolia', 'options.showHomeTabFolia'),
    onlineTabs: option(HOME, 'homeOnlineTabsVisibility', 'options.homeOnlineTabsVisibility'),
    tabPlaylist: option(HOME, 'showHomeTabPlaylist', 'options.showHomeTabPlaylist'),
    tabRadio: option(HOME, 'showHomeTabRadio', 'options.showHomeTabRadio'),
    tabExplore: option(HOME, 'showHomeTabExplore', 'options.showHomeTabExplore'),
    tabAlbums: option(HOME, 'showHomeTabAlbums', 'options.showHomeTabAlbums'),
    tabLocal: option(HOME, 'showHomeTabLocal', 'options.showHomeTabLocal'),
    cardStyle: option(HOME, 'grid3dCardStyle', 'options.grid3dCardStyle', GRID_ONLY),
    rememberPosition: option(HOME, 'rememberHomeCardPosition', 'options.rememberHomeCardPosition', GRID_ONLY),
    fullBleedCover: option(GRID, 'gridViewFullBleedCover', 'options.gridViewFullBleedCover'),
    squareCard: option(GRID, 'gridViewSquareCard', 'options.gridViewSquareCard'),
    minCardScale: option(GRID, 'gridViewMinCardScale', 'options.gridViewMinCardScale'),
    minCardOpacity: option(GRID, 'gridViewMinCardOpacity', 'options.gridViewMinCardOpacity'),
    scratchpadShowHandle: option(SCRATCHPAD, 'scratchpadShowHandle', 'options.scratchpadShowHandle'),
    scratchpadHandlePosition: option(SCRATCHPAD, 'scratchpadHandlePosition', 'options.scratchpadHandlePosition'),
    scratchpadHandleStyle: option(SCRATCHPAD, 'scratchpadHandleStyle', 'options.scratchpadHandleStyle'),
};

export const OPTIONS: SettingsOptionDef[] = [...Object.values(O), ...BRAVAIS_WALL_OPTIONS];

const percent = (value: number) => `${Math.round(value * 100)}%`;

const HomePage: React.FC = () => {
    const { t, i18n } = useTranslation();
    const activeSuiteId = useActiveLibrarySuiteId();
    const isGridActive = useIsGridLibraryActive();
    const navidromeEnabled = useLibraryStore(state => state.navidromeEnabled);
    const autoHideHomeBar = usePlayerChromeSettingsStore(state => state.autoHideHomeProgressBar);
    const setAutoHideHomeBar = usePlayerChromeSettingsStore(state => state.handleToggleAutoHideHomeProgressBar);
    const modHomeEntries = useFoliumRegistryEntries(homeTabsRegistry);
    const [splashCfg, setSplashCfg] = React.useState<SplashCustomization>(() => readSplashCustomization());
    const fileInputRef = React.useRef<HTMLInputElement | null>(null);
    const splashCfgRef = React.useRef<SplashCustomization>(splashCfg);
    const splashSaveTimerRef = React.useRef<number | undefined>(undefined);
    splashCfgRef.current = splashCfg;
    React.useEffect(() => () => {
        if (splashSaveTimerRef.current !== undefined) {
            window.clearTimeout(splashSaveTimerRef.current);
            splashSaveTimerRef.current = undefined;
            writeSplashCustomization(splashCfgRef.current);
        }
    }, []);
    const updateSplash = React.useCallback((patch: Partial<SplashCustomization>): boolean => {
        const next = { ...splashCfgRef.current, ...patch };
        if (splashSaveTimerRef.current !== undefined) {
            window.clearTimeout(splashSaveTimerRef.current);
            splashSaveTimerRef.current = undefined;
        }
        const saved = writeSplashCustomization(next);
        if (saved) {
            splashCfgRef.current = next;
            setSplashCfg(next);
        }
        return saved;
    }, []);
    const previewSplashOpacity = React.useCallback((bgOpacity: number) => {
        const next = { ...splashCfgRef.current, bgOpacity };
        splashCfgRef.current = next;
        setSplashCfg(next);
        if (splashSaveTimerRef.current !== undefined) {
            window.clearTimeout(splashSaveTimerRef.current);
        }
        splashSaveTimerRef.current = window.setTimeout(() => {
            splashSaveTimerRef.current = undefined;
            writeSplashCustomization(splashCfgRef.current);
        }, 150);
    }, []);
    const handlePickSplashBg = React.useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file) return;
        try {
            const compressed = await compressImageFileToDataUrl(file, 1280, 0.82);
            if (updateSplash({ bgImage: compressed, mode: 'custom' })) return;
            // 首次写入失败时自动降级二次压缩重试
            const smaller = await compressImageFileToDataUrl(file, 960, 0.65);
            if (!updateSplash({ bgImage: smaller, mode: 'custom' })) {
                setStatusMessage({ type: 'error', text: '图片体积过大或本地存储空间不足，请换一张较小的图片' });
            }
        } catch {
            setStatusMessage({ type: 'error', text: '读取或处理背景图片失败，请换一张图片重试' });
        }
    }, [updateSplash]);
    const home = useHomeLayoutSettingsStore(useShallow(state => ({
        startupHomeTab: state.startupHomeTab,
        setStartupHomeTab: state.handleSetStartupHomeTab,
        tabFolia: state.showHomeTabFolia,
        tabPlaylist: state.showHomeTabPlaylist,
        tabRadio: state.showHomeTabRadio,
        tabAlbums: state.showHomeTabAlbums,
        tabLocal: state.showHomeTabLocal,
        tabExplore: state.showHomeTabExplore,
        cardStyle: state.grid3dCardStyle,
        rememberPosition: state.rememberHomeCardPosition,
        setTabFolia: state.handleToggleHomeTabFolia,
        setTabPlaylist: state.handleToggleHomeTabPlaylist,
        setTabRadio: state.handleToggleHomeTabRadio,
        setTabAlbums: state.handleToggleHomeTabAlbums,
        setTabLocal: state.handleToggleHomeTabLocal,
        setTabExplore: state.handleToggleHomeTabExplore,
        setCardStyle: state.handleSetGrid3dCardStyle,
        setRememberPosition: state.handleToggleRememberHomeCardPosition,
    })));
    const grid = useGridViewSettingsStore(useShallow(state => ({
        fullBleedCover: state.gridViewFullBleedCover,
        squareCards: state.gridViewSquareCards,
        minCardScale: state.gridViewMinCardScale,
        minCardOpacity: state.gridViewMinCardOpacity,
        setFullBleedCover: state.handleToggleGridViewFullBleedCover,
        setSquareCards: state.handleToggleGridViewSquareCards,
        setMinCardScale: state.handleSetGridViewMinCardScale,
        setMinCardOpacity: state.handleSetGridViewMinCardOpacity,
        resetFalloff: state.resetGridViewCardFalloff,
    })));
    const scratchpad = useScratchpadSettingsStore(useShallow(state => ({
        showHandle: state.showHandle,
        handlePosition: state.handlePosition,
        handleStyle: state.handleStyle,
        setShowHandle: state.setShowHandle,
        setHandlePosition: state.setHandlePosition,
        setHandleStyle: state.setHandleStyle,
    })));
    // The capsule has an explore tab only where the platform in use has an explore page.
    const hasExplore = useOnlineProviderAccountStore(() => omni.getActiveCapabilities().explore === true);
    const isDefaultFalloff = grid.minCardScale === HEX_CARD_MIN_SCALE_DEFAULT && grid.minCardOpacity === HEX_CARD_MIN_OPACITY_DEFAULT;

    return (
        <>
            {hasLibrarySuiteChoice() && (
                <Group def={SUITE} bare>
                    <Row option={O.suite} note={t('options.librarySuiteDesc')}>
                        <Segmented
                            value={activeSuiteId}
                            options={listLibrarySuiteOptions().map(suite => ({ value: suite.id, label: t(suite.labelKey) }))}
                            onChange={chooseLibrarySuite}
                        />
                    </Row>
                </Group>
            )}
            <BravaisWallGroup />

            <Group def={HOME}>
                <Row
                    option={O.startupHomeTab}
                    label="启动默认首页"
                    hint="双端生效：选择每次打开 Folia 时默认进入的页面（内置页签、直达播放页或已注册模组主页），已阻止模组开机擅自覆盖默认首页。"
                >
                    <div className="flex flex-col gap-2 w-full">
                        <Segmented<StartupHomeTab>
                            value={home.startupHomeTab}
                            options={[
                                { value: 'last', label: '上次打开' },
                                { value: 'navidrome', label: 'Navidrome', disabled: !navidromeEnabled },
                                { value: 'folia', label: 'Folia' },
                                { value: 'playlist', label: '在线歌单' },
                                { value: 'local', label: '本地曲库' },
                                { value: 'player', label: '播放页' },
                            ]}
                            onChange={home.setStartupHomeTab}
                        />
                        {modHomeEntries.length > 0 && (
                            <div className="flex flex-wrap gap-1.5 pt-1">
                                {modHomeEntries.map(entry => {
                                    const key = `mod:${entry.id}`;
                                    const active = home.startupHomeTab === key;
                                    const label = resolveFoliumLabel(entry.def.label, i18n.language ?? '', entry.name);
                                    return (
                                        <button
                                            key={key}
                                            type="button"
                                            onClick={() => home.setStartupHomeTab(key)}
                                            className={`px-2.5 py-1 rounded-full text-xs border transition-colors ${active ? 'bg-[var(--st-accent)]/15 border-[var(--st-accent)] text-[color:var(--st-t1)] font-medium' : 'bg-[var(--st-fill)] border-[var(--st-line)] text-[color:var(--st-t2)] hover:bg-[var(--st-fill2)] hover:text-[color:var(--st-t1)]'}`}
                                        >
                                            {label}
                                        </button>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                </Row>
                <Row
                    option={O.splashMode}
                    label="开屏画面"
                    hint="默认保持官方四色 F 拼块动画（精准卡满一轮淡出）；也可自定义文字与背景图，或选择秒进。"
                >
                    <div className="flex flex-col gap-2.5 w-full">
                        <div className="flex flex-wrap items-center gap-2">
                            <Segmented<SplashMode>
                                value={splashCfg.mode}
                                options={[
                                    { value: 'default', label: '默认动画' },
                                    { value: 'custom', label: '自定义开屏' },
                                    { value: 'skip', label: '跳过秒进' },
                                ]}
                                onChange={(mode) => updateSplash({ mode })}
                            />
                            <Button variant="quiet" onClick={() => previewSplashOverlay(splashCfg)}>
                                预览开屏
                            </Button>
                            <Button
                                variant="quiet"
                                icon={RotateCcw}
                                onClick={() => {
                                    const def = { ...DEFAULT_SPLASH_CUSTOMIZATION };
                                    setSplashCfg(def);
                                    writeSplashCustomization(def);
                                }}
                            >
                                恢复默认
                            </Button>
                        </div>
                        <Reveal when={splashCfg.mode === 'custom'}>
                            <div className="flex flex-col gap-2 pt-1">
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                    <input
                                        type="text"
                                        value={splashCfg.title}
                                        onChange={(e) => updateSplash({ title: e.target.value })}
                                        placeholder="开屏主标题（如 Folia）"
                                        className="px-2.5 py-1.5 rounded-lg text-xs bg-[var(--st-fill)] border border-[var(--st-line)] text-[color:var(--st-t1)] placeholder:text-[color:var(--st-t3)] outline-none focus:border-[var(--st-accent)]"
                                    />
                                    <input
                                        type="text"
                                        value={splashCfg.subtitle}
                                        onChange={(e) => updateSplash({ subtitle: e.target.value })}
                                        placeholder="开屏副标题（如 HarmonyOS 定制版）"
                                        className="px-2.5 py-1.5 rounded-lg text-xs bg-[var(--st-fill)] border border-[var(--st-line)] text-[color:var(--st-t1)] placeholder:text-[color:var(--st-t3)] outline-none focus:border-[var(--st-accent)]"
                                    />
                                </div>
                                <div className="flex flex-wrap items-center gap-2">
                                    <input
                                        type="text"
                                        value={splashCfg.bgImage.startsWith('data:') ? '' : splashCfg.bgImage}
                                        onChange={(e) => updateSplash({ bgImage: e.target.value })}
                                        placeholder="背景图片 URL（或点击右侧上传本地图片）"
                                        className="flex-1 min-w-[180px] px-2.5 py-1.5 rounded-lg text-xs bg-[var(--st-fill)] border border-[var(--st-line)] text-[color:var(--st-t1)] placeholder:text-[color:var(--st-t3)] outline-none focus:border-[var(--st-accent)]"
                                    />
                                    <input
                                        ref={fileInputRef}
                                        type="file"
                                        accept="image/*"
                                        onChange={handlePickSplashBg}
                                        className="hidden"
                                    />
                                    <Button variant="quiet" onClick={() => fileInputRef.current?.click()}>
                                        上传图片
                                    </Button>
                                    {splashCfg.bgImage && (
                                        <Button variant="quiet" onClick={() => updateSplash({ bgImage: '' })}>
                                            清除背景
                                        </Button>
                                    )}
                                </div>
                                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                                    <span className="text-xs text-[color:var(--st-t2)] shrink-0">背景透明度</span>
                                    <div className="flex-1 min-w-[120px] max-w-[220px]">
                                        <Slider
                                            value={splashCfg.bgOpacity}
                                            min={0}
                                            max={1}
                                            step={0.05}
                                            onChange={previewSplashOpacity}
                                            format={percent}
                                        />
                                    </div>
                                    <div className="flex items-center gap-2 shrink-0 ml-auto">
                                        <span className="text-xs text-[color:var(--st-t2)]">显示 F 拼块</span>
                                        <Toggle
                                            checked={splashCfg.showLogoBlocks}
                                            onChange={(v) => updateSplash({ showLogoBlocks: v })}
                                        />
                                    </div>
                                </div>
                            </div>
                        </Reveal>
                    </div>
                </Row>
                <Row
                    label={t('options.autoHideHomeProgressBar')}
                    hint={t('options.autoHideHomeProgressBarDesc')}
                >
                    <Toggle checked={autoHideHomeBar} onChange={setAutoHideHomeBar} />
                </Row>
                {/* The home tabs come in two levels, and so do these: the first row is the groups that can be hidden (the
                    online group goes when all of its pages are off, Navidrome follows its own switch), the second the
                    pages of the online group. Each is a chip, named and ordered as the home screen has them. The stored
                    switches are the ones from before the two levels, so an old profile keeps what it had hidden. */}
                <Row option={O.tabs}>
                    <Chips
                        items={[
                            { id: O.tabFolia.id, label: t('home.foliaTab'), checked: home.tabFolia, onChange: home.setTabFolia },
                            { id: O.tabLocal.id, label: t('localMusic.folder'), checked: home.tabLocal, onChange: home.setTabLocal },
                        ]}
                    />
                </Row>
                <Row option={O.onlineTabs} note={t('options.homeOnlineTabsVisibilityDesc')}>
                    <Chips
                        items={[
                            { id: O.tabPlaylist.id, label: t('home.playlists'), checked: home.tabPlaylist, onChange: home.setTabPlaylist },
                            { id: O.tabRadio.id, label: t('home.radioTab'), checked: home.tabRadio, onChange: home.setTabRadio },
                            { id: O.tabExplore.id, label: t('home.explore'), checked: home.tabExplore, onChange: home.setTabExplore, disabled: !hasExplore },
                            { id: O.tabAlbums.id, label: t('home.albums'), checked: home.tabAlbums, onChange: home.setTabAlbums },
                        ]}
                    />
                </Row>
                {/* Only the grid draws the home screen as cards. */}
                {isGridActive && (
                    <>
                        <Row option={O.cardStyle} note={t('options.grid3dCardStyleDesc')}>
                            <PictureChoice
                                value={home.cardStyle}
                                options={[
                                    { value: 'image', label: t('options.grid3dCardStyleImage'), picture: <HomeCardStylePicture style="image" /> },
                                    { value: 'card', label: t('options.grid3dCardStyleCard'), picture: <HomeCardStylePicture style="card" /> },
                                ]}
                                onChange={home.setCardStyle}
                            />
                        </Row>
                        <Row option={O.rememberPosition} note={t('options.rememberHomeCardPositionDesc')}>
                            <Toggle checked={home.rememberPosition} onChange={home.setRememberPosition} />
                        </Row>
                    </>
                )}
            </Group>

            {isGridActive && (
                <Group
                    def={GRID}
                    action={(
                        <Button variant="quiet" icon={RotateCcw} onClick={grid.resetFalloff} disabled={isDefaultFalloff}>
                            {t('options.gridViewCardFalloffReset')}
                        </Button>
                    )}
                    preview={(
                        <GridCardsPreview
                            minScale={grid.minCardScale}
                            minOpacity={grid.minCardOpacity}
                            fullBleedCover={grid.fullBleedCover}
                            squareCards={grid.squareCards}
                        />
                    )}
                >
                    <Row option={O.fullBleedCover} hint={t('options.gridViewFullBleedCoverHint')} note={t('options.gridViewFullBleedCoverDesc')}>
                        <Toggle checked={grid.fullBleedCover} onChange={grid.setFullBleedCover} />
                    </Row>
                    {/* Squaring only means anything once the artwork owns the whole card. */}
                    <Reveal when={grid.fullBleedCover}>
                        <Row sub option={O.squareCard} hint={t('options.gridViewSquareCardHint')} note={t('options.gridViewSquareCardDesc')}>
                            <Toggle checked={grid.squareCards} onChange={grid.setSquareCards} />
                        </Row>
                    </Reveal>
                    <Row option={O.minCardScale} hint={t('options.gridViewMinCardScaleHint')} note={t('options.gridViewMinCardScaleDesc')}>
                        <Slider
                            value={grid.minCardScale}
                            min={HEX_CARD_MIN_SCALE_BOUNDS.min}
                            max={HEX_CARD_MIN_SCALE_BOUNDS.max}
                            step={0.01}
                            onChange={grid.setMinCardScale}
                            format={percent}
                        />
                    </Row>
                    <Row option={O.minCardOpacity} hint={t('options.gridViewMinCardOpacityHint')} note={t('options.gridViewMinCardOpacityDesc')}>
                        <Slider
                            value={grid.minCardOpacity}
                            min={HEX_CARD_MIN_OPACITY_BOUNDS.min}
                            max={HEX_CARD_MIN_OPACITY_BOUNDS.max}
                            step={0.01}
                            onChange={grid.setMinCardOpacity}
                            format={percent}
                        />
                    </Row>
                </Group>
            )}

            <Group def={SCRATCHPAD}>
                <Row option={O.scratchpadShowHandle} note={t('options.scratchpadShowHandleDesc')}>
                    <Toggle checked={scratchpad.showHandle} onChange={scratchpad.setShowHandle} />
                </Row>
                {/* The height and the look only mean anything while the tab is drawn. */}
                <Reveal when={scratchpad.showHandle}>
                    <Row sub option={O.scratchpadHandleStyle} note={t('options.scratchpadHandleStyleDesc')}>
                        <PictureChoice
                            value={scratchpad.handleStyle}
                            options={SCRATCHPAD_HANDLE_STYLES.map(style => ({
                                value: style,
                                label: t(SCRATCHPAD_HANDLE_STYLE_LABEL_KEYS[style]),
                                picture: <ScratchpadHandleStylePicture handleStyle={style} />,
                            }))}
                            onChange={scratchpad.setHandleStyle}
                        />
                    </Row>
                    <Row sub option={O.scratchpadHandlePosition} note={t('options.scratchpadHandlePositionDesc')}>
                        <Slider
                            value={scratchpad.handlePosition}
                            min={0}
                            max={1}
                            step={0.01}
                            onChange={scratchpad.setHandlePosition}
                            format={percent}
                        />
                    </Row>
                </Reveal>
            </Group>
        </>
    );
};

export default HomePage;
