import type { CSSProperties } from 'react';

// 鸿蒙原生沉浸光感选项条令牌：通过 :root 默认值 + 祖先主题变量向下继承。
// 暗色用 screen 混合保持通透流光，浅色直接用纯净强调色不混黑灰；
// 静止态胶囊去掉静态灰线外框，仅保留干净投影，滑选/交互时再点亮流光边缘。
export const ohosImmersiveTokens = (isDaylight: boolean): CSSProperties => (
    isDaylight
        ? {
            '--ohos-glow-tint': 'var(--st-accent, var(--text-accent, #2563eb))',
            '--ohos-glow-blend': 'normal',
            '--ohos-glow-fill': 'color-mix(in srgb, var(--ohos-glow-tint) 10%, transparent)',
            '--ohos-glow-mid': 'color-mix(in srgb, var(--ohos-glow-tint) 3%, transparent)',
            '--ohos-glow-edge': 'color-mix(in srgb, var(--ohos-glow-tint) 54%, transparent)',
            '--ohos-glow-line': 'color-mix(in srgb, var(--ohos-glow-tint) 74%, transparent)',
            '--ohos-pill-shadow': '0 1px 2px rgba(0, 0, 0, 0.10)',
            '--ohos-pill-scrub-shadow': '0 2px 6px rgba(0, 0, 0, 0.12), inset 0 1px 0 rgba(255, 255, 255, 0.95), inset 0 0 0 1px color-mix(in srgb, var(--ohos-glow-tint) 36%, transparent)',
        }
        : {
            '--ohos-glow-tint': 'color-mix(in srgb, var(--st-accent, var(--text-accent, #ffffff)) 55%, #ffffff)',
            '--ohos-glow-blend': 'screen',
            '--ohos-glow-fill': 'color-mix(in srgb, var(--ohos-glow-tint) 18%, transparent)',
            '--ohos-glow-mid': 'color-mix(in srgb, var(--ohos-glow-tint) 6%, transparent)',
            '--ohos-glow-edge': 'color-mix(in srgb, var(--ohos-glow-tint) 78%, transparent)',
            '--ohos-glow-line': 'color-mix(in srgb, var(--ohos-glow-tint) 86%, transparent)',
            '--ohos-pill-shadow': '0 1px 3px rgba(0, 0, 0, 0.28)',
            '--ohos-pill-scrub-shadow': '0 2px 6px rgba(0, 0, 0, 0.34), inset 0 1px 0 rgba(255, 255, 255, 0.34), inset 0 0 0 1px color-mix(in srgb, var(--ohos-glow-tint) 42%, transparent)',
        }
) as CSSProperties;
