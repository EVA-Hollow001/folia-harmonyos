import { usbManager } from '@kit.BasicServicesKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { audio } from '@kit.AudioKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import foliaNative, { UacOpenResult, UacPollStateResult } from 'libfolia_native.so';

export interface DirectUacStats {
  actualRateHz: number;
  feedbackRateHz: number;
  underruns: number;
  packetsSent: number;
  activeAlt: number;
  subslotSize: number;
  bitResolution: number;
}

export interface UsbHidInterfaceInfo {
  id: number;
  ep: number;
  maxPacket: number;
  interval: number;
}

export interface UsbAudioDeviceInfo {
  deviceName: string;
  busNum: number;
  devAddress: number;
  vendorId: number;
  productId: number;
  manufacturerName: string;
  productName: string;
  hasPermission: boolean;
  hasAudioControl: boolean;
  hasAudioStreaming: boolean;
  audioControlInterface: number;
  hasHid: boolean;
  hidInterfaceId: number;
  hidEndpoint: number;
  hidMaxPacket: number;
  hidInterval: number;
  hidInterfaces: UsbHidInterfaceInfo[];
}

export interface UsbLastHidEvent {
  action: string;
  usage?: number;
  rawHex?: string;
  deviceName?: string;
  source?: string;
  at: number;
}

export interface UsbDirectStatus {
  state: string;
  timePos: number;
  duration: number;
  paused: boolean;
  eofReached: boolean;
  codec: string;
  inSampleRate: number;
  inFormat: string;
  inChannels: number;
  inBits: number;
  lockedSampleRate: number;
  outFormat: string;
  outBits: number;
  activeAlt: number;
  usbSpeed?: number;
  isHighSpeed?: boolean;
  usbCaps?: number;
  urbPkts?: number;
  urbCount?: number;
  pktsPerSec?: number;
  outEp?: number;
  outInterval?: number;
  outMaxPacket?: number;
  fbEp?: number;
  subslotSize?: number;
  bitResolution?: number;
  bmFormats?: number;
  altSummary?: string;
  acTopoSummary?: string;
  prevSampleRate?: number;
  clockValid?: number;
  mmapErrno?: number;
  fuReadback?: string;
  isoSampleHex?: string;
  isoMemMode?: string;
  fbRateHz: number;
  fbPackets: number;
  fbErrCount?: number;
  lastFbStatus?: number;
  isoPacketsSent: number;
  isoUrbsCompleted?: number;
  isoUrbErrCount?: number;
  isoPktOkCount?: number;
  isoPktErrCount?: number;
  lastIsoUrbStatus?: number;
  lastIsoPktStatus?: number;
  lastIsoStartFrame?: number;
  lastIsoActualLen?: number;
  lastIsoReqLen?: number;
  lastUrbTotalActual?: number;
  lastUrbTotalReq?: number;
  zeroFillPkts?: number;
  decFramesDecoded?: number;
  decReadErrCount?: number;
  ringAvailBytes?: number;
  pcmPeakAbs?: number;
  isoPeakAbs?: number;
  recentIsoPeakAbs?: number;
  underruns: number;
  hwVolumeDb: number | null;
  acClaimed: boolean;
  asClaimed: boolean;
  lastDirectError: string;
}

export interface UsbDacListResponse {
  ok: boolean;
  totalUsb: number;
  devices: UsbAudioDeviceInfo[];
  error?: string;
}

interface RawNativeUsbList {
  ok?: boolean;
  rc?: number;
  totalUsb?: number;
  devices?: UsbAudioDeviceInfo[];
  error?: string;
}

interface RawRouteDevice {
  id?: number;
  type?: number;
  typeName?: string;
  name?: string;
  displayName?: string;
  address?: string;
  stableKey?: string;
  maxSampleRate?: number;
  isUsb?: boolean;
  direct?: boolean;
  preferred?: boolean;
}

interface RawRouteDeviceList {
  ok?: boolean;
  devices?: RawRouteDevice[];
  error?: string;
}

export interface MobileOutputDevice {
  name: string;
  description: string;
  driver: string;
  direct: boolean;
}

interface RawNativeOpenResult {
  ok?: boolean;
  alreadyOpen?: boolean;
  directBusy?: boolean;
  hidClaimed?: boolean;
  hidDisconnected?: boolean;
  hidMode?: string;
  deviceName?: string;
  productName?: string;
  error?: string;
  rc?: number;
}

interface RawNativeProbeResult {
  ok?: boolean;
  loaded?: boolean;
  symbolsOk?: boolean;
  error?: string;
}

interface RawNativeStatus {
  ok?: boolean;
  usbLibLoaded?: boolean;
  open?: boolean;
  fd?: number;
  deviceName?: string;
  productName?: string;
  uacVersion?: number;
  hasFeatureUnit?: boolean;
  featureUnitId?: number;
  acClaimed?: boolean;
  acClaimErrno?: number;
  lastSetVolRc?: number;
  lastSetVolErrno?: number;
  volMinDb?: number;
  volMaxDb?: number;
  volResDb?: number;
  volCurDb?: number;
  volRangeRc?: number;
  volCurRc?: number;
  hidClaimed?: boolean;
  hidEndpoint?: number;
  hidUsageCount?: number;
  hidMode?: string;
  hidEventCount?: number;
  hidReadCalls?: number;
  hidPacketCount?: number;
  hidErrorCount?: number;
  hidLastErrno?: number;
  hidLastUrbStatus?: number;
  hidSetIdleRc?: number;
  hidGetReportRc?: number;
  hidDisconnected?: boolean;
  hidKernelRebound?: boolean;
  hidLastRawHex?: string;
  hidNonZeroRawHex?: string;
  streaming?: boolean;
  activeSampleRate?: number;
  activeBitDepth?: number;
  isoFramesSent?: number;
  isoUnderruns?: number;
  sysVolLoaded?: boolean;
  sysVolRegistered?: boolean;
  sysVolInitRc?: number;
  sysVolRegRc?: number;
  sysVolLevel?: number;
  sysVolMax?: number;
  sysVolPercent?: number;
  sysVolMuted?: boolean;
  sysVolCbCount?: number;
  sysVolApplyCount?: number;
}

interface RawHidEventPayload {
  action?: string;
  usage?: number;
  rawHex?: string;
  deviceName?: string;
  percent?: number;
  muted?: boolean;
  level?: number;
  max?: number;
  dbVal?: number;
  ok?: boolean;
  errno?: number;
  source?: string;
}

interface RawPermResult {
  ok?: boolean;
  granted?: boolean;
  alreadyGranted?: boolean;
  errorCode?: number;
  error?: string;
  deviceName?: string;
}

interface RawHwVolResult {
  ok?: boolean;
  supported?: boolean;
  acClaimed?: boolean;
  percent?: number;
  muted?: boolean;
  dbVal?: number;
  error?: string;
}

export class MobileUsbDacService {
  private emit: (event: string, dataJson: string) => void;
  private onDebugLog: ((line: string) => void) | null = null;
  private directModeEnabled: boolean = false;
  private preferredDeviceName: string = '';
  private prefsPath: string = '';
  private openDeviceName: string = '';
  private arkPipe: usbManager.USBDevicePipe | null = null;
  private lastHidEvent: UsbLastHidEvent | null = null;
  private lastError: string = '';
  private autoAttachTimer: number = -1;
  private autoAttachBackoffMs: number = 4000;
  private consecutiveEmptyOrErrScans: number = 0;
  private autoAttachActive: boolean = false;
  private autoPromptedDevices: Set<string> = new Set<string>();
  private autoPromptInFlight: boolean = false;
  private acYieldedForWeb: boolean = false;
  private cachedAcClaimed: boolean = false;
  private cachedSysVolLoaded: boolean = false;
  private onDirectModeChanged: ((enabled: boolean) => void) | null = null;
  private onDirectUnplugged: (() => void) | null = null;
  private cacheDir: string = '';
  private directUacActive: boolean = false;
  private directFifoPath: string = '';
  private directSupportedRates: number[] = [];
  private directUacPollTimer: number = -1;
  private directUacPollTick: number = 0;
  private lastUacLoggedUnderruns: number = 0;
  private uacVersion: number = 2;
  private uacFeatureUnitId: number = -1;
  private uacHasHwVol: boolean = false;
  private uacMinDb: number = -64.0;
  private uacMaxDb: number = 0.0;
  private uacResDb: number = 0.5;
  private uacCurrentDb: number = -12.0;
  private uacMuted: boolean = false;
  private uacActiveAlt: number = 0;
  private uacSubslotSize: number = 4;
  private uacBitResolution: number = 32;
  private uacHidMonitor: boolean = false;
  private uacActualRateHz: number = 48000;
  private uacFeedbackRateHz: number = 48000;
  private uacUnderruns: number = 0;
  private uacPacketsSent: number = 0;
  private uacStreaming: boolean = false;
  private uacProductName: string = '';
  private cachedDeviceList: UsbDacListResponse | null = null;
  private cachedDeviceListMs: number = 0;
  private sysVolMgr: audio.AudioVolumeManager | null = null;
  private sysVolStarted: boolean = false;
  private sysVolMin: number = 0;
  private sysVolMax: number = 15;
  private sysVolLevel: number = 8;

