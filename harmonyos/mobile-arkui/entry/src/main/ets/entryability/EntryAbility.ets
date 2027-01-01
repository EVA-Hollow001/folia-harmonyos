import { AbilityConstant, Configuration, ConfigurationConstant, UIAbility, Want } from '@kit.AbilityKit';
import { fileUri } from '@kit.CoreFileKit';
import { KeyboardAvoidMode, window } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';

const MAX_CONTINUATION_PAYLOAD_CHARS = 65536;

function isTrustedLanSyncUrl(raw: string): boolean {
  const trimmed = raw.trim();
  const m = /^https?:\/\/([^\/\s@?#]+)(?:[\/?#]|$)/i.exec(trimmed);
  if (!m || !m[1]) return false;
  const authority = m[1];
  if (authority.startsWith('[')) return false;
  const colonIdx = authority.lastIndexOf(':');
  let host = authority;
  if (colonIdx >= 0) {
    host = authority.substring(0, colonIdx);
    const portStr = authority.substring(colonIdx + 1);
    if (!/^\d{1,5}$/.test(portStr)) return false;
    const port = Number(portStr);
    if (port < 1 || port > 65535) return false;
  }
  const lowerHost = host.toLowerCase();
  if (lowerHost === 'localhost' || lowerHost === '127.0.0.1') return true;
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lowerHost);
  if (!octets) return false;
  const a = Number(octets[1]);
  const b = Number(octets[2]);
  const c = Number(octets[3]);
  const d = Number(octets[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export default class EntryAbility extends UIAbility {
  private mainWin: window.Window | null = null;
  private avoidAreaCb: ((area: window.AvoidAreaOptions) => void) | null = null;
  private winEventCb: ((ev: window.WindowEventType) => void) | null = null;
  private winSizeCb: ((size: window.Size) => void) | null = null;
  private keyboardHeightCb: ((height: number) => void) | null = null;
  private keyboardHeightPx: number = 0;
  private openAudioSeq: number = 0;

  private extractQueryParam(rawUrl: string, paramName: string): string {
    const qIdx = rawUrl.indexOf('?');
    if (qIdx < 0) return '';
    const hashIdx = rawUrl.indexOf('#', qIdx);
    const query = hashIdx >= 0 ? rawUrl.substring(qIdx + 1, hashIdx) : rawUrl.substring(qIdx + 1);
    const pairs = query.split('&');
    const prefix = `${paramName}=`;
    for (let i = 0; i < pairs.length; i++) {
      const part = pairs[i];
      if (part.startsWith(prefix)) {
        const rawVal = part.substring(prefix.length);
        try {
          return decodeURIComponent(rawVal).trim();
        } catch {
          return rawVal.replace(/\+/g, ' ').trim();
        }
      }
    }
    return '';
  }

  private extractExternalAudioUri(want: Want): string {
    const rawUri = typeof want.uri === 'string' ? want.uri.trim() : '';
    if (rawUri.length > 0) {
      const lowerUri = rawUri.toLowerCase();
      if (lowerUri.startsWith('file://')) {
        return rawUri;
      }
      if (lowerUri.startsWith('folia://')) {
        const qUri = this.extractQueryParam(rawUri, 'uri') || this.extractQueryParam(rawUri, 'file');
        if (qUri.toLowerCase().startsWith('file://')) {
          return qUri;
        }
        if (qUri.startsWith('/')) {
          try {
            return fileUri.getUriFromPath(qUri);
          } catch {
            return `file://${qUri}`;
          }
        }
        // Do not return early: allow fallback to want.parameters (ability.params.stream / ohos.aafwk.param.uri)
      }
    }
    const params = want.parameters;
    if (params) {
      const streamParam = params['ability.params.stream'];
      if (Array.isArray(streamParam) && streamParam.length > 0 && typeof streamParam[0] === 'string') {
        const candidate = streamParam[0].trim();
        if (candidate.toLowerCase().startsWith('file://')) {
          return candidate;
        }
      }
      const fallbackUri = params['ohos.aafwk.param.uri'];
      if (typeof fallbackUri === 'string') {
        const candidate = fallbackUri.trim();
        if (candidate.toLowerCase().startsWith('file://')) {
          return candidate;
        }
      }
    }
    return '';
  }

  private captureExternalAudioWant(want: Want): void {
    const uri = this.extractExternalAudioUri(want);
    if (uri.length === 0) return;
    this.openAudioSeq += 1;
    const payload = JSON.stringify({ uri: uri, seq: `${Date.now()}_${this.openAudioSeq}` });
    AppStorage.setOrCreate<string>('foliaPendingOpenAudioPayload', payload);
    console.info(`[FoliaMobile] captured external audio want uri=${uri}`);
  }

  private syncColorMode(colorMode?: ConfigurationConstant.ColorMode): void {
    if (colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK) {
      AppStorage.setOrCreate<string>('systemColorMode', 'dark');
    } else if (colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_LIGHT) {
      AppStorage.setOrCreate<string>('systemColorMode', 'light');
    }
  }

  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    AppStorage.setOrCreate<number>('safeAreaTop', 0);
    AppStorage.setOrCreate<number>('safeAreaBottom', 0);
    AppStorage.setOrCreate<number>('safeAreaLeft', 0);
    AppStorage.setOrCreate<number>('safeAreaRight', 0);
    AppStorage.setOrCreate<string>('mobileGlassMode', 'off');
    AppStorage.setOrCreate<boolean>('mobileImmersiveLight', false);
    AppStorage.setOrCreate<string>('mobileThemeBg', '#FF09090B');
    AppStorage.setOrCreate<string>('foliaPendingOpenAudioPayload', '');
    this.syncColorMode(this.context.config?.colorMode);
    if (want.parameters) {
      const lanUrl = want.parameters['syncModsFromLan'];
      if (typeof lanUrl === 'string' && lanUrl.length > 0) {
        const hashPinMatch = /#pin=([^&#]+)/i.exec(lanUrl);
        const cleanUrl = lanUrl.split('#')[0].trim();
        const paramPin = typeof want.parameters['syncModsPin'] === 'string' ? want.parameters['syncModsPin'].trim() : '';
        const resolvedPin = paramPin || (hashPinMatch ? decodeURIComponent(hashPinMatch[1]).trim() : '');
        if (isTrustedLanSyncUrl(cleanUrl)) {
          AppStorage.setOrCreate<string>('foliaPendingLanSyncPin', resolvedPin);
          AppStorage.setOrCreate<string>('foliaPendingLanSyncUrl', cleanUrl);
          console.info(`[FoliaMobile] pending LAN mod sync: ${cleanUrl} (hasPin=${resolvedPin.length > 0})`);
        } else {
          console.warn('[FoliaMobile] rejected untrusted syncModsFromLan url');
        }
      }
    }
    if (launchParam.launchReason === AbilityConstant.LaunchReason.CONTINUATION && want.parameters) {
      const payload = want.parameters['foliaContinuationState'];
      if (typeof payload === 'string' && payload.length > 0 && payload.length <= MAX_CONTINUATION_PAYLOAD_CHARS) {
        AppStorage.setOrCreate<string>('foliaPendingContinuation', payload);
      }
    }
    this.captureExternalAudioWant(want);
    console.info(`[FoliaMobile] onCreate ${want.abilityName ?? ''}`);
  }

  onConfigurationUpdate(newConfig: Configuration): void {
    this.syncColorMode(newConfig?.colorMode);
  }

  onNewWant(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    if (want.parameters) {
      const lanUrl = want.parameters['syncModsFromLan'];
      if (typeof lanUrl === 'string' && lanUrl.length > 0) {
        const hashPinMatch = /#pin=([^&#]+)/i.exec(lanUrl);
        const cleanUrl = lanUrl.split('#')[0].trim();
        const paramPin = typeof want.parameters['syncModsPin'] === 'string' ? want.parameters['syncModsPin'].trim() : '';
        const resolvedPin = paramPin || (hashPinMatch ? decodeURIComponent(hashPinMatch[1]).trim() : '');
        if (isTrustedLanSyncUrl(cleanUrl)) {
          AppStorage.setOrCreate<string>('foliaPendingLanSyncPin', resolvedPin);
          AppStorage.setOrCreate<string>('foliaPendingLanSyncUrl', cleanUrl);
          console.info(`[FoliaMobile] pending LAN mod sync: ${cleanUrl} (hasPin=${resolvedPin.length > 0})`);
        } else {
          console.warn('[FoliaMobile] rejected untrusted syncModsFromLan url');
        }
      }
    }
    if (launchParam.launchReason === AbilityConstant.LaunchReason.CONTINUATION && want.parameters) {
      const payload = want.parameters['foliaContinuationState'];
      if (typeof payload === 'string' && payload.length > 0 && payload.length <= MAX_CONTINUATION_PAYLOAD_CHARS) {
        AppStorage.setOrCreate<string>('foliaPendingContinuation', payload);
      }
    }
    this.captureExternalAudioWant(want);
  }

  onContinue(wantParam: Record<string, Object>): AbilityConstant.OnContinueResult {
    const state = AppStorage.get<string>('foliaContinuationState') ?? '';
    if (state.length > 0) {
      wantParam['foliaContinuationState'] = state;
      console.info('[FoliaMobile] onContinue agreed with playback snapshot');
      return AbilityConstant.OnContinueResult.AGREE;
    }
    return AbilityConstant.OnContinueResult.REJECT;
  }

  private applyImmersive(mainWin: window.Window): void {
    try {
      const mode = AppStorage.get<string>('mobileGlassMode') ?? 'off';
      const themeBg = AppStorage.get<string>('mobileThemeBg') ?? '#FF09090B';
      mainWin.setWindowBackgroundColor(mode === 'desktop' ? '#00000000' : themeBg);
    } catch (bgErr) {
      const be = bgErr as BusinessError;
      console.warn(`[FoliaMobile] setWindowBackgroundColor warn: ${be?.code} ${be?.message}`);
    }
    void mainWin.setWindowLayoutFullScreen(true).catch((e: BusinessError) => {
      console.warn(`[FoliaMobile] setWindowLayoutFullScreen warn: ${e?.code} ${e?.message}`);
    });
    void mainWin.setWindowSystemBarEnable([]).catch((e: BusinessError) => {
      console.warn(`[FoliaMobile] setWindowSystemBarEnable warn: ${e?.code} ${e?.message}`);
    });
    void mainWin.setSpecificSystemBarEnabled('status', false, true).catch((e: BusinessError) => {
      console.warn(`[FoliaMobile] setSpecificSystemBarEnabled status warn: ${e?.code} ${e?.message}`);
    });
    void mainWin.setSpecificSystemBarEnabled('navigationIndicator', false, true).catch((e: BusinessError) => {
      console.warn(`[FoliaMobile] setSpecificSystemBarEnabled nav warn: ${e?.code} ${e?.message}`);
    });
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    windowStage.loadContent('pages/Index', (err: BusinessError) => {
      if (err.code) {
        console.error(`[FoliaMobile] loadContent failed: ${err.code} ${err.message}`);
        return;
      }
      try {
        const mainWin = windowStage.getMainWindowSync();
        this.mainWin = mainWin;
        AppStorage.setOrCreate<window.Window>('foliaMainWindow', mainWin);
        this.applyImmersive(mainWin);
        try {
          mainWin.getUIContext().setKeyboardAvoidMode(KeyboardAvoidMode.RESIZE);
        } catch (kbErr) {
          const kbe = kbErr as BusinessError;
          console.warn(`[FoliaMobile] setKeyboardAvoidMode warn: ${kbe?.code} ${kbe?.message}`);
        }
        this.keyboardHeightCb = (height: number) => {
          this.keyboardHeightPx = height > 0 ? height : 0;
          try {
            const kbVp = Math.round(mainWin.getUIContext().px2vp(this.keyboardHeightPx));
            AppStorage.setOrCreate<number>('keyboardHeight', kbVp);
          } catch {
            // ignore
          }
        };
        mainWin.on('keyboardHeightChange', this.keyboardHeightCb);

        const updateSafeArea = (): void => {
          try {
            const cutoutArea = mainWin.getWindowAvoidArea(window.AvoidAreaType.TYPE_CUTOUT);
            const navArea = mainWin.getWindowAvoidArea(window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR);
            const sysArea = mainWin.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM);
            const winRect = mainWin.getWindowProperties().windowRect;
            const cutoutTopPx = cutoutArea.topRect.height > 0 ? (cutoutArea.topRect.top + cutoutArea.topRect.height) : 0;
            const topPx = Math.max(cutoutTopPx, sysArea.topRect.height);
            const cutoutBottomPx = (cutoutArea.bottomRect.height > 0 && winRect.height > 0)
              ? Math.max(cutoutArea.bottomRect.height, winRect.height - cutoutArea.bottomRect.top)
              : cutoutArea.bottomRect.height;
            const bottomPx = Math.max(navArea.bottomRect.height, sysArea.bottomRect.height, cutoutBottomPx);
            const cutoutLeftPx = cutoutArea.leftRect.width > 0 ? (cutoutArea.leftRect.left + cutoutArea.leftRect.width) : 0;
            const leftPx = Math.max(cutoutLeftPx, sysArea.leftRect.width);
            const cutoutRightPx = (cutoutArea.rightRect.width > 0 && winRect.width > 0)
              ? Math.max(cutoutArea.rightRect.width, winRect.width - cutoutArea.rightRect.left)
              : cutoutArea.rightRect.width;
            const rightPx = Math.max(cutoutRightPx, sysArea.rightRect.width);
            const uiCtx = mainWin.getUIContext();
            const topVp = Math.round(uiCtx.px2vp(topPx));
            const bottomVp = Math.round(uiCtx.px2vp(bottomPx));
            const leftVp = Math.round(uiCtx.px2vp(leftPx));
            const rightVp = Math.round(uiCtx.px2vp(rightPx));
            AppStorage.setOrCreate<number>('safeAreaTop', topVp);
            AppStorage.setOrCreate<number>('safeAreaBottom', bottomVp);
            AppStorage.setOrCreate<number>('safeAreaLeft', leftVp);
            AppStorage.setOrCreate<number>('safeAreaRight', rightVp);
            console.info(`[FoliaSafeArea] top=${topVp} bottom=${bottomVp} left=${leftVp} right=${rightVp}`);
          } catch (ae) {
            const abe = ae as BusinessError;
            console.warn(`[FoliaMobile] updateSafeArea warn: ${abe?.code} ${abe?.message}`);
          }
        };

        updateSafeArea();
        this.avoidAreaCb = () => {
          updateSafeArea();
        };
        this.winEventCb = (ev: window.WindowEventType) => {
          if (ev === window.WindowEventType.WINDOW_ACTIVE || ev === window.WindowEventType.WINDOW_SHOWN) {
            if (this.keyboardHeightPx === 0) {
              this.applyImmersive(mainWin);
            }
            updateSafeArea();
          }
        };
        this.winSizeCb = () => {
          updateSafeArea();
          if (this.keyboardHeightPx === 0) {
            this.applyImmersive(mainWin);
          }
        };
        mainWin.on('avoidAreaChange', this.avoidAreaCb);
        mainWin.on('windowEvent', this.winEventCb);
        mainWin.on('windowSizeChange', this.winSizeCb);
      } catch (e) {
        const be = e as BusinessError;
        console.warn(`[FoliaMobile] window setup warning: ${be?.code} ${be?.message}`);
      }
    });
  }

  onWindowStageDestroy(): void {
    if (this.mainWin) {
      try {
        if (this.avoidAreaCb) this.mainWin.off('avoidAreaChange', this.avoidAreaCb);
        if (this.winEventCb) this.mainWin.off('windowEvent', this.winEventCb);
        if (this.winSizeCb) this.mainWin.off('windowSizeChange', this.winSizeCb);
        if (this.keyboardHeightCb) this.mainWin.off('keyboardHeightChange', this.keyboardHeightCb);
      } catch {
        // ignore
      }
      this.avoidAreaCb = null;
      this.winEventCb = null;
      this.winSizeCb = null;
      this.keyboardHeightCb = null;
      this.keyboardHeightPx = 0;
      this.mainWin = null;
    }
    AppStorage.delete('keyboardHeight');
    AppStorage.delete('foliaMainWindow');
  }

  onDestroy(): void {
    console.info('[FoliaMobile] onDestroy');
  }
}
