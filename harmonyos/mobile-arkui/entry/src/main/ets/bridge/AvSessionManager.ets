import { AVCastPickerState, avSession } from '@kit.AVSessionKit';
import { common, wantAgent, WantAgent } from '@kit.AbilityKit';
import { audio } from '@kit.AudioKit';
import { http } from '@kit.NetworkKit';
import { image } from '@kit.ImageKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';

export interface AvSessionPayload {
  assetId?: string;
  title?: string;
  artist?: string;
  album?: string;
  coverUrl?: string;
  lyric?: string;
  singleLyricText?: string;
  durationMs?: number;
  positionMs?: number;
  playing?: boolean;
  favorite?: boolean;
  loopMode?: string;
  speed?: number;
  hasPrev?: boolean;
  hasNext?: boolean;
}

export type AvSessionEventHandler = (event: string, dataJson: string) => void;

export interface OpenCastPickerResult {
  ok: boolean;
  error?: string;
}

const MAX_LYRIC_LENGTH = 65536;
const MAX_SINGLE_LYRIC_LENGTH = 80;

function mapLoopMode(mode: string | undefined): avSession.LoopMode {
  if (mode === 'one' || mode === 'single') return avSession.LoopMode.LOOP_MODE_SINGLE;
  if (mode === 'all' || mode === 'list') return avSession.LoopMode.LOOP_MODE_LIST;
  return avSession.LoopMode.LOOP_MODE_SEQUENCE;
}

function clampSingleLyric(text: string | undefined): string {
  if (!text) return '';
  const cleaned = text.replace(/[\r\n]+/g, ' ').trim();
  return cleaned.length > MAX_SINGLE_LYRIC_LENGTH ? cleaned.substring(0, MAX_SINGLE_LYRIC_LENGTH) : cleaned;
}

function clampLrc(text: string | undefined): string {
  if (!text) return '';
  const trimmed = text.trim();
  return trimmed.length > MAX_LYRIC_LENGTH ? trimmed.substring(0, MAX_LYRIC_LENGTH) : trimmed;
}

export class AvSessionManager {
  private session: avSession.AVSession | null = null;
  private creatingSession: Promise<avSession.AVSession | null> | null = null;
  private context: common.UIAbilityContext | null = null;
  private onEvent: AvSessionEventHandler | null = null;
  private onDebugLog: ((line: string) => void) | null = null;
  private activeCastPicker: avSession.AVCastPickerHelper | null = null;
  private castPickerOpening: boolean = false;
  private lastCastPickerAtMs: number = 0;
  private currentAssetId: string = 'folia_track';
  private lastBaseMetaKey: string = '';
  private lastSingleLyric: string = '';
  private lastCoverKey: string = '';
  private lastCoverUrlForFallback: string = '';
  private lastPixelMap: image.PixelMap | null = null;
  private audioSessionActivated: boolean = false;
  private audioSessionDeactivatedCb: ((ev: audio.AudioSessionDeactivatedEvent) => void) | null = null;
  private destroyed: boolean = false;
  private syncInFlight: boolean = false;
  private pendingSyncPayload: AvSessionPayload | null = null;
  private pendingSyncWaiters: Array<(ok: boolean) => void> = [];
  private metaGen: number = 0;
  private lastPlaying: boolean | null = null;
  private lastFav: boolean | null = null;
  private lastLoop: avSession.LoopMode | null = null;
  private lastSpeed: number = -1;
  private lastPosMs: number = -1;
  private lastDurationMs: number = -1;
  private lastPushAtMs: number = 0;
  private base64Helper: util.Base64Helper = new util.Base64Helper();

  init(context: common.UIAbilityContext, onEvent: AvSessionEventHandler, onDebugLog?: (line: string) => void): void {
    this.context = context;
    this.onEvent = onEvent;
    this.onDebugLog = onDebugLog ?? null;
  }

  private logCast(line: string): void {
    console.info(line);
    if (this.onDebugLog) {
      this.onDebugLog(line);
    }
  }

  private clearActiveCastPicker(): void {
    if (this.activeCastPicker) {
      const prev = this.activeCastPicker;
      this.activeCastPicker = null;
      try {
        prev.off('pickerStateChange');
      } catch {
        // ignore
      }
    }
  }

