import { common } from '@kit.AbilityKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import foliaNative, { NativeCapabilities } from 'libfolia_native.so';

export interface MobileMnnStatus {
  bridgeLoaded: boolean;
  isa: string;
  modelsDir: string;
  beatThisReady: boolean;
  htdemucsReady: boolean;
  error: string;
}

export class MobileMnnService {
  private context: common.UIAbilityContext | null = null;
  private modelsDir: string = '';

  init(context: common.UIAbilityContext): void {
    this.context = context;
    this.modelsDir = `${context.filesDir}/models`;
    try {
      if (!fs.accessSync(this.modelsDir)) {
        fs.mkdirSync(this.modelsDir);
      }
    } catch {
      try {
        fs.mkdirSync(this.modelsDir);
      } catch {
        // ignore
      }
    }
  }

  getStatus(): MobileMnnStatus {
    let bridgeLoaded = false;
    let isa = 'unavailable';
    let error = '';
    try {
      const caps: NativeCapabilities = foliaNative.getNativeCapabilities();
      bridgeLoaded = caps.mnnLoaded;
      isa = caps.mnnIsa;
      error = caps.mnnError;
    } catch (err) {
      error = String(err);
    }

    let beatThisReady = false;
    let htdemucsReady = false;
    if (this.modelsDir) {
      try { beatThisReady = fs.accessSync(`${this.modelsDir}/beat_this-wgsl.bin`); } catch { beatThisReady = false; }
      try { htdemucsReady = fs.accessSync(`${this.modelsDir}/htdemucs-wgsl.bin`); } catch { htdemucsReady = false; }
    }
    return {
      bridgeLoaded,
      isa,
      modelsDir: this.modelsDir,
      beatThisReady,
      htdemucsReady,
      error,
    };
  }
}
