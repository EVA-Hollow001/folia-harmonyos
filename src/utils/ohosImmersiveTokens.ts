import type { CSSProperties } from 'react';

// 鸿蒙原生沉浸光感选项条令牌：通过 :root 默认值 + 祖先主题变量向下继承。
// 矩形选项框流光保持无色纯净中性光（暗色纯白 screen 光感、浅色净白微高光与中性细描边），
// 不给长方形框染上主题色或灰底；静止态胶囊去掉静态外框线，交互时再点亮流光边缘。
export const ohosImmersiveTokens = (isDaylight: boolean): CSSProperties => (
    isDaylight
        ? {
            '--ohos-glow-tint': '#0f172a',
            '--ohos-glow-blend': 'normal',
            '--ohos-glow-fill': 'rgba(255, 255, 255, 0.45)',
            '--ohos-glow-mid': 'transparent',
            '--ohos-glow-edge': 'rgba(15, 23, 42, 0.26)',
            '--ohos-glow-line': 'rgba(15, 23, 42, 0.48)',
            '--ohos-pill-shadow': '0 1px 2px rgba(0, 0, 0, 0.10)',
            '--ohos-pill-scrub-shadow': '0 2px 6px rgba(0, 0, 0, 0.12), inset 0 1px 0 rgba(255, 255, 255, 0.95), inset 0 0 0 1px rgba(15, 23, 42, 0.18)',
        }
        : {
            '--ohos-glow-tint': '#ffffff',
            '--ohos-glow-blend': 'screen',
            '--ohos-glow-fill': 'rgba(255, 255, 255, 0.14)',
            '--ohos-glow-mid': 'rgba(255, 255, 255, 0.04)',
            '--ohos-glow-edge': 'rgba(255, 255, 255, 0.72)',
            '--ohos-glow-line': 'rgba(255, 255, 255, 0.82)',
            '--ohos-pill-shadow': '0 1px 3px rgba(0, 0, 0, 0.28)',
            '--ohos-pill-scrub-shadow': '0 2px 6px rgba(0, 0, 0, 0.34), inset 0 1px 0 rgba(255, 255, 255, 0.34), inset 0 0 0 1px rgba(255, 255, 255, 0.32)',
        }
) as CSSProperties;
