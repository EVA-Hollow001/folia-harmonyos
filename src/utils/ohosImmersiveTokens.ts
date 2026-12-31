import type { CSSProperties } from 'react';

// 鸿蒙原生沉浸光感选项条令牌：通过 :root 默认值 + 祖先主题变量向下继承，
// 暗色用 screen 混合的锐利高光边避免整条发灰，浅色直接用纯净强调色不混黑灰，
// 胶囊外阴影收紧在 2px 内避免被外层 overflow:hidden 裁出硬切矩形边。
export const ohosImmersiveTokens = (isDaylight: boolean): CSSProperties => (
    isDaylight
        ? {
            '--ohos-glow-tint': 'var(--st-accent, var(--text-accent, #2563eb))',
            '--ohos-glow-blend': 'normal',
            '--ohos-glow-fill': 'color-mix(in srgb, var(--ohos-glow-tint) 8%, transparent)',
            '--ohos-glow-mid': 'color-mix(in srgb, var(--ohos-glow-tint) 2%, transparent)',
            '--ohos-glow-edge': 'color-mix(in srgb, var(--ohos-glow-tint) 56%, transparent)',
            '--ohos-glow-line': 'color-mix(in srgb, var(--ohos-glow-tint) 76%, transparent)',
            '--ohos-pill-shadow': '0 1px 2px rgba(0, 0, 0, 0.08), inset 0 1px 0 rgba(255, 255, 255, 0.92), inset 0 0 0 0.5px rgba(0, 0, 0, 0.06)',
            '--ohos-pill-scrub-shadow': '0 1px 2px rgba(0, 0, 0, 0.12), inset 0 1px 0 rgba(255, 255, 255, 1), inset 0 0 0 1px color-mix(in srgb, var(--ohos-glow-tint) 36%, transparent)',
        }
        : {
            '--ohos-glow-tint': 'color-mix(in srgb, var(--st-accent, var(--text-accent, #ffffff)) 58%, #ffffff)',
            '--ohos-glow-blend': 'screen',
            '--ohos-glow-fill': 'color-mix(in srgb, var(--ohos-glow-tint) 16%, transparent)',
            '--ohos-glow-mid': 'color-mix(in srgb, var(--ohos-glow-tint) 4%, transparent)',
            '--ohos-glow-edge': 'color-mix(in srgb, var(--ohos-glow-tint) 82%, transparent)',
            '--ohos-glow-line': 'color-mix(in srgb, var(--ohos-glow-tint) 88%, transparent)',
            '--ohos-pill-shadow': '0 1px 2px rgba(0, 0, 0, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.22), inset 0 0 0 0.5px rgba(255, 255, 255, 0.12)',
            '--ohos-pill-scrub-shadow': '0 1px 2px rgba(0, 0, 0, 0.30), inset 0 1px 0 rgba(255, 255, 255, 0.38), inset 0 0 0 1px color-mix(in srgb, var(--ohos-glow-tint) 44%, transparent)',
        }
) as CSSProperties;