  constructor(emit: (event: string, dataJson: string) => void, onDebugLog?: (line: string) => void) {
    this.emit = emit;
    this.onDebugLog = onDebugLog ?? null;
  }

  setOnDirectModeChanged(cb: ((enabled: boolean) => void) | null): void {
    this.onDirectModeChanged = cb;
  }

  setOnDirectUnplugged(cb: (() => void) | null): void {
    this.onDirectUnplugged = cb;
  }

  initPrefs(filesDir: string, cacheDir: string = ''): void {
    if (cacheDir) {
      this.cacheDir = cacheDir;
    } else if (filesDir && !this.cacheDir) {
      this.cacheDir = filesDir;
    }
    this.initSystemVolumeMonitor();
    if (!filesDir) return;
    this.prefsPath = `${filesDir}/ohos-usb-dac-prefs.json`;
    let f: fs.File | null = null;
    try {
      f = fs.openSync(this.prefsPath, fs.OpenMode.READ_ONLY);
      const buf = new ArrayBuffer(4096);
      const n = fs.readSync(f.fd, buf);
      if (n > 0) {
        const bytes = new Uint8Array(buf, 0, n);
        const text = util.TextDecoder.create('utf-8', { ignoreBOM: true }).decodeToString(bytes);
        const obj = JSON.parse(text) as Record<string, Object>;
        if (typeof obj['directModeEnabled'] === 'boolean') {
          this.directModeEnabled = obj['directModeEnabled'] as boolean;
        }
        if (typeof obj['preferredDeviceName'] === 'string') {
          this.preferredDeviceName = obj['preferredDeviceName'] as string;
        }
      }
    } catch {
      // prefs file may not exist yet
    } finally {
      if (f) {
        try { fs.closeSync(f); } catch { /* ignore */ }
      }
    }
  }

  private savePrefs(): void {
    if (!this.prefsPath) return;
    const tmpPath = `${this.prefsPath}.tmp`;
    let f: fs.File | null = null;
    try {
      const data = JSON.stringify({
        directModeEnabled: this.directModeEnabled,
        preferredDeviceName: this.preferredDeviceName,
      });
      f = fs.openSync(tmpPath, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.WRITE_ONLY);
      fs.writeSync(f.fd, data);
      fs.closeSync(f);
      f = null;
      fs.renameSync(tmpPath, this.prefsPath);
    } catch (err) {
      this.log(`savePrefs failed: ${String(err)}`);
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    } finally {
      if (f) {
        try { fs.closeSync(f); } catch { /* ignore */ }
      }
    }
  }

  private log(msg: string): void {
    console.info(`[FoliaUsb] ${msg}`);
    if (this.onDebugLog) this.onDebugLog(`[FoliaUsb] ${msg}`);
  }

  isDirectModeEnabled(): boolean {
    return this.directModeEnabled;
  }

  private initSystemVolumeMonitor(): void {
    if (this.sysVolStarted) return;
    this.sysVolStarted = true;
    try {
      if (canIUse('SystemCapability.Multimedia.Audio.Core')) {
        if (canIUse('SystemCapability.Multimedia.Audio.Volume')) {
          // @SuppressWarnings syscap
          const mgr = audio.getAudioManager();
          const vm = mgr.getVolumeManager();
          this.sysVolMgr = vm;
          // @SuppressWarnings syscap
          const musicUsage = audio.StreamUsage.STREAM_USAGE_MUSIC;
          try {
            const minV = vm.getMinVolumeByStream(musicUsage);
            const maxV = vm.getMaxVolumeByStream(musicUsage);
            const curV = vm.getVolumeByStream(musicUsage);
            this.sysVolMin = minV;
            this.sysVolMax = Math.max(minV + 1, maxV);
            this.sysVolLevel = curV;
          } catch {
            // keep defaults
          }
          vm.on('streamVolumeChange', musicUsage, (event: audio.StreamVolumeEvent) => {
            if (event.streamUsage !== musicUsage) return;
            this.sysVolLevel = event.volume;
            const span = Math.max(1, this.sysVolMax - this.sysVolMin);
            const pct = Math.max(0, Math.min(100, Math.round(((event.volume - this.sysVolMin) / span) * 100)));
            if (this.directUacActive && this.uacHasHwVol) {
              const muted = pct <= 0;
              const r = this.setHardwareVolume(pct, muted);
              this.log(`sys-volume -> Sonora UAC ${pct}% muted=${String(muted)} level=${event.volume}/${this.sysVolMax} ok=${String(r.ok)} db=${String(r.dbVal ?? 0)}`);
              this.emit('usb:sysVol', JSON.stringify({
                'percent': pct,
                'muted': muted,
                'level': event.volume,
                'max': this.sysVolMax,
              }));
            }
          });
        }
      }
    } catch (err) {
      this.log(`sys-volume monitor init failed: ${String(err)}`);
    }
  }

  private mapPercentToUacDb(percent: number): number {
    const safePct = Math.max(0, Math.min(100, percent));
    const span = Math.max(0.5, this.uacMaxDb - this.uacMinDb);
    let db = this.uacMinDb + (span * safePct) / 100.0;
    if (this.uacResDb > 0) {
      db = Math.round(db / this.uacResDb) * this.uacResDb;
    }
    return Math.max(this.uacMinDb, Math.min(this.uacMaxDb, db));
  }

  private mapUacDbToPercent(db: number): number {
    const span = Math.max(0.5, this.uacMaxDb - this.uacMinDb);
    const pct = Math.round(((db - this.uacMinDb) / span) * 100);
    return Math.max(0, Math.min(100, pct));
  }

  isDirectUacReady(): boolean {
    return this.directUacActive && this.directFifoPath.length > 0;
  }

  getDirectFifoPath(): string {
    return this.directUacActive ? this.directFifoPath : '';
  }

  getDirectSupportedRates(): number[] {
    return this.directSupportedRates.slice();
  }

  configureDirectStream(sampleRateHz: number, channels: number, inputBits: number): number {
    if (!this.directUacActive) return 0;
    try {
      const res = foliaNative.uacConfigureStream(sampleRateHz, channels, inputBits);
      if (res.ok) {
        this.uacActualRateHz = res.actualRateHz > 0 ? res.actualRateHz : this.uacActualRateHz;
        this.uacActiveAlt = res.altSetting > 0 ? res.altSetting : this.uacActiveAlt;
        this.uacSubslotSize = res.subslotSize > 0 ? res.subslotSize : this.uacSubslotSize;
        this.uacBitResolution = res.bitResolution > 0 ? res.bitResolution : this.uacBitResolution;
      }
      this.log(`uacConfigureStream(${sampleRateHz}Hz, ${channels}ch, ${inputBits}b) -> ok=${String(res.ok)} actual=${res.actualRateHz} alt=${res.altSetting} sub=${res.subslotSize}B/${res.bitResolution}b`);
      return res.actualRateHz;
    } catch (err) {
      this.log(`uacConfigureStream err: ${String(err)}`);
      return 0;
    }
  }

  setDirectStreaming(playing: boolean): void {
    if (!this.directUacActive) return;
    try {
      this.uacStreaming = playing;
      foliaNative.uacSetStreaming(playing);
    } catch {
      // ignore
    }
  }

  flushDirectPcm(): void {
    if (!this.directUacActive) return;
    try {
      foliaNative.uacFlushPcm();
    } catch {
      // ignore
    }
  }

  unblockDirectFifo(discard: boolean = false, durationMs: number = 220): void {
    if (!this.directUacActive) return;
    try {
      foliaNative.uacUnblockFifo(discard, durationMs);
    } catch {
      // ignore
    }
  }

  setExclusiveAudioSession(active: boolean): boolean {
    try {
      return foliaNative.uacSetExclusiveSession(active);
    } catch (err) {
      this.log(`uacSetExclusiveSession(${String(active)}) err: ${String(err)}`);
      return false;
    }
  }

  getDirectUacStats(): DirectUacStats {
    return {
      actualRateHz: this.uacActualRateHz,
      feedbackRateHz: this.uacFeedbackRateHz,
      underruns: this.uacUnderruns,
      packetsSent: this.uacPacketsSent,
      activeAlt: this.uacActiveAlt,
      subslotSize: this.uacSubslotSize,
      bitResolution: this.uacBitResolution,
    };
  }

