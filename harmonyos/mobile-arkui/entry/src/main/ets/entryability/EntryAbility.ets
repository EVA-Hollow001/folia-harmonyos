import { AbilityConstant, UIAbility, Want } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';

export default class EntryAbility extends UIAbility {
  private mainWin: window.Window | null = null;
  private avoidAreaCb: ((area: window.AvoidAreaOptions) => void) | null = null;
  private winEventCb: ((ev: window.WindowEventType) => void) | null = null;
  private winSizeCb: ((size: window.Size) => void) | null = null;

  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    AppStorage.setOrCreate<number>('safeAreaTop', 0);
    AppStorage.setOrCreate<number>('safeAreaBottom', 0);
    if (want.parameters) {
      const lanUrl = want.parameters['syncModsFromLan'];
      if (typeof lanUrl === 'string' && lanUrl.startsWith('http')) {
        AppStorage.setOrCreate<string>('foliaPendingLanSyncUrl', lanUrl);
        console.info(`[FoliaMobile] pending LAN mod sync: ${lanUrl}`);
      }
    }
    if (launchParam.launchReason === AbilityConstant.LaunchReason.CONTINUATION && want.parameters) {
      const payload = want.parameters['foliaContinuationState'];
      if (typeof payload === 'string' && payload.length > 0) {
        AppStorage.setOrCreate<string>('foliaPendingContinuation', payload);
      }
    }
    console.info(`[FoliaMobile] onCreate ${want.abilityName ?? ''}`);
  }

  onNewWant(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    if (want.parameters) {
      const lanUrl = want.parameters['syncModsFromLan'];
      if (typeof lanUrl === 'string' && lanUrl.startsWith('http')) {
        AppStorage.setOrCreate<string>('foliaPendingLanSyncUrl', lanUrl);
        console.info(`[FoliaMobile] pending LAN mod sync: ${lanUrl}`);
      }
    }
    if (launchParam.launchReason === AbilityConstant.LaunchReason.CONTINUATION && want.parameters) {
      const payload = want.parameters['foliaContinuationState'];
      if (typeof payload === 'string' && payload.length > 0) {
        AppStorage.setOrCreate<string>('foliaPendingContinuation', payload);
      }
    }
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
        this.applyImmersive(mainWin);

        const updateSafeArea = (): void => {
          try {
            const cutoutArea = mainWin.getWindowAvoidArea(window.AvoidAreaType.TYPE_CUTOUT);
            const navArea = mainWin.getWindowAvoidArea(window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR);
            const topPx = cutoutArea.topRect.height;
            const bottomPx = navArea.bottomRect.height;
            const uiCtx = mainWin.getUIContext();
            const topVp = Math.round(uiCtx.px2vp(topPx));
            const bottomVp = Math.round(uiCtx.px2vp(bottomPx));
            AppStorage.setOrCreate<number>('safeAreaTop', topVp);
            AppStorage.setOrCreate<number>('safeAreaBottom', bottomVp);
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
            this.applyImmersive(mainWin);
            updateSafeArea();
          }
        };
        this.winSizeCb = () => {
          updateSafeArea();
          this.applyImmersive(mainWin);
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
      } catch {
        // ignore
      }
      this.avoidAreaCb = null;
      this.winEventCb = null;
      this.winSizeCb = null;
      this.mainWin = null;
    }
  }

  onDestroy(): void {
    console.info('[FoliaMobile] onDestroy');
  }
}
