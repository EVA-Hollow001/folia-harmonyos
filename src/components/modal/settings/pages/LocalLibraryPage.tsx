import React, { useState } from 'react';
import { FolderPlus, Music } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useLyricSettingsStore } from '../../../../stores/useLyricSettingsStore';
import { setStatusMessage } from '../../../../stores/useStatusMessageStore';
import { isHarmonyMobile } from '../../../../services/mobile/harmonyMobileHost';
import { importMobileLocalAudio, importMobileLocalFolder } from '../../../../services/mobile/mobileLocalLibrary';
import { Button, Group, Row, Segmented, type SettingsGroupDef, type SettingsOptionDef } from '../kit';
import FolderWatchGroup from './localLibrary/FolderWatchGroup';
import IgnoreRulesGroup from './localLibrary/IgnoreRulesGroup';
import OnlineFillGroup from './localLibrary/OnlineFillGroup';
import { LYRICS, O } from './localLibrary/options';

// src/components/modal/settings/pages/LocalLibraryPage.tsx
// The 本地曲库 page: what an online match may fill in on a local song and the background fill, whether a local
// song's own lyric file or the online lyrics come first, the watch on imported folders, and the .foliaignore rules
// and app-ignored subfolders of each imported folder. Each group is its own file under localLibrary/.

export const OPTIONS: SettingsOptionDef[] = Object.values(O);

const LyricsGroup: React.FC = () => {
    const { t } = useTranslation();
    const localPriority = useLyricSettingsStore(state => state.localLyricsPriority);
    const setLocalPriority = useLyricSettingsStore(state => state.handleSetLocalLyricsPriority);

    return (
        <Group def={LYRICS}>
            <Row
                option={O.localPriority}
                hint={t(localPriority === 'local' ? 'options.localLyricsPriorityLocalDesc' : 'options.localLyricsPriorityOnlineDesc')}
                note={t('options.localLyricsPriorityDesc')}
            >
                <Segmented
                    value={localPriority}
                    options={[
                        { value: 'local', label: t('options.localLyricsPriorityLocal') },
                        { value: 'online', label: t('options.localLyricsPriorityOnline') },
                    ]}
                    onChange={setLocalPriority}
                />
            </Row>
        </Group>
    );
};

const MOBILE_IMPORT: SettingsGroupDef = { id: 'mobileLocalImport', titleKey: 'options.localLibrary' };

const MobileImportGroup: React.FC = () => {
    const [busy, setBusy] = useState(false);

    const handleFolder = async () => {
        setBusy(true);
        try {
            const added = await importMobileLocalFolder(1000);
            if (added.length > 0) setStatusMessage({ type: 'success', text: `已从文件夹导入 ${added.length} 首本地音乐` });
            else setStatusMessage({ type: 'info', text: '未新增音频文件（可能已全部导入或取消选择）' });
        } finally {
            setBusy(false);
        }
    };

    const handleFiles = async () => {
        setBusy(true);
        try {
            const added = await importMobileLocalAudio(200);
            if (added.length > 0) setStatusMessage({ type: 'success', text: `已导入 ${added.length} 首本地音乐` });
        } finally {
            setBusy(false);
        }
    };

    return (
        <Group def={MOBILE_IMPORT} foot="支持递归扫描子目录中的 FLAC / MP3 / WAV / M4A / AAC / OGG / OPUS / APE / DSF / DFF 等格式，自动解析标签与内嵌封面。">
            <Row label="导入本地音乐文件夹" hint="一键递归导入整个文件夹（含全部子目录）并自动去重">
                <Button variant="primary" icon={FolderPlus} disabled={busy} onClick={() => void handleFolder()}>
                    {busy ? '扫描中…' : '导入文件夹'}
                </Button>
            </Row>
            <Row label="选择单个或多个音频文件" hint="通过系统文件选择器批量挑歌入库">
                <Button icon={Music} disabled={busy} onClick={() => void handleFiles()}>
                    选择音频文件
                </Button>
            </Row>
        </Group>
    );
};

const LocalLibraryPage: React.FC = () => (
    <>
        {isHarmonyMobile() && <MobileImportGroup />}
        <OnlineFillGroup />
        <LyricsGroup />
        <FolderWatchGroup />
        <IgnoreRulesGroup />
    </>
);

export default LocalLibraryPage;