  private startDirectUacPoll(): void {
    this.stopDirectUacPoll();
    this.directUacPollTick = 0;
    this.lastUacLoggedUnderruns = 0;
    this.directUacPollTimer = setInterval(() => {
      if (!this.directUacActive) {
        this.stopDirectUacPoll();
        return;
      }
      this.directUacPollTick += 1;
      try {
        const s: UacPollStateResult = foliaNative.uacPollState();
        if (s.unplugged || !s.active) {
          this.log('Sonora UAC unplugged -> releasing & notifying');
          const cb = this.onDirectUnplugged;
          this.release(true);
          if (cb) {
            try { cb(); } catch { /* ignore */ }
          }
          if (this.autoAttachActive) {
            this.scheduleNextAutoAttach(1800);
          }
          return;
        }
        this.uacActualRateHz = s.actualRateHz;
        this.uacFeedbackRateHz = s.feedbackRateHz;
        this.uacUnderruns = s.underruns;
        this.uacPacketsSent = s.packetsSent;
        this.uacStreaming = s.streaming;
        if (this.uacHasHwVol && Math.abs(s.currentDb - this.uacCurrentDb) >= 0.05) {
          this.uacCurrentDb = s.currentDb;
          const pct = this.mapUacDbToPercent(s.currentDb);
          this.emit('usb:sysVol', JSON.stringify({
            'percent': pct,
            'muted': this.uacMuted || pct <= 0,
            'level': this.sysVolLevel,
            'max': this.sysVolMax,
          }));
        }
        const urJump = s.underruns - this.lastUacLoggedUnderruns;
        if ((s.streaming && this.directUacPollTick % 16 === 0) || urJump >= 10) {
          this.lastUacLoggedUnderruns = s.underruns;
          this.log(`Sonora UAC stats: rate=${s.actualRateHz}Hz alt=${this.uacActiveAlt}(${this.uacSubslotSize}B/${this.uacBitResolution}b) fb=${s.feedbackRateHz}Hz pkts=${s.packetsSent} ur=${s.underruns} db=${s.currentDb.toFixed(1)}`);
        }
        if (Array.isArray(s.pendingHidEvents)) {
          for (let i = 0; i < s.pendingHidEvents.length; i++) {
            const evName = s.pendingHidEvents[i];
            let mapped = '';
            if (evName === 'play_pause') mapped = 'toggle-play';
            else if (evName === 'next') mapped = 'next';
            else if (evName === 'prev') mapped = 'previous';
            else if (evName === 'mute') mapped = 'toggle-mute';
            if (mapped) {
              const full: UsbLastHidEvent = {
                action: mapped,
                deviceName: this.openDeviceName,
                source: 'usb-hid',
                at: Date.now(),
              };
              this.lastHidEvent = full;
              this.log(`HID key (sonora-uac): action=${mapped}`);
              this.emit('usb:hid', JSON.stringify(full));
            }
          }
        }
      } catch {
        // ignore poll error
      }
    }, 250);
  }

  private stopDirectUacPoll(): void {
    if (this.directUacPollTimer >= 0) {
      clearInterval(this.directUacPollTimer);
      this.directUacPollTimer = -1;
    }
  }

  private closeSonoraUac(): void {
    this.stopDirectUacPoll();
    if (this.directUacActive) {
      try { foliaNative.uacClose(); } catch { /* ignore */ }
      this.directUacActive = false;
      this.directFifoPath = '';
      this.directSupportedRates = [];
      this.uacStreaming = false;
      this.uacHasHwVol = false;
      this.uacHidMonitor = false;
      this.cachedAcClaimed = false;
    }
  }

  isOpen(): boolean {
    if (this.directUacActive) {
      return true;
    }
    try {
      const st = JSON.parse(foliaNative.usbGetStatus()) as RawNativeStatus;
      this.cachedAcClaimed = st.acClaimed === true;
      this.cachedSysVolLoaded = st.sysVolLoaded === true;
      return st.open === true;
    } catch {
      return false;
    }
  }

  isAcClaimed(): boolean {
    if (this.directUacActive) {
      this.cachedAcClaimed = true;
      return true;
    }
    try {
      const st = JSON.parse(foliaNative.usbGetStatus()) as RawNativeStatus;
      this.cachedAcClaimed = st.acClaimed === true;
      this.cachedSysVolLoaded = st.sysVolLoaded === true;
      return this.cachedAcClaimed;
    } catch {
      this.cachedAcClaimed = false;
      this.cachedSysVolLoaded = false;
      return false;
    }
  }

  isDirectAudioActive(): boolean {
    return this.directModeEnabled && !this.acYieldedForWeb && this.openDeviceName.length > 0 && (this.directUacActive || this.cachedAcClaimed);
  }

  isSysVolActive(): boolean {
    return this.isDirectAudioActive() && (this.directUacActive || this.cachedSysVolLoaded);
  }

  private pickPreferredDevice(devices: UsbAudioDeviceInfo[], requirePermission: boolean, requireHidOrDirect: boolean): UsbAudioDeviceInfo | null {
    const matchesFilter = (dev: UsbAudioDeviceInfo): boolean => {
      if (requirePermission && !dev.hasPermission) return false;
      if (!requirePermission && dev.hasPermission) return false;
      if (requireHidOrDirect && !dev.hasHid && !this.directModeEnabled) return false;
      return true;
    };
    if (this.preferredDeviceName) {
      for (let i = 0; i < devices.length; i++) {
        if (devices[i].deviceName === this.preferredDeviceName && matchesFilter(devices[i])) {
          return devices[i];
        }
      }
    }
    for (let i = 0; i < devices.length; i++) {
      if (matchesFilter(devices[i])) {
        return devices[i];
      }
    }
    return null;
  }

  private closeArkPipe(): void {
    if (this.arkPipe) {
      try {
        usbManager.closePipe(this.arkPipe);
      } catch {
        // ignore close errors
      }
      this.arkPipe = null;
    }
  }

  private listDevicesViaArkTs(): UsbDacListResponse {
    try {
      const rawList = usbManager.getDevices();
      const devices: UsbAudioDeviceInfo[] = [];
      for (let i = 0; i < rawList.length; i++) {
        const d = rawList[i];
        let hasAc = false;
        let hasAs = false;
        let acIface = -1;
        const hidList: UsbHidInterfaceInfo[] = [];

        const configs = d.configs ?? [];
        for (let c = 0; c < configs.length; c++) {
          const ifaces = configs[c].interfaces ?? [];
          for (let j = 0; j < ifaces.length; j++) {
            const iface = ifaces[j];
            if (iface.clazz === 1 && iface.subClass === 1) {
              hasAc = true;
              acIface = iface.id;
            } else if (iface.clazz === 1 && iface.subClass === 2 && iface.alternateSetting > 0) {
              hasAs = true;
            } else if (iface.clazz === 3) {
              const eps = iface.endpoints ?? [];
              for (let e = 0; e < eps.length; e++) {
                const ep = eps[e];
                if ((ep.address & 0x80) !== 0 && (ep.attributes & 0x03) === 3) {
                  hidList.push({
                    id: iface.id,
                    ep: ep.address,
                    maxPacket: ep.maxPacketSize,
                    interval: ep.interval,
                  });
                  break;
                }
              }
            }
          }
        }
        if (!hasAc && !hasAs) continue;

        hidList.sort((a: UsbHidInterfaceInfo, b: UsbHidInterfaceInfo) => {
          const pa = (a.maxPacket > 0 && a.maxPacket <= 16) ? 0 : 1;
          const pb = (b.maxPacket > 0 && b.maxPacket <= 16) ? 0 : 1;
          if (pa !== pb) return pa - pb;
          return a.id - b.id;
        });

        let hasPerm = false;
        try {
          hasPerm = usbManager.hasRight(d.name);
        } catch {
          hasPerm = false;
        }
        const firstHid = hidList.length > 0 ? hidList[0] : null;
        devices.push({
          deviceName: d.name,
          busNum: d.busNum,
          devAddress: d.devAddress,
          vendorId: d.vendorId,
          productId: d.productId,
          manufacturerName: d.manufacturerName ?? '',
          productName: d.productName ?? '',
          hasPermission: hasPerm,
          hasAudioControl: hasAc,
          hasAudioStreaming: hasAs,
          audioControlInterface: acIface,
          hasHid: firstHid !== null,
          hidInterfaceId: firstHid ? firstHid.id : -1,
          hidEndpoint: firstHid ? firstHid.ep : 0,
          hidMaxPacket: firstHid ? firstHid.maxPacket : 0,
          hidInterval: firstHid ? firstHid.interval : 0,
          hidInterfaces: hidList,
        });
      }
      return { ok: true, totalUsb: rawList.length, devices };
    } catch (err) {
      const e = err as BusinessError;
      return { ok: false, totalUsb: 0, devices: [], error: e?.message ?? String(err) };
    }
  }

