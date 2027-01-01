import foliaNative, { NativeCapabilities } from 'libfolia_native.so';
import { MobileUsbDacService } from './MobileUsbDacService';

export interface MobileHifiConfig {
  mpvPath?: string | null;
  audioDevice?: string;
  exclusive?: boolean;
  dsdMode?: string;
  softwareVolume?: boolean;
  volume?: number;
  muted?: boolean;
  forceLiveVolume?: boolean;
  replayGainMode?: string;
  replayGainDb?: number;
}

export interface MobileHifiLoadReq {
  trackKey: string;
  songKey?: string;
  sourceKind?: 'local' | 'navidrome';
  localSourceKey?: string | null;
  localAudioId?: string;
  url: string;
  headers?: Record<string, string>;
  startSec?: number;
  paused?: boolean;
  loopFile?: boolean;
}

export interface MobileHifiAudioParams {
  samplerate: number;
  channelCount: number;
  channels: string;
  format: string;
}

export interface MobileHifiEngineState {
  status: 'stopped' | 'starting' | 'idle' | 'loading' | 'playing' | 'paused' | 'ended' | 'error';
  processRunning: boolean;
  trackKey: string | null;
  songKey: string | null;
  sourceKind: 'local' | 'navidrome' | null;
  localSourceKey: string | null;
  durationSec: number | null;
  positionSec: number;
  paused: boolean;
  loopFile: boolean;
  audioParams: MobileHifiAudioParams | null;
  audioOutParams: MobileHifiAudioParams | null;
  currentAo: string | null;
  audioDevice: string | null;
  exclusive: boolean;
  spdif: string | null;
  volume: number;
  replayGainMode: string;
  replayGainDb: number;
  replayGainBackend: string;
  track: null;
  next: null;
  errorCode: string | null;
  circuitOpen: boolean;
  seq: number;
}

function mapReplayGainToMpv(mode: string | undefined): string {
  if (mode === 'album') return 'album';
  if (mode === 'track' || mode === 'auto') return 'track';
  return 'no';
}

export class MobileHifiService {
  private handle: Object | null = null;
  private emit: (event: string, dataJson: string) => void;
  private onDebugLog: ((line: string) => void) | null = null;
  private usbDac: MobileUsbDacService | null = null;
  private onPlaybackIdle: (() => void) | null = null;
  private directActive: boolean = false;
  private lastDirectReq: MobileHifiLoadReq | null = null;
  private directPollTimer: number = -1;
  private lastDirectStatus: string = '';
  private lastDirectPaused: boolean = true;
  private lastDirectDur: number = 0;
  private lastDirectRate: number = 0;
  private seq: number = 0;
  private clockSeq: number = 0;
  private lastClockTickAt: number = 0;
  private state: MobileHifiEngineState = {
    status: 'idle',
    processRunning: false,
    trackKey: null,
    songKey: null,
    sourceKind: null,
    localSourceKey: null,
    durationSec: null,
    positionSec: 0,
    paused: true,
    loopFile: false,
    audioParams: null,
    audioOutParams: null,
    currentAo: 'ohaudio',
    audioDevice: 'auto',
    exclusive: false,
    spdif: null,
    volume: 100,
    replayGainMode: 'off',
    replayGainDb: 0,
    replayGainBackend: 'off',
    track: null,
    next: null,
    errorCode: null,
    circuitOpen: false,
    seq: 0,
  };
  private config: MobileHifiConfig = {
    audioDevice: 'auto',
    exclusive: false,
    softwareVolume: false,
    volume: 100,
    muted: false,
    replayGainMode: 'off',
    replayGainDb: 0,
  };

  constructor(emit: (event: string, dataJson: string) => void, onDebugLog?: (line: string) => void, usbDac?: MobileUsbDacService) {
    this.emit = emit;
    this.onDebugLog = onDebugLog ?? null;
    this.usbDac = usbDac ?? null;
  }

  setOnPlaybackIdle(cb: (() => void) | null): void {
    this.onPlaybackIdle = cb;
  }

  handleDirectModeDisabled(): void {
    if (!this.directActive) return;
    this.directActive = false;
    this.stopDirectPoll();
    if (this.state.status === 'playing' || this.state.status === 'loading' || this.state.status === 'paused') {
      this.state.status = 'idle';
      this.state.paused = true;
      this.pushState();
      if (this.onPlaybackIdle) {
        try { this.onPlaybackIdle(); } catch { /* ignore */ }
      }
    }
  }

