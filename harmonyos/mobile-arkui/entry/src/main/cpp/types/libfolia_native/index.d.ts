export interface NativeCapabilities {
  mpvLoaded: boolean;
  mnnLoaded: boolean;
  mnnIsa: string;
  mpvError: string;
  mnnError: string;
}

export const getNativeCapabilities: () => NativeCapabilities;
export const mpvCreate: () => Object | null;
export const mpvSetOption: (handle: Object, key: string, value: string) => number;
export const mpvInit: (handle: Object, onEvent: (eventJson: string) => void) => number;
export const mpvCommand: (handle: Object, args: string[]) => number;
export const mpvObserve: (handle: Object, id: number, propName: string) => number;
export const mpvSetPropAsync: (handle: Object, propName: string, value: string) => number;
export const mpvDestroy: (handle: Object) => void;
