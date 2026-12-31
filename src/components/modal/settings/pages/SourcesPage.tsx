import React from 'react';
import { useTranslation } from 'react-i18next';
import { Eraser, FileArchive } from 'lucide-react';
import { providerDisplayName } from '../../../../i18n/providerName';
import { omni } from '../../../../services/onlineMusic/omni';
import { openSettings } from '../../../../stores/useSettingsModalStore';
import { settingsAnchorSubview } from '../../../../utils/settingsAnchorModel';
import { formatByteSize } from '../../../../utils/formatByteSize';
import { PlatformMark } from '../../../login/PlatformMark';
import { openOutsideLink } from '../../../../utils/system/outsideLink';
import { Button, Group, Row, TextField, option, type SettingsGroupDef, type SettingsOptionDef } from '../kit';
import {
    MOBILE_KUGOU_API_BASE_KEY,
    MOBILE_QQ_API_BASE_KEY,
    isHarmonyMobile,
    readMobileSourceApiBase,
    writeMobileSourceApiBase,
} from '../../../../services/mobile/harmonyMobileHost';
import { registerWebSources } from '../../../../services/onlineMusic/web';
import { importMobileLocalAudio, importMobileLocalFolder } from '../../../../services/mobile/mobileLocalLibrary';
import { setMobileQqManualCookie } from '../../../../services/mobile/sources/mobileQqLocalApi';
import { loginFnMusic, logoutFnMusic, readFnMusicConfig } from '../../../../services/mobile/sources/mobileFnMusicSource';
import { biliGenerateQr, biliLogout, biliPollQr } from '../../../../services/mobile/sources/mobileBilibiliSource';
import {
    getLxScriptInfo,
    importLxScriptCode,
    importLxScriptsFromFiles,
    importLxScriptsFromUrls,
    listLxScripts,
    removeLxScript,
    setPrimaryLxScript,
    toggleLxScript,
} from '../../../../services/mobile/sources/mobileLxMusicSource';
import { setStatusMessage } from '../../../../stores/useStatusMessageStore';
import { manifestSourceName, shownSourceUsage, type SourceNotice, type SourceRowModel } from './sources/sourcesModel';
import { SourceStateDots } from './sources/SourceStateDots';
import { UnheldExternalSourceRow } from './sources/UnheldExternalSourceRow';
import { requestModsQuery, SOURCE_MODS_QUERY } from '../../../external-sources/externalSourceInstall';
import { LYRIC_FALLBACK_OPTIONS, LyricFallbackGroup } from './sources/LyricFallbackGroup';
import { useSourcesSettings } from './sources/useSourcesSettings';
import { useSettingsPage } from './settingsPageContext';
import type { ModSourceUsageResult } from '../../../../mods/types';

// src/components/modal/settings/pages/SourcesPage.tsx
// The 音源 page (desktop app only, Folium 2.0 plan §5.3): every online source with its state — enabled, used only
// for matching, or disabled — and, for a source mod, "clear data"; then what the loader says about takeovers and
// overrides (plan §5.1), the anonymous lyric fallback that stands in for a platform not there (LyricFallbackGroup), and
// the way to install a source mod. The platforms the host still registers itself (not
// moved to source mods yet) say what switching them cannot do. A source Folia no longer ships that nothing holds ends
// the list, with the install of its recommended mod. Nothing here needs the mod system's master switch.

const LIST: SettingsGroupDef = { id: 'sourceList', titleKey: 'sourcesSettings.groupList', electronOnly: true };
const NOTICES: SettingsGroupDef = { id: 'sourceNotices', titleKey: 'sourcesSettings.groupNotices', electronOnly: true };
const INSTALL: SettingsGroupDef = { id: 'sourceInstall', titleKey: 'sourcesSettings.groupInstall', electronOnly: true };
// Navidrome: the listener's own server, not a source mod (the maintainer, 2026-11-21: not moved to Folium yet). Said
// here so it is not looked for in the list; it is connected under Settings → Connections.
const OTHER: SettingsGroupDef = { id: 'sourceOther', titleKey: 'sourcesSettings.groupOther', electronOnly: true };