  private stopDirectPoll(): void {
    if (this.directPollTimer >= 0) {
      clearInterval(this.directPollTimer);
      this.directPollTimer = -1;
    }
  }

  private startDirectPoll(): void {
    this.stopDirectPoll();
    this.lastDirectStatus = '';
    this.lastDirectPaused = this.state.paused;
    this.lastDirectDur = 0;
    this.lastDirectRate = 0;
    this.directPollTimer = setInterval(() => {
      if (!this.directActive || !this.usbDac) {
        this.stopDirectPoll();
        return;
      }
      const st = this.usbDac.getDirectStatus();
      if (!st) return;
      if (st.state === 'failed') {
        const errText = st.lastDirectError || 'usb direct failed';
        if (this.onDebugLog) this.onDebugLog(`[FoliaHifi] USB direct failed: ${errText}`);
        const fallbackReq = this.lastDirectReq;
        const resumePos = this.state.positionSec;
        const resumePaused = this.state.paused;
        const resumeLoop = this.state.loopFile;
        this.directActive = false;
        this.lastDirectReq = null;
        this.stopDirectPoll();
        if (fallbackReq && this.ensureEngine() && this.handle) {
          if (this.onDebugLog) this.onDebugLog(`[FoliaHifi] auto-fallback to ohaudio/mpv at ${resumePos.toFixed(1)}s`);
          this.loadMpvFallback({
            trackKey: fallbackReq.trackKey,
            songKey: fallbackReq.songKey,
            sourceKind: fallbackReq.sourceKind,
            localSourceKey: fallbackReq.localSourceKey,
            url: fallbackReq.url,
            headers: fallbackReq.headers,
            startSec: resumePos,
            paused: resumePaused,
            loopFile: resumeLoop,
          });
          return;
        }
        this.state.status = 'error';
        this.state.paused = true;
        this.state.errorCode = 'LOAD_FAILED';
        this.pushState();
        this.emit('hifi:error', JSON.stringify({
          code: 'LOAD_FAILED',
          trackKey: this.state.trackKey,
          detail: errText,
          fatal: false,
        }));
        if (this.onPlaybackIdle) {
          try { this.onPlaybackIdle(); } catch { /* ignore */ }
        }
        return;
      }
      if (st.state === 'stopped' || st.state === 'idle') {
        this.directActive = false;
        this.stopDirectPoll();
        if (this.state.status !== 'idle' && this.state.status !== 'ended' && this.state.status !== 'error') {
          this.state.status = 'idle';
          this.state.paused = true;
          this.pushState();
          if (this.onPlaybackIdle) {
            try { this.onPlaybackIdle(); } catch { /* ignore */ }
          }
        }
        return;
      }
      if (st.duration > 0) this.state.durationSec = st.duration;
      this.state.positionSec = st.timePos;
      this.state.paused = st.paused;
      if (st.eofReached) {
        this.directActive = false;
        this.state.status = 'ended';
        this.state.paused = true;
        this.pushState();
        this.stopDirectPoll();
        if (this.onPlaybackIdle) {
          try { this.onPlaybackIdle(); } catch { /* ignore */ }
        }
        return;
      }
      if (st.state === 'playing') {
        const nextStatus: 'paused' | 'playing' = st.paused ? 'paused' : 'playing';
        const nextDur = st.duration > 0 ? st.duration : (this.state.durationSec ?? 0);
        const nextRate = st.lockedSampleRate > 0 ? st.lockedSampleRate : 0;
        const stateChanged = nextStatus !== this.lastDirectStatus
          || st.paused !== this.lastDirectPaused
          || Math.abs(nextDur - this.lastDirectDur) > 0.25
          || nextRate !== this.lastDirectRate;
        this.state.status = nextStatus;
        this.state.currentAo = 'usb-direct';
        if (st.lockedSampleRate > 0) {
          this.state.audioParams = {
            samplerate: st.inSampleRate || st.lockedSampleRate,
            channelCount: st.inChannels || 2,
            channels: 'stereo',
            format: st.inFormat || `s${st.inBits || 16}`,
          };
          this.state.audioOutParams = {
            samplerate: st.lockedSampleRate,
            channelCount: st.inChannels || 2,
            channels: 'stereo',
            format: st.outFormat || `s${st.outBits || 16}`,
          };
        }
        if (stateChanged) {
          this.lastDirectStatus = nextStatus;
          this.lastDirectPaused = st.paused;
          this.lastDirectDur = nextDur;
          this.lastDirectRate = nextRate;
          this.pushState();
        }
        this.pushClock('tick');
      }
    }, 300);
  }

