import { usbManager } from '@kit.BasicServicesKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import foliaNative from 'libfolia_native.so';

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

  constructor(emit: (event: string, dataJson: string) => void, onDebugLog?: (line: string) => void) {
    this.emit = emit;
    this.onDebugLog = onDebugLog ?? null;
  }

  setOnDirectModeChanged(cb: ((enabled: boolean) => void) | null): void {
    this.onDirectModeChanged = cb;
  }

  initPrefs(filesDir: string): void {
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

  isOpen(): boolean {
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
    return this.directModeEnabled && !this.acYieldedForWeb && this.openDeviceName.length > 0 && this.cachedAcClaimed;
  }

  isSysVolActive(): boolean {
    return this.isDirectAudioActive() && this.cachedSysVolLoaded;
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

  listDevices(): UsbDacListResponse {
    try {
      const raw = foliaNative.usbListAudioDevices();
      const parsed = JSON.parse(raw) as RawNativeUsbList;
      if (parsed.rc === 14400004 || parsed.rc === 88080389) {
        return { ok: true, totalUsb: 0, devices: [] };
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
        return {
          ok: true,
          totalUsb: Number(parsed.totalUsb ?? out.length),
          devices: out,
        };
      }
    } catch (err) {
      this.log(`native list fallback: ${String(err)}`);
    }
    return this.listDevicesViaArkTs();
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
      for (let waited = 0; waited < 250; waited += 25) {
        const ds = this.getDirectStatus();
        if (!ds || (!ds.asClaimed && ds.state !== 'playing' && ds.state !== 'starting')) break;
        await new Promise<void>((r: () => void) => { setTimeout(r, 25); });
      }
      try { foliaNative.usbClaimAudioControl(false); } catch { /* ignore */ }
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
      if (this.isAcClaimed()) {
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
    try { foliaNative.usbDirectStop(); } catch { /* ignore */ }
    try { foliaNative.usbCloseExclusive(); } catch { /* ignore */ }
    this.closeArkPipe();
    this.openDeviceName = '';
    this.emit('usb:acChanged', JSON.stringify({ acClaimed: false, directModeEnabled: this.directModeEnabled }));
  }

  setHardwareVolume(percent: number, muted?: boolean): RawHwVolResult {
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
    try {
      return JSON.parse(foliaNative.usbGetDirectStatus()) as UsbDirectStatus;
    } catch {
      return null;
    }
  }

  getStatusSnapshot(): Record<string, Object | boolean | number | string | null> {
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