const O = {
    // The rows of the list are the sources themselves: a search hit lands on the group.
    states: option(LIST, 'sourceStates', 'sourcesSettings.searchStates'),
    clearData: option(LIST, 'sourceClearData', 'sourcesSettings.clearData'),
    installZip: option(INSTALL, 'sourceInstallZip', 'sourcesSettings.installZipLabel'),
    install: option(INSTALL, 'sourceInstallMod', 'sourcesSettings.installLabel'),
    navidrome: option(OTHER, 'sourceNavidrome', 'sourcesSettings.navidromeLabel'),
};

export const OPTIONS: SettingsOptionDef[] = [...Object.values(O), ...LYRIC_FALLBACK_OPTIONS];

const TIER_KEYS: Readonly<Record<SourceRowModel['tier'], string>> = {
    host: 'sourcesSettings.tierHost',
    builtin: 'sourcesSettings.tierBuiltin',
    override: 'sourcesSettings.tierOverride',
    user: 'sourcesSettings.tierUser',
    repo: 'sourcesSettings.tierUser',
    resources: 'sourcesSettings.tierUser',
};

/*
 * What the row says about how it runs, only where the switch beside it does not say it already: running as its state
 * says, or switched off and not loaded, says nothing. A platform the host registers says what its state changes.
 */
const runText = (t: (key: string, options?: Record<string, unknown>) => string, row: SourceRowModel): string | null => {
    if (row.run === 'host') {
        return t(row.state === 'enabled' ? 'sourcesSettings.runHost' : 'sourcesSettings.runHostHidden');
    }
    if (row.run === 'failed') return t('sourcesSettings.runFailed', { error: row.error ?? '' });
    if (row.run === 'running' || row.run === 'off') return null;
    return t(`sourcesSettings.run_${row.run}`);
};

// What it keeps on disk, once it was measured and keeps anything (shownSourceUsage).
const usageText = (t: (key: string, options?: Record<string, unknown>) => string, usage: ModSourceUsageResult | undefined): string | null => {
    const shown = shownSourceUsage(usage);
    return shown ? t('sourcesSettings.usage', { data: formatByteSize(shown.data), cache: formatByteSize(shown.cache) }) : null;
};

