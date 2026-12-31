import React from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { ChosenSceneName } from '../../../scenes/settings/SceneWindow';
import { getVisualizerModeLabel } from '../../../visualizer/registry';
import { usePlayerChromeSettingsStore } from '../../../../stores/usePlayerChromeSettingsStore';
import { openSettings } from '../../../../stores/useSettingsModalStore';
import { useThemeSettingsStore } from '../../../../stores/useThemeSettingsStore';
import { useVisualizerSettingsStore } from '../../../../stores/useVisualizerSettingsStore';
import { isHarmonyMobile } from '../../../../services/mobile/harmonyMobileHost';
import { Button, Group, Reveal, Row, Segmented, Toggle, Value, option, type SettingsGroupDef, type SettingsOptionDef } from '../kit';
import { settingsAnchorSubview } from '../../../../utils/settingsAnchorModel';
import { useSettingsPage } from './settingsPageContext';

// src/components/modal/settings/pages/AppearancePage.tsx
// The 外观 page: which lyric animation the player uses, which scene (its window holds each scene's
// settings and sound tracing), light or dark, the colour theme, and how a
// song's own theme is made and applied. The AI provider those themes are generated with is not
// here: it is one connection shared by every AI feature, on the AI service page (pages/AiServicePage).
// The lyric animation workbench and the theme colour editor are the existing overlays; their rows
// here only open them.

const LYRICS: SettingsGroupDef = { id: 'lyricsRenderer', titleKey: 'options.lyricsRenderer' };
const THEME: SettingsGroupDef = { id: 'themePresets', titleKey: 'options.settingsHeadingTheme' };
const SONG_THEME: SettingsGroupDef = { id: 'songTheme', titleKey: 'options.settingsHeadingSongTheme' };

const O = {
    lyricsAnimation: option(LYRICS, 'lyricsAnimationAdjust', 'options.lyricsAnimationAdjust'),
    scene: option(LYRICS, 'scene', 'ui.scene'),
    // Not a row of its own: it lives in the scene window, so a search for it lands on the group with the scene row.
    soundTracing: option(LYRICS, 'soundTracing', 'ui.soundTracing'),
    daylight: option(THEME, 'daylightMode', 'options.daylightMode'),
    preset: option(THEME, 'themePreset', 'options.themePresets'),
    themePark: option(THEME, 'openThemePark', 'options.openThemePark'),
    autoSwitch: option(SONG_THEME, 'autoSwitchSongTheme', 'options.autoSwitchSongTheme'),
    autoGenerate: option(SONG_THEME, 'autoGenerateSongTheme', 'options.autoGenerateSongTheme'),
    source: option(SONG_THEME, 'themeGenerationSource', 'options.themeGenerationSource'),
    preferCustom: option(SONG_THEME, 'preferCustomTheme', 'options.preferCustomTheme'),

};

export const OPTIONS: SettingsOptionDef[] = Object.values(O);

type DaylightChoice = 'light' | 'dark' | 'system';

const IS_OPENHARMONY = typeof window !== 'undefined' && window.electron?.platform === 'openharmony';
const GLASS_GROUP: SettingsGroupDef = { id: 'ohosMobileGlass', titleKey: 'options.settingsHeadingTheme' };

type MobileGlassMode = 'off' | 'ambient' | 'desktop';

const MobileGlassSection: React.FC = () => {
    const [mode, setMode] = React.useState<MobileGlassMode>(() => {
        try {
            const v = localStorage.getItem('folia_mobile_glass_mode');
            return v === 'off' || v === 'desktop' ? v : 'ambient';
        } catch {
            return 'ambient';
        }
    });
    const [immersiveLight, setImmersiveLight] = React.useState<boolean>(() => {
        try {
            return localStorage.getItem('folia_mobile_immersive_light') !== '0';
        } catch {
            return true;
        }
    });

    const apply = (nextMode: MobileGlassMode, nextLight: boolean) => {
        setMode(nextMode);
        setImmersiveLight(nextLight);
        const w = window as unknown as {
            __foliaApplyGlassConfig?: (cfg: { mode: MobileGlassMode; immersiveLight: boolean }) => Promise<unknown>;
        };
        if (typeof w.__foliaApplyGlassConfig === 'function') {
            void w.__foliaApplyGlassConfig({ mode: nextMode, immersiveLight: nextLight });
        } else {
            try {
                localStorage.setItem('folia_mobile_glass_mode', nextMode);
                localStorage.setItem('folia_mobile_immersive_light', nextLight ? '1' : '0');
                localStorage.setItem('enable_player_page_native_blur', nextMode === 'ambient' ? 'true' : 'false');
                document.documentElement.dataset.ohosGlass = nextMode;
                document.documentElement.dataset.ohosImmersiveLight = nextLight ? '1' : '0';
                window.dispatchEvent(new Event('ohos-blur-changed'));
            } catch {
                // ignore
            }
        }
    };

    return (
        <Group
            def={{ ...GLASS_GROUP, titleKey: '毛玻璃与沉浸光感' }}
            foot="悬浮窗 / 自由多窗模式下，ArkUI 原生模糊层可实时透出系统桌面；全屏模式下受鸿蒙窗口管理机制限制，系统不提供跨桌面背景穿透，将自动柔和混合当前封面/主题氛围光避免纯黑底。"
        >
            <Row
                label="毛玻璃模式"
                hint="选择关闭、封面柔焦毛玻璃，或 ArkUI 原生透出桌面毛玻璃"
            >
                <Segmented<MobileGlassMode>
                    value={mode}
                    options={[
                        { value: 'off', label: '关闭' },
                        { value: 'ambient', label: '封面柔焦' },
                        { value: 'desktop', label: '透出桌面' },
                    ]}
                    onChange={(next) => apply(next, immersiveLight)}
                />
            </Row>
            <Row
                label="沉浸光感材质"
                hint="启用 ArkUI API 26 ImmersiveMaterial 与顶部镜面高光条"
            >
                <Toggle
                    checked={immersiveLight}
                    onChange={(next) => apply(mode, next)}
                />
            </Row>
        </Group>
    );
};