  listDevices(forceRefresh: boolean = false): UsbDacListResponse {
    const now = Date.now();
    // Avoid 3-second usb_service GetDevices IPC storms while Sonora UAC owns the device
    if (!forceRefresh && this.directUacActive && this.cachedDeviceList !== null) {
      return this.cachedDeviceList;
    }
    if (!forceRefresh && this.cachedDeviceList !== null && now - this.cachedDeviceListMs < 2500) {
      return this.cachedDeviceList;
    }
    try {
      const raw = foliaNative.usbListAudioDevices();
      const parsed = JSON.parse(raw) as RawNativeUsbList;
      if (parsed.rc === 14400004 || parsed.rc === 88080389) {
        const emptyRes: UsbDacListResponse = { ok: true, totalUsb: 0, devices: [] };
        this.cachedDeviceList = emptyRes;
        this.cachedDeviceListMs = now;
        return emptyRes;
      }
      if (parsed.ok === true && Array.isArray(parsed.devices)) {
        // Refresh hasPermission via ArkTS so newly granted rights reflect immediately
        const out: UsbAudioDeviceInfo[] = parsed.devices;
        for (let i = 0; i < out.length; i++) {
          try {
            out[i].hasPermission = usbManager.hasRight(out[i].deviceName);
          } catch {
            // keep native flag
          }
        }
        const okRes: UsbDacListResponse = {
          ok: true,
          totalUsb: Number(parsed.totalUsb ?? out.length),
          devices: out,
        };
        this.cachedDeviceList = okRes;
        this.cachedDeviceListMs = now;
        return okRes;
      }
    } catch (err) {
      this.log(`native list fallback: ${String(err)}`);
    }
    const fallbackRes = this.listDevicesViaArkTs();
    this.cachedDeviceList = fallbackRes;
    this.cachedDeviceListMs = now;
    return fallbackRes;
  }

  listOutputDevices(): MobileOutputDevice[] {
    const result: MobileOutputDevice[] = [
      { name: 'auto', description: '跟随系统默认输出', driver: 'auto', direct: false },
    ];
    let hasUsbEntry = false;
    try {
      const raw = foliaNative.usbListOutputDevices();
      const parsed = JSON.parse(raw) as RawRouteDeviceList;
      if (parsed.ok === true && Array.isArray(parsed.devices)) {
        const sorted = parsed.devices.slice().sort((a: RawRouteDevice, b: RawRouteDevice) => {
          const aUsb = a.isUsb === true ? 0 : 1;
          const bUsb = b.isUsb === true ? 0 : 1;
          if (aUsb !== bUsb) return aUsb - bUsb;
          const aDir = a.direct === true ? 0 : 1;
          const bDir = b.direct === true ? 0 : 1;
          if (aDir !== bDir) return aDir - bDir;
          const aPref = a.preferred === true ? 0 : 1;
          const bPref = b.preferred === true ? 0 : 1;
          return aPref - bPref;
        });
        const musicTypes = new Set<number>([2, 3, 4, 8, 22, 23, 25, 27, 28, 31]);
        for (let i = 0; i < sorted.length; i++) {
          const d = sorted[i];
          if (!musicTypes.has(Number(d.type ?? 0))) continue;
          if (d.isUsb === true) hasUsbEntry = true;
          const rateK = (typeof d.maxSampleRate === 'number' && d.maxSampleRate > 0)
            ? ` (${Math.round(d.maxSampleRate / 1000)}kHz)`
            : '';
          const prefTag = d.preferred === true ? ' [当前默认]' : '';
          const rawName = (d.name ?? '').trim();
          const dispName = (d.displayName ?? '').trim();
          const typeName = (d.typeName ?? '音频输出').trim();
          let label = '';
          if (d.isUsb === true) {
            label = rawName ? `USB 声卡 · ${rawName}${rateK}${prefTag}` : `USB 声卡${rateK}${prefTag}`;
          } else if (d.type === 2) {
            label = `本机扬声器${rateK}${prefTag}`;
          } else if (rawName && rawName !== dispName) {
            label = `${typeName} · ${rawName}${rateK}${prefTag}`;
          } else {
            label = `${typeName}${rateK}${prefTag}`;
          }
          const key = (d.stableKey && d.stableKey.length > 0)
            ? d.stableKey
            : `ohaudio/type:${Number(d.type ?? 0)}/default`;
          result.push({
            name: key,
            description: label,
            driver: 'ohaudio',
            direct: d.direct === true || d.isUsb === true,
          });
        }
      }
    } catch (err) {
      this.log(`listOutputDevices err: ${String(err)}`);
    }

    // Merge USB DAC currently detected/claimed via USB Exclusive when detached from OH_AudioRoutingManager
    if (!hasUsbEntry) {
      try {
        const usbList = this.listDevices();
        if (usbList.ok && usbList.devices.length > 0) {
          for (let i = 0; i < usbList.devices.length; i++) {
            const u = usbList.devices[i];
            const tag = (this.directModeEnabled && this.cachedAcClaimed) ? ' [USB 独占]' : (u.hasPermission ? ' [USB 直连]' : '');
            const label = u.productName ? `USB 声卡 · ${u.productName}${tag}` : `USB 声卡 · ${u.deviceName}${tag}`;
            result.splice(1 + i, 0, {
              name: `usb-uac2/${u.deviceName}`,
              description: label,
              driver: 'usb-uac2',
              direct: true,
            });
          }
        }
      } catch {
        // ignore
      }
    }
    return result;
  }

  selectOutputDevice(deviceKey: string): void {
    try {
      const normalized = /^ohaudio\/type:(?:1|7|15|24|26|30)\//.test(deviceKey || '') ? 'auto' : (deviceKey || 'auto');
      const res = foliaNative.usbSelectOutputDevice(normalized);
      this.log(`selectOutputDevice(${normalized}) -> ${res}`);
    } catch (err) {
      this.log(`selectOutputDevice err: ${String(err)}`);
    }
  }

  private handleNativeHidJson(eventJson: string): void {
    try {
      const ev = JSON.parse(eventJson) as RawHidEventPayload;
      const action = String(ev.action ?? '').trim();
      if (!action) return;
      if (action === 'usb-disconnected') {
        this.log(`ENODEV/disconnected (errno=${String(ev.errno ?? 0)}) -> releasing dead handle & scheduling reconnect`);
        this.release(true);
        this.emit('usb:acChanged', JSON.stringify({ acClaimed: false, directModeEnabled: this.directModeEnabled }));
        if (this.autoAttachActive) {
          this.scheduleNextAutoAttach(1800);
        }
        return;
      }
      if (action === 'sys-volume') {
        const pct = Math.max(0, Math.min(100, Math.round(typeof ev.percent === 'number' ? ev.percent : 100)));
        const muted = ev.muted === true;
        const level = typeof ev.level === 'number' ? ev.level : -1;
        const max = typeof ev.max === 'number' ? ev.max : 15;
        this.log(`sys-volume -> DAC ${pct}% muted=${String(muted)} level=${level}/${max} ok=${String(ev.ok === true)} db=${String(ev.dbVal ?? 0)}`);
        this.emit('usb:sysVol', JSON.stringify({
          'percent': pct,
          'muted': muted,
          'level': level,
          'max': max,
        }));
        return;
      }
      const full: UsbLastHidEvent = {
        action,
        usage: typeof ev.usage === 'number' ? ev.usage : 0,
        rawHex: typeof ev.rawHex === 'string' ? ev.rawHex : '',
        deviceName: typeof ev.deviceName === 'string' ? ev.deviceName : this.openDeviceName,
        source: 'usb-hid',
        at: Date.now(),
      };
      this.lastHidEvent = full;
      this.log(`HID key: action=${action} usage=${full.usage} raw=${full.rawHex}`);
      if (action !== 'raw') {
        this.emit('usb:hid', JSON.stringify(full));
      }
    } catch {
      // ignore malformed HID json
    }
  }

  emitExternalKey(action: string, source: string, keyCode?: number): void {
    const full: UsbLastHidEvent = {
      action,
      rawHex: keyCode !== undefined ? `key:${keyCode}` : '',
      deviceName: this.openDeviceName || 'system',
      source,
      at: Date.now(),
    };
    this.lastHidEvent = full;
    this.emit('usb:hid', JSON.stringify(full));
  }

