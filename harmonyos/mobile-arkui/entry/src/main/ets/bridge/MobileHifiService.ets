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

export interface MobileHifiNextState {
  trackKey: string;
  songKey: string;
  sourceKind: 'local' | 'navidrome';
  localSourceKey: string | null;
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
  next: MobileHifiNextState | null;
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
  private directStarting: boolean = false;
  private lastDirectReq: MobileHifiLoadReq | null = null;
  private lastLoadReq: MobileHifiLoadReq | null = null;
  private handoffSeq: number = 0;
  private directPollTimer: number = -1;
  private lastDirectStatus: string = '';
  private lastDirectPaused: boolean = true;
  private lastDirectDur: number = 0;
  private lastDirectRate: number = 0;
  private directPlayingLogged: boolean = false;
  private directStatsTicks: number = 0;
  private directErrLogged: boolean = false;
  private lastLoggedUnderruns: number = 0;
  private lastLoggedZeroPkts: number = 0;
  private lastLoggedIsoErrs: number = 0;
  private lastSpikeLogAt: number = 0;
  private pendingLoads: number = 0;
  private activeEntryId: number = 0;
  private pendingSeekSec: number = -1;
  private seekInFlight: boolean = false;
  private nextReq: MobileHifiLoadReq | null = null;
  private liveVolumeOverride: boolean = false;
  private initializedDirectUsb: boolean = false;
  private initializedFifoPath: string = '';
  private lastDirectConfiguredRateHz: number = 0;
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

  private unblockFifoIfDirect(discard: boolean, durationMs: number = 220): void {
    if (this.initializedDirectUsb && this.usbDac) {
      this.usbDac.unblockDirectFifo(discard, durationMs);
    }
  }