const AppearancePage: React.FC = () => {
    const { t } = useTranslation();
    const { themeControls, onOpenVisPlayground, onOpenThemePark, onOpenSceneWindow } = useSettingsPage();
    const { isDaylight, followSystemTheme, setDaylightPreference, setFollowSystemTheme } = useThemeSettingsStore(useShallow(state => ({
        isDaylight: state.isDaylight,
        followSystemTheme: state.followSystemTheme,
        setDaylightPreference: state.setDaylightPreference,
        setFollowSystemTheme: state.setFollowSystemTheme,
    })));
    const visualizerMode = useVisualizerSettingsStore(state => state.visualizerMode);
    const randomEnabled = useVisualizerSettingsStore(state => state.randomVisualizerModePerSong);
    const nativeBlurEnabled = usePlayerChromeSettingsStore(state => state.enablePlayerPageNativeBlur);

    return (
        <>
            <Group def={LYRICS} bare>
                {nativeBlurEnabled && (
                    <Row
                        notice={IS_OPENHARMONY
                            ? '当前已开启鸿蒙「封面柔焦磨砂」背景（Electron 窗口暂不支持透出桌面轮廓），普通背景调整暂不生效'
                            : t('options.nativeBlurBackgroundNotice')}
                    />
                )}
                <Row option={O.lyricsAnimation} hint={t('options.lyricsRendererDesc')} onClick={onOpenVisPlayground}>
                    <Value>{randomEnabled ? t('ui.visualizerRandom') : getVisualizerModeLabel(visualizerMode, t)}</Value>
                </Row>
                <Row option={O.scene} tag={t('ui.sceneBeta')} onClick={onOpenSceneWindow}>
                    <Value><ChosenSceneName /></Value>
                </Row>
            </Group>

            <Group def={THEME}>
                <Row option={O.daylight} note={t('options.followSystemThemeDesc')}>
                    <Segmented<DaylightChoice>
                        value={followSystemTheme ? 'system' : isDaylight ? 'light' : 'dark'}
                        options={[
                            { value: 'light', label: t('options.daylightModeLight') },
                            { value: 'dark', label: t('options.daylightModeDark') },
                            { value: 'system', label: t('options.daylightModeSystem') },
                        ]}
                        onChange={(choice) => {
                            if (choice === 'system') {
                                setFollowSystemTheme(true);
                            } else {
                                // A light or dark picked by hand also stops following the system.
                                setDaylightPreference(choice === 'light');
                            }
                        }}
                    />
                </Row>
                <Row option={O.preset}>
                    <Segmented
                        value={themeControls.bgMode}
                        options={[
                            { value: 'default', label: t('options.themePresetsDefault') },
                            { value: 'custom', label: t('options.customTheme'), disabled: !themeControls.hasCustomTheme },
                        ]}
                        onChange={mode => (mode === 'custom' ? themeControls.onApplyCustomTheme() : themeControls.onApplyDefaultTheme())}
                    />
                </Row>
                <Row option={O.themePark} onClick={onOpenThemePark} />
            </Group>

            {isHarmonyMobile() && !window.electron && <MobileGlassSection />}

            <Group def={SONG_THEME}>
                <Row option={O.autoSwitch} note={t('options.autoSwitchSongThemeDesc')}>
                    <Toggle checked={themeControls.songThemeAutoSwitchEnabled} onChange={themeControls.onToggleSongThemeAutoSwitch} />
                </Row>
                <Reveal when={themeControls.songThemeAutoSwitchEnabled}>
                    <Row
                        sub
                        option={O.autoGenerate}
                        note={t(themeControls.themeGenerationSource === 'cover' ? 'options.autoGenerateSongThemeCoverDesc' : 'options.autoGenerateSongThemeDesc')}
                    >
                        <Toggle checked={themeControls.songThemeAutoGenerateEnabled} onChange={themeControls.onToggleSongThemeAutoGenerate} />
                    </Row>
                </Reveal>
                <Row
                    option={O.source}
                    note={t(themeControls.themeGenerationSource === 'cover' ? 'options.themeGenerationSourceCoverDesc' : 'options.themeGenerationSourceAiDesc')}
                >
                    <Segmented
                        value={themeControls.themeGenerationSource}
                        options={[
                            { value: 'ai', label: t('options.themeGenerationSourceAi'), disabled: themeControls.aiApiKeyStatus !== 'configured' },
                            { value: 'cover', label: t('options.themeGenerationSourceCover') },
                        ]}
                        onChange={themeControls.onChangeThemeGenerationSource}
                    />
                </Row>
                <Reveal when={themeControls.aiApiKeyStatus === 'missing'}>
                    <Row sub notice={t('options.themeGenerationSourceAiUnavailable')}>
                        <Button onClick={() => openSettings('options', settingsAnchorSubview('electronSettings'), null, 'electronSettings')}>
                            {t('options.configureAiApiKey')}
                        </Button>
                    </Row>
                </Reveal>
                <Row option={O.preferCustom} hint={t('options.preferCustomThemeDesc')}>
                    <Toggle
                        checked={themeControls.isCustomThemePreferred}
                        onChange={themeControls.onToggleCustomThemePreferred}
                        disabled={!themeControls.hasCustomTheme}
                    />
                </Row>
            </Group>
        </>
    );
};

export default AppearancePage;