  async openCastPicker(): Promise<OpenCastPickerResult> {
    if (this.destroyed || !this.context) {
      return { ok: false, error: 'context unavailable' };
    }
    if (!canIUse('SystemCapability.Multimedia.AVSession.AVCast')) {
      this.logCast('[FoliaCast] AVCast capability unavailable');
      return { ok: false, error: 'AVCast capability unavailable' };
    }
    const now = Date.now();
    if (this.castPickerOpening || now - this.lastCastPickerAtMs < 500) {
      return { ok: true };
    }
    this.castPickerOpening = true;
    this.lastCastPickerAtMs = now;
    try {
      await this.ensureSession();
      await this.ensureAudioSessionActivated();
      this.clearActiveCastPicker();
      const pickerHelper = new avSession.AVCastPickerHelper(this.context);
      this.activeCastPicker = pickerHelper;
      try {
        pickerHelper.on('pickerStateChange', (state: AVCastPickerState) => {
          this.logCast(`[FoliaCast] pickerStateChange state=${state}`);
          if (state === AVCastPickerState.STATE_DISAPPEARING) {
            try {
              pickerHelper.off('pickerStateChange');
            } catch {
              // ignore
            }
            if (this.activeCastPicker === pickerHelper) {
              this.activeCastPicker = null;
            }
          }
        });
      } catch {
        // ignore listener registration warning
      }
      const options: avSession.AVCastPickerOptions = {
        sessionType: 'audio',
      };
      await pickerHelper.select(options);
      this.logCast('[FoliaCast] AVCastPickerHelper.select OK');
      return { ok: true };
    } catch (err) {
      const e = err as BusinessError;
      const msg = `code=${e?.code ?? 'unknown'} ${e?.message ?? String(err)}`;
      this.logCast(`[FoliaCast] AVCastPickerHelper.select FAILED ${msg}`);
      this.clearActiveCastPicker();
      return { ok: false, error: msg };
    } finally {
      this.castPickerOpening = false;
    }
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

  private async decodeBytesToPixelMap(ab: ArrayBuffer): Promise<image.PixelMap | null> {
    let imgSource: image.ImageSource | null = null;
    try {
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

  private async decodeDataUrlToPixelMap(dataUrl: string): Promise<image.PixelMap | null> {
    const commaIdx = dataUrl.indexOf(',');
    if (commaIdx < 0) return null;
    const b64 = dataUrl.substring(commaIdx + 1).replace(/\s+/g, '');
    if (!b64) return null;
    try {
      const rawBytes = this.base64Helper.decodeSync(b64);
      const ab = rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength);
      return await this.decodeBytesToPixelMap(ab);
    } catch {
      return null;
    }
  }

  private async fetchCoverToPixelMap(url: string): Promise<image.PixelMap | null> {
    const req = http.createHttp();
    const isPrivateLan = /^https?:\/\/(?:localhost|127\.0\.0\.1|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/i.test(url);
    try {
      const res = await req.request(url, {
        method: http.RequestMethod.GET,
        expectDataType: http.HttpDataType.ARRAY_BUFFER,
        connectTimeout: 5000,
        readTimeout: 6000,
        maxLimit: 8 * 1024 * 1024,
        remoteValidation: isPrivateLan ? 'skip' : 'system',
        header: {
          'User-Agent': 'Folia-HarmonyOS/0.8.6',
        },
      });
      if (res.responseCode >= 200 && res.responseCode < 300 && res.result instanceof ArrayBuffer) {
        if (res.result.byteLength > 256) {
          return await this.decodeBytesToPixelMap(res.result);
        }
      }
      return null;
    } catch {
      return null;
    } finally {
      req.destroy();
    }
  }

  private async ensureAudioSessionActivated(): Promise<void> {
    if (this.audioSessionActivated || this.destroyed) return;
    if (!canIUse('SystemCapability.Multimedia.Audio.Core')) return;
    try {
      // @SuppressWarnings syscap
      const sessionMgr = audio.getAudioManager().getSessionManager();
      if (!this.audioSessionDeactivatedCb) {
        const cb = (ev: audio.AudioSessionDeactivatedEvent): void => {
          this.audioSessionActivated = false;
          console.info(`[FoliaAVSession] audioSessionDeactivated reason=${String(ev?.reason)}`);
          if (!this.destroyed && this.onEvent) {
            this.onEvent('pause', '{}');
          }
        };
        this.audioSessionDeactivatedCb = cb;
        try {
          sessionMgr.on('audioSessionDeactivated', cb);
        } catch {
          this.audioSessionDeactivatedCb = null;
        }
      }
      // @SuppressWarnings syscap
      const strategy: audio.AudioSessionStrategy = {
        concurrencyMode: audio.AudioConcurrencyMode.CONCURRENCY_MIX_WITH_OTHERS,
      };
      await sessionMgr.activateAudioSession(strategy);
      if (!this.destroyed) {
        this.audioSessionActivated = true;
      }
    } catch (err) {
      const e = err as BusinessError;
      console.warn(`[FoliaAVSession] activateAudioSession warn: ${e?.code} ${e?.message}`);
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
        s.on('setLoopMode', (mode: avSession.LoopMode) => {
          const nextMode = (this.lastLoop !== null && mode === this.lastLoop)
            ? ((mode + 1) % 3) as avSession.LoopMode
            : mode;
          if (this.onEvent) this.onEvent('setLoopMode', JSON.stringify({ loopMode: nextMode }));
        });
        s.on('setTargetLoopMode', (mode: avSession.LoopMode) => {
          if (this.onEvent) this.onEvent('setLoopMode', JSON.stringify({ loopMode: mode }));
        });
        s.on('fastForward', (time?: number) => {
          const step = typeof time === 'number' && Number.isFinite(time) && time > 0 ? time : 15;
          if (this.onEvent) this.onEvent('fastForward', JSON.stringify({ time: step }));
        });
        s.on('rewind', (time?: number) => {
          const step = typeof time === 'number' && Number.isFinite(time) && time > 0 ? time : 15;
          if (this.onEvent) this.onEvent('rewind', JSON.stringify({ time: step }));
        });
        s.on('setSpeed', (speed: number) => {
          if (this.onEvent) this.onEvent('setSpeed', JSON.stringify({ speed }));
        });

        try {
          const wantInfo: wantAgent.WantAgentInfo = {
            wants: [{
              bundleName: this.context.abilityInfo.bundleName,
              abilityName: this.context.abilityInfo.name,
            }],
            actionType: wantAgent.OperationType.START_ABILITY,
            requestCode: 0,
            actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG],
          };
          const agent: WantAgent = await wantAgent.getWantAgent(wantInfo);
          await s.setLaunchAbility(agent);
        } catch (launchErr) {
          const le = launchErr as BusinessError;
          console.warn(`[FoliaAVSession] setLaunchAbility warn: ${le?.code} ${le?.message}`);
        }

        try {
          await s.setExtras({ 'requireAbilityList': ['url-cast'] });
        } catch {
          // ignore
        }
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

  sync(payload: AvSessionPayload): Promise<boolean> {
    if (this.destroyed) return Promise.resolve(false);
    if (this.syncInFlight) {
      this.pendingSyncPayload = payload;
      return new Promise<boolean>((resolve: (ok: boolean) => void) => {
        this.pendingSyncWaiters.push(resolve);
      });
    }
    this.syncInFlight = true;
    return this.runSyncLoop(payload);
  }

  private async runSyncLoop(initialPayload: AvSessionPayload): Promise<boolean> {
    let firstOk = false;
    try {
      firstOk = await this.performSync(initialPayload);
      while (!this.destroyed && this.pendingSyncPayload !== null) {
        const nextPayload = this.pendingSyncPayload;
        this.pendingSyncPayload = null;
        const waiters = this.pendingSyncWaiters.splice(0, this.pendingSyncWaiters.length);
        const ok = await this.performSync(nextPayload);
        for (let i = 0; i < waiters.length; i++) {
          waiters[i](ok);
        }
      }
    } finally {
      this.syncInFlight = false;
      if (this.pendingSyncWaiters.length > 0) {
        const rest = this.pendingSyncWaiters.splice(0, this.pendingSyncWaiters.length);
        for (let i = 0; i < rest.length; i++) {
          rest[i](false);
        }
      }
    }
    return firstOk;
  }

  private async performSync(payload: AvSessionPayload): Promise<boolean> {
    if (this.destroyed) return false;
    const s = await this.ensureSession();
    if (!s || this.destroyed) return false;
    try {
      const isPlaying = payload.playing === true;
      if (isPlaying) {
        await this.ensureAudioSessionActivated();
        if (this.destroyed) return false;
      }

      if (payload.title) {
        this.currentAssetId = payload.assetId ?? payload.title;
        const durMs = Math.max(0, Math.floor(payload.durationMs ?? 0));
        const rawCover = payload.coverUrl ?? '';
        const lowerCover = rawCover.toLowerCase();
        const isHttpCover = (lowerCover.startsWith('http://') || lowerCover.startsWith('https://'))
          && lowerCover.indexOf('folia.local') < 0;
        const isPublicHttpCover = isHttpCover
          && lowerCover.indexOf('127.0.0.1') < 0
          && lowerCover.indexOf('localhost') < 0;
        const isDataCover = lowerCover.startsWith('data:image/') && lowerCover.indexOf(';base64,') > 0;
        const coverKey = isHttpCover
          ? rawCover
          : (isDataCover ? `data:${rawCover.length}:${rawCover.substring(rawCover.length - 16)}` : '');

        const lrc = clampLrc(payload.lyric);
        const lrcSig = lrc.length > 0 ? `${lrc.length}:${lrc.substring(0, 24)}` : '';
        const singleLyric = clampSingleLyric(payload.singleLyricText);
        const hasPrev = payload.hasPrev !== false;
        const hasNext = payload.hasNext !== false;

        const baseMetaKey = `${this.currentAssetId}|${payload.title}|${payload.artist ?? ''}|${payload.album ?? ''}|${coverKey}|${durMs}|${lrcSig}|${hasPrev ? 1 : 0}|${hasNext ? 1 : 0}`;
        const metaChanged = baseMetaKey !== this.lastBaseMetaKey || singleLyric !== this.lastSingleLyric;

        if (metaChanged) {
          const myMetaGen = ++this.metaGen;
          const needCoverFetch = coverKey !== this.lastCoverKey;
          if (needCoverFetch) {
            this.lastCoverUrlForFallback = isPublicHttpCover ? rawCover : '';
          }
          const mediaImageValue: image.PixelMap | string | undefined = (!needCoverFetch && this.lastPixelMap)
            ? this.lastPixelMap
            : (this.lastCoverUrlForFallback ? this.lastCoverUrlForFallback : undefined);

          const meta: avSession.AVMetadata = {
            assetId: this.currentAssetId,
            title: payload.title,
            artist: payload.artist ?? '',
            album: payload.album ?? '',
            duration: durMs,
            filter: avSession.ProtocolType.TYPE_CAST_PLUS_AUDIO,
            lyric: lrc,
            singleLyricText: singleLyric,
          };
          if (mediaImageValue !== undefined) {
            meta.mediaImage = mediaImageValue;
          }
          if (hasPrev) {
            meta.previousAssetId = 'prev_track';
          }
          if (hasNext) {
            meta.nextAssetId = 'next_track';
          }

          await s.setAVMetadata(meta);
          this.lastBaseMetaKey = baseMetaKey;
          this.lastSingleLyric = singleLyric;

          if (needCoverFetch && coverKey.length > 0) {
            const targetAssetId = this.currentAssetId;
            const targetMeta: avSession.AVMetadata = {
              assetId: targetAssetId,
              title: payload.title,
              artist: payload.artist ?? '',
              album: payload.album ?? '',
              duration: durMs,
              filter: avSession.ProtocolType.TYPE_CAST_PLUS_AUDIO,
              lyric: lrc,
              singleLyricText: singleLyric,
            };
            if (hasPrev) targetMeta.previousAssetId = 'prev_track';
            if (hasNext) targetMeta.nextAssetId = 'next_track';
            void (async (): Promise<void> => {
              let decoded: image.PixelMap | null = null;
              if (isDataCover) {
                decoded = await this.decodeDataUrlToPixelMap(rawCover);
              } else if (isHttpCover) {
                decoded = await this.fetchCoverToPixelMap(rawCover);
              }
              if (this.destroyed || myMetaGen !== this.metaGen || !this.session) {
                if (decoded) {
                  try { await decoded.release(); } catch { /* ignore */ }
                }
                return;
              }
              if (!decoded) {
                // Do not latch lastCoverKey on transient failure so next sync can retry
                return;
              }
              const oldPm = this.lastPixelMap;
              this.lastPixelMap = decoded;
              this.lastCoverKey = coverKey;
              this.lastCoverUrlForFallback = '';
              targetMeta.mediaImage = decoded;
              try {
                await this.session.setAVMetadata(targetMeta);
              } catch { /* ignore */ }
              if (oldPm) {
                try { await oldPm.release(); } catch { /* ignore */ }
              }
            })();
          } else if (needCoverFetch && coverKey.length === 0) {
            const oldPm = this.lastPixelMap;
            this.lastPixelMap = null;
            this.lastCoverKey = '';
            this.lastCoverUrlForFallback = '';
            if (oldPm) {
              try { await oldPm.release(); } catch { /* ignore */ }
            }
          }
        }
      }
      if (this.destroyed) return false;

      const nowMs = Date.now();
      const curPosMs = Math.max(0, Math.floor(payload.positionMs ?? 0));
      const curDurMs = Math.max(0, Math.floor(payload.durationMs ?? 0));
      const isFav = payload.favorite === true;
      const loopMode = mapLoopMode(payload.loopMode);
      const speedVal = (typeof payload.speed === 'number' && Number.isFinite(payload.speed) && payload.speed >= 0.5)
        ? payload.speed
        : 1.0;

      const discreteChanged = isPlaying !== this.lastPlaying
        || isFav !== this.lastFav
        || loopMode !== this.lastLoop
        || Math.abs(speedVal - this.lastSpeed) > 0.01
        || curDurMs !== this.lastDurationMs
        || (payload.assetId !== undefined && payload.assetId !== this.currentAssetId);

      const elapsedSincePush = this.lastPushAtMs > 0 ? Math.max(0, nowMs - this.lastPushAtMs) : 0;
      const expectedPosMs = (this.lastPlaying === true && this.lastPosMs >= 0)
        ? this.lastPosMs + elapsedSincePush * (this.lastSpeed > 0 ? this.lastSpeed : 1.0)
        : this.lastPosMs;
      const positionDrifted = this.lastPosMs < 0 || Math.abs(curPosMs - expectedPosMs) > 1500;
      const heartbeatDue = this.lastPushAtMs === 0 || (nowMs - this.lastPushAtMs) > 5000;

      if (discreteChanged || positionDrifted || heartbeatDue) {
        const state: avSession.AVPlaybackState = {
          state: isPlaying ? avSession.PlaybackState.PLAYBACK_STATE_PLAY : avSession.PlaybackState.PLAYBACK_STATE_PAUSE,
          speed: speedVal,
          position: {
            elapsedTime: curPosMs,
            updateTime: nowMs,
          },
          duration: curDurMs,
          isFavorite: isFav,
          loopMode,
        };
        await s.setAVPlaybackState(state);
        this.lastPlaying = isPlaying;
        this.lastFav = isFav;
        this.lastLoop = loopMode;
        this.lastSpeed = speedVal;
        this.lastPosMs = curPosMs;
        this.lastDurationMs = curDurMs;
        this.lastPushAtMs = nowMs;
      }
      return true;
    } catch (err) {
      const e = err as BusinessError;
      console.warn(`[FoliaAVSession] sync failed: ${e?.code} ${e?.message}`);
      return false;
    }
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    this.clearActiveCastPicker();
    this.metaGen += 1;
    this.pendingSyncPayload = null;
    if (this.pendingSyncWaiters.length > 0) {
      const rest = this.pendingSyncWaiters.splice(0, this.pendingSyncWaiters.length);
      for (let i = 0; i < rest.length; i++) {
        rest[i](false);
      }
    }
    if (this.creatingSession) {
      try {
        await this.creatingSession;
      } catch {
        // ignore
      }
    }
    const s = this.session;
    this.session = null;
    this.lastBaseMetaKey = '';
    this.lastSingleLyric = '';
    this.lastCoverKey = '';
    this.lastCoverUrlForFallback = '';
    this.lastPlaying = null;
    this.lastFav = null;
    this.lastLoop = null;
    this.lastSpeed = -1;
    this.lastPosMs = -1;
    this.lastDurationMs = -1;
    this.lastPushAtMs = 0;
    if (s) {
      try { s.off('play'); } catch { /* ignore */ }
      try { s.off('pause'); } catch { /* ignore */ }
      try { s.off('stop'); } catch { /* ignore */ }
      try { s.off('playNext'); } catch { /* ignore */ }
      try { s.off('playPrevious'); } catch { /* ignore */ }
      try { s.off('seek'); } catch { /* ignore */ }
      try { s.off('toggleFavorite'); } catch { /* ignore */ }
      try { s.off('setLoopMode'); } catch { /* ignore */ }
      try { s.off('setTargetLoopMode'); } catch { /* ignore */ }
      try { s.off('fastForward'); } catch { /* ignore */ }
      try { s.off('rewind'); } catch { /* ignore */ }
      try { s.off('setSpeed'); } catch { /* ignore */ }
      try {
        await s.deactivate();
        await s.destroy();
      } catch {
        // ignore
      }
    }
    if (canIUse('SystemCapability.Multimedia.Audio.Core')) {
      try {
        // @SuppressWarnings syscap
        const sessionMgr = audio.getAudioManager().getSessionManager();
        if (this.audioSessionDeactivatedCb) {
          try { sessionMgr.off('audioSessionDeactivated', this.audioSessionDeactivatedCb); } catch { /* ignore */ }
          this.audioSessionDeactivatedCb = null;
        }
        if (this.audioSessionActivated) {
          this.audioSessionActivated = false;
          await sessionMgr.deactivateAudioSession();
        }
      } catch {
        this.audioSessionActivated = false;
        this.audioSessionDeactivatedCb = null;
      }
    } else {
      this.audioSessionActivated = false;
      this.audioSessionDeactivatedCb = null;
    }
    await this.releaseLastPixelMap();
  }
}