  getCapabilities(): NativeCapabilities {
    try {
      return foliaNative.getNativeCapabilities();
    } catch (err) {
      return {
        mpvLoaded: false,
        mnnLoaded: false,
        mnnIsa: 'unavailable',
        mpvError: String(err),
        mnnError: String(err),
        ffmpegLoaded: false,
        ffmpegVersion: '',
      };
    }
  }

  private computeEffectiveVolume(): number {
    const base = this.config.softwareVolume ? (this.config.volume ?? 100) : 100;
    const db = this.config.replayGainDb ?? 0;
    if (this.config.replayGainMode && this.config.replayGainMode !== 'off' && Number.isFinite(db) && db !== 0) {
      const clampedDb = Math.max(-18, Math.min(12, db));
      // mpv 的 volume 属性遵循立方缩放，与桌面端 mpvSession.cjs 保持完全一致
      const factor = Math.cbrt(Math.pow(10, clampedDb / 20));
      return Math.max(0, Math.min(150, Math.round(base * factor * 10) / 10));
    }
    return base;
  }

  private ensureEngine(): boolean {
    if (this.handle) return true;
    const h: Object | null = foliaNative.mpvCreate();
    if (!h) {
      console.error('[FoliaHifi] mpvCreate returned null');
      return false;
    }
    this.handle = h;
    foliaNative.mpvSetOption(h, 'ao', 'ohaudio');
    foliaNative.mpvSetOption(h, 'audio-client-name', 'Folia Mobile HiFi');
    foliaNative.mpvSetOption(h, 'idle', 'yes');
    foliaNative.mpvSetOption(h, 'keep-open', 'yes');
    foliaNative.mpvSetOption(h, 'volume-max', '150');
    foliaNative.mpvSetOption(h, 'tls-verify', 'no');
    foliaNative.mpvSetOption(h, 'network-timeout', '20');
    foliaNative.mpvSetOption(h, 'video', 'no');
    foliaNative.mpvSetOption(h, 'vid', 'no');
    foliaNative.mpvSetOption(h, 'audio-display', 'no');
    foliaNative.mpvSetOption(h, 'replaygain', mapReplayGainToMpv(this.config.replayGainMode));
    foliaNative.mpvSetOption(h, 'volume', String(this.computeEffectiveVolume()));
    foliaNative.mpvSetOption(h, 'mute', this.config.muted ? 'yes' : 'no');

    const rc: number = foliaNative.mpvInit(h, (eventJson: string) => {
      this.handleMpvEvent(eventJson);
    });
    console.info(`[FoliaHifi] mpvInit rc=${rc}`);
    if (rc < 0) {
      foliaNative.mpvDestroy(h);
      this.handle = null;
      this.state.processRunning = false;
      this.state.status = 'error';
      this.state.errorCode = 'MPV_SPAWN_FAILED';
      this.pushState();
      return false;
    }

    this.state.processRunning = true;
    this.state.currentAo = 'ohaudio';
    foliaNative.mpvObserve(h, 1, 'time-pos');
    foliaNative.mpvObserve(h, 2, 'duration');
    foliaNative.mpvObserve(h, 3, 'pause');
    foliaNative.mpvObserve(h, 4, 'eof-reached');
    foliaNative.mpvObserve(h, 5, 'audio-out-params');
    foliaNative.mpvObserve(h, 6, 'audio-params');
    return true;
  }

  private pushState(): void {
    this.seq += 1;
    this.state.seq = this.seq;
    this.emit('hifi:state', JSON.stringify(this.state));
  }

  private pushClock(reason: 'tick' | 'seek' | 'pause' | 'resume' | 'load'): void {
    const now = Date.now();
    if (reason === 'tick' && now - this.lastClockTickAt < 200) {
      return;
    }
    this.lastClockTickAt = now;
    this.clockSeq += 1;
    this.emit('hifi:clock', JSON.stringify({
      trackKey: this.state.trackKey,
      positionSec: this.state.positionSec,
      paused: this.state.paused,
      reason,
      seq: this.clockSeq,
      sampledAtMs: now,
    }));
  }

