import React, { useEffect, useRef, useState } from 'react';
import { ClipboardPaste, CloudDownload, CloudUpload, Copy, Download, RefreshCw, Upload } from 'lucide-react';
import { setStatusMessage } from '../../../../../stores/useStatusMessageStore';
import {
    decodeSyncSnapshotAuto,
    detectSyncPlatform,
    encodeSyncSnapshotGzip,
    exportCloudSyncSnapshot,
    importCloudSyncSnapshot,
    summarizeSyncSnapshot,
    type FoliaCloudSyncSnapshot,
} from '../../../../../services/cloudSync/cloudSyncBundle';
import {
    OBS_REGION_PRESETS,
    WEBDAV_PRESETS,
    downloadCloudSync,
    loadCloudSyncConfig,
    saveCloudSyncConfig,
    testCloudSyncConnection,
    uploadCloudSync,
    type CloudSyncConfig,
    type CloudSyncProviderId,
} from '../../../../../services/cloudSync/cloudSyncProviders';
import { Button, Group, Row, Segmented, TextField, Toggle, type SettingsGroupDef } from '../../kit';

const CLOUD_SYNC_GROUP: SettingsGroupDef = { id: 'universalSync', titleKey: 'options.universalSync' };

export const CloudSyncGroup: React.FC = () => {
    const [cfg, setCfg] = useState<CloudSyncConfig>(() => loadCloudSyncConfig());
    const [busy, setBusy] = useState(false);
    const [msg, setMsg] = useState('');
    const [lanInfo, setLanInfo] = useState<{ running: boolean; port: number; ips: string[]; pin: string } | null>(null);
    const [showPaste, setShowPaste] = useState(false);
    const [pasteText, setPasteText] = useState('');
    const fileInputRef = useRef<HTMLInputElement>(null);
    const isMobile = detectSyncPlatform() === 'openharmony-mobile';
    const harmonyInvoke = (window as unknown as {
        electron?: { ohosHarmony?: { invoke?: (a: string, p?: Record<string, unknown>) => Promise<{ ok?: boolean; running?: boolean; port?: number; ips?: string[]; pin?: string; error?: string }> } };
    }).electron?.ohosHarmony?.invoke;

    const refreshLanInfo = async () => {
        if (!harmonyInvoke) return;
        try {
            const res = await harmonyInvoke('lanSyncInfo');
            if (res && res.ok) {
                setLanInfo({
                    running: Boolean(res.running),
                    port: res.port || 18923,
                    ips: Array.isArray(res.ips) ? res.ips : [],
                    pin: typeof res.pin === 'string' ? res.pin : '',
                });
            }
        } catch {
            // ignore
        }
    };

    useEffect(() => {
        void refreshLanInfo();
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const handleToggleLanServer = async () => {
        if (!harmonyInvoke) return;
        setBusy(true);
        try {
            const action = lanInfo?.running ? 'lanSyncStop' : 'lanSyncStart';
            const res = await harmonyInvoke(action);
            if (res && res.ok) {
                setLanInfo({
                    running: Boolean(res.running),
                    port: res.port || 18923,
                    ips: Array.isArray(res.ips) ? res.ips : [],
                    pin: typeof res.pin === 'string' ? res.pin : '',
                });
                setMsg(res.running ? '已开启局域网快传服务' : '已关闭局域网快传服务');
            }
        } finally {
            setBusy(false);
        }
    };

    const handleRegenerateLanPin = async () => {
        if (!harmonyInvoke) return;
        setBusy(true);
        try {
            const res = await harmonyInvoke('lanSyncSetPin', { regenerate: true });
            if (res && res.ok) {
                setLanInfo({
                    running: Boolean(res.running),
                    port: res.port || 18923,
                    ips: Array.isArray(res.ips) ? res.ips : [],
                    pin: typeof res.pin === 'string' ? res.pin : '',
                });
                setMsg('已重新生成 6 位配对口令');
            }
        } finally {
            setBusy(false);
        }
    };

    const patch = (next: Partial<CloudSyncConfig>) => {
        setCfg(prev => {
            const merged = { ...prev, ...next };
            saveCloudSyncConfig(merged);
            return merged;
        });
    };

    const recordSync = (summary: string) => {
        patch({ lastSyncAt: new Date().toLocaleString(), lastSyncSummary: summary });
    };

    const handleTest = async () => {
        setBusy(true);
        setMsg('正在检测连接…');
        try {
            const res = await testCloudSyncConnection(cfg);
            if (!res.ok) console.error('[FoliaCloudSync] test failed:', res.message);
            setMsg(res.message);
            setStatusMessage({ type: res.ok ? 'success' : 'error', text: res.message });
        } catch (err) {
            const text = err instanceof Error ? err.message : String(err);
            console.error('[FoliaCloudSync] test threw:', text);
            setMsg(`检测失败：${text}`);
            setStatusMessage({ type: 'error', text: `检测失败：${text}` });
        } finally {
            setBusy(false);
        }
    };

    const handleUpload = async () => {
        setBusy(true);
        setMsg('正在打包全部设置、模组、模组数据与 AI 主题…');
        try {
            const snap = await exportCloudSyncSnapshot({
                includeSecrets: cfg.includeSecrets,
                includeMods: cfg.includeMods,
                includeDesktopMods: cfg.includeDesktopMods,
                includeModsData: cfg.includeModsData,
                includeThemes: cfg.includeThemes,
            });
            const summary = summarizeSyncSnapshot(snap);
            const res = await uploadCloudSync(cfg, snap, (p) => setMsg(p));
            const text = res.ok ? `${res.message} · ${summary}` : res.message;
            if (!res.ok) console.error('[FoliaCloudSync] upload failed:', text);
            setMsg(text);
            if (res.ok) recordSync(summary);
            setStatusMessage({ type: res.ok ? 'success' : 'error', text });
        } catch (err) {
            const text = err instanceof Error ? err.message : String(err);
            console.error('[FoliaCloudSync] upload threw:', text);
            setMsg(`上传失败：${text}`);
            setStatusMessage({ type: 'error', text: `上传失败：${text}` });
        } finally {
            setBusy(false);
        }
    };

    const applySnapshot = async (snap: FoliaCloudSyncSnapshot) => {
        const res = await importCloudSyncSnapshot(snap, cfg.restoreMode, (p) => setMsg(p));
        if (!res.ok) {
            setMsg(res.error || '还原失败');
            setStatusMessage({ type: 'error', text: res.error || '还原失败' });
            return;
        }
        const parts: string[] = [
            `${res.appliedKeys} 项配置`,
            `${res.importedMods} 个内嵌模组`,
        ];
        if (res.restoredDataFiles > 0) parts.push(`${res.restoredDataFiles} 个模组数据文件`);
        if (res.marketInstalledMods > 0) parts.push(`市场自动补装 ${res.marketInstalledMods} 个`);
        if (res.restoredThemes > 0) parts.push(`${res.restoredThemes} 个 AI 主题`);
        if (res.skippedDesktopMods > 0) parts.push(`跳过 ${res.skippedDesktopMods} 个桌面专用模组`);
        const summary = `已还原：${parts.join(' · ')}${res.marketFailedMods.length > 0 ? `（${res.marketFailedMods.length} 个市场模组补装失败）` : ''}，即将刷新生效`;
        setMsg(summary);
        recordSync(parts.join(' · '));
        setStatusMessage({ type: 'success', text: summary });
        window.setTimeout(() => window.location.reload(), 1400);
    };

    const handleDownload = async () => {
        setBusy(true);
        setMsg('正在拉取云端快照…');
        try {
            const dl = await downloadCloudSync(cfg, (p) => setMsg(p));
            if (!dl.ok || !dl.snapshot) {
                console.error('[FoliaCloudSync] download failed:', dl.message);
                setMsg(dl.message);
                setStatusMessage({ type: 'error', text: dl.message });
                return;
            }
            await applySnapshot(dl.snapshot);
        } catch (err) {
            const text = err instanceof Error ? err.message : String(err);
            console.error('[FoliaCloudSync] download threw:', text);
            setMsg(`拉取失败：${text}`);
            setStatusMessage({ type: 'error', text: `拉取失败：${text}` });
        } finally {
            setBusy(false);
        }
    };

    const handleExportGz = async () => {
        setBusy(true);
        try {
            const snap = await exportCloudSyncSnapshot({
                includeSecrets: cfg.includeSecrets,
                includeMods: cfg.includeMods,
                includeDesktopMods: cfg.includeDesktopMods,
                includeModsData: cfg.includeModsData,
                includeThemes: cfg.includeThemes,
            });
            const gz = encodeSyncSnapshotGzip(snap);
            const blob = new Blob([gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength) as ArrayBuffer], { type: 'application/gzip' });
            const blobUrl = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = blobUrl;
            a.download = `folia-sync-${new Date().toISOString().slice(0, 10)}.folia-sync.gz`;
            a.click();
            window.setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);
            const summary = summarizeSyncSnapshot(snap);
            setMsg(`已导出 ${Math.round(gz.length / 1024)} KB · ${summary}`);
            setStatusMessage({ type: 'success', text: `已导出全量快照（${Math.round(gz.length / 1024)} KB）` });
        } catch (err) {
            const text = err instanceof Error ? err.message : String(err);
            console.error('[FoliaCloudSync] export failed:', text);
            setMsg(`导出失败：${text}`);
            setStatusMessage({ type: 'error', text: `导出失败：${text}` });
        } finally {
            setBusy(false);
        }
    };

    const handleCopyJson = async () => {
        setBusy(true);
        try {
            const snap = await exportCloudSyncSnapshot({
                includeSecrets: cfg.includeSecrets,
                includeMods: cfg.includeMods,
                includeDesktopMods: false,
                includeModsData: cfg.includeModsData,
                includeThemes: false,
            });
            const text = JSON.stringify(snap);
            try {
                await navigator.clipboard.writeText(text);
                setMsg(`已复制轻量快照 JSON（${Math.round(text.length / 1024)} KB）`);
                setStatusMessage({ type: 'success', text: '已复制快照 JSON' });
            } catch {
                setShowPaste(true);
                setPasteText(text);
                setMsg('无法自动写入剪贴板，已填入下方文本框供手动复制');
            }
        } catch (err) {
            const text = err instanceof Error ? err.message : String(err);
            setMsg(`复制失败：${text}`);
            setStatusMessage({ type: 'error', text: `复制失败：${text}` });
        } finally {
            setBusy(false);
        }
    };

    const handleRestoreFromPaste = async () => {
        if (!pasteText.trim() || busy) return;
        setBusy(true);
        try {
            const snap = JSON.parse(pasteText.trim()) as FoliaCloudSyncSnapshot;
            await applySnapshot(snap);
        } catch (err) {
            const text = err instanceof Error ? err.message : String(err);
            setMsg(`粘贴还原失败：${text}`);
            setStatusMessage({ type: 'error', text: '粘贴的快照 JSON 格式无效' });
        } finally {
            setBusy(false);
        }
    };

    const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const f = e.target.files?.[0];
        if (!f) return;
        setBusy(true);
        try {
            const buf = new Uint8Array(await f.arrayBuffer());
            const snap = decodeSyncSnapshotAuto(buf);
            await applySnapshot(snap);
        } catch (err) {
            setStatusMessage({ type: 'error', text: `同步文件解析失败：${err instanceof Error ? err.message : String(err)}` });
        } finally {
            setBusy(false);
            e.target.value = '';
        }
    };

    const switchToAlistFor = (label: string) => {
        patch({
            provider: 'webdav',
            webdavUrl: 'http://192.168.1.10:5244/dav',
            remotePath: '/FoliaSync/folia-sync.folia-sync.gz',
        });
        setMsg(`已切到 Alist/OpenList WebDAV 预设（可挂载 ${label} 后同步）`);
    };

    const statusHint = msg
        || (cfg.lastSyncAt ? `上次同步：${cfg.lastSyncAt}${cfg.lastSyncSummary ? `（${cfg.lastSyncSummary}）` : ''}` : '一键同步全部设置、模组、模组数据与 AI 主题，告别逐个导入。');

    return (
        <Group
            def={CLOUD_SYNC_GROUP}
            foot="已升级替换原 Sync 服务：自动 gzip 压缩上传，官方市场大模组仅存清单并在新设备一键自动补装。支持 WebDAV、华为云 OBS、通用 S3、百度网盘、夸克网盘、115 网盘与局域网直传。"
        >
            <Row
                label="同步通道"
                hint={statusHint}
                below={(
                    <Segmented<CloudSyncProviderId>
                        value={cfg.provider}
                        options={[
                            { value: 'webdav', label: 'WebDAV' },
                            { value: 'huaweicloud-obs', label: '华为云OBS' },
                            { value: 'baidu', label: '百度网盘' },
                            { value: 'quark', label: '夸克网盘' },
                            { value: 'pan115', label: '115' },
                            { value: 's3', label: 'S3兼容' },
                            { value: 'lan', label: '局域网快传' },
                        ]}
                        onChange={v => patch({ provider: v })}
                    />
                )}
            />

            {cfg.provider === 'webdav' && (
                <>
                    <Row
                        label="快捷预设"
                        below={(
                            <div className="flex flex-wrap gap-1.5">
                                {WEBDAV_PRESETS.map(p => (
                                    <Button key={p.label} variant="quiet" onClick={() => patch({ webdavUrl: p.url, remotePath: p.path })}>
                                        {p.label}
                                    </Button>
                                ))}
                            </div>
                        )}
                    />
                    <Row label="WebDAV 地址" below={<TextField value={cfg.webdavUrl} onChange={v => patch({ webdavUrl: v })} placeholder="https://dav.jianguoyun.com/dav" />} />
                    <Row label="账号 / 应用密码" below={(
                        <div className="flex flex-wrap gap-2">
                            <div className="min-w-0 flex-1 basis-[120px]"><TextField value={cfg.webdavUser} onChange={v => patch({ webdavUser: v })} placeholder="用户名" /></div>
                            <div className="min-w-0 flex-1 basis-[120px]"><TextField value={cfg.webdavPass} onChange={v => patch({ webdavPass: v })} placeholder="应用密码" type="password" /></div>
                        </div>
                    )} />
                    <Row label="远端路径" below={<TextField value={cfg.remotePath} onChange={v => patch({ remotePath: v })} placeholder="/FoliaSync/folia-sync.folia-sync.gz" />} />
                </>
            )}

            {cfg.provider === 'huaweicloud-obs' && (
                <>
                    <Row
                        label="常用区域"
                        below={(
                            <div className="flex flex-wrap gap-1.5">
                                {OBS_REGION_PRESETS.map(p => (
                                    <Button key={p.label} variant="quiet" onClick={() => patch({ obsEndpoint: p.endpoint })}>
                                        {p.label}
                                    </Button>
                                ))}
                            </div>
                        )}
                    />
                    <Row label="OBS Endpoint" below={<TextField value={cfg.obsEndpoint} onChange={v => patch({ obsEndpoint: v })} placeholder="https://obs.cn-north-4.myhuaweicloud.com" />} />
                    <Row label="Bucket 名称" below={<TextField value={cfg.obsBucket} onChange={v => patch({ obsBucket: v })} placeholder="my-folia-sync" />} />
                    <Row label="AK / SK" below={(
                        <div className="flex flex-wrap gap-2">
                            <div className="min-w-0 flex-1 basis-[120px]"><TextField value={cfg.obsAccessKey} onChange={v => patch({ obsAccessKey: v })} placeholder="Access Key" /></div>
                            <div className="min-w-0 flex-1 basis-[120px]"><TextField value={cfg.obsSecretKey} onChange={v => patch({ obsSecretKey: v })} placeholder="Secret Key" type="password" /></div>
                        </div>
                    )} />
                </>
            )}

            {cfg.provider === 's3' && (
                <>
                    <Row label="S3 Endpoint" hint="支持阿里云 OSS、腾讯云 COS、Cloudflare R2、MinIO 等兼容接口" below={<TextField value={cfg.s3Endpoint} onChange={v => patch({ s3Endpoint: v })} placeholder="https://oss-cn-hangzhou.aliyuncs.com" />} />
                    <Row label="Region / Bucket" below={(
                        <div className="flex flex-wrap gap-2">
                            <div className="min-w-0 flex-1 basis-[110px]"><TextField value={cfg.s3Region} onChange={v => patch({ s3Region: v })} placeholder="auto / cn-hangzhou" /></div>
                            <div className="min-w-0 flex-1 basis-[130px]"><TextField value={cfg.s3Bucket} onChange={v => patch({ s3Bucket: v })} placeholder="Bucket 名称" /></div>
                        </div>
                    )} />
                    <Row label="AK / SK" below={(
                        <div className="flex flex-wrap gap-2">
                            <div className="min-w-0 flex-1 basis-[120px]"><TextField value={cfg.s3AccessKey} onChange={v => patch({ s3AccessKey: v })} placeholder="Access Key ID" /></div>
                            <div className="min-w-0 flex-1 basis-[120px]"><TextField value={cfg.s3SecretKey} onChange={v => patch({ s3SecretKey: v })} placeholder="Secret Access Key" type="password" /></div>
                        </div>
                    )} />
                    <Row label="使用 Path-Style 路径" hint="MinIO / 自建 IP 地址通常需开启">
                        <Toggle checked={cfg.s3ForcePathStyle} onChange={v => patch({ s3ForcePathStyle: v })} />
                    </Row>
                </>
            )}

            {cfg.provider === 'baidu' && (
                <Row
                    label="百度网盘 AccessToken"
                    hint="已支持真实分片上传（superfile2）与 dlink 下载至 /apps/FoliaSync"
                    below={<TextField value={cfg.baiduAccessToken} onChange={v => patch({ baiduAccessToken: v })} placeholder="AccessToken" type="password" />}
                >
                    <Button variant="quiet" onClick={() => switchToAlistFor('百度网盘')}>改用 Alist</Button>
                </Row>
            )}

            {cfg.provider === 'quark' && (
                <Row
                    label="夸克网盘 Cookie"
                    hint="已支持秒传、OSS 分片上传与二进制拉取至 /FoliaSync"
                    below={<TextField value={cfg.quarkCookie} onChange={v => patch({ quarkCookie: v })} placeholder="Cookie" type="password" />}
                >
                    <Button variant="quiet" onClick={() => switchToAlistFor('夸克网盘')}>改用 Alist</Button>
                </Row>
            )}

            {cfg.provider === 'pan115' && (
                <>
                    <Row
                        label="115 开放平台 AccessToken"
                        hint="填写后支持完整秒传、STS OSS 上传与下载；无 Token 时可一键切到 Alist WebDAV"
                        below={<TextField value={cfg.pan115Token} onChange={v => patch({ pan115Token: v })} placeholder="Bearer AccessToken（推荐）" type="password" />}
                    >
                        <Button variant="quiet" onClick={() => switchToAlistFor('115 网盘')}>改用 Alist</Button>
                    </Row>
                    <Row label="115 Cookie（仅状态校验）" below={<TextField value={cfg.pan115Cookie} onChange={v => patch({ pan115Cookie: v })} placeholder="UID=...; CID=...; SEID=..." type="password" />} />
                </>
            )}

            {cfg.provider === 'lan' && (
                <>
                    {harmonyInvoke && (
                        <Row
                            label="本机快传服务"
                            hint={lanInfo?.running
                                ? `已开启：${lanInfo.ips.map(ip => `${ip}:${lanInfo.port}`).join(' / ') || `0.0.0.0:${lanInfo.port}`} · 配对口令：${lanInfo.pin || '------'}`
                                : '默认关闭以保障局域网安全，同步时按需开启并核对 6 位配对口令'}
                        >
                            <Button variant={lanInfo?.running ? 'quiet' : 'primary'} disabled={busy} onClick={() => void handleToggleLanServer()}>
                                {lanInfo?.running ? '关闭服务' : '开启服务'}
                            </Button>
                            <Button variant="quiet" disabled={busy} onClick={() => void handleRegenerateLanPin()}>重置口令</Button>
                        </Row>
                    )}
                    <Row
                        label="平板局域网地址"
                        hint={lanInfo?.running
                            ? `当前监听端口 ${lanInfo.port}`
                            : '请先在平板端「云同步 → 局域网快传」按需开启服务并填写地址与口令'}
                        below={<TextField value={cfg.lanHost} onChange={v => patch({ lanHost: v })} placeholder="192.168.8.106:18923" />}
                    />
                    <Row label="配对口令" below={<TextField value={cfg.lanPin} onChange={v => patch({ lanPin: v })} placeholder="请输入平板端显示的 6 位口令" />} />
                </>
            )}

            <Row label="同步全部模组" hint="纯前端与小模组直接打包；大模组仅存清单并在恢复时自动从市场补装">
                <Toggle checked={cfg.includeMods} onChange={v => patch({ includeMods: v })} />
            </Row>
            <Row label="同步模组配置数据" hint="打包 mods-data / mod-data 中的小配置文件（自动跳过大 AI 模型）">
                <Toggle checked={cfg.includeModsData} onChange={v => patch({ includeModsData: v })} />
            </Row>
            <Row label="同步 AI 主题库" hint="一并备份与恢复已生成的歌曲双色主题">
                <Toggle checked={cfg.includeThemes} onChange={v => patch({ includeThemes: v })} />
            </Row>
            <Row label="同步账号凭证与 Key" hint="关闭后不同步 API Key / Cookie / Token">
                <Toggle checked={cfg.includeSecrets} onChange={v => patch({ includeSecrets: v })} />
            </Row>
            <Row label="还原策略" hint="合并保留本机独有设置；覆盖会先清空本地再导入">
                <Segmented<'merge' | 'overwrite'>
                    value={cfg.restoreMode}
                    options={[
                        { value: 'merge', label: '合并' },
                        { value: 'overwrite', label: '覆盖' },
                    ]}
                    onChange={v => patch({ restoreMode: v })}
                />
            </Row>

            <Row label="云端操作">
                <Button icon={RefreshCw} disabled={busy} onClick={() => void handleTest()}>测试</Button>
                <Button variant="primary" icon={CloudUpload} disabled={busy} onClick={() => void handleUpload()}>上传全量</Button>
                <Button icon={CloudDownload} disabled={busy} onClick={() => void handleDownload()}>
                    {isMobile && cfg.provider === 'lan' ? '一键拉取平板' : '拉取还原'}
                </Button>
            </Row>
            <Row
                label="本地快照文件（兜底）"
                below={showPaste ? (
                    <div className="flex flex-col gap-2">
                        <textarea
                            value={pasteText}
                            onChange={e => setPasteText(e.target.value)}
                            placeholder="在此粘贴快照 JSON 内容…"
                            rows={4}
                            className="w-full rounded-lg bg-[var(--st-fill)] px-3 py-2 font-mono text-xs text-[color:var(--st-t1)] outline-none placeholder:text-[color:var(--st-t3)]"
                        />
                        <div className="flex justify-end gap-2">
                            <Button variant="quiet" onClick={() => setShowPaste(false)}>收起</Button>
                            <Button variant="primary" disabled={!pasteText.trim()} onClick={() => void handleRestoreFromPaste()}>从文本还原</Button>
                        </div>
                    </div>
                ) : undefined}
            >
                <Button icon={Download} disabled={busy} onClick={() => void handleExportGz()}>导出 .gz</Button>
                <Button icon={Upload} disabled={busy} onClick={() => fileInputRef.current?.click()}>导入 .gz/.json</Button>
                <Button icon={Copy} disabled={busy} onClick={() => void handleCopyJson()}>复制 JSON</Button>
                <Button icon={ClipboardPaste} disabled={busy} onClick={() => setShowPaste(v => !v)}>粘贴还原</Button>
                <input ref={fileInputRef} type="file" accept=".gz,.json,application/gzip,application/json" className="hidden" onChange={e => void handleImportFile(e)} />
            </Row>
        </Group>
    );
};

export default CloudSyncGroup;
