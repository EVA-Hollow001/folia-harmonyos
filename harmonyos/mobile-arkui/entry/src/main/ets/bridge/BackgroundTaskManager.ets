import { common, wantAgent, WantAgent } from '@kit.AbilityKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { BusinessError } from '@kit.BasicServicesKit';

export class BackgroundTaskManager {
  private context: common.UIAbilityContext | null = null;
  private running: boolean = false;
  private startingPromise: Promise<boolean> | null = null;
  private opGen: number = 0;
  private lastStopGen: number = 0;

  init(context: common.UIAbilityContext): void {
    this.context = context;
  }

  async startAudioPlayback(): Promise<boolean> {
    if (this.running) return true;
    if (this.startingPromise) return await this.startingPromise;
    if (!this.context) return false;
    const ctx = this.context;
    const myGen = ++this.opGen;
    this.startingPromise = (async (): Promise<boolean> => {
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
          wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG],
        };
        const agent: WantAgent = await wantAgent.getWantAgent(info);
        if (this.opGen !== myGen) return false;
        await backgroundTaskManager.startBackgroundRunning(
          ctx,
          backgroundTaskManager.BackgroundMode.AUDIO_PLAYBACK,
          agent
        );
        if (this.opGen !== myGen) {
          if (this.lastStopGen === this.opGen) {
            try {
              await backgroundTaskManager.stopBackgroundRunning(ctx);
            } catch {
              // ignore
            }
          }
          return false;
        }
        this.running = true;
        return true;
      } catch (err) {
        const e = err as BusinessError;
        console.warn(`[FoliaBG] startBackgroundRunning failed: ${e?.code} ${e?.message}`);
        return false;
      } finally {
        if (this.opGen === myGen) {
          this.startingPromise = null;
        }
      }
    })();
    return await this.startingPromise;
  }

  async stopAudioPlayback(): Promise<void> {
    const stopGen = ++this.opGen;
    this.lastStopGen = stopGen;
    this.startingPromise = null;
    const wasRunning = this.running;
    this.running = false;
    if (!wasRunning || !this.context) return;
    try {
      await backgroundTaskManager.stopBackgroundRunning(this.context);
    } catch (err) {
      const e = err as BusinessError;
      console.warn(`[FoliaBG] stopBackgroundRunning failed: ${e?.code} ${e?.message}`);
    }
  }

  isRunning(): boolean {
    return this.running;
  }
}