const MobileSourcesPage: React.FC = () => {
    const [qqApiBase, setQqApiBase] = React.useState(() => readMobileSourceApiBase(MOBILE_QQ_API_BASE_KEY));
    const [kugouApiBase, setKugouApiBase] = React.useState(() => readMobileSourceApiBase(MOBILE_KUGOU_API_BASE_KEY));
    const [qqCookie, setQqCookie] = React.useState('');
    const [fnServer, setFnServer] = React.useState(() => readFnMusicConfig().baseUrl);
    const [fnUser, setFnUser] = React.useState(() => readFnMusicConfig().username);
    const [fnPass, setFnPass] = React.useState('');
    const [fnLoggedIn, setFnLoggedIn] = React.useState(() => Boolean(readFnMusicConfig().token));
    const [fnConnectedBase, setFnConnectedBase] = React.useState(() => readFnMusicConfig().baseUrl);
    const [fnBusy, setFnBusy] = React.useState(false);
    const [biliQrUrl, setBiliQrUrl] = React.useState('');
    const [biliStatus, setBiliStatus] = React.useState('');
    const [lxText, setLxText] = React.useState('');
    const [lxUrlBatch, setLxUrlBatch] = React.useState('');
    const [lxList, setLxList] = React.useState(() => listLxScripts());
    const [lxInfo, setLxInfo] = React.useState(() => getLxScriptInfo());
    const [localBusy, setLocalBusy] = React.useState(false);
    const [savedTip, setSavedTip] = React.useState('');
    const biliTimerRef = React.useRef<number | null>(null);
    const savedTipTimerRef = React.useRef<number | null>(null);

    React.useEffect(() => () => {
        if (biliTimerRef.current !== null) {
            window.clearInterval(biliTimerRef.current);
            biliTimerRef.current = null;
        }
        if (savedTipTimerRef.current !== null) {
            window.clearTimeout(savedTipTimerRef.current);
            savedTipTimerRef.current = null;
        }
    }, []);

    const clearBiliTimer = () => {
        if (biliTimerRef.current !== null) {
            window.clearInterval(biliTimerRef.current);
            biliTimerRef.current = null;
        }
    };

    const refreshLx = () => {
        setLxList(listLxScripts());
        setLxInfo(getLxScriptInfo());
    };

    const handleSave = () => {
        const qq = writeMobileSourceApiBase(MOBILE_QQ_API_BASE_KEY, qqApiBase);
        const kg = writeMobileSourceApiBase(MOBILE_KUGOU_API_BASE_KEY, kugouApiBase);
        setQqApiBase(qq);
        setKugouApiBase(kg);
        registerWebSources();
        setSavedTip(qq ? '已切换至外部 QQ API 并重载音源' : '已启用手机内置免后端 QQ 音乐协议');
        setStatusMessage({ type: 'success', text: '音源设置已保存并生效' });
        if (savedTipTimerRef.current !== null) window.clearTimeout(savedTipTimerRef.current);
        savedTipTimerRef.current = window.setTimeout(() => {
            savedTipTimerRef.current = null;
            setSavedTip('');
        }, 3000);
    };

    const handleSaveQqCookie = () => {
        if (!qqCookie.trim()) return;
        setMobileQqManualCookie(qqCookie.trim());
        setQqCookie('');
        setStatusMessage({ type: 'success', text: 'QQ 音乐 Cookie 已保存至本地仓库' });
    };

    const handleFnLogin = async () => {
        setFnBusy(true);
        try {
            const res = await loginFnMusic(fnServer, fnUser, fnPass);
            if (res.ok) {
                setFnLoggedIn(true);
                setFnConnectedBase(res.baseUrl || readFnMusicConfig().baseUrl);
                setFnPass('');
                setStatusMessage({ type: 'success', text: `飞牛音乐已连接：${res.baseUrl || ''}` });
            } else {
                setStatusMessage({ type: 'error', text: res.error || '飞牛音乐登录失败' });
            }
        } finally {
            setFnBusy(false);
        }
    };

    const handleBiliQr = async () => {
        clearBiliTimer();
        try {
            const qr = await biliGenerateQr();
            if (!qr.qrcodeKey || !qr.url) {
                setBiliQrUrl('');
                setBiliStatus('未获取到有效二维码，请稍后重试');
                return;
            }
            setBiliQrUrl(qr.url);
            setBiliStatus('请使用 B 站 App 扫码确认');
            biliTimerRef.current = window.setInterval(async () => {
                try {
                    const p = await biliPollQr(qr.qrcodeKey);
                    if (p.code === 0) {
                        clearBiliTimer();
                        setBiliStatus('B 站扫码登录成功');
                        setBiliQrUrl('');
                        setStatusMessage({ type: 'success', text: 'B 站登录成功' });
                    } else if (p.code === 86038) {
                        clearBiliTimer();
                        setBiliStatus('二维码已过期，请重试');
                    } else if (p.code === 86090) {
                        setBiliStatus('已扫码，请在手机确认');
                    }
                } catch {
                    clearBiliTimer();
                }
            }, 2500);
        } catch (err) {
            setBiliStatus(err instanceof Error ? err.message : '生成二维码失败');
        }
    };

    const handleImportLxFiles = async () => {
        const res = await importLxScriptsFromFiles();
        refreshLx();
        if (res.imported > 0) {
            setStatusMessage({ type: 'success', text: `已批量导入 ${res.imported} 个洛雪音源脚本` });
        } else if (res.failed.length > 0) {
            setStatusMessage({ type: 'error', text: res.failed[0] });
        }
    };

    const handleImportLxUrls = async () => {
        if (!lxUrlBatch.trim()) return;
        const res = await importLxScriptsFromUrls(lxUrlBatch);
        refreshLx();
        if (res.imported > 0) {
            setLxUrlBatch('');
            setStatusMessage({ type: 'success', text: `已从链接批量导入 ${res.imported} 个洛雪脚本${res.failed.length ? `（${res.failed.length} 失败）` : ''}` });
        } else {
            setStatusMessage({ type: 'error', text: res.failed[0] || '未找到有效 http(s) 脚本链接' });
        }
    };

    const handleSaveLxPaste = () => {
        if (!lxText.trim()) return;
        const res = importLxScriptCode(lxText, '手机粘贴音源.js');
        refreshLx();
        if (res.ok) {
            setLxText('');
            setStatusMessage({ type: 'success', text: `已导入洛雪脚本：${res.record?.name || ''}` });
        } else {
            setStatusMessage({ type: 'error', text: res.error || '洛雪脚本解析失败' });
        }
    };

    const handlePickLocalFolder = async () => {
        setLocalBusy(true);
        try {
            const picked = await importMobileLocalFolder(1000);
            if (picked.length > 0) setStatusMessage({ type: 'success', text: `已从文件夹导入 ${picked.length} 首本地音乐` });
            else setStatusMessage({ type: 'info', text: '未新增音频文件（可能已导入或取消）' });
        } finally {
            setLocalBusy(false);
        }
    };

    const handlePickLocalFiles = async () => {
        setLocalBusy(true);
        try {
            const picked = await importMobileLocalAudio(200);
            if (picked.length > 0) setStatusMessage({ type: 'success', text: `已导入 ${picked.length} 首本地音乐至曲库` });
        } finally {
            setLocalBusy(false);
        }
    };

    return (
        <>
            <Group def={LIST} foot="已内置免后端直连引擎：QQ 音乐留空 API 地址即自动走手机内置直连协议（支持扫码或手动粘贴 Cookie）；也可填入自部署 qq-music-api / KuGouMusicApi 覆写。">
                <Row
                    label="QQ 音乐 API 地址"
                    hint={qqApiBase ? '当前：外部 API 模式' : '当前：手机内置免后端直连（推荐）'}
                    below={<TextField value={qqApiBase} onChange={setQqApiBase} placeholder="留空即用内置直连" />}
                />
                <Row
                    label="QQ 音乐 Cookie 快捷导入"
                    hint="直接粘贴 qqmusic_key=...; uin=... 即可免扫码登录"
                    below={(
                        <div className="flex flex-wrap items-center gap-2">
                            <div className="min-w-0 flex-1 basis-[180px]">
                                <TextField value={qqCookie} onChange={setQqCookie} placeholder="粘贴 Cookie" />
                            </div>
                            <Button onClick={handleSaveQqCookie}>保存 Cookie</Button>
                        </div>
                    )}
                />
                <Row
                    label="酷狗音乐 API 地址"
                    hint="例如 https://kugou-api.example.com 或局域网地址"
                    below={<TextField value={kugouApiBase} onChange={setKugouApiBase} placeholder="https://你的KuGouMusicApi地址" />}
                />
                <Row label={savedTip || '保存后立即重新注册在线音源'}>
                    <Button variant="primary" onClick={handleSave}>保存并重载</Button>
                </Row>
            </Group>

            <Group def={OTHER} foot="飞牛支持 FN ID、局域网 IP:5666、公网 DDNS 域名（自动探测 HTTPS/HTTP 并放行自签证书）以及反代路径。">
                <Row
                    label="飞牛音乐（fnOS / DDNS）"
                    hint={fnLoggedIn ? `已登录：${fnUser} · ${fnConnectedBase}` : '支持 FN ID、DDNS 域名、局域网 IP:端口'}
                    below={(
                        <div className="flex flex-col gap-2">
                            <TextField value={fnServer} onChange={setFnServer} placeholder="如 nas.example.com:5667 或 FN ID 或 192.168.1.10:5666" />
                            <div className="flex flex-wrap items-center gap-2">
                                <div className="min-w-0 flex-1 basis-[120px]">
                                    <TextField value={fnUser} onChange={setFnUser} placeholder="用户名" />
                                </div>
                                <div className="min-w-0 flex-1 basis-[120px]">
                                    <TextField value={fnPass} onChange={setFnPass} placeholder="密码" type="password" />
                                </div>
                                {fnLoggedIn ? (
                                    <Button onClick={() => { logoutFnMusic(); setFnLoggedIn(false); }}>退出</Button>
                                ) : (
                                    <Button variant="primary" disabled={fnBusy} onClick={() => void handleFnLogin()}>
                                        {fnBusy ? '连接中…' : '登录'}
                                    </Button>
                                )}
                            </div>
                        </div>
                    )}
                />
                <Row label="哔哩哔哩音源" hint={biliStatus || '支持 WBI 签名搜歌、收藏夹与 DASH 高码率音频'}>
                    <Button onClick={() => void handleBiliQr()}>生成登录二维码</Button>
                    <Button variant="quiet" onClick={() => { clearBiliTimer(); setBiliQrUrl(''); void biliLogout(); setBiliStatus('已退出 B 站登录'); }}>退出</Button>
                </Row>
                {biliQrUrl && (
                    <Row label="扫码链接" hint="点击在系统浏览器或 B 站 App 中打开确认授权">
                        <Button variant="primary" onClick={() => { void openOutsideLink(biliQrUrl); }}>打开 B 站授权</Button>
                    </Row>
                )}
                <Row
                    label="洛雪自定义源（多脚本 / 批量导入）"
                    hint={lxInfo.loaded ? `共 ${lxInfo.count} 个脚本 · 主源：${lxInfo.name}` : '支持多选 .js 文件、多行 URL 批量导入或直接粘贴脚本'}
                    below={(
                        <div className="flex flex-col gap-2.5">
                            <div className="flex flex-wrap items-center gap-2">
                                <Button variant="primary" onClick={() => void handleImportLxFiles()}>选择 .js 文件（可多选）</Button>
                            </div>
                            <textarea
                                value={lxUrlBatch}
                                onChange={e => setLxUrlBatch(e.target.value)}
                                placeholder="批量 URL 导入：每行贴一个 http(s)://...js 音源链接"
                                rows={2}
                                className="w-full rounded-lg bg-[var(--st-fill)] px-3 py-2 text-xs text-[color:var(--st-t1)] outline-none placeholder:text-[color:var(--st-t3)]"
                            />
                            <div className="flex justify-end">
                                <Button onClick={() => void handleImportLxUrls()} disabled={!lxUrlBatch.trim()}>从 URL 批量导入</Button>
                            </div>
                            <textarea
                                value={lxText}
                                onChange={e => setLxText(e.target.value)}
                                placeholder="或者直接粘贴洛雪 .js 源码 / { script } JSON"
                                rows={3}
                                className="w-full rounded-lg bg-[var(--st-fill)] px-3 py-2 font-mono text-xs text-[color:var(--st-t1)] outline-none placeholder:text-[color:var(--st-t3)]"
                            />
                            <div className="flex justify-end">
                                <Button onClick={handleSaveLxPaste} disabled={!lxText.trim()}>导入粘贴源码</Button>
                            </div>
                            {lxList.length > 0 && (
                                <div className="flex flex-col gap-1.5 rounded-lg bg-[var(--st-fill)] p-2">
                                    {lxList.map(item => (
                                        <div key={item.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-[var(--st-card)] px-2.5 py-2 text-xs">
                                            <div className="min-w-0 flex-1">
                                                <div className="truncate font-medium text-[color:var(--st-t1)]">
                                                    {item.name} {item.version ? `v${item.version}` : ''} {item.primary ? '· 主源' : ''}
                                                </div>
                                                <div className="truncate text-[11px] text-[color:var(--st-t3)]">
                                                    {item.platforms.join(' / ')} · {item.codeLength} 字符
                                                </div>
                                            </div>
                                            <div className="flex shrink-0 items-center gap-1.5">
                                                {!item.primary && (
                                                    <Button variant="quiet" onClick={() => { setPrimaryLxScript(item.id); refreshLx(); }}>设为主源</Button>
                                                )}
                                                <Button variant="quiet" onClick={() => { toggleLxScript(item.id, !item.enabled); refreshLx(); }}>
                                                    {item.enabled ? '停用' : '启用'}
                                                </Button>
                                                <Button variant="quiet" onClick={() => { removeLxScript(item.id); refreshLx(); }}>删除</Button>
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>
                    )}
                />
                <Row label="Navidrome 无损音乐库" hint="直连你的 NAS / Navidrome 服务播放无损 FLAC">
                    <Button onClick={() => openSettings('options', 'integration')}>前往连接设置</Button>
                </Row>
                <Row label="手机本地曲库" hint="支持递归导入整个音乐文件夹（含子目录）或批量挑歌">
                    <Button variant="primary" disabled={localBusy} onClick={() => void handlePickLocalFolder()}>
                        {localBusy ? '扫描中…' : '导入文件夹'}
                    </Button>
                    <Button disabled={localBusy} onClick={() => void handlePickLocalFiles()}>选择文件</Button>
                </Row>
            </Group>
        </>
    );
};

const DesktopSourcesPage: React.FC = () => {
    const { t, i18n } = useTranslation();
    const { ready, rows, unheld, notices, usage, pending, switchTo, clearData, runNoticeAction, installZip } = useSourcesSettings();
    // The 「打开模组」 button opens the mods window straight away, over this page (closing it comes back here).
    const { onOpenModsWindow } = useSettingsPage();

    // A source mod by its manifest's name whether it is switched on or off (one name in every state, as the start
    // prompt and the command palette give it); a source the host registers by the name the switcher uses.
    const nameOf = (row: SourceRowModel): string => {
        if (row.manifestName) return manifestSourceName(row.manifestName, i18n.language, row.sourceId);
        const naming = omni.getProviderNaming(row.sourceId);
        return naming ? providerDisplayName(t, naming, row.sourceId) : row.sourceId;
    };
    const sourceName = (sourceId: string | null): string => {
        if (!sourceId) return '';
        const row = rows.find(candidate => candidate.sourceId === sourceId);
        if (row) return nameOf(row);
        const naming = omni.getProviderNaming(sourceId);
        return naming ? providerDisplayName(t, naming, sourceId) : sourceId;
    };

    const noticeText = (notice: SourceNotice): string => t(`sourcesSettings.notice_${notice.kind}`, {
        mod: notice.modName,
        source: sourceName(notice.sourceId),
        other: notice.otherModName ?? '',
        version: notice.version ?? '',
    });

    return (
        <>
            <Group def={LIST} foot={t('sourcesSettings.listFoot')}>
                {ready && rows.length === 0 && unheld.length === 0 && <Row label={t('sourcesSettings.empty')} />}
                {rows.map((row) => {
                    const name = nameOf(row);
                    const busy = pending.has(row.sourceId);
                    // Only what sets this row apart: a tier other than the built-in one, a run state the switch does
                    // not show, data on disk. What the three states and clearing mean is said once, under the list.
                    const hint = [
                        row.takeover ? t('sourcesSettings.tierTakeover') : row.tier === 'builtin' ? null : t(TIER_KEYS[row.tier]),
                        runText(t, row),
                        row.modId ? usageText(t, usage[row.sourceId]) : null,
                    ].filter(Boolean).join(' · ');
                    const notes = [
                        row.tier === 'host' ? t('sourcesSettings.hostNote') : null,
                        // The manifest's own words on switching it on (a source that runs code the listener brings).
                        row.tier !== 'host' && row.enableNotice ? manifestSourceName(row.enableNotice, i18n.language, '') : null,
                        // A built-in copy never shows the enable confirmation that says this; the row says it instead.
                        row.selfSignedUserServers ? t('sourcesSettings.selfSignedNote') : null,
                    ].filter(Boolean).join(' ');
                    return (
                        <Row
                            key={row.sourceId}
                            label={(
                                <span className="inline-flex min-w-0 items-center gap-2" data-source-row={row.sourceId}>
                                    <PlatformMark providerId={row.sourceId} label={name} size={18} />
                                    <span className="truncate">{name}</span>
                                </span>
                            )}
                            hint={hint || undefined}
                            note={notes || undefined}
                        >
                            {row.clearable && (
                                <Button
                                    variant="quiet"
                                    icon={Eraser}
                                    tip={t('sourcesSettings.clearDataTip', { name })}
                                    disabled={busy}
                                    onClick={() => void clearData(row.sourceId, name, row.modId)}
                                />
                            )}
                            <SourceStateDots
                                value={row.state}
                                canMatchOnly={row.threeStates}
                                matchOnlyKnown={row.matchOnlyKnown}
                                disabled={busy}
                                onChange={state => void switchTo(row.sourceId, name, state)}
                            />
                        </Row>
                    );
                })}
                {unheld.map(target => <UnheldExternalSourceRow key={target.sourceId} target={target} onOpenModsWindow={onOpenModsWindow} />)}
            </Group>

            {notices.length > 0 && (
                <Group def={NOTICES}>
                    {notices.map((notice, index) => {
                        const action = notice.action;
                        return (
                            <Row key={`${notice.kind}:${notice.modId}:${notice.sourceId ?? index}`} notice={noticeText(notice)}>
                                {action && (
                                    <Button
                                        disabled={pending.has(`notice:${action.modId}`)}
                                        onClick={() => void runNoticeAction(action, notice.modName)}
                                    >
                                        {t(action.kind === 'assign-claim' ? 'sourcesSettings.actionAssignClaim' : 'sourcesSettings.actionConfirmOverride')}
                                    </Button>
                                )}
                            </Row>
                        );
                    })}
                </Group>
            )}

            {/* Drawn once the list is in: a landing on these groups (the login window's 「安装音源模组」) waits for them to
                register, so they must not register above a list that is still empty and about to push them down. */}
            {ready && (<>
                <LyricFallbackGroup />

                <Group def={INSTALL}>
                    <Row option={O.installZip} hint={t('sourcesSettings.installZipHint')}>
                        <Button icon={FileArchive} disabled={pending.has('install-zip')} onClick={() => void installZip()}>
                            {t('sourcesSettings.installZipButton')}
                        </Button>
                    </Row>
                    <Row option={O.install} hint={t('sourcesSettings.installHint')}>
                        {/* Opens on the source mods, as the 「找模组」 button of an unheld source does. */}
                        <Button onClick={() => {
                            requestModsQuery(SOURCE_MODS_QUERY);
                            onOpenModsWindow();
                        }}>
                            {t('sourcesSettings.installButton')}
                        </Button>
                    </Row>
                </Group>

                <Group def={OTHER}>
                    <Row option={O.navidrome} hint={t('sourcesSettings.navidromeHint')}>
                        <Button onClick={() => openSettings('options', settingsAnchorSubview('navidrome'), null, 'navidrome')}>
                            {t('sourcesSettings.navidromeButton')}
                        </Button>
                    </Row>
                </Group>
            </>)}
        </>
    );
};

const SourcesPage: React.FC = () => (
    isHarmonyMobile() && !window.electron ? <MobileSourcesPage /> : <DesktopSourcesPage />
);

export default SourcesPage;