  openExclusive(deviceName: string): RawNativeOpenResult {
    if (!deviceName) {
      return { ok: false, error: 'deviceName empty' };
    }
    const hidCb = (eventJson: string): void => {
      this.handleNativeHidJson(eventJson);
    };
    const wantAc = this.directModeEnabled && !this.acYieldedForWeb;
    if (wantAc && this.directUacActive && this.openDeviceName === deviceName) {
      return {
        ok: true,
        alreadyOpen: true,
        hidClaimed: this.uacHidMonitor,
        hidMode: 'sonora-uac',
        deviceName,
        productName: this.uacProductName,
      };
    }

    // Strategy 0 (PRIMARY): Sonora UsbUacDirectEngine (mpv ao=pcm FIFO + async ISO OUT + Feedback IN + HID)
    if (wantAc && this.cacheDir.length > 0) {
      try {
        const devs = usbManager.getDevices();
        let target: usbManager.USBDevice | null = null;
        for (let i = 0; i < devs.length; i++) {
          if (devs[i].name === deviceName) {
            target = devs[i];
            break;
          }
        }
        if (target) {
          this.closeSonoraUac();
          try { foliaNative.usbDirectStop(); } catch { /* ignore */ }
          try { foliaNative.usbCloseExclusive(); } catch { /* ignore */ }
          this.closeArkPipe();
          this.openDeviceName = '';

          const pipe = usbManager.connectDevice(target);
          const rawDesc = usbManager.getRawDescriptor(pipe);
          const fd = usbManager.getFileDescriptor(pipe);
          if (rawDesc && rawDesc.length >= 18 && fd >= 0) {
            const descCopy = new ArrayBuffer(rawDesc.byteLength);
            new Uint8Array(descCopy).set(rawDesc);
            const fifoPath = `${this.cacheDir}/folia_uac_pcm.fifo`;
            const res: UacOpenResult = foliaNative.uacOpen(fd, descCopy, fifoPath);
            if (res.ok === true) {
              this.arkPipe = pipe;
              this.directUacActive = true;
              this.directFifoPath = fifoPath;
              this.directSupportedRates = res.supportedRates.length > 0
                ? res.supportedRates.slice()
                : [44100, 48000, 88200, 96000, 176400, 192000];
              this.uacVersion = res.uacVersion;
              this.uacFeatureUnitId = res.featureUnitId;
              this.uacHasHwVol = res.hasHardwareVolume;
              this.uacMinDb = res.minDb;
              this.uacMaxDb = res.maxDb;
              this.uacResDb = res.resDb > 0 ? res.resDb : 0.5;
              this.uacCurrentDb = res.currentDb;
              this.uacMuted = false;
              this.uacActiveAlt = res.activeAltSetting;
              this.uacSubslotSize = res.subslotSize > 0 ? res.subslotSize : 4;
              this.uacBitResolution = res.bitResolution > 0 ? res.bitResolution : 24;
              this.uacHidMonitor = res.hasHidMonitor;
              this.uacProductName = target.productName ?? '';
              this.openDeviceName = deviceName;
              this.cachedAcClaimed = true;
              this.lastError = '';
              this.startDirectUacPoll();
              this.log(`openExclusive(sonora-uac) ok dev=${deviceName} fd=${fd} ver=${res.uacVersion} fu=${res.featureUnitId} hwVol=${String(res.hasHardwareVolume)} range=[${res.minDb}..${res.maxDb}/${res.resDb}] cur=${res.currentDb} alt=${res.activeAltSetting} sub=${res.subslotSize}B/${res.bitResolution}b rates=[${this.directSupportedRates.join(',')}] hid=${String(res.hasHidMonitor)}`);
              return {
                ok: true,
                hidClaimed: this.uacHidMonitor,
                hidMode: 'sonora-uac',
                deviceName,
                productName: this.uacProductName,
              };
            }
            this.log(`openExclusive(sonora-uac) failed: ${res.message}, falling back to legacy`);
          } else {
            this.log(`openExclusive(sonora-uac) invalid desc/fd=${fd}, falling back to legacy`);
          }
          try { usbManager.closePipe(pipe); } catch { /* ignore */ }
        }
      } catch (err) {
        this.log(`openExclusive(sonora-uac) threw: ${String(err)}, falling back to legacy`);
        this.closeSonoraUac();
        this.closeArkPipe();
      }
    }

    if (this.directUacActive) {
      this.closeSonoraUac();
      this.closeArkPipe();
      this.openDeviceName = '';
    }
    if (this.arkPipe !== null && (this.openDeviceName !== deviceName || this.cachedAcClaimed === false)) {
      try { foliaNative.usbCloseExclusive(); } catch { /* ignore */ }
      this.closeArkPipe();
      this.openDeviceName = '';
    }
    // Attempt 1: direct native C OH_UsbManager connect
    try {
      const resRaw = foliaNative.usbOpenExclusive(deviceName, hidCb, wantAc);
      const res = JSON.parse(resRaw) as RawNativeOpenResult;
      if (res.ok === true && res.alreadyOpen === true && res.hidDisconnected === true) {
        this.log(`openExclusive(native) saw stale disconnected handle for ${deviceName}, reopening cleanly`);
        this.release(true);
        const retryRaw = foliaNative.usbOpenExclusive(deviceName, hidCb, wantAc);
        const retryRes = JSON.parse(retryRaw) as RawNativeOpenResult;
        if (retryRes.ok === true) {
          this.closeArkPipe();
          this.openDeviceName = deviceName;
          this.lastError = '';
          this.isAcClaimed();
          this.log(`openExclusive(native-reopen) ok dev=${deviceName} hid=${String(retryRes.hidClaimed)} mode=${retryRes.hidMode ?? ''} ac=${String(this.cachedAcClaimed)}`);
          return retryRes;
        }
      }
      if (res.ok === true) {
        this.closeArkPipe();
        this.openDeviceName = deviceName;
        this.lastError = '';
        this.isAcClaimed();
        this.log(`openExclusive(native) ok dev=${deviceName} hid=${String(res.hidClaimed)} mode=${res.hidMode ?? ''} ac=${String(this.cachedAcClaimed)}`);
        return res;
      }
      this.log(`openExclusive(native) failed: ${res.error ?? String(res.rc ?? '')}, trying ArkTS fd fallback`);
    } catch (err) {
      this.log(`openExclusive(native) threw: ${String(err)}, trying ArkTS fd fallback`);
    }

    // Attempt 2: ArkTS usbManager.connectDevice + getFileDescriptor -> C++ usbOpenExclusiveWithFd
    try {
      const devs = usbManager.getDevices();
      let target: usbManager.USBDevice | null = null;
      for (let i = 0; i < devs.length; i++) {
        if (devs[i].name === deviceName) {
          target = devs[i];
          break;
        }
      }
      if (!target) {
        this.lastError = 'usb device not found';
        return { ok: false, error: this.lastError };
      }
      try { foliaNative.usbCloseExclusive(); } catch { /* ignore */ }
      this.closeArkPipe();
      const pipe = usbManager.connectDevice(target);
      const fd = usbManager.getFileDescriptor(pipe);
      if (fd < 0) {
        try { usbManager.closePipe(pipe); } catch { /* ignore */ }
        this.lastError = `getFileDescriptor failed: ${fd}`;
        return { ok: false, error: this.lastError };
      }
      this.arkPipe = pipe;
      const resRaw = foliaNative.usbOpenExclusiveWithFd(
        target.name,
        target.productName ?? '',
        target.vendorId,
        target.productId,
        fd,
        hidCb,
        wantAc
      );
      const res = JSON.parse(resRaw) as RawNativeOpenResult;
      if (res.ok === true) {
        this.openDeviceName = deviceName;
        this.lastError = '';
        this.isAcClaimed();
        this.log(`openExclusive(ark-fd) ok dev=${deviceName} fd=${fd} hid=${String(res.hidClaimed)} mode=${res.hidMode ?? ''} ac=${String(this.cachedAcClaimed)}`);
      } else {
        this.closeArkPipe();
        this.lastError = res.error ?? 'openExclusiveWithFd failed';
      }
      return res;
    } catch (err) {
      this.closeArkPipe();
      const e = err as BusinessError;
      this.lastError = e?.message ?? String(err);
      return { ok: false, error: this.lastError };
    }
  }

  async requestPermission(requestedName?: string): Promise<RawPermResult> {
    const listRes = this.listDevices();
    let targetName = requestedName ?? '';
    if (!targetName && listRes.devices.length > 0) {
      targetName = listRes.devices[0].deviceName;
    }
    if (!targetName) {
      return { ok: false, granted: false, error: '未检测到外置 USB 声卡' };
    }

    let already = false;
    try {
      already = usbManager.hasRight(targetName);
    } catch {
      already = false;
    }

    let granted = already;
    let errCode = 0;
    let errMsg = '';
    if (!already) {
      try {
        granted = await usbManager.requestRight(targetName);
        this.log(`ArkTS requestRight(${targetName}) -> ${String(granted)}`);
      } catch (err) {
        const e = err as BusinessError;
        errCode = e?.code ?? -1;
        errMsg = e?.message ?? String(err);
        this.log(`ArkTS requestRight threw code=${errCode} msg=${errMsg}, trying native`);
        try {
          const nResRaw = await foliaNative.usbRequestPermission(targetName);
          const nRes = JSON.parse(nResRaw) as RawPermResult;
          granted = nRes.granted === true;
          errCode = Number(nRes.errorCode ?? 0);
          errMsg = nRes.error ?? '';
        } catch (nErr) {
          errMsg = String(nErr);
        }
      }
    }

    if (granted) {
      const opened = this.openExclusive(targetName);
      if (opened.ok === true && this.directModeEnabled && !this.acYieldedForWeb && this.isAcClaimed()) {
        this.emit('usb:acChanged', JSON.stringify({ acClaimed: true, directModeEnabled: true }));
        if (this.onDirectModeChanged) {
          try { this.onDirectModeChanged(true); } catch { /* ignore */ }
        }
      }
    }
    return {
      ok: granted || errCode === 0,
      granted,
      alreadyGranted: already,
      deviceName: targetName,
      errorCode: errCode,
      error: errMsg || undefined,
    };
  }

