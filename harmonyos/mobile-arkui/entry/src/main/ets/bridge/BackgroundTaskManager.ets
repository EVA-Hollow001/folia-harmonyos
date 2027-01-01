import { common, wantAgent, WantAgent } from '@kit.AbilityKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { BusinessError } from '@kit.BasicServicesKit';

export class BackgroundTaskManager {
  private context: common.UIAbilityContext | null = null;
  private running: boolean = false;
  private desiredRunning: boolean = false;
  private opChain: Promise<void> = Promise.resolve();
  private cancelRegistered: boolean = false;

  init(context: common.UIAbilityContext): void {
    this.context = context;
    if (!this.cancelRegistered) {
      try {
        backgroundTaskManager.on('continuousTaskCancel', () => {
          this.running = false;
          console.info('[FoliaBG] continuousTaskCancel received, reset running=false');
        });
        this.cancelRegistered = true;
      } catch {
        // ignore if unsupported on API version
      }
    }
  }

  startAudioPlayback(): Promise<boolean> {
    this.desiredRunning = true;
    let started = false;
    const task = this.opChain.then(async (): Promise<void> => {
      if (!this.desiredRunning || !this.context) {
        started = false;
        return;
      }
      if (this.running) {
        started = true;
        return;
      }
      const ctx = this.context;
      try {
        const info: wantAgent.WantAgentInfo = {
          wants: [
            {
              bundleName: ctx.abilityInfo.bundleName,
              abilityName: ctx.abilityInfo.name,
            }
          ],
          actionType: wantAgent.OperationType.START_ABILITY,
          requestCode: 0,
          actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG],
        };
        const agent: WantAgent = await wantAgent.getWantAgent(info);
        if (!this.desiredRunning) {
          started = false;
          return;
        }
        await backgroundTaskManager.startBackgroundRunning(
          ctx,
          backgroundTaskManager.BackgroundMode.AUDIO_PLAYBACK,
          agent
        );
        if (!this.desiredRunning) {
          try {
            await backgroundTaskManager.stopBackgroundRunning(ctx);
          } catch {
            // ignore
          }
          this.running = false;
          started = false;
          return;
        }
        this.running = true;
        started = true;
      } catch (err) {
        const e = err as BusinessError;
        console.warn(`[FoliaBG] startBackgroundRunning failed: ${e?.code} ${e?.message}`);
        started = false;
      }
    });
    this.opChain = task.catch(() => {});
    return task.then(() => started);
  }

  stopAudioPlayback(): Promise<void> {
    this.desiredRunning = false;
    const task = this.opChain.then(async (): Promise<void> => {
      if (this.desiredRunning) return;
      if (!this.running || !this.context) {
        this.running = false;
        return;
      }
      const ctx = this.context;
      this.running = false;
      try {
        await backgroundTaskManager.stopBackgroundRunning(ctx);
      } catch (err) {
        const e = err as BusinessError;
        console.warn(`[FoliaBG] stopBackgroundRunning failed: ${e?.code} ${e?.message}`);
      }
    });
    this.opChain = task.catch(() => {});
    return task;
  }

  isRunning(): boolean {
    return this.running;
  }
}
