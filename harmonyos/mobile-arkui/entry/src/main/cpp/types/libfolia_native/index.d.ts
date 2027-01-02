export interface NativeCapabilities {
  mpvLoaded: boolean;
  mnnLoaded: boolean;
  mnnIsa: string;
  mpvError: string;
  mnnError: string;
  ffmpegLoaded?: boolean;
  ffmpegVersion?: string;
}

export const getNativeCapabilities: () => NativeCapabilities;
export const mpvCreate: () => Object | null;
export const mpvSetOption: (handle: Object, key: string, value: string) => number;
export const mpvInit: (handle: Object, onEvent: (eventJson: string) => void) => number;
export const mpvCommand: (handle: Object, args: string[]) => number;
export const mpvObserve: (handle: Object, id: number, propName: string) => number;
export const mpvSetPropAsync: (handle: Object, propName: string, value: string) => number;
export const mpvSetPropStringList: (handle: Object, propName: string, values: string[]) => number;
export const mpvDestroy: (handle: Object) => void;

export const usbListAudioDevices: () => string;
export const usbRequestPermission: (deviceName: string) => Promise<string>;
export const usbOpenExclusive: (deviceName: string, onHidEvent?: (eventJson: string) => void, claimAc?: boolean) => string;
export const usbOpenExclusiveWithFd: (deviceName: string, productName: string, vendorId: number, productId: number, fd: number, onHidEvent?: (eventJson: string) => void, claimAc?: boolean) => string;
export const usbClaimAudioControl: (claim: boolean) => string;
export const usbStartPcmIsoStream: (fifoPath: string, sampleRate: number, channels: number, bits: number) => string;
export const usbStopPcmIsoStream: () => string;
export const usbSetHardwareVolume: (percent: number, muted?: boolean) => string;
export const usbCloseExclusive: () => string;
export const usbGetStatus: () => string;
export const usbProbeFf: () => string;
export const usbDirectPlayUrl: (url: string, headersJson: string, startSec: number) => string;
export const usbDirectSetPaused: (paused: boolean) => string;
export const usbDirectSeek: (sec: number) => string;
export const usbDirectSetLoop: (loop: boolean) => string;
export const usbDirectStop: () => string;
export const usbGetDirectStatus: () => string;
export const usbListOutputDevices: () => string;
export const usbSelectOutputDevice: (deviceKey: string) => string;

export interface UacOpenResult {
  ok: boolean;
  message: string;
  uacVersion: number;
  featureUnitId: number;
  clockSourceId: number;
  hasHardwareVolume: boolean;
  minDb: number;
  maxDb: number;
  resDb: number;
  currentDb: number;
  activeAltSetting: number;
  subslotSize: number;
  bitResolution: number;
  hasHidMonitor: boolean;
  supportedRates: number[];
}

export interface UacStreamConfigResult {
  ok: boolean;
  actualRateHz: number;
  altSetting: number;
  subslotSize: number;
  bitResolution: number;
  message: string;
}

export interface UacHwVolSetResult {
  ok: boolean;
  appliedDb: number;
}

export interface UacHwVolGetResult {
  ok: boolean;
  currentDb: number;
  minDb: number;
  maxDb: number;
  resDb: number;
}

export interface UacPollStateResult {
  active: boolean;
  unplugged: boolean;
  streaming: boolean;
  actualRateHz: number;
  currentDb: number;
  minDb: number;
  maxDb: number;
  underruns: number;
  packetsSent: number;
  feedbackRateHz: number;
  pendingHidEvents: string[];
}

export const uacOpen: (fd: number, rawDesc: ArrayBuffer, fifoPath: string) => UacOpenResult;
export const uacConfigureStream: (sampleRateHz: number, channels: number, inputBits: number) => UacStreamConfigResult;
export const uacSetStreaming: (playing: boolean) => void;
export const uacFlushPcm: () => void;
export const uacUnblockFifo: (discard: boolean, durationMs: number) => void;
export const uacSetHardwareVolumeDb: (db: number) => UacHwVolSetResult;
export const uacGetHardwareVolumeDb: () => UacHwVolGetResult;
export const uacSetHardwareMute: (muted: boolean) => boolean;
export const uacPollState: () => UacPollStateResult;
export const uacClose: () => void;
export const uacSetExclusiveSession: (active: boolean) => boolean;