  async setDirectMode(enabled: boolean, deviceName?: string, forWebActive: boolean = false): Promise<Record<string, Object | null>> {
    if (!enabled) {
      this.acYieldedForWeb = false;
      this.directModeEnabled = false;
      this.cachedAcClaimed = false;
      this.savePrefs();
      try { foliaNative.usbDirectStop(); } catch { /* ignore */ }
      if (this.onDirectModeChanged) {
        try { this.onDirectModeChanged(false); } catch { /* ignore */ }
      }
      if (this.directUacActive) {
        this.closeSonoraUac();
        this.closeArkPipe();
        this.openDeviceName = '';
      } else {
        for (let waited = 0; waited < 250; waited += 25) {
          const ds = this.getDirectStatus();
          if (!ds || (!ds.asClaimed && ds.state !== 'playing' && ds.state !== 'starting')) break;
          await new Promise<void>((r: () => void) => { setTimeout(r, 25); });
        }
        try { foliaNative.usbClaimAudioControl(false); } catch { /* ignore */ }
      }
      this.emit('usb:acChanged', JSON.stringify({ acClaimed: false, directModeEnabled: false }));
      return {
        'ok': true,
        'directModeEnabled': false,
      };
    }
    const prevDirect = this.directModeEnabled;
    const prevYielded = this.acYieldedForWeb;
    this.acYieldedForWeb = forWebActive;
    // Set directModeEnabled before requestPermission/openExclusive so non-web open claims AC in a single step
    this.directModeEnabled = true;
    const perm = await this.requestPermission(deviceName);
    if (!perm.granted) {
      this.directModeEnabled = prevDirect && !forWebActive ? prevDirect : false;
      this.acYieldedForWeb = prevYielded;
      this.savePrefs();
      return {
        'ok': false,
        'directModeEnabled': this.directModeEnabled,
        'error': perm.error ?? '未获得 USB 独占授权',
      };
    }
    const targetName = deviceName ?? perm.deviceName ?? '';
    if ((!this.isOpen() || (targetName && this.openDeviceName !== targetName)) && targetName) {
      const opened = this.openExclusive(targetName);
      if (opened.ok !== true) {
        this.directModeEnabled = false;
        this.acYieldedForWeb = false;
        this.savePrefs();
        return {
          'ok': false,
          'directModeEnabled': false,
          'error': opened.error ?? '打开 USB 声卡独占句柄失败',
        };
      }
    }
    this.preferredDeviceName = deviceName ?? perm.deviceName ?? this.preferredDeviceName;
    this.directModeEnabled = true;
    this.savePrefs();
    if (forWebActive) {
      if (this.directUacActive) {
        this.closeSonoraUac();
        this.closeArkPipe();
        this.openDeviceName = '';
      } else if (this.isAcClaimed()) {
        try { foliaNative.usbClaimAudioControl(false); } catch { /* ignore */ }
        this.cachedAcClaimed = false;
      }
      this.log('setDirectMode(true, forWebActive=true) -> keeping AC released for online Web Audio');
      this.emit('usb:acChanged', JSON.stringify({ acClaimed: false, directModeEnabled: true }));
      return {
        'ok': true,
        'directModeEnabled': true,
        'acClaimed': false,
        'acYieldedForWeb': true,
      };
    }
    let acClaimedNow = this.isAcClaimed();
    if (!acClaimedNow) {
      try {
        const crRaw = foliaNative.usbClaimAudioControl(true);
        const cr = JSON.parse(crRaw) as Record<string, Object>;
        acClaimedNow = cr['acClaimed'] === true;
        this.cachedAcClaimed = acClaimedNow;
        this.log(`claimAudioControl(true) -> ${crRaw}`);
      } catch (err) {
        this.cachedAcClaimed = false;
        this.log(`claimAudioControl(true) err: ${String(err)}`);
      }
    }
    if (this.onDirectModeChanged) {
      try { this.onDirectModeChanged(true); } catch { /* ignore */ }
    }
    this.emit('usb:acChanged', JSON.stringify({ acClaimed: acClaimedNow, directModeEnabled: true }));
    return {
      'ok': true,
      'directModeEnabled': true,
      'acClaimed': acClaimedNow,
    };
  }

  release(keepDirectPref?: boolean): void {
    this.acYieldedForWeb = false;
    this.cachedAcClaimed = false;
    if (keepDirectPref !== true) {
      this.directModeEnabled = false;
      this.savePrefs();
      if (this.onDirectModeChanged) {
        try { this.onDirectModeChanged(false); } catch { /* ignore */ }
      }
    }
    this.closeSonoraUac();
    try { foliaNative.usbDirectStop(); } catch { /* ignore */ }
    try { foliaNative.usbCloseExclusive(); } catch { /* ignore */ }
    this.closeArkPipe();
    this.openDeviceName = '';
    this.emit('usb:acChanged', JSON.stringify({ acClaimed: false, directModeEnabled: this.directModeEnabled }));
  }

  setHardwareVolume(percent: number, muted?: boolean): RawHwVolResult {
    if (this.directUacActive) {
      if (!this.uacHasHwVol) {
        return { ok: false, supported: false, acClaimed: true, error: 'device has no writable Feature Unit' };
      }
      try {
        const safe = Math.max(0, Math.min(100, Math.round(percent)));
        if (muted !== undefined && muted !== this.uacMuted) {
          foliaNative.uacSetHardwareMute(muted);
          this.uacMuted = muted;
        }
        const targetDb = this.mapPercentToUacDb(safe);
        if (Math.abs(targetDb - this.uacCurrentDb) < 0.1 && muted === undefined) {
          return {
            ok: true,
            supported: true,
            acClaimed: true,
            percent: safe,
            muted: this.uacMuted,
            dbVal: Math.round(this.uacCurrentDb * 256),
          };
        }
        const res = foliaNative.uacSetHardwareVolumeDb(targetDb);
        if (res.ok) {
          this.uacCurrentDb = res.appliedDb;
          this.log(`setHwVol(sonora-uac) pct=${safe} muted=${String(this.uacMuted)} db=${res.appliedDb.toFixed(1)}dB`);
        }
        return {
          ok: res.ok,
          supported: true,
          acClaimed: true,
          percent: safe,
          muted: this.uacMuted,
          dbVal: Math.round(res.appliedDb * 256),
        };
      } catch (err) {
        return { ok: false, supported: true, acClaimed: true, error: String(err) };
      }
    }
    try {
      const safe = Math.max(0, Math.min(100, Math.round(percent)));
      const raw = muted === undefined
        ? foliaNative.usbSetHardwareVolume(safe)
        : foliaNative.usbSetHardwareVolume(safe, muted);
      this.log(`setHwVol pct=${safe} muted=${String(muted)} -> ${raw}`);
      return JSON.parse(raw) as RawHwVolResult;
    } catch (err) {
      return { ok: false, supported: false, error: String(err) };
    }
  }

  directPlayUrl(url: string, headersJson: string, startSec: number): boolean {
    try {
      const raw = foliaNative.usbDirectPlayUrl(url, headersJson, Math.max(0, startSec));
      const parsed = JSON.parse(raw) as Record<string, Object>;
      return parsed['ok'] === true;
    } catch {
      return false;
    }
  }

  directSetPaused(paused: boolean): void {
    try { foliaNative.usbDirectSetPaused(paused); } catch { /* ignore */ }
  }

  directSeek(sec: number): void {
    try { foliaNative.usbDirectSeek(Math.max(0, sec)); } catch { /* ignore */ }
  }

  directSetLoop(loop: boolean): void {
    try { foliaNative.usbDirectSetLoop(loop); } catch { /* ignore */ }
  }

  directStop(): void {
    try { foliaNative.usbDirectStop(); } catch { /* ignore */ }
  }

  claimAudioControl(claim: boolean): boolean {
    if (!claim && this.directUacActive) {
      this.closeSonoraUac();
      this.closeArkPipe();
      this.openDeviceName = '';
      this.cachedAcClaimed = false;
      return false;
    }
    if (claim && !this.directUacActive && this.directModeEnabled && !this.acYieldedForWeb && this.openDeviceName) {
      const reopened = this.openExclusive(this.openDeviceName);
      if (reopened.ok === true && this.directUacActive) {
        this.cachedAcClaimed = true;
        return true;
      }
    }
    try {
      const raw = foliaNative.usbClaimAudioControl(claim);
      const parsed = JSON.parse(raw) as Record<string, Object>;
      const claimed = parsed['acClaimed'] === true;
      this.cachedAcClaimed = claimed;
      return claimed;
    } catch {
      return false;
    }
  }

