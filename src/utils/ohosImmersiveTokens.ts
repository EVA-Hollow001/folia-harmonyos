import type { CSSProperties } from 'react';

// 鸿蒙原生沉浸光感选项条令牌：按暗色/浅色主题区分，避免混出污浊灰黑斑或白底不可见。
export const ohosImmersiveTokens = (isDaylight: boolean): CSSProperties => (
    isDaylight
        ? {
            '--ohos-glow-tint': 'color-mix(in srgb, var(--st-accent, var(--text-accent, #18181b)) 72%, #18181b)',
            '--ohos-glow-fill': 'color-mix(in srgb, var(--ohos-glow-tint) 10%, transparent)',
            '--ohos-glow-mid': 'color-mix(in srgb, var(--ohos-glow-tint) 4%, transparent)',
            '--ohos-glow-edge': 'color-mix(in srgb, var(--ohos-glow-tint) 40%, transparent)',
            '--ohos-glow-line': 'color-mix(in srgb, var(--ohos-glow-tint) 54%, transparent)',
            '--ohos-pill-shadow': '0 1px 3px rgba(0, 0, 0, 0.10), 0 0 0 0.5px rgba(0, 0, 0, 0.06), inset 0 1px 0 rgba(255, 255, 255, 0.90)',
            '--ohos-pill-scrub-shadow': '0 2px 8px rgba(0, 0, 0, 0.14), 0 0 0 1px color-mix(in srgb, var(--ohos-glow-tint) 30%, transparent), inset 0 1px 0 rgba(255, 255, 255, 1)',
        }
        : {
            '--ohos-glow-tint': 'color-mix(in srgb, var(--st-accent, var(--text-accent, #ffffff)) 35%, #ffffff)',
            '--ohos-glow-fill': 'color-mix(in srgb, var(--ohos-glow-tint) 16%, transparent)',
            '--ohos-glow-mid': 'color-mix(in srgb, var(--ohos-glow-tint) 6%, transparent)',
            '--ohos-glow-edge': 'color-mix(in srgb, var(--ohos-glow-tint) 58%, transparent)',
            '--ohos-glow-line': 'color-mix(in srgb, var(--ohos-glow-tint) 72%, transparent)',
            '--ohos-pill-shadow': '0 2px 6px -1px rgba(0, 0, 0, 0.30), inset 0 1px 0 rgba(255, 255, 255, 0.28), inset 0 0 0 0.5px rgba(255, 255, 255, 0.14)',
            '--ohos-pill-scrub-shadow': '0 3px 10px -1px rgba(0, 0, 0, 0.36), inset 0 1px 0 rgba(255, 255, 255, 0.44), inset 0 0 0 1px color-mix(in srgb, var(--ohos-glow-tint) 38%, transparent)',
        }
) as CSSProperties;
