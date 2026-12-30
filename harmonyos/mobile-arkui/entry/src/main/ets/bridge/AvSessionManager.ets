import { avSession } from '@kit.AVSessionKit';
import { common } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';

export interface AvSessionPayload {
  assetId?: string;
  title?: string;
  artist?: string;
  album?: string;
  coverUrl?: string;
  durationMs?: number;
  positionMs?: number;
  playing?: boolean;
  favorite?: boolean;
}

export type AvSessionEventHandler = (event: string, dataJson: string) => void;

export class AvSessionManager {
  private session: avSession.AVSession | null = null;
  private creatingSession: Promise<avSession.AVSession | null> | null = null;
  private context: common.UIAbilityContext | null = null;
  private onEvent: AvSessionEventHandler | null = null;
  private currentAssetId: string = 'folia_track';

  init(context: common.UIAbilityContext, onEvent: AvSessionEventHandler): void {
    this.context = context;
    this.onEvent = onEvent;
  }

  private async ensureSession(): Promise<avSession.AVSession | null> {
    if (this.session) return this.session;
    if (this.creatingSession) return await this.creatingSession;
    if (!this.context) return null;
    this.creatingSession = (async (): Promise<avSession.AVSession | null> => {
      try {
        if (!this.context) return null;
        const s = await avSession.createAVSession(this.context, 'FoliaMobileAudio', 'audio');
        s.on('play', () => {
          if (this.onEvent) this.onEvent('play', '{}');
        });
        s.on('pause', () => {
          if (this.onEvent) this.onEvent('pause', '{}');
        });
        s.on('stop', () => {
          if (this.onEvent) this.onEvent('pause', '{}');
        });
        s.on('playNext', () => {
          if (this.onEvent) this.onEvent('next', '{}');
        });
        s.on('playPrevious', () => {
          if (this.onEvent) this.onEvent('previous', '{}');
        });
        s.on('seek', (timeMs: number) => {
          if (this.onEvent) this.onEvent('seek', JSON.stringify({ positionMs: timeMs }));
        });
        s.on('toggleFavorite', (assetId: string) => {
          if (this.onEvent) this.onEvent('toggleFavorite', JSON.stringify({ assetId }));
        });
        await s.setExtras({ 'requireAbilityList': ['url-cast'] });
        await s.activate();
        this.session = s;
        return s;
      } catch (err) {
        const e = err as BusinessError;
        console.warn(`[FoliaAVSession] create failed: ${e?.code} ${e?.message}`);
        return null;
      } finally {
        this.creatingSession = null;
      }
    })();
    return await this.creatingSession;
  }

  async sync(payload: AvSessionPayload): Promise<boolean> {
    const s = await this.ensureSession();
    if (!s) return false;
    try {
      if (payload.title) {
        this.currentAssetId = payload.assetId ?? payload.title;
        const meta: avSession.AVMetadata = {
          assetId: this.currentAssetId,
          title: payload.title,
          artist: payload.artist ?? '',
          album: payload.album ?? '',
          duration: Math.max(0, Math.floor(payload.durationMs ?? 0)),
        };
        if (payload.coverUrl && (payload.coverUrl.startsWith('http://') || payload.coverUrl.startsWith('https://'))) {
          meta.mediaImage = payload.coverUrl;
        }
        await s.setAVMetadata(meta);
      }

      const state: avSession.AVPlaybackState = {
        state: payload.playing ? avSession.PlaybackState.PLAYBACK_STATE_PLAY : avSession.PlaybackState.PLAYBACK_STATE_PAUSE,
        position: {
          elapsedTime: Math.max(0, Math.floor(payload.positionMs ?? 0)),
          updateTime: Date.now(),
        },
        duration: Math.max(0, Math.floor(payload.durationMs ?? 0)),
        isFavorite: payload.favorite === true,
      };
      await s.setAVPlaybackState(state);
      return true;
    } catch (err) {
      const e = err as BusinessError;
      console.warn(`[FoliaAVSession] sync failed: ${e?.code} ${e?.message}`);
      return false;
    }
  }

  async destroy(): Promise<void> {
    if (!this.session) return;
    try {
      await this.session.deactivate();
      await this.session.destroy();
    } catch {
      // ignore
    } finally {
      this.session = null;
    }
  }
}
