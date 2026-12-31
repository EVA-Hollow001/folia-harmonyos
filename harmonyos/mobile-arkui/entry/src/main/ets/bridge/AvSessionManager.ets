import { avSession } from '@kit.AVSessionKit';
import { common } from '@kit.AbilityKit';
import { image } from '@kit.ImageKit';
import { util } from '@kit.ArkTS';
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
  private lastMetaKey: string = '';
  private lastPixelMap: image.PixelMap | null = null;
  private base64Helper: util.Base64Helper = new util.Base64Helper();

  init(context: common.UIAbilityContext, onEvent: AvSessionEventHandler): void {
    this.context = context;
    this.onEvent = onEvent;
  }

  private async releaseLastPixelMap(): Promise<void> {
    if (this.lastPixelMap) {
      const pm = this.lastPixelMap;
      this.lastPixelMap = null;
      try {
        await pm.release();
      } catch {
        // ignore
      }
    }
  }

  private async decodeDataUrlToPixelMap(dataUrl: string): Promise<image.PixelMap | null> {
    const commaIdx = dataUrl.indexOf(',');
    if (commaIdx < 0) return null;
    const b64 = dataUrl.substring(commaIdx + 1).trim();
    if (!b64) return null;
    let imgSource: image.ImageSource | null = null;
    try {
      const rawBytes = this.base64Helper.decodeSync(b64);
      const ab = rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength);
      imgSource = image.createImageSource(ab);
      const pm = await imgSource.createPixelMap({
        desiredSize: { width: 256, height: 256 },
      });
      return pm;
    } catch {
      return null;
    } finally {
      if (imgSource) {
        try {
          await imgSource.release();
        } catch {
          // ignore
        }
      }
    }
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
        const durMs = Math.max(0, Math.floor(payload.durationMs ?? 0));
        const rawCover = payload.coverUrl ?? '';
        const lowerCover = rawCover.toLowerCase();
        const isPublicHttpCover = (lowerCover.startsWith('http://') || lowerCover.startsWith('https://'))
          && lowerCover.indexOf('folia.local') < 0
          && lowerCover.indexOf('127.0.0.1') < 0
          && lowerCover.indexOf('localhost') < 0;
        const isDataCover = lowerCover.startsWith('data:image/') && lowerCover.indexOf(';base64,') > 0;
        const coverKey = isPublicHttpCover
          ? rawCover
          : (isDataCover ? `data:${rawCover.length}:${rawCover.substring(rawCover.length - 16)}` : '');
        const metaKey = `${payload.title}|${payload.artist ?? ''}|${payload.album ?? ''}|${coverKey}|${durMs}`;
        if (metaKey !== this.lastMetaKey) {
          const meta: avSession.AVMetadata = {
            assetId: this.currentAssetId,
            title: payload.title,
            artist: payload.artist ?? '',
            album: payload.album ?? '',
            duration: durMs,
          };
          let newPm: image.PixelMap | null = null;
          if (isPublicHttpCover) {
            meta.mediaImage = rawCover;
          } else if (isDataCover) {
            newPm = await this.decodeDataUrlToPixelMap(rawCover);
            if (newPm) {
              meta.mediaImage = newPm;
            }
          }
          await s.setAVMetadata(meta);
          await this.releaseLastPixelMap();
          this.lastPixelMap = newPm;
          this.lastMetaKey = metaKey;
        }
      }

      const state: avSession.AVPlaybackState = {
        state: payload.playing ? avSession.PlaybackState.PLAYBACK_STATE_PLAY : avSession.PlaybackState.PLAYBACK_STATE_PAUSE,
        speed: payload.playing ? 1.0 : 0.0,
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
    if (this.creatingSession) {
      try {
        await this.creatingSession;
      } catch {
        // ignore
      }
    }
    const s = this.session;
    this.session = null;
    this.lastMetaKey = '';
    if (s) {
      try { s.off('play'); } catch { /* ignore */ }
      try { s.off('pause'); } catch { /* ignore */ }
      try { s.off('stop'); } catch { /* ignore */ }
      try { s.off('playNext'); } catch { /* ignore */ }
      try { s.off('playPrevious'); } catch { /* ignore */ }
      try { s.off('seek'); } catch { /* ignore */ }
      try { s.off('toggleFavorite'); } catch { /* ignore */ }
      try {
        await s.deactivate();
        await s.destroy();
      } catch {
        // ignore
      }
    }
    await this.releaseLastPixelMap();
  }
}