  private selectTargetRate(detectedRateHz: number): number {
    const supported = this.usbDac ? this.usbDac.getDirectSupportedRates() : [];
    if (supported.length === 0) return detectedRateHz > 0 ? detectedRateHz : 48000;
    if (supported.indexOf(detectedRateHz) >= 0) return detectedRateHz;
    const is441 = (detectedRateHz % 11025) === 0;
    let best = supported[0];
    let bestDiff = 100000000;
    for (let i = 0; i < supported.length; i++) {
      const r = supported[i];
      const sameFam = ((r % 11025) === 0) === is441;
      const diff = Math.abs(r - detectedRateHz) + (sameFam ? 0 : 500000);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = r;
      }
    }
    return best;
  }

  private syncDirectUsbSampleRate(detectedRateHz: number): void {
    if (!this.initializedDirectUsb || detectedRateHz <= 0 || !this.usbDac || !this.usbDac.isDirectUacReady()) return;
    const matched = this.selectTargetRate(detectedRateHz);
    if (matched <= 0) return;
    if (matched !== this.lastDirectConfiguredRateHz) {
      const actual = this.usbDac.configureDirectStream(matched, 2, 32);
      const lockedRate = actual > 0 ? actual : matched;
      this.lastDirectConfiguredRateHz = lockedRate;
      const stats = this.usbDac.getDirectUacStats();
      if (this.onDebugLog) {
        this.onDebugLog(`[FoliaHifi] Sonora UAC rate locked: in=${detectedRateHz}Hz -> dac=${lockedRate}Hz (alt=${stats.activeAlt}, ${stats.subslotSize}B/${stats.bitResolution}b)`);
      }
      this.state.currentAo = 'usb-direct';
      this.state.audioOutParams = {
        samplerate: lockedRate,
        channelCount: 2,
        channels: 'stereo',
        format: 's32',
      };
      if (this.handle && detectedRateHz !== lockedRate) {
        this.unblockFifoIfDirect(true, 220);
        foliaNative.mpvSetPropAsync(this.handle, 'audio-samplerate', String(lockedRate));
      }
    }
  }

  handleDirectModeEnabled(): void {
    if (this.directActive || this.directStarting || this.initializedDirectUsb) return;
    if (!this.usbDac || !this.usbDac.isDirectModeEnabled()) return;
    if (!this.wantsUsbDirect(this.config.audioDevice)) return;
    if (!this.usbDac.isDirectUacReady()) {
      return;
    }
    const req = this.lastLoadReq;
    if (!req || !req.url) return;
    if (this.state.status !== 'playing' && this.state.status !== 'paused' && this.state.status !== 'loading') return;
    if (this.state.trackKey !== req.trackKey) return;
    const resumePos = Math.max(0, this.state.positionSec);
    const resumePaused = this.state.paused;
    const resumeLoop = this.state.loopFile;
    if (this.onDebugLog) {
      this.onDebugLog(`[FoliaHifi] live handoff ohaudio/mpv -> mpv-sonora-uac track=${req.trackKey} pos=${resumePos.toFixed(2)}s paused=${String(resumePaused)}`);
    }
    this.load({
      trackKey: req.trackKey,
      songKey: req.songKey,
      sourceKind: req.sourceKind,
      localSourceKey: req.localSourceKey,
      localAudioId: req.localAudioId,
      url: req.url,
      headers: req.headers,
      startSec: resumePos,
      paused: resumePaused,
      loopFile: resumeLoop,
    });
  }

  handleDirectModeDisabled(): void {
    if (this.initializedDirectUsb) {
      const fallbackReq = this.lastLoadReq;
      const resumePos = Math.max(0, this.state.positionSec);
      const resumePaused = this.state.paused;
      const resumeLoop = this.state.loopFile;
      const wasActive = this.state.status === 'playing' || this.state.status === 'loading' || this.state.status === 'paused';
      if (this.usbDac) {
        this.usbDac.setDirectStreaming(false);
        this.usbDac.unblockDirectFifo(true, 400);
        this.usbDac.setExclusiveAudioSession(false);
      }
      if (this.handle) {
        foliaNative.mpvDestroy(this.handle);
        this.handle = null;
      }
      this.initializedDirectUsb = false;
      this.initializedFifoPath = '';
      this.lastDirectConfiguredRateHz = 0;
      if (wasActive && fallbackReq && fallbackReq.url) {
        if (this.onDebugLog) {
          this.onDebugLog(`[FoliaHifi] live handoff mpv-sonora-uac -> ohaudio/mpv track=${fallbackReq.trackKey} pos=${resumePos.toFixed(2)}s paused=${String(resumePaused)}`);
        }
        this.loadMpvFallback({
          trackKey: fallbackReq.trackKey,
          songKey: fallbackReq.songKey,
          sourceKind: fallbackReq.sourceKind,
          localSourceKey: fallbackReq.localSourceKey,
          localAudioId: fallbackReq.localAudioId,
          url: fallbackReq.url,
          headers: fallbackReq.headers,
          startSec: resumePos,
          paused: resumePaused,
          loopFile: resumeLoop,
        });
        return;
      }
      if (wasActive) {
        this.state.status = 'idle';
        this.state.paused = true;
        this.pushState();
        if (this.onPlaybackIdle) {
          try { this.onPlaybackIdle(); } catch { /* ignore */ }
        }
      }
      return;
    }
    if (!this.directActive && !this.directStarting) return;
    const fallbackReq = this.lastDirectReq ?? this.lastLoadReq;
    const resumePos = Math.max(0, this.state.positionSec);
    const resumePaused = this.state.paused;
    const resumeLoop = this.state.loopFile;
    const wasActiveStatus = this.state.status === 'playing' || this.state.status === 'loading' || this.state.status === 'paused';
    const mySeq = ++this.handoffSeq;
    this.directActive = false;
    this.directStarting = false;
    this.lastDirectReq = null;
    this.stopDirectPoll();
    if (wasActiveStatus && fallbackReq && fallbackReq.url) {
      if (this.onDebugLog) {
        this.onDebugLog(`[FoliaHifi] live handoff usb-direct -> ohaudio/mpv track=${fallbackReq.trackKey} pos=${resumePos.toFixed(2)}s paused=${String(resumePaused)}`);
      }
      // Wait for setDirectMode(false) to finish stopping ISO and releasing AC before starting ohaudio/mpv
      this.loadMpvFallbackWithRelease(fallbackReq, resumePos, resumePaused, resumeLoop, mySeq, false);
      return;
    }
    if (wasActiveStatus) {
      this.state.status = 'idle';
      this.state.paused = true;
      this.pushState();
      if (this.onPlaybackIdle) {
        try { this.onPlaybackIdle(); } catch { /* ignore */ }
      }
    }
  }

  private loadMpvFallbackWithRelease(
    req: MobileHifiLoadReq,
    startSec: number,
    paused: boolean,
    loopFile: boolean,
    mySeq: number,
    releaseAcNow: boolean
  ): void {
    this.state.currentAo = 'ohaudio';
    this.state.trackKey = req.trackKey;
    this.state.songKey = req.songKey ?? req.trackKey;
    this.state.sourceKind = req.sourceKind ?? 'navidrome';
    this.state.localSourceKey = req.localSourceKey ?? null;
    this.state.status = 'loading';
    this.state.errorCode = null;
    this.state.positionSec = startSec;
    this.state.paused = paused;
    this.state.loopFile = loopFile;
    this.pushState();
    if (releaseAcNow && this.usbDac) {
      this.usbDac.directStop();
      this.usbDac.claimAudioControl(false);
    }
    void (async (): Promise<void> => {
      if (this.usbDac) {
        const maxWait = releaseAcNow ? 250 : 350;
        for (let waited = 0; waited < maxWait; waited += 25) {
          if (this.handoffSeq !== mySeq || this.directActive || this.directStarting) return;
          const ds = this.usbDac.getDirectStatus();
          if (!ds || (!ds.asClaimed && !ds.acClaimed)) break;
          await new Promise<void>((r: () => void) => { setTimeout(r, 25); });
        }
        if (!releaseAcNow && this.handoffSeq === mySeq && !this.directActive && !this.directStarting && this.usbDac.isAcClaimed()) {
          this.usbDac.claimAudioControl(false);
        }
      }
      if (this.handoffSeq !== mySeq || this.directActive || this.directStarting) return;
      if (this.usbDac && this.config.audioDevice && !this.wantsUsbDirect(this.config.audioDevice)) {
        this.usbDac.selectOutputDevice(this.config.audioDevice);
      }
      this.loadMpvFallback({
        trackKey: req.trackKey,
        songKey: req.songKey,
        sourceKind: req.sourceKind,
        localSourceKey: req.localSourceKey,
        localAudioId: req.localAudioId,
        url: req.url,
        headers: req.headers,
        startSec,
        paused,
        loopFile,
      });
    })();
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
    this.directPlayingLogged = false;
    this.directStatsTicks = 0;
    this.directErrLogged = false;
    this.lastLoggedUnderruns = 0;
    this.lastLoggedZeroPkts = 0;
    this.lastLoggedIsoErrs = 0;
    this.lastSpikeLogAt = 0;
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
        const myTrackKey = this.state.trackKey;
        this.directActive = false;
        this.lastDirectReq = null;
        this.stopDirectPoll();
        if (this.usbDac) {
          this.usbDac.directStop();
          this.usbDac.claimAudioControl(false);
        }
        if (fallbackReq && this.ensureEngine() && this.handle) {
          if (this.onDebugLog) this.onDebugLog(`[FoliaHifi] auto-fallback to ohaudio/mpv at ${resumePos.toFixed(1)}s`);
          void (async (): Promise<void> => {
            if (this.usbDac) {
              for (let waited = 0; waited < 250; waited += 25) {
                if (this.state.trackKey !== myTrackKey || this.directActive) return;
                const ds = this.usbDac.getDirectStatus();
                if (!ds || (!ds.asClaimed && !ds.acClaimed)) break;
                await new Promise<void>((r: () => void) => { setTimeout(r, 25); });
              }
            }
            if (this.state.trackKey !== myTrackKey || this.directActive) return;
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
          })();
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
        if (this.onDebugLog) {
          this.onDebugLog(`[FoliaHifi] USB direct transitioned to ${st.state} pos=${st.timePos.toFixed(2)}s ur=${st.underruns} zero=${st.zeroFillPkts ?? 0} decErr=${st.decReadErrCount ?? 0}`);
        }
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
        if (this.onDebugLog) {
          this.onDebugLog(`[FoliaHifi] USB direct EOF pos=${st.timePos.toFixed(2)}s dur=${st.duration.toFixed(2)}s ur=${st.underruns} zero=${st.zeroFillPkts ?? 0} decErr=${st.decReadErrCount ?? 0}`);
        }
        if (this.usbDac) {
          this.usbDac.directStop();
        }
        this.directActive = false;
        this.lastLoadReq = null;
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
        if (!this.directPlayingLogged) {
          this.directPlayingLogged = true;
          if (this.onDebugLog) {
            this.onDebugLog(
              `[FoliaHifi] USB direct PLAYING: codec=${st.codec} in=${st.inSampleRate}Hz/${st.inBits}b(${st.inFormat}) -> locked=${st.lockedSampleRate}Hz/${st.outBits}b(${st.outFormat}) alt=${st.activeAlt} sub=${st.subslotSize ?? 0}B/${st.bitResolution ?? 0}b bm=0x${(st.bmFormats ?? 0).toString(16)} ep=0x${(st.outEp ?? 0).toString(16)} mp=${st.outMaxPacket ?? 0} iv=${st.outInterval ?? 0} spd=${st.usbSpeed ?? -1} hs=${String(st.isHighSpeed === true)} caps=0x${(st.usbCaps ?? 0).toString(16)} urb=${st.urbCount ?? 0}x${st.urbPkts ?? 0} mem=${st.isoMemMode ?? ''} pps=${st.pktsPerSec ?? 0} fbEp=0x${(st.fbEp ?? 0).toString(16)} fu=[${st.fuReadback ?? ''}] alts=[${st.altSummary ?? ''}] prevSr=${st.prevSampleRate ?? 0} clkV=${st.clockValid ?? -1} mmE=${st.mmapErrno ?? 0} topo=[${st.acTopoSummary ?? ''}]`
            );
          }
        }
        this.directStatsTicks += 1;
        const isoErrs = (st.isoUrbErrCount ?? 0) + (st.isoPktErrCount ?? 0);
        const zeroPktsNow = st.zeroFillPkts ?? 0;
        const shouldLogPeriodic = this.directStatsTicks === 7
          || this.directStatsTicks === 20
          || (this.directStatsTicks > 20 && (this.directStatsTicks - 20) % 30 === 0);
        const nowMs = Date.now();
        const hasSpike = (st.underruns - this.lastLoggedUnderruns) >= 20
          || (zeroPktsNow - this.lastLoggedZeroPkts) >= 20
          || (isoErrs > this.lastLoggedIsoErrs);
        const shouldLogSpike = hasSpike && (nowMs - this.lastSpikeLogAt >= 2000);
        if (this.onDebugLog && (shouldLogPeriodic || shouldLogSpike)) {
          if (shouldLogSpike) this.lastSpikeLogAt = nowMs;
          this.lastLoggedUnderruns = st.underruns;
          this.lastLoggedZeroPkts = zeroPktsNow;
          this.lastLoggedIsoErrs = isoErrs;
          if (isoErrs > 0) this.directErrLogged = true;
          this.onDebugLog(
            `[FoliaHifi] USB direct stats: pos=${st.timePos.toFixed(2)}s isoPkts=${st.isoPacketsSent} urbs=${st.isoUrbsCompleted ?? 0} urbErr=${st.isoUrbErrCount ?? 0} pktOk=${st.isoPktOkCount ?? 0} pktErr=${st.isoPktErrCount ?? 0} lastUrbSt=${st.lastIsoUrbStatus ?? 0} lastPktSt=${st.lastIsoPktStatus ?? 0} act=${st.lastIsoActualLen ?? 0}/${st.lastIsoReqLen ?? 0} urbAct=${st.lastUrbTotalActual ?? 0}/${st.lastUrbTotalReq ?? 0} sf=${st.lastIsoStartFrame ?? 0} underruns=${st.underruns} zeroPkts=${zeroPktsNow} ringB=${st.ringAvailBytes ?? 0} fb=${st.fbPackets}/${st.fbErrCount ?? 0}(st=${st.lastFbStatus ?? 0}) fbHz=${st.fbRateHz.toFixed(1)} decFrames=${st.decFramesDecoded ?? 0} decErr=${st.decReadErrCount ?? 0} peak=${st.pcmPeakAbs ?? 0} isoPeak=${st.isoPeakAbs ?? 0} livePeak=${st.recentIsoPeakAbs ?? 0} isoHex=${st.isoSampleHex ?? ''} paused=${String(st.paused)}`
          );
        }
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

  handleDirectUnplugged(): void {
    if (!this.initializedDirectUsb) return;
    if (this.onDebugLog) {
      this.onDebugLog(`[FoliaHifi] Sonora UAC unplugged -> pausing & tearing down ao=pcm mpv pos=${this.state.positionSec.toFixed(2)}s`);
    }
    if (this.usbDac) {
      this.usbDac.setDirectStreaming(false);
      this.usbDac.setExclusiveAudioSession(false);
    }
    if (this.handle) {
      foliaNative.mpvDestroy(this.handle);
      this.handle = null;
    }
    this.initializedDirectUsb = false;
    this.initializedFifoPath = '';
    this.lastDirectConfiguredRateHz = 0;
    this.state.processRunning = false;
    this.state.paused = true;
    if (this.state.status === 'playing' || this.state.status === 'loading') {
      this.state.status = 'paused';
    }
    this.state.currentAo = 'ohaudio';
    this.pushState();
    this.pushClock('pause');
    if (this.onPlaybackIdle) {
      try { this.onPlaybackIdle(); } catch { /* ignore */ }
    }
  }

  private ensureEngine(wantDirectUsb: boolean = false): boolean {
    const fifoPath = wantDirectUsb && this.usbDac ? this.usbDac.getDirectFifoPath() : '';
    const effectiveDirect = wantDirectUsb && fifoPath.length > 0;
    if (this.handle) {
      if (this.initializedDirectUsb === effectiveDirect && (!effectiveDirect || this.initializedFifoPath === fifoPath)) {
        return true;
      }
      if (this.initializedDirectUsb && this.usbDac) {
        this.usbDac.setDirectStreaming(false);
        this.usbDac.unblockDirectFifo(true, 400);
      }
      foliaNative.mpvDestroy(this.handle);
      this.handle = null;
      this.initializedDirectUsb = false;
      this.initializedFifoPath = '';
      this.lastDirectConfiguredRateHz = 0;
    }
    const h: Object | null = foliaNative.mpvCreate();
    if (!h) {
      console.error('[FoliaHifi] mpvCreate returned null');
      return false;
    }
    this.handle = h;
    foliaNative.mpvSetOption(h, 'video', 'no');
    foliaNative.mpvSetOption(h, 'vid', 'no');
    foliaNative.mpvSetOption(h, 'vo', 'null');
    foliaNative.mpvSetOption(h, 'audio-display', 'no');
    foliaNative.mpvSetOption(h, 'audio-client-name', 'Folia-HiFi');
    foliaNative.mpvSetOption(h, 'tls-verify', 'no');
    foliaNative.mpvSetOption(h, 'network-timeout', '20');
    foliaNative.mpvSetOption(h, 'cache', 'yes');
    foliaNative.mpvSetOption(h, 'demuxer-max-bytes', '67108864');
    foliaNative.mpvSetOption(h, 'demuxer-max-back-bytes', '16777216');
    foliaNative.mpvSetOption(h, 'gapless-audio', 'yes');
    foliaNative.mpvSetOption(h, 'idle', 'yes');
    foliaNative.mpvSetOption(h, 'keep-open', 'yes');
    foliaNative.mpvSetOption(h, 'terminal', 'no');
    if (effectiveDirect && this.usbDac) {
      foliaNative.mpvSetOption(h, 'ao', 'pcm');
      foliaNative.mpvSetOption(h, 'ao-pcm-file', fifoPath);
      foliaNative.mpvSetOption(h, 'ao-pcm-waveheader', 'no');
      foliaNative.mpvSetOption(h, 'audio-buffer', '0.04');
      foliaNative.mpvSetOption(h, 'audio-channels', 'stereo');
      foliaNative.mpvSetOption(h, 'audio-format', 's32');
      foliaNative.mpvSetOption(h, 'audio-samplerate', '0');
      foliaNative.mpvSetOption(h, 'audio-exclusive', 'yes');
      foliaNative.mpvSetOption(h, 'audio-pitch-correction', 'no');
      foliaNative.mpvSetOption(h, 'dither-depth', 'no');
      foliaNative.mpvSetOption(h, 'replaygain', 'no');
      foliaNative.mpvSetOption(h, 'volume', '100');
      foliaNative.mpvSetOption(h, 'mute', 'no');
      const supported = this.usbDac.getDirectSupportedRates();
      const initRate = supported.indexOf(48000) >= 0 ? 48000 : (supported.length > 0 ? supported[0] : 48000);
      const actualInit = this.usbDac.configureDirectStream(initRate, 2, 32);
      this.lastDirectConfiguredRateHz = actualInit > 0 ? actualInit : initRate;
    } else {
      foliaNative.mpvSetOption(h, 'ao', 'ohaudio');
      foliaNative.mpvSetOption(h, 'volume-max', '150');
      foliaNative.mpvSetOption(h, 'audio-exclusive', this.config.exclusive ? 'yes' : 'no');
      foliaNative.mpvSetOption(h, 'replaygain', mapReplayGainToMpv(this.config.replayGainMode));
      foliaNative.mpvSetOption(h, 'volume', String(this.computeEffectiveVolume()));
      foliaNative.mpvSetOption(h, 'mute', this.config.muted ? 'yes' : 'no');
    }

    const rc: number = foliaNative.mpvInit(h, (eventJson: string) => {
      this.handleMpvEvent(eventJson);
    });
    if (this.onDebugLog) {
      this.onDebugLog(`[FoliaHifi] mpv initialized ao=${effectiveDirect ? 'pcm-sonora-uac' : 'ohaudio'} cache=64MB rc=${rc}`);
    }
    if (rc < 0) {
      foliaNative.mpvDestroy(h);
      this.handle = null;
      this.initializedDirectUsb = false;
      this.initializedFifoPath = '';
      this.lastDirectConfiguredRateHz = 0;
      this.state.processRunning = false;
      this.state.status = 'error';
      this.state.errorCode = 'MPV_SPAWN_FAILED';
      this.pushState();
      return false;
    }

    this.initializedDirectUsb = effectiveDirect;
    this.initializedFifoPath = effectiveDirect ? fifoPath : '';
    this.state.processRunning = true;
    this.state.currentAo = effectiveDirect ? 'usb-direct' : 'ohaudio';
    foliaNative.mpvObserve(h, 1, 'time-pos');
    foliaNative.mpvObserve(h, 2, 'duration');
    foliaNative.mpvObserve(h, 3, 'pause');
    foliaNative.mpvObserve(h, 4, 'eof-reached');
    foliaNative.mpvObserve(h, 5, 'audio-out-params');
    foliaNative.mpvObserve(h, 6, 'audio-params');
    foliaNative.mpvObserve(h, 7, 'paused-for-cache');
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
    if (this.directActive || this.directStarting) return;
    try {
      const ev = JSON.parse(eventJson) as Record<string, Object>;
      const type = String(ev['event'] ?? '');
      if (type === 'start-file') {
        const peid = Number(ev['playlist_entry_id'] ?? 0);
        if (peid > 0) this.activeEntryId = peid;
        if (this.pendingLoads > 0) {
          this.pendingLoads -= 1;
        } else if (this.nextReq) {
          const promoted = this.nextReq;
          this.nextReq = null;
          this.lastLoadReq = {
            trackKey: promoted.trackKey,
            songKey: promoted.songKey,
            sourceKind: promoted.sourceKind,
            localSourceKey: promoted.localSourceKey,
            localAudioId: promoted.localAudioId,
            url: promoted.url,
            headers: promoted.headers,
            startSec: 0,
            paused: false,
            loopFile: this.state.loopFile,
          };
          this.state.trackKey = promoted.trackKey;
          this.state.songKey = promoted.songKey ?? promoted.trackKey;
          this.state.sourceKind = promoted.sourceKind ?? 'navidrome';
          this.state.localSourceKey = promoted.localSourceKey ?? null;
          this.state.positionSec = 0;
          this.state.durationSec = null;
          this.state.next = null;
          this.pushState();
        }
        this.seekInFlight = false;
        return;
      }
      if (type === 'playback-restart') {
        this.seekInFlight = false;
        if (this.initializedDirectUsb) {
          const outSr = this.state.audioOutParams?.samplerate ?? 0;
          const inSr = this.state.audioParams?.samplerate ?? 0;
          this.syncDirectUsbSampleRate(outSr > 0 ? outSr : inSr);
        }
        this.pushClock('seek');
        return;
      }
      if (type === 'property-change') {
        const name = String(ev['name'] ?? '');
        const data = ev['data'];
        if (this.pendingLoads > 0 && (name === 'time-pos' || name === 'duration' || name === 'eof-reached')) {
          return;
        }
        if (name === 'time-pos' && typeof data === 'number') {
          if (this.seekInFlight) return;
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
          if (data && this.onPlaybackIdle) {
            try { this.onPlaybackIdle(); } catch { /* ignore */ }
          }
        } else if (name === 'eof-reached' && data === true) {
          this.lastLoadReq = null;
          if (this.initializedDirectUsb && this.usbDac) {
            this.usbDac.setDirectStreaming(false);
            this.usbDac.setExclusiveAudioSession(false);
          }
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
          if (this.initializedDirectUsb && this.state.audioParams.samplerate > 0 && !(this.state.audioOutParams && this.state.audioOutParams.samplerate > 0)) {
            this.syncDirectUsbSampleRate(this.state.audioParams.samplerate);
          }
          this.pushState();
        } else if (name === 'audio-out-params' && data && typeof data === 'object') {
          this.state.audioOutParams = this.parseAudioParams(data);
          if (this.initializedDirectUsb && this.state.audioOutParams.samplerate > 0) {
            this.syncDirectUsbSampleRate(this.state.audioOutParams.samplerate);
          }
          this.pushState();
        }
      } else if (type === 'file-loaded') {
        if (this.pendingLoads > 0) this.pendingLoads = 0;
        this.state.status = this.state.paused ? 'paused' : 'playing';
        if (this.onDebugLog) {
          this.onDebugLog(`[FoliaHifi] file-loaded track=${this.state.trackKey ?? ''}`);
        }
        if (this.initializedDirectUsb) {
          const outSr = this.state.audioOutParams?.samplerate ?? 0;
          const inSr = this.state.audioParams?.samplerate ?? 0;
          this.syncDirectUsbSampleRate(outSr > 0 ? outSr : inSr);
        }
        if (this.pendingSeekSec >= 0 && this.handle) {
          const targetSeek = this.pendingSeekSec;
          this.pendingSeekSec = -1;
          this.seekInFlight = true;
          this.state.positionSec = targetSeek;
          this.unblockFifoIfDirect(true, 260);
          if (this.initializedDirectUsb && this.usbDac) {
            this.usbDac.flushDirectPcm();
          }
          foliaNative.mpvCommand(this.handle, ['seek', targetSeek.toFixed(3), 'absolute', 'exact']);
        }
        this.pushState();
        this.pushClock('load');
      } else if (type === 'end-file') {
        const peid = Number(ev['playlist_entry_id'] ?? 0);
        if (this.pendingLoads > 0) {
          return;
        }
        if (this.activeEntryId > 0 && peid > 0 && peid !== this.activeEntryId) {
          return;
        }
        const reason = Number(ev['reason'] ?? -1);
        const errCode = Number(ev['error'] ?? 0);
        if (this.onDebugLog) {
          this.onDebugLog(`[FoliaHifi] end-file reason=${reason} err=${errCode} track=${this.state.trackKey ?? ''}`);
        }
        if (reason === 2 || reason === 3) {
          return;
        }
        if (reason === 4 || reason === 5 || errCode < 0) {
          this.lastLoadReq = null;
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
      const safePct = Math.max(0, Math.min(100, cfg.volume));
      if (cfg.forceLiveVolume) {
        this.liveVolumeOverride = true;
        this.config.volume = Math.max(0, Math.min(100, Math.round(Math.cbrt(safePct / 100) * 100)));
      } else {
        this.config.volume = safePct;
      }
      this.state.volume = this.config.volume;
    }
    if (cfg.muted !== undefined) this.config.muted = cfg.muted;
    if (cfg.softwareVolume !== undefined) {
      if (cfg.softwareVolume !== this.config.softwareVolume) {
        this.liveVolumeOverride = false;
      }
      this.config.softwareVolume = cfg.softwareVolume;
    }
    if (cfg.exclusive !== undefined) {
      this.config.exclusive = cfg.exclusive;
      this.state.exclusive = cfg.exclusive;
    }
    if (cfg.audioDevice !== undefined) {
      const changed = cfg.audioDevice !== this.config.audioDevice;
      this.config.audioDevice = cfg.audioDevice;
      this.state.audioDevice = cfg.audioDevice;
      if (changed && this.usbDac) {
        if (cfg.audioDevice.startsWith('usb-uac2/')) {
          const usbName = cfg.audioDevice.substring('usb-uac2/'.length);
          if (usbName && !this.usbDac.isDirectModeEnabled()) {
            void this.usbDac.setDirectMode(true, usbName);
          } else if (this.usbDac.isDirectModeEnabled() && this.usbDac.isOpen()) {
            this.handleDirectModeEnabled();
          }
        } else if (this.wantsUsbDirect(cfg.audioDevice)) {
          if (this.usbDac.isDirectModeEnabled() && this.usbDac.isOpen()) {
            this.handleDirectModeEnabled();
          } else {
            this.usbDac.selectOutputDevice(cfg.audioDevice);
          }
        } else if (this.directActive || this.directStarting) {
          const fallbackReq = this.lastDirectReq ?? this.lastLoadReq;
          const resumePos = Math.max(0, this.state.positionSec);
          const resumePaused = this.state.paused;
          const resumeLoop = this.state.loopFile;
          const mySeq = ++this.handoffSeq;
          this.directActive = false;
          this.directStarting = false;
          this.lastDirectReq = null;
          this.stopDirectPoll();
          this.usbDac.selectOutputDevice(cfg.audioDevice);
          if (fallbackReq && fallbackReq.url) {
            this.loadMpvFallbackWithRelease(fallbackReq, resumePos, resumePaused, resumeLoop, mySeq, true);
          } else {
            this.usbDac.directStop();
            this.usbDac.claimAudioControl(false);
          }
        } else {
          if (this.usbDac.isAcClaimed()) {
            this.usbDac.claimAudioControl(false);
          }
          this.usbDac.selectOutputDevice(cfg.audioDevice);
        }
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
    if (this.directActive && this.usbDac && cfg.muted !== undefined) {
      const st: Record<string, Object | boolean | number | string | null> = this.usbDac.getStatusSnapshot();
      const rawSysPct = st['sysVolPercent'];
      const pct: number = typeof rawSysPct === 'number' && rawSysPct >= 0 ? rawSysPct : Math.round(this.config.volume ?? 100);
      this.usbDac.setHardwareVolume(pct, cfg.muted);
    }
    if (this.handle) {
      if (this.initializedDirectUsb) {
        this.unblockFifoIfDirect(false, 180);
        foliaNative.mpvSetPropAsync(this.handle, 'volume', '100');
        foliaNative.mpvSetPropAsync(this.handle, 'mute', 'no');
        foliaNative.mpvSetPropAsync(this.handle, 'replaygain', 'no');
      } else {
        const effVol = (cfg.forceLiveVolume || this.liveVolumeOverride)
          ? Math.max(0, Math.min(100, Math.round(this.config.volume ?? 100)))
          : this.computeEffectiveVolume();
        foliaNative.mpvSetPropAsync(this.handle, 'volume', String(effVol));
        foliaNative.mpvSetPropAsync(this.handle, 'mute', this.config.muted ? 'yes' : 'no');
        foliaNative.mpvSetPropAsync(this.handle, 'replaygain', mapReplayGainToMpv(this.config.replayGainMode));
      }
    }
    this.pushState();
  }

  private wantsUsbDirect(deviceName: string | undefined): boolean {
    const d = (deviceName ?? 'auto').trim();
    return d === '' || d === 'auto' || d.startsWith('usb-uac2/') || /^ohaudio\/type:(?:22|25)\//.test(d);
  }

  load(req: MobileHifiLoadReq): boolean {
    const mySeq = ++this.handoffSeq;
    this.directStarting = false;
    this.lastLoadReq = req;
    this.nextReq = null;
    this.state.next = null;
    this.state.durationSec = null;
    this.state.audioParams = null;
    this.state.audioOutParams = null;
    this.pendingSeekSec = -1;
    this.seekInFlight = false;
    const allowUsbDirect = this.wantsUsbDirect(this.config.audioDevice);
    if (allowUsbDirect && this.usbDac && this.usbDac.isDirectModeEnabled() && this.usbDac.isDirectUacReady() && req.url) {
      if (!this.ensureEngine(true) || !this.handle) return false;
      this.pendingLoads += 1;
      if (this.onDebugLog) {
        this.onDebugLog(`[FoliaHifi] starting mpv-sonora-uac track=${req.trackKey} pos=${(req.startSec ?? 0).toFixed(2)}s`);
      }
      this.state.currentAo = 'usb-direct';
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

      this.usbDac.setExclusiveAudioSession(true);
      this.unblockFifoIfDirect(true, 320);
      this.usbDac.flushDirectPcm();
      this.usbDac.setDirectStreaming(req.paused !== true);

      const pairs: string[] = [];
      if (req.headers) {
        const keys = Object.keys(req.headers);
        for (let i = 0; i < keys.length; i++) {
          pairs.push(`${keys[i]}: ${req.headers[keys[i]]}`);
        }
      }
      foliaNative.mpvSetPropAsync(this.handle, 'audio-samplerate', '0');
      foliaNative.mpvSetPropAsync(this.handle, 'volume', '100');
      foliaNative.mpvSetPropAsync(this.handle, 'mute', 'no');
      foliaNative.mpvSetPropStringList(this.handle, 'http-header-fields', pairs);
      foliaNative.mpvSetPropAsync(this.handle, 'loop-file', req.loopFile ? 'inf' : 'no');
      foliaNative.mpvSetPropAsync(this.handle, 'pause', req.paused ? 'yes' : 'no');
      if (req.startSec && req.startSec > 0.2) {
        foliaNative.mpvCommand(this.handle, ['loadfile', req.url, 'replace', '-1', `start=${req.startSec}`]);
      } else {
        foliaNative.mpvCommand(this.handle, ['loadfile', req.url, 'replace']);
      }
      return true;
    }
    if (allowUsbDirect && this.usbDac && this.usbDac.isDirectModeEnabled() && this.usbDac.isOpen() && req.url) {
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
      if (this.onDebugLog) {
        this.onDebugLog(`[FoliaHifi] starting usb-direct track=${req.trackKey} pos=${(req.startSec ?? 0).toFixed(2)}s`);
      }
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

    if (this.usbDac && this.usbDac.isAcClaimed()) {
      if (this.onDebugLog) {
        this.onDebugLog(`[FoliaHifi] releasing USB AC before ohaudio/mpv load track=${req.trackKey}`);
      }
      this.loadMpvFallbackWithRelease(req, req.startSec ?? 0, req.paused === true, req.loopFile === true, mySeq, true);
      return true;
    }

    return this.loadMpvFallback(req);
  }

  private loadMpvFallback(req: MobileHifiLoadReq): boolean {
    if (!this.ensureEngine(false) || !this.handle) return false;
    this.pendingLoads += 1;
    if (this.onDebugLog) {
      this.onDebugLog(`[FoliaHifi] starting ohaudio/mpv track=${req.trackKey} pos=${(req.startSec ?? 0).toFixed(2)}s`);
    }
    this.state.currentAo = 'ohaudio';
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
    // 使用 MPV_FORMAT_NODE_ARRAY 设置列表，避免 User-Agent/Accept/Cookie 中的逗号被截断
    foliaNative.mpvSetPropStringList(this.handle, 'http-header-fields', pairs);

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
      if (this.onDebugLog) this.onDebugLog(`[FoliaHifi] USB direct play pos=${this.state.positionSec.toFixed(2)}s`);
      this.state.paused = false;
      this.state.status = 'playing';
      this.usbDac.directSetPaused(false);
      this.pushState();
      this.pushClock('resume');
      return;
    }
    if (this.lastDirectReq && this.state.status === 'ended' && this.usbDac && this.usbDac.isDirectModeEnabled() && this.usbDac.isOpen()) {
      const replayReq: MobileHifiLoadReq = {
        trackKey: this.lastDirectReq.trackKey,
        songKey: this.lastDirectReq.songKey,
        sourceKind: this.lastDirectReq.sourceKind,
        localSourceKey: this.lastDirectReq.localSourceKey,
        url: this.lastDirectReq.url,
        headers: this.lastDirectReq.headers,
        startSec: 0,
        paused: false,
        loopFile: this.state.loopFile,
      };
      this.load(replayReq);
      return;
    }
    if (this.handle) {
      this.state.paused = false;
      this.state.status = 'playing';
      if (this.initializedDirectUsb && this.usbDac) {
        this.usbDac.setExclusiveAudioSession(true);
        this.unblockFifoIfDirect(false, 220);
        this.usbDac.setDirectStreaming(true);
      }
      foliaNative.mpvSetPropAsync(this.handle, 'pause', 'no');
      this.pushState();
      this.pushClock('resume');
    }
  }

  pause(): void {
    if (this.directActive && this.usbDac) {
      if (this.onDebugLog) this.onDebugLog(`[FoliaHifi] USB direct pause pos=${this.state.positionSec.toFixed(2)}s`);
      this.state.paused = true;
      if (this.state.status === 'playing') this.state.status = 'paused';
      this.usbDac.directSetPaused(true);
      this.pushState();
      this.pushClock('pause');
      return;
    }
    if (this.handle) {
      this.state.paused = true;
      if (this.state.status === 'playing') this.state.status = 'paused';
      if (this.initializedDirectUsb && this.usbDac) {
        this.unblockFifoIfDirect(false, 250);
        this.usbDac.setDirectStreaming(false);
      }
      foliaNative.mpvSetPropAsync(this.handle, 'pause', 'yes');
      if (this.initializedDirectUsb && this.usbDac) {
        this.usbDac.setExclusiveAudioSession(false);
      }
      this.pushState();
      this.pushClock('pause');
    }
  }

  seek(sec: number): void {
    const safe = Math.max(0, sec);
    if (this.directActive && this.usbDac) {
      if (this.onDebugLog) this.onDebugLog(`[FoliaHifi] USB direct seek -> ${safe.toFixed(2)}s`);
      this.state.positionSec = safe;
      this.usbDac.directSeek(safe);
      this.pushClock('seek');
      return;
    }
    if (this.handle) {
      this.state.positionSec = safe;
      if (this.state.status === 'loading') {
        this.pendingSeekSec = safe;
      } else {
        this.seekInFlight = true;
        if (this.initializedDirectUsb && this.usbDac) {
          this.unblockFifoIfDirect(true, 260);
          this.usbDac.flushDirectPcm();
          foliaNative.mpvCommand(this.handle, ['seek', safe.toFixed(3), 'absolute', 'exact']);
        } else {
          foliaNative.mpvCommand(this.handle, ['seek', String(safe), 'absolute']);
        }
      }
      this.pushClock('seek');
    }
  }

  stop(): void {
    this.handoffSeq += 1;
    this.directStarting = false;
    this.lastLoadReq = null;
    this.lastDirectReq = null;
    this.nextReq = null;
    this.state.next = null;
    if (this.directActive && this.usbDac) {
      if (this.onDebugLog) this.onDebugLog(`[FoliaHifi] USB direct stop pos=${this.state.positionSec.toFixed(2)}s`);
      this.usbDac.directStop();
      this.directActive = false;
      this.stopDirectPoll();
    }
    if (this.initializedDirectUsb && this.usbDac) {
      this.unblockFifoIfDirect(true, 350);
      this.usbDac.setDirectStreaming(false);
      this.usbDac.flushDirectPcm();
      this.usbDac.setExclusiveAudioSession(false);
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

  preloadNext(req: MobileHifiLoadReq): boolean {
    if (this.directActive || !this.handle || !req.url) return false;
    if (this.nextReq) {
      this.unblockFifoIfDirect(false, 180);
      foliaNative.mpvCommand(this.handle, ['playlist-clear']);
      this.nextReq = null;
      this.state.next = null;
    }
    this.unblockFifoIfDirect(false, 180);
    const rc: number = foliaNative.mpvCommand(this.handle, ['loadfile', req.url, 'append']);
    if (rc < 0) return false;
    this.nextReq = req;
    this.state.next = {
      trackKey: req.trackKey,
      songKey: req.songKey ?? req.trackKey,
      sourceKind: req.sourceKind ?? 'navidrome',
      localSourceKey: req.localSourceKey ?? null,
    };
    this.pushState();
    return true;
  }

  clearNext(): void {
    if (this.handle && (this.nextReq || this.state.next)) {
      foliaNative.mpvCommand(this.handle, ['playlist-clear']);
    }
    this.nextReq = null;
    if (this.state.next !== null) {
      this.state.next = null;
      this.pushState();
    }
  }

  setLoopFile(loop: boolean): void {
    this.state.loopFile = loop;
    if (this.directActive && this.usbDac) {
      this.usbDac.directSetLoop(loop);
    }
    if (this.handle) {
      this.unblockFifoIfDirect(false, 180);
      foliaNative.mpvSetPropAsync(this.handle, 'loop-file', loop ? 'inf' : 'no');
    }
    this.pushState();
  }

  isPlaying(): boolean {
    if ((this.directActive || this.directStarting) && !this.state.paused && (this.state.status === 'playing' || this.state.status === 'loading')) {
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
    this.handoffSeq += 1;
    this.directStarting = false;
    this.lastLoadReq = null;
    this.lastDirectReq = null;
    this.stopDirectPoll();
    if (this.directActive && this.usbDac) {
      if (this.onDebugLog) this.onDebugLog(`[FoliaHifi] USB direct stop pos=${this.state.positionSec.toFixed(2)}s`);
      this.usbDac.directStop();
      this.directActive = false;
    }
    if (this.initializedDirectUsb && this.usbDac) {
      this.usbDac.setDirectStreaming(false);
      this.usbDac.unblockDirectFifo(true, 400);
      this.usbDac.setExclusiveAudioSession(false);
    }
    if (this.handle) {
      foliaNative.mpvDestroy(this.handle);
      this.handle = null;
    }
    this.initializedDirectUsb = false;
    this.initializedFifoPath = '';
    this.lastDirectConfiguredRateHz = 0;
    this.state.processRunning = false;
    this.state.status = 'stopped';
  }
}