  getDirectStatus(): UsbDirectStatus | null {
    if (this.directUacActive) {
      const snap: UsbDirectStatus = {
        state: this.uacStreaming ? 'playing' : 'paused',
        timePos: 0,
        duration: 0,
        paused: !this.uacStreaming,
        eofReached: false,
        codec: 'mpv-pcm',
        inSampleRate: this.uacActualRateHz,
        inFormat: 's32',
        inChannels: 2,
        inBits: 32,
        lockedSampleRate: this.uacActualRateHz,
        outFormat: `s${this.uacSubslotSize * 8}`,
        outBits: this.uacSubslotSize * 8,
        activeAlt: this.uacActiveAlt,
        subslotSize: this.uacSubslotSize,
        bitResolution: this.uacBitResolution,
        fbRateHz: this.uacFeedbackRateHz,
        fbPackets: this.uacPacketsSent,
        isoPacketsSent: this.uacPacketsSent,
        underruns: this.uacUnderruns,
        hwVolumeDb: this.uacHasHwVol ? Math.round(this.uacCurrentDb * 256) : null,
        acClaimed: true,
        asClaimed: true,
        lastDirectError: '',
      };
      return snap;
    }
    try {
      return JSON.parse(foliaNative.usbGetDirectStatus()) as UsbDirectStatus;
    } catch {
      return null;
    }
  }

  getStatusSnapshot(): Record<string, Object | boolean | number | string | null> {
    if (this.directUacActive) {
      const curPct = this.mapUacDbToPercent(this.uacCurrentDb);
      return {
        'directModeEnabled': this.directModeEnabled,
        'usbLibLoaded': true,
        'open': true,
        'deviceName': this.openDeviceName,
        'productName': this.uacProductName,
        'uacVersion': this.uacVersion,
        'acClaimed': true,
        'acClaimErrno': 0,
        'lastSetVolRc': this.uacHasHwVol ? 2 : -1,
        'lastSetVolErrno': 0,
        'hasFeatureUnit': this.uacHasHwVol,
        'volMinDb': Math.round(this.uacMinDb * 256),
        'volMaxDb': Math.round(this.uacMaxDb * 256),
        'volCurDb': Math.round(this.uacCurrentDb * 256),
        'volCurRc': this.uacHasHwVol ? 2 : -1,
        'sysVolLoaded': true,
        'sysVolRegistered': this.sysVolMgr !== null,
        'sysVolLevel': this.sysVolLevel,
        'sysVolMax': this.sysVolMax,
        'sysVolPercent': curPct,
        'sysVolMuted': this.uacMuted,
        'sysVolCbCount': 0,
        'sysVolApplyCount': 0,
        'hidClaimed': this.uacHidMonitor,
        'hidEndpoint': 0,
        'hidUsageCount': 0,
        'hidMode': 'sonora-uac',
        'hidEventCount': 0,
        'hidReadCalls': 0,
        'hidPacketCount': this.uacPacketsSent,
        'hidErrorCount': 0,
        'hidLastErrno': 0,
        'hidDisconnected': false,
        'hidKernelRebound': false,
        'hidLastRawHex': '',
        'ffReady': true,
        'ffError': '',
        'direct': this.getDirectStatus() as Object | null,
        'lastHidEvent': this.lastHidEvent as Object | null,
        'error': this.lastError,
      };
    }
    let st: RawNativeStatus = {};
    let probe: RawNativeProbeResult = {};
    try { st = JSON.parse(foliaNative.usbGetStatus()) as RawNativeStatus; } catch { /* ignore */ }
    try { probe = JSON.parse(foliaNative.usbProbeFf()) as RawNativeProbeResult; } catch { /* ignore */ }
    this.cachedAcClaimed = st.acClaimed === true;
    this.cachedSysVolLoaded = st.sysVolLoaded === true;
    const direct = this.getDirectStatus();
    return {
      'directModeEnabled': this.directModeEnabled,
      'usbLibLoaded': st.usbLibLoaded === true,
      'open': st.open === true,
      'deviceName': st.deviceName ?? '',
      'productName': st.productName ?? '',
      'uacVersion': Number(st.uacVersion ?? 0),
      'acClaimed': st.acClaimed === true,
      'acClaimErrno': Number(st.acClaimErrno ?? 0),
      'lastSetVolRc': Number(st.lastSetVolRc ?? -999),
      'lastSetVolErrno': Number(st.lastSetVolErrno ?? 0),
      'hasFeatureUnit': st.hasFeatureUnit === true,
      'volMinDb': Number(st.volMinDb ?? -15360),
      'volMaxDb': Number(st.volMaxDb ?? 0),
      'volCurDb': Number(st.volCurDb ?? 0),
      'volCurRc': Number(st.volCurRc ?? -999),
      'sysVolLoaded': st.sysVolLoaded === true,
      'sysVolRegistered': st.sysVolRegistered === true,
      'sysVolLevel': Number(st.sysVolLevel ?? -1),
      'sysVolMax': Number(st.sysVolMax ?? 15),
      'sysVolPercent': Number(st.sysVolPercent ?? -1),
      'sysVolMuted': st.sysVolMuted === true,
      'sysVolCbCount': Number(st.sysVolCbCount ?? 0),
      'sysVolApplyCount': Number(st.sysVolApplyCount ?? 0),
      'hidClaimed': st.hidClaimed === true,
      'hidEndpoint': Number(st.hidEndpoint ?? 0),
      'hidUsageCount': Number(st.hidUsageCount ?? 0),
      'hidMode': st.hidMode ?? '',
      'hidEventCount': Number(st.hidEventCount ?? 0),
      'hidReadCalls': Number(st.hidReadCalls ?? 0),
      'hidPacketCount': Number(st.hidPacketCount ?? 0),
      'hidErrorCount': Number(st.hidErrorCount ?? 0),
      'hidLastErrno': Number(st.hidLastErrno ?? 0),
      'hidDisconnected': st.hidDisconnected === true,
      'hidKernelRebound': st.hidKernelRebound === true,
      'hidLastRawHex': st.hidLastRawHex ?? '',
      'ffReady': probe.symbolsOk === true,
      'ffError': probe.error ?? '',
      'direct': direct as Object | null,
      'lastHidEvent': this.lastHidEvent as Object | null,
      'error': this.lastError,
    };
  }

  async invoke(action: string, payload: Record<string, Object | null>): Promise<Object> {
    if (action === 'usbDacList') {
      this.nudgeAutoAttach();
      const list = this.listDevices();
      let stPre: RawNativeStatus = {};
      try { stPre = JSON.parse(foliaNative.usbGetStatus()) as RawNativeStatus; } catch { /* ignore */ }
      if (stPre.open === true) {
        let stillHere = false;
        for (let i = 0; i < list.devices.length; i++) {
          if (list.devices[i].deviceName === stPre.deviceName) {
            stillHere = true;
            break;
          }
        }
        if (stPre.hidDisconnected === true || !stillHere) {
          this.log(`usbDacList released stale/disconnected handle: ${stPre.deviceName ?? ''} disconnected=${String(stPre.hidDisconnected === true)} present=${String(stillHere)}`);
          this.release(true);
        }
      }
      // Auto-open HID monitor when a permitted DAC is attached but not opened yet
      if (list.devices.length > 0 && !this.isOpen()) {
        const chosen = this.pickPreferredDevice(list.devices, true, false);
        if (chosen) {
          this.openExclusive(chosen.deviceName);
        }
      }
      const res: Record<string, Object> = {
        'ok': true,
        'list': list as Object,
        'status': this.getStatusSnapshot() as Object,
      };
      return res as Object;
    }
    if (action === 'usbDacRequestPermission') {
      this.nudgeAutoAttach();
      const devName = typeof payload['deviceName'] === 'string' ? (payload['deviceName'] as string) : undefined;
      return (await this.requestPermission(devName)) as Object;
    }
    if (action === 'usbDacSetDirectMode') {
      this.nudgeAutoAttach();
      const enabled = payload['enabled'] === true;
      const devName = typeof payload['deviceName'] === 'string' ? (payload['deviceName'] as string) : undefined;
      const forWebActive = payload['forWebActive'] === true;
      return (await this.setDirectMode(enabled, devName, forWebActive)) as Object;
    }
    if (action === 'usbDacRelease') {
      this.release();
      const res: Record<string, Object> = { 'ok': true };
      return res as Object;
    }
    if (action === 'usbDacClaimAudioControl') {
      const claim = payload['claim'] === true;
      const forWeb = payload['forWeb'] === true;
      if (!claim && forWeb) {
        this.acYieldedForWeb = true;
      } else if (claim) {
        this.acYieldedForWeb = false;
      }
      if (!claim && this.directUacActive) {
        this.closeSonoraUac();
        this.closeArkPipe();
        this.openDeviceName = '';
        this.cachedAcClaimed = false;
        this.log(`claimAudioControl(false, forWeb=${String(forWeb)}) -> released sonora-uac`);
        this.emit('usb:acChanged', JSON.stringify({ acClaimed: false, directModeEnabled: this.directModeEnabled }));
        const relRes: Record<string, Object> = { 'ok': true, 'acClaimed': false };
        return relRes as Object;
      }
      if (claim && !this.directUacActive && this.directModeEnabled && !this.acYieldedForWeb && this.openDeviceName) {
        const reopened = this.openExclusive(this.openDeviceName);
        if (reopened.ok === true && this.directUacActive) {
          this.log(`claimAudioControl(true) -> opened sonora-uac`);
          this.emit('usb:acChanged', JSON.stringify({ acClaimed: true, directModeEnabled: this.directModeEnabled }));
          if (this.onDirectModeChanged) {
            try { this.onDirectModeChanged(true); } catch { /* ignore */ }
          }
          const okRes: Record<string, Object> = { 'ok': true, 'acClaimed': true };
          return okRes as Object;
        }
      }
      try {
        const crRaw = foliaNative.usbClaimAudioControl(claim);
        const cr = JSON.parse(crRaw) as Record<string, Object>;
        this.cachedAcClaimed = cr['acClaimed'] === true;
        this.log(`claimAudioControl(${String(claim)}, forWeb=${String(forWeb)}) -> ${crRaw}`);
        this.emit('usb:acChanged', JSON.stringify({ acClaimed: this.cachedAcClaimed, directModeEnabled: this.directModeEnabled }));
        if (claim && this.cachedAcClaimed && this.directModeEnabled && !this.acYieldedForWeb && this.onDirectModeChanged) {
          try { this.onDirectModeChanged(true); } catch { /* ignore */ }
        }
        return cr as Object;
      } catch (err) {
        const failRes: Record<string, Object> = { 'ok': false, 'error': String(err) };
        return failRes as Object;
      }
    }
    if (action === 'usbDacSetHardwareVolume') {
      const pct = typeof payload['percent'] === 'number' ? (payload['percent'] as number) : 100;
      const hasMuted = typeof payload['muted'] === 'boolean';
      return this.setHardwareVolume(pct, hasMuted ? (payload['muted'] as boolean) : undefined) as Object;
    }
    const unknownRes: Record<string, Object> = { 'ok': false, 'error': `Unknown usb action: ${action}` };
    return unknownRes as Object;
  }