  private parseAudioParams(data: Object): MobileHifiAudioParams {
    const p = data as Record<string, Object>;
    return {
      samplerate: typeof p['samplerate'] === 'number' ? (p['samplerate'] as number) : 0,
      channelCount: typeof p['channel-count'] === 'number' ? (p['channel-count'] as number) : 2,
      channels: typeof p['channels'] === 'string' ? (p['channels'] as string) : 'stereo',
      format: typeof p['format'] === 'string' ? (p['format'] as string) : '',
    };
  }

  private handleMpvEvent(eventJson: string): void {
    if (this.directActive) return;
    try {
      const ev = JSON.parse(eventJson) as Record<string, Object>;
      const type = String(ev['event'] ?? '');
      if (type === 'property-change') {
        const name = String(ev['name'] ?? '');
        const data = ev['data'];
        if (name === 'time-pos' && typeof data === 'number') {
          this.state.positionSec = data;
          this.pushClock('tick');
        } else if (name === 'duration' && typeof data === 'number') {
          this.state.durationSec = data;
          this.pushState();
        } else if (name === 'pause' && typeof data === 'boolean') {
          this.state.paused = data;
          if (!data || (this.state.status !== 'ended' && this.state.status !== 'idle')) {
            this.state.status = data ? 'paused' : 'playing';
          }
          this.pushState();
          this.pushClock(data ? 'pause' : 'resume');
        } else if (name === 'eof-reached' && data === true) {
          if (this.state.durationSec !== null && this.state.durationSec > 0) {
            this.state.positionSec = this.state.durationSec;
          }
          this.state.status = 'ended';
          this.state.paused = true;
          this.pushState();
          if (this.onPlaybackIdle) {
            try { this.onPlaybackIdle(); } catch { /* ignore */ }
          }
        } else if (name === 'audio-params' && data && typeof data === 'object') {
          this.state.audioParams = this.parseAudioParams(data);
          this.pushState();
        } else if (name === 'audio-out-params' && data && typeof data === 'object') {
          this.state.audioOutParams = this.parseAudioParams(data);
          this.pushState();
        }
      } else if (type === 'file-loaded') {
        this.state.status = this.state.paused ? 'paused' : 'playing';
        if (this.onDebugLog) {
          this.onDebugLog(`[FoliaHifi] file-loaded track=${this.state.trackKey ?? ''}`);
        }
        this.pushState();
        this.pushClock('load');
      } else if (type === 'end-file') {
        const reason = Number(ev['reason'] ?? -1);
        const errCode = Number(ev['error'] ?? 0);
        if (this.onDebugLog) {
          this.onDebugLog(`[FoliaHifi] end-file reason=${reason} err=${errCode} track=${this.state.trackKey ?? ''}`);
        }
        // mpv end-file reason: 0=EOF, 2=STOP(含 loadfile replace 卸载旧曲), 3=QUIT, 4=ERROR, 5=REDIRECT
        if (reason === 2 || reason === 3) {
          return;
        }
        if (reason === 4 || errCode < 0) {
          this.state.status = 'error';
          this.state.paused = true;
          this.state.errorCode = 'LOAD_FAILED';
          this.pushState();
          this.emit('hifi:error', JSON.stringify({
            code: 'LOAD_FAILED',
            trackKey: this.state.trackKey,
            detail: `mpv end-file reason=${reason} error=${errCode}`,
            fatal: true,
          }));
          if (this.onPlaybackIdle) {
            try { this.onPlaybackIdle(); } catch { /* ignore */ }
          }
        }
      } else if (type === 'log-message') {
        const lv = String(ev['level'] ?? '');
        if (lv === 'error' || lv === 'fatal' || lv === 'warn') {
          const line = `[FoliaHifi:${String(ev['prefix'] ?? '')}:${lv}] ${String(ev['text'] ?? '')}`;
          console.error(line);
          if (this.onDebugLog) this.onDebugLog(line);
        }
      }
    } catch {
      // ignore malformed event JSON
    }
  }

