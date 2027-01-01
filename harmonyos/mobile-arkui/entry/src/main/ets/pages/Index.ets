import { bundleManager, common } from '@kit.AbilityKit';
import { webview } from '@kit.ArkWeb';
import { fileIo as fs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';
import { CastAnchorRect, FoliaMobileBridge } from '../bridge/FoliaMobileBridge';
import { MobileModBundleItem } from '../bridge/MobileModStore';
import { APP_ORIGIN, WebResourceRouter } from '../bridge/WebResourceRouter';

interface LanSyncSnapshotPayload {
  pureMods?: MobileModBundleItem[];
}

interface LanSyncPullPayload {
  ok?: boolean;
  snapshot?: LanSyncSnapshotPayload;
}

interface PendingOpenAudioPayload {
  uri?: string;
  seq?: string;
}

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

@Entry
@Component
struct Index {
  private webController: webview.WebviewController = new webview.WebviewController();
  private bridge: FoliaMobileBridge | null = null;
  private resourceRouter: WebResourceRouter = new WebResourceRouter();
  private abilityContext: common.UIAbilityContext | null = null;
  private bridgeInitScript: string = '';
  private debugLogPath: string = '';
  private debugLogBytes: number = 0;
  @StorageProp('safeAreaTop') @Watch('onSafeAreaChanged') safeAreaTop: number = 0;
  @StorageProp('safeAreaBottom') @Watch('onSafeAreaChanged') safeAreaBottom: number = 0;
  @StorageProp('safeAreaLeft') @Watch('onSafeAreaChanged') safeAreaLeft: number = 0;
  @StorageProp('safeAreaRight') @Watch('onSafeAreaChanged') safeAreaRight: number = 0;
  @StorageProp('keyboardHeight') @Watch('onKeyboardHeightChanged') keyboardHeight: number = 0;
  @StorageProp('mobileGlassMode') mobileGlassMode: string = 'off';
  @StorageProp('mobileImmersiveLight') mobileImmersiveLight: boolean = false;
  @StorageProp('mobileThemeBg') mobileThemeBg: string = '#FF09090B';
  @StorageProp('systemColorMode') @Watch('onSystemColorModeChanged') systemColorMode: string = '';
  @StorageProp('foliaPendingContinuation') @Watch('onPendingContinuationChanged') pendingContinuation: string = '';
  @StorageProp('foliaPendingLanSyncUrl') @Watch('onPendingLanSyncChanged') pendingLanSyncUrl: string = '';
  @StorageProp('foliaPendingLanSyncPin') pendingLanSyncPin: string = '';
  @StorageProp('foliaPendingOpenAudioPayload') @Watch('onPendingOpenAudioChanged') pendingOpenAudioPayload: string = '';
  private lanSyncRunning: boolean = false;
  private externalAudioInFlight: boolean = false;
  @State webReady: boolean = false;

  private appendDebugLog(line: string): void {
    if (!this.debugLogPath || this.debugLogBytes > 256 * 1024) return;
    let f: fs.File | null = null;
    try {
      const ts = new Date().toISOString().substring(11, 23);
      const entry = `[${ts}] ${line}\n`;
      f = fs.openSync(this.debugLogPath, fs.OpenMode.CREATE | fs.OpenMode.APPEND | fs.OpenMode.WRITE_ONLY);
      fs.writeSync(f.fd, entry);
      this.debugLogBytes += entry.length;
    } catch {
      // ignore logging error
    } finally {
      if (f) {
        try { fs.closeSync(f); } catch { /* ignore */ }
      }
    }
  }

  aboutToAppear(): void {
    this.abilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
    this.debugLogPath = `${this.abilityContext.filesDir}/folia_mobile_debug.log`;
    this.debugLogBytes = 0;
    try {
      const f = fs.openSync(this.debugLogPath, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.WRITE_ONLY);
      fs.closeSync(f);
    } catch {
      // ignore
    }
    let isDebugApp = false;
    try {
      const bInfo = bundleManager.getBundleInfoForSelfSync(bundleManager.BundleFlag.GET_BUNDLE_INFO_WITH_APPLICATION);
      isDebugApp = Boolean(bInfo?.appInfo?.debug);
    } catch {
      isDebugApp = false;
    }
    try {
      webview.WebviewController.setWebDebuggingAccess(isDebugApp);
    } catch {
      // ignore
    }
    this.appendDebugLog('[FoliaMobile] Index aboutToAppear');
    try {
      const rawBridge = this.abilityContext.resourceManager.getRawFileContentSync('folia-mobile-bridge.js');
      this.bridgeInitScript = util.TextDecoder.create('utf-8', { ignoreBOM: true }).decodeToString(rawBridge);
    } catch (bridgeErr) {
      const be = bridgeErr as BusinessError;
      this.appendDebugLog(`[FoliaMobile] load folia-mobile-bridge.js failed: ${be?.message ?? String(bridgeErr)}`);
      this.bridgeInitScript = '';
    }
    try {
      const legacyWebDir = `${this.abilityContext.filesDir}/web`;
      if (fs.accessSync(legacyWebDir)) {
        fs.rmdirSync(legacyWebDir);
        this.appendDebugLog('[FoliaMobile] cleaned legacy files/web cache');
      }
    } catch {
      // ignore if absent or unable to remove
    }
    this.bridge = new FoliaMobileBridge(
      this.abilityContext,
      this.webController,
      (_rect: CastAnchorRect) => {},
      (line: string) => {
        this.appendDebugLog(line);
      },
      () => {
        this.focusWebComponent();
      }
    );
  }

  aboutToDisappear(): void {
    if (this.bridge) {
      void this.bridge.destroy();
      this.bridge = null;
    }
  }

  onSafeAreaChanged(): void {
    if (this.bridge && this.webReady) {
      this.bridge.emitEvent('safeArea', JSON.stringify({
        top: this.safeAreaTop,
        bottom: this.safeAreaBottom,
        left: this.safeAreaLeft,
        right: this.safeAreaRight,
      }));
    }
  }

  onKeyboardHeightChanged(): void {
    if (this.bridge && this.webReady) {
      this.bridge.emitEvent('keyboardHeight', JSON.stringify({
        height: this.keyboardHeight > 0 ? this.keyboardHeight : 0,
      }));
    }
  }

  private focusWebComponent(): void {
    try {
      this.getUIContext().getFocusController().requestFocus('foliaWeb');
    } catch {
      // ignore
    }
    try {
      this.webController.requestFocus();
    } catch {
      // ignore
    }
  }

  onSystemColorModeChanged(): void {
    if (this.bridge && this.webReady && this.systemColorMode) {
      this.bridge.emitEvent('systemColorMode', JSON.stringify({ mode: this.systemColorMode }));
    }
  }

  onPendingContinuationChanged(): void {
    if (this.pendingContinuation && this.bridge && this.webReady) {
      const payload = this.pendingContinuation;
      AppStorage.setOrCreate<string>('foliaPendingContinuation', '');
      this.bridge.emitEvent('continuation:restore', payload);
    }
  }

  onPendingOpenAudioChanged(): void {
    if (this.pendingOpenAudioPayload && this.bridge) {
      void this.flushPendingExternalAudio();
    }
  }

  private async flushPendingExternalAudio(): Promise<void> {
    if (this.externalAudioInFlight || !this.bridge || !this.pendingOpenAudioPayload) return;
    const raw = this.pendingOpenAudioPayload;
    AppStorage.setOrCreate<string>('foliaPendingOpenAudioPayload', '');
    this.externalAudioInFlight = true;
    try {
      const parsed = JSON.parse(raw) as PendingOpenAudioPayload;
      const uri = typeof parsed?.uri === 'string' ? parsed.uri.trim() : '';
      const seq = typeof parsed?.seq === 'string' ? parsed.seq : `${Date.now()}`;
      if (!uri) return;
      const ev = await this.bridge.handleExternalAudioUri(uri, seq);
      if (ev) {
        const line = `[FoliaMobile] externalAudio ready id=${ev.item.id} name=${ev.item.name} size=${ev.item.size}`;
        console.info(line);
        this.appendDebugLog(line);
        if (this.webReady) {
          this.bridge.emitEvent('externalAudio:open', JSON.stringify(ev));
        }
      } else {
        const line = `[FoliaMobile] externalAudio import failed uri=${uri}`;
        console.warn(line);
        this.appendDebugLog(line);
      }
    } catch (err) {
      this.appendDebugLog(`[FoliaMobile] flushPendingExternalAudio error: ${String(err)}`);
    } finally {
      this.externalAudioInFlight = false;
      if (this.pendingOpenAudioPayload && this.bridge) {
        void this.flushPendingExternalAudio();
      }
    }
  }

  onPendingLanSyncChanged(): void {
    if (this.pendingLanSyncUrl && this.webReady) {
      void this.triggerPendingLanSync();
    }
  }

  private async triggerPendingLanSync(): Promise<void> {
    if (this.lanSyncRunning || !this.bridge || !this.pendingLanSyncUrl) return;
    const targetBase = this.pendingLanSyncUrl.trim().split('#')[0].replace(/\/+$/, '');
    const syncPin = this.pendingLanSyncPin.trim();
    AppStorage.setOrCreate<string>('foliaPendingLanSyncUrl', '');
    AppStorage.setOrCreate<string>('foliaPendingLanSyncPin', '');
    if (!isTrustedLanSyncUrl(targetBase)) {
      this.appendDebugLog('[FoliaLanSync] rejected untrusted LAN sync url');
      return;
    }
    if (!syncPin) {
      this.appendDebugLog('[FoliaLanSync] skipped LAN sync: missing syncModsPin');
      return;
    }
    this.lanSyncRunning = true;
    try {
      this.appendDebugLog(`[FoliaLanSync] pulling from ${targetBase}/folia-sync/pull?scope=mobile`);
      const res = await this.bridge.netProxy.fetch({
        url: `${targetBase}/folia-sync/pull?scope=mobile`,
        method: 'GET',
        headers: { 'X-Folia-Sync-Pin': syncPin },
        timeoutMs: 90000,
        allowSelfSigned: true,
      });
      if (!res.ok || !res.body) {
        this.appendDebugLog(`[FoliaLanSync] pull failed status=${res.status} err=${res.error ?? ''}`);
        return;
      }
      let bodyText = res.body;
      if (res.isBase64) {
        try {
          const b64Helper = new util.Base64Helper();
          const rawBytes = b64Helper.decodeSync(res.body.replace(/\s+/g, ''));
          bodyText = util.TextDecoder.create('utf-8', { ignoreBOM: true }).decodeToString(rawBytes);
        } catch (decodeErr) {
          this.appendDebugLog(`[FoliaLanSync] base64 decode failed: ${String(decodeErr)}`);
          return;
        }
      }
      const parsed = JSON.parse(bodyText) as LanSyncPullPayload;
      const mods: MobileModBundleItem[] = parsed?.snapshot?.pureMods ?? [];
      const importRes = this.bridge.mods.importModsBundle(mods);
      const hasThree = this.bridge.mods.readModFile('album-wall-folia', 'vendor/three.module.js') !== null;
      const hasRhineLab = this.bridge.mods.readModFile('folia-rhinelab', 'terminal-d4e82f222962.mjs') !== null;
      this.appendDebugLog(`[FoliaLanSync] pull status=${res.status} ok=${importRes.ok} imported=${importRes.imported} hasThree=${hasThree} hasRhineLab=${hasRhineLab}`);
      if (importRes.imported > 0) {
        this.webController.refresh();
      }
    } catch (err) {
      this.appendDebugLog(`[FoliaLanSync] error: ${String(err)}`);
    } finally {
      this.lanSyncRunning = false;
      if (this.pendingLanSyncUrl && this.webReady) {
        void this.triggerPendingLanSync();
      }
    }
  }

  onBackPress(): boolean {
    if (this.bridge && this.webReady) {
      this.bridge.emitEvent('backPress', '{}');
      return true;
    }
    return false;
  }

  private isTrustedLocalOrPrivateHost(rawUrl: string): boolean {
    if (!rawUrl) return false;
    const m = /^https?:\/\/(\[[^\]]+\]|[^/:?#]+)/i.exec(rawUrl.trim());
    if (!m) return false;
    const host = m[1].toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host === '::1' || host === 'folia.local') return true;
    if (host === 'eva-01.cn' || host.endsWith('.eva-01.cn')) return true;
    if (host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.home')) return true;
    const ip = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (!ip) return false;
    const a = parseInt(ip[1], 10);
    const b = parseInt(ip[2], 10);
    const c = parseInt(ip[3], 10);
    const d = parseInt(ip[4], 10);
    if (a > 255 || b > 255 || c > 255 || d > 255) return false;
    if (a === 127 || a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  build() {
    Stack({ alignContent: Alignment.TopStart }) {
      Web({ src: `${APP_ORIGIN}/index.html`, controller: this.webController })
        .id('foliaWeb')
        .width('100%')
        .height('100%')
        .focusable(true)
        .defaultFocus(true)
        .focusOnTouch(true)
        .keyboardAvoidMode(WebKeyboardAvoidMode.RESIZE_CONTENT)
        .blurOnKeyboardHideMode(BlurOnKeyboardHideMode.SILENT)
        .onInterceptKeyboardAttach((info: WebKeyboardCallbackInfo): WebKeyboardOptions => {
          this.appendDebugLog(`[FoliaIME] attach attrs=${JSON.stringify(info?.attributes ?? {})}`);
          return { useSystemKeyboard: true };
        })
        .backgroundColor(this.mobileGlassMode === 'desktop' ? Color.Transparent : this.mobileThemeBg)
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .databaseAccess(true)
        .fileAccess(true)
        .imageAccess(true)
        .onlineImageAccess(true)
        .mediaPlayGestureAccess(false)
        .mixedMode(MixedMode.All)
        .overviewModeAccess(true)
        .zoomAccess(false)
        .javaScriptProxy({
          object: this.bridge,
          name: '__foliaMobileProxy',
          methodList: ['callAsync', 'getSafeAreaJson'],
          controller: this.webController,
        })
        .javaScriptOnDocumentStart([
          {
            script: this.bridgeInitScript,
            scriptRules: ['*']
          }
        ])
        .onInterceptRequest((event) => {
          if (!event || !event.request) return null;
          return this.resourceRouter.handleIntercept(
            event.request.getRequestUrl(),
            event.request.getRequestHeader(),
            this.bridge,
            this.abilityContext,
          );
        })
        .onConsole((event) => {
          if (event && event.message) {
            const lv = event.message.getMessageLevel();
            const msg = event.message.getMessage();
            const src = event.message.getSourceId();
            const ln = event.message.getLineNumber();
            console.info(`[FoliaJS:${lv}] ${msg} (${src}:${ln})`);
            if (lv >= 3 || msg.indexOf('[FoliaHifi') >= 0 || msg.indexOf('[FoliaMobile]') >= 0 || msg.indexOf('[FoliaWebErr]') >= 0) {
              this.appendDebugLog(`[FoliaJS:${lv}] ${msg} (${src}:${ln})`);
            }
          }
          return false;
        })
        .onErrorReceive((event) => {
          if (event && event.request && event.error) {
            const line = `[FoliaWebErr] ${event.request.getRequestUrl()} -> ${event.error.getErrorCode()} ${event.error.getErrorInfo()}`;
            console.error(line);
            this.appendDebugLog(line);
          }
        })
        .onSslErrorEvent((event) => {
          if (event && event.handler) {
            if (this.isTrustedLocalOrPrivateHost(event.url ?? '')) {
              event.handler.handleConfirm();
            } else {
              console.warn(`[FoliaSSL] rejected untrusted cert on external host: ${event.url ?? ''}`);
              event.handler.handleCancel();
            }
          }
        })
        .onPageBegin(() => {
          this.webReady = false;
        })
        .onPageEnd(() => {
          this.webReady = true;
          this.focusWebComponent();
          this.onSafeAreaChanged();
          this.onKeyboardHeightChanged();
          this.onSystemColorModeChanged();
          if (this.bridge) {
            const caps = this.bridge.hifi.getCapabilities();
            const line = `[FoliaNativeCheck] ${JSON.stringify(caps)}`;
            console.info(line);
            this.appendDebugLog(line);
            this.onPendingContinuationChanged();
            void this.flushPendingExternalAudio().then(() => {
              if (this.bridge && this.webReady) {
                const pending = this.bridge.peekPendingExternalAudio();
                if (pending) {
                  this.bridge.emitEvent('externalAudio:open', JSON.stringify(pending));
                }
              }
            });
          }
          console.info('[FoliaWeb] onPageEnd');
          this.appendDebugLog('[FoliaWeb] onPageEnd');
          void this.triggerPendingLanSync();
        })
        .onKeyEvent((event: KeyEvent): boolean => {
          if (!event || event.type !== KeyType.Down || !this.bridge || !this.webReady) {
            return false;
          }
          const code = event.keyCode;
          // OpenHarmony KeyCode: MEDIA_PLAY_PAUSE=10, MEDIA_STOP=11, MEDIA_NEXT=12, MEDIA_PREVIOUS=13,
          // VOLUME_UP=16, VOLUME_DOWN=17, VOLUME_MUTE=22, MEDIA_PLAY=2085, MEDIA_PAUSE=2086
          if (code === 10) {
            this.bridge.usbDac.emitExternalKey('toggle-play', 'arkui-key', code);
            return true;
          }
          if (code === 2085) {
            this.bridge.usbDac.emitExternalKey('play', 'arkui-key', code);
            return true;
          }
          if (code === 2086 || code === 11) {
            this.bridge.usbDac.emitExternalKey('pause', 'arkui-key', code);
            return true;
          }
          if (code === 12) {
            this.bridge.usbDac.emitExternalKey('next', 'arkui-key', code);
            return true;
          }
          if (code === 13) {
            this.bridge.usbDac.emitExternalKey('previous', 'arkui-key', code);
            return true;
          }
          if (code === 22) {
            if (this.bridge.usbDac.isSysVolActive()) {
              return false;
            }
            if (this.bridge.usbDac.isDirectAudioActive()) {
              this.bridge.usbDac.emitExternalKey('toggle-mute', 'arkui-key', code);
              return true;
            }
            return false;
          }
          if (code === 16) {
            if (this.bridge.usbDac.isSysVolActive()) {
              return false;
            }
            if (this.bridge.usbDac.isDirectAudioActive()) {
              this.bridge.usbDac.emitExternalKey('volume-up', 'arkui-key', code);
              return true;
            }
            return false;
          }
          if (code === 17) {
            if (this.bridge.usbDac.isSysVolActive()) {
              return false;
            }
            if (this.bridge.usbDac.isDirectAudioActive()) {
              this.bridge.usbDac.emitExternalKey('volume-down', 'arkui-key', code);
              return true;
            }
            return false;
          }
          return false;
        })
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.mobileGlassMode === 'desktop' ? Color.Transparent : this.mobileThemeBg)
    .backgroundBlurStyle(
      this.mobileGlassMode === 'desktop' ? BlurStyle.BACKGROUND_THIN : BlurStyle.NONE,
      {
        colorMode: ThemeColorMode.SYSTEM,
        adaptiveColor: AdaptiveColor.DEFAULT,
        policy: BlurStyleActivePolicy.ALWAYS_ACTIVE,
      }
    )
  }
}