  private tryAutoAttach(): void {
    try {
      if (this.directUacActive) {
        return;
      }
      const direct = this.getDirectStatus();
      if (direct && (direct.state === 'starting' || direct.state === 'playing')) {
        return;
      }
      const list = this.listDevices();
      const devices = list.ok ? list.devices : [];
      const present: Set<string> = new Set<string>();
      for (let i = 0; i < devices.length; i++) {
        if (devices[i].deviceName) present.add(devices[i].deviceName);
      }
      const stalePrompted: string[] = [];
      this.autoPromptedDevices.forEach((name: string) => {
        if (!present.has(name)) stalePrompted.push(name);
      });
      for (let i = 0; i < stalePrompted.length; i++) {
        this.autoPromptedDevices.delete(stalePrompted[i]);
      }
      let st: RawNativeStatus = {};
      try { st = JSON.parse(foliaNative.usbGetStatus()) as RawNativeStatus; } catch { /* ignore */ }
      this.cachedAcClaimed = st.acClaimed === true;

      // Hotplug self-healing: release stale handle if disconnected or removed from USB bus
      if (st.open === true) {
        let stillPresent = false;
        for (let i = 0; i < devices.length; i++) {
          if (devices[i].deviceName === st.deviceName) {
            stillPresent = true;
            break;
          }
        }
        if (st.hidDisconnected === true || !stillPresent) {
          this.log(`stale/disconnected device released: ${st.deviceName ?? ''} disconnected=${String(st.hidDisconnected === true)} present=${String(stillPresent)}`);
          this.release(true);
          try { st = JSON.parse(foliaNative.usbGetStatus()) as RawNativeStatus; } catch { st = {}; }
        }
      }

      if (devices.length === 0) {
        this.autoPromptedDevices.clear();
        if (!list.ok || st.open !== true) {
          this.consecutiveEmptyOrErrScans += 1;
          this.autoAttachBackoffMs = this.computeAutoAttachBackoffMs(this.consecutiveEmptyOrErrScans);
        } else {
          this.consecutiveEmptyOrErrScans = 0;
          this.autoAttachBackoffMs = 4000;
        }
        return;
      }
      this.consecutiveEmptyOrErrScans = 0;
      this.autoAttachBackoffMs = 4000;
      const target = this.pickPreferredDevice(devices, true, true);
      if (!target) {
        // HarmonyOS resets USB HasRight after reinstall/replug; auto-prompt once per plug-in session.
        const unauth = this.pickPreferredDevice(devices, false, true);
        if (unauth && !this.autoPromptInFlight && !this.autoPromptedDevices.has(unauth.deviceName)) {
          this.autoPromptedDevices.add(unauth.deviceName);
          this.autoPromptInFlight = true;
          this.log(`auto-requesting USB permission: ${unauth.deviceName} (${unauth.productName || 'USB DAC'})`);
          void this.requestPermission(unauth.deviceName).finally(() => {
            this.autoPromptInFlight = false;
          });
        }
        return;
      }
      const needOpen = st.open !== true
        || st.deviceName !== target.deviceName
        || (target.hasHid && st.hidClaimed !== true && st.hidKernelRebound !== true);
      if (needOpen) {
        this.log(`auto-attach HID monitor: ${target.deviceName} (${target.productName || 'USB DAC'})`);
        const opened = this.openExclusive(target.deviceName);
        if (opened.ok === true && this.directModeEnabled && !this.acYieldedForWeb && this.isAcClaimed()) {
          this.emit('usb:acChanged', JSON.stringify({ acClaimed: true, directModeEnabled: true }));
          if (this.onDirectModeChanged) {
            try { this.onDirectModeChanged(true); } catch { /* ignore */ }
          }
        }
      } else if (this.directModeEnabled && !this.acYieldedForWeb && st.open === true && st.acClaimed !== true) {
        try {
          const crRaw = foliaNative.usbClaimAudioControl(true);
          const cr = JSON.parse(crRaw) as Record<string, Object>;
          if (cr['acClaimed'] === true) {
            this.cachedAcClaimed = true;
            this.log(`auto-claimed AC interface: ${crRaw}`);
            this.emit('usb:acChanged', JSON.stringify({ acClaimed: true, directModeEnabled: true }));
            if (this.onDirectModeChanged) {
              try { this.onDirectModeChanged(true); } catch { /* ignore */ }
            }
          }
        } catch (err) {
          this.log(`auto-claim AC err: ${String(err)}`);
        }
      }
    } catch (err) {
      this.consecutiveEmptyOrErrScans += 1;
      this.autoAttachBackoffMs = this.computeAutoAttachBackoffMs(this.consecutiveEmptyOrErrScans);
      this.log(`auto-attach check failed: ${String(err)}`);
    } finally {
      if (this.autoAttachActive) {
        this.scheduleNextAutoAttach(this.autoAttachBackoffMs);
      }
    }
  }

  private computeAutoAttachBackoffMs(count: number): number {
    if (count <= 2) return 4000;
    if (count <= 5) return 12000;
    if (count <= 10) return 30000;
    return 60000;
  }

  private scheduleNextAutoAttach(delayMs: number): void {
    if (this.autoAttachTimer >= 0) {
      clearTimeout(this.autoAttachTimer);
      this.autoAttachTimer = -1;
    }
    this.autoAttachTimer = setTimeout(() => {
      this.autoAttachTimer = -1;
      if (!this.autoAttachActive) return;
      this.tryAutoAttach();
    }, delayMs);
  }

  nudgeAutoAttach(): void {
    const prevBackoff = this.autoAttachBackoffMs;
    this.consecutiveEmptyOrErrScans = 0;
    this.autoAttachBackoffMs = 4000;
    // Never starve an already-armed <= 4s timer when usbDacList polls every 2s!
    if (this.autoAttachActive && (this.autoAttachTimer < 0 || prevBackoff > 4000)) {
      this.scheduleNextAutoAttach(4000);
    }
  }

  startAutoAttach(): void {
    this.stopAutoAttach();
    this.autoAttachActive = true;
    this.autoAttachBackoffMs = 4000;
    this.consecutiveEmptyOrErrScans = 0;
    this.scheduleNextAutoAttach(1500);
  }

  stopAutoAttach(): void {
    this.autoAttachActive = false;
    if (this.autoAttachTimer >= 0) {
      clearTimeout(this.autoAttachTimer);
      this.autoAttachTimer = -1;
    }
  }

  destroy(): void {
    this.stopAutoAttach();
    this.release(true);
  }
}