  configure(cfg: MobileHifiConfig): void {
    if (cfg.volume !== undefined) {
      this.config.volume = Math.max(0, Math.min(100, cfg.volume));
      this.state.volume = this.config.volume;
    }
    if (cfg.muted !== undefined) this.config.muted = cfg.muted;
    if (cfg.softwareVolume !== undefined) this.config.softwareVolume = cfg.softwareVolume;
    if (cfg.exclusive !== undefined) {
      this.config.exclusive = cfg.exclusive;
      this.state.exclusive = cfg.exclusive;
    }
    if (cfg.audioDevice !== undefined) {
      const changed = cfg.audioDevice !== this.config.audioDevice;
      this.config.audioDevice = cfg.audioDevice;
      this.state.audioDevice = cfg.audioDevice;
      if (changed && this.usbDac && !cfg.audioDevice.startsWith('usb-uac2/')) {
        this.usbDac.selectOutputDevice(cfg.audioDevice);
      }
    }
    if (cfg.replayGainMode !== undefined) {
      this.config.replayGainMode = cfg.replayGainMode;
      this.state.replayGainMode = cfg.replayGainMode;
      this.state.replayGainBackend = cfg.replayGainMode === 'off' ? 'off' : 'mpv-tags';
    }
    if (cfg.replayGainDb !== undefined) {
      this.config.replayGainDb = cfg.replayGainDb;
      this.state.replayGainDb = cfg.replayGainDb;
    }
    if (this.config.replayGainMode && this.config.replayGainMode !== 'off' && (this.config.replayGainDb ?? 0) !== 0) {
      this.state.replayGainBackend = 'mpv-volume';
    }
    if (this.handle) {
      const effVol = cfg.forceLiveVolume
        ? Math.max(0, Math.min(100, Math.round(Math.cbrt(Math.max(0, Math.min(100, this.config.volume ?? 100)) / 100) * 100)))
        : this.computeEffectiveVolume();
      foliaNative.mpvSetPropAsync(this.handle, 'volume', String(effVol));
      foliaNative.mpvSetPropAsync(this.handle, 'mute', this.config.muted ? 'yes' : 'no');
      foliaNative.mpvSetPropAsync(this.handle, 'replaygain', mapReplayGainToMpv(this.config.replayGainMode));
    }
    // 硬件音量 0..100 由渲染端 useUsbHwVolumeStore 与 Index.ets usb:hid 桥以线性百分比直控，
    // 避免 configure() 中 mpv 立方根曲线/默认 100 覆盖或炸耳 W2-ACG。
    this.pushState();
  }

  load(req: MobileHifiLoadReq): boolean {
    this.state.durationSec = null;
    this.state.audioParams = null;
    this.state.audioOutParams = null;
    if (this.usbDac && this.usbDac.isDirectModeEnabled() && this.usbDac.isOpen() && req.url) {
      if (this.handle) {
        foliaNative.mpvCommand(this.handle, ['stop']);
      }
      this.state.trackKey = req.trackKey;
      this.state.songKey = req.songKey ?? req.trackKey;
      this.state.sourceKind = req.sourceKind ?? 'navidrome';
      this.state.localSourceKey = req.localSourceKey ?? null;
      this.state.status = 'loading';
      this.state.errorCode = null;
      this.state.positionSec = req.startSec ?? 0;
      this.state.paused = req.paused === true;
      this.state.loopFile = req.loopFile === true;
      this.pushState();
      const hdrJson = req.headers ? JSON.stringify(req.headers) : '';
      const okDirect = this.usbDac.directPlayUrl(req.url, hdrJson, req.startSec ?? 0);
      if (okDirect) {
        this.directActive = true;
        this.lastDirectReq = req;
        this.usbDac.directSetLoop(req.loopFile === true);
        if (req.paused) this.usbDac.directSetPaused(true);
        this.startDirectPoll();
        return true;
      }
      this.directActive = false;
      this.lastDirectReq = null;
      this.stopDirectPoll();
      if (this.onDebugLog) this.onDebugLog('[FoliaHifi] USB direct start failed, falling back to ohaudio/mpv');
    } else if (this.directActive) {
      this.usbDac?.directStop();
      this.directActive = false;
      this.lastDirectReq = null;
      this.stopDirectPoll();
    }

    return this.loadMpvFallback(req);
  }

