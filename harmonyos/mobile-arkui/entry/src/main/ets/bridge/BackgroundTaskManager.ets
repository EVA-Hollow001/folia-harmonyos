import { common, wantAgent, WantAgent } from '@kit.AbilityKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { BusinessError } from '@kit.BasicServicesKit';

export class BackgroundTaskManager {
  private context: common.UIAbilityContext | null = null;
  private running: boolean = false;

  init(context: common.UIAbilityContext): void {
    this.context = context;
  }

  async startAudioPlayback(): Promise<boolean> {
    if (this.running || !this.context) return this.running;
    try {
      const info: wantAgent.WantAgentInfo = {
        wants: [
          {
            bundleName: this.context.abilityInfo.bundleName,
            abilityName: this.context.abilityInfo.name,
          }
        ],
        actionType: wantAgent.OperationType.START_ABILITY,
        requestCode: 0,
        wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG],
      };
      const agent: WantAgent = await wantAgent.getWantAgent(info);
      await backgroundTaskManager.startBackgroundRunning(
        this.context,
        backgroundTaskManager.BackgroundMode.AUDIO_PLAYBACK,
        agent
      );
      this.running = true;
      return true;
    } catch (err) {
      const e = err as BusinessError;
      console.warn(`[FoliaBG] startBackgroundRunning failed: ${e?.code} ${e?.message}`);
      return false;
    }
  }

  async stopAudioPlayback(): Promise<void> {
    if (!this.running || !this.context) return;
    try {
      await backgroundTaskManager.stopBackgroundRunning(this.context);
    } catch (err) {
      const e = err as BusinessError;
      console.warn(`[FoliaBG] stopBackgroundRunning failed: ${e?.code} ${e?.message}`);
    } finally {
      this.running = false;
    }
  }

  isRunning(): boolean {
    return this.running;
  }
}