  private loadMpvFallback(req: MobileHifiLoadReq): boolean {
    if (!this.ensureEngine() || !this.handle) return false;
    this.state.trackKey = req.trackKey;
    this.state.songKey = req.songKey ?? req.trackKey;
    this.state.sourceKind = req.sourceKind ?? 'navidrome';
    this.state.localSourceKey = req.localSourceKey ?? null;
    this.state.status = 'loading';
    this.state.errorCode = null;
    this.state.positionSec = req.startSec ?? 0;
    this.state.paused = req.paused === true;
    this.state.loopFile = req.loopFile === true;
    this.pushState();

    const pairs: string[] = [];
    if (req.headers) {
      const keys = Object.keys(req.headers);
      for (let i = 0; i < keys.length; i++) {
        pairs.push(`${keys[i]}: ${req.headers[keys[i]]}`);
      }
    }
    // 无论本首是否带自定义头，都必须显式覆盖/清空，防止上一首 Cookie/Referer 污染后续曲目
    foliaNative.mpvSetPropAsync(this.handle, 'http-header-fields', pairs.join(','));

    foliaNative.mpvSetPropAsync(this.handle, 'loop-file', req.loopFile ? 'inf' : 'no');
    // 在 loadfile 前先下发 pause，避免暂停载入时先瞬时出声再静音
    foliaNative.mpvSetPropAsync(this.handle, 'pause', req.paused ? 'yes' : 'no');
    if (req.startSec && req.startSec > 0) {
      foliaNative.mpvCommand(this.handle, ['loadfile', req.url, 'replace', '-1', `start=${req.startSec}`]);
    } else {
      foliaNative.mpvCommand(this.handle, ['loadfile', req.url, 'replace']);
    }
    return true;
  }

  play(): void {
    if (this.directActive && this.usbDac) {
      this.state.paused = false;
      this.state.status = 'playing';
      this.usbDac.directSetPaused(false);
      this.pushState();
      return;
    }
    if (this.handle) {
      this.state.paused = false;
      this.state.status = 'playing';
      foliaNative.mpvSetPropAsync(this.handle, 'pause', 'no');
      this.pushState();
    }
  }

  pause(): void {
    if (this.directActive && this.usbDac) {
      this.state.paused = true;
      this.usbDac.directSetPaused(true);
      this.pushState();
      return;
    }
    if (this.handle) {
      this.state.paused = true;
      foliaNative.mpvSetPropAsync(this.handle, 'pause', 'yes');
      this.pushState();
    }
  }

  seek(sec: number): void {
    const safe = Math.max(0, sec);
    if (this.directActive && this.usbDac) {
      this.state.positionSec = safe;
      this.usbDac.directSeek(safe);
      this.pushClock('seek');
      return;
    }
    if (this.handle) {
      this.state.positionSec = safe;
      foliaNative.mpvCommand(this.handle, ['seek', String(safe), 'absolute']);
      this.pushClock('seek');
    }
  }

  stop(): void {
    if (this.directActive && this.usbDac) {
      this.usbDac.directStop();
      this.directActive = false;
      this.stopDirectPoll();
    }
    if (this.handle) {
      foliaNative.mpvCommand(this.handle, ['stop']);
    }
    this.state.status = 'idle';
    this.state.trackKey = null;
    this.state.songKey = null;
    this.state.positionSec = 0;
    this.state.durationSec = null;
    this.state.paused = true;
    this.pushState();
  }

  setLoopFile(loop: boolean): void {
    this.state.loopFile = loop;
    if (this.directActive && this.usbDac) {
      this.usbDac.directSetLoop(loop);
    }
    if (this.handle) {
      foliaNative.mpvSetPropAsync(this.handle, 'loop-file', loop ? 'inf' : 'no');
    }
    this.pushState();
  }

  isPlaying(): boolean {
    if (this.directActive && !this.state.paused && (this.state.status === 'playing' || this.state.status === 'loading')) {
      return true;
    }
    return this.handle !== null
      && !this.state.paused
      && (this.state.status === 'playing' || this.state.status === 'loading');
  }

  getSnapshot(): MobileHifiEngineState {
    return this.state;
  }

  destroy(): void {
    this.stopDirectPoll();
    if (this.directActive && this.usbDac) {
      this.usbDac.directStop();
      this.directActive = false;
    }
    if (this.handle) {
      foliaNative.mpvDestroy(this.handle);
      this.handle = null;
    }
    this.state.processRunning = false;
    this.state.status = 'stopped';
  }
}
