// src/utils/libraryWallSeamDirection.ts
// bravais 信息条的方向偏好（纯数据，叶子层）：竖向（从块与块之间的竖缝裂开）、横向（从块行之间的横缝裂开）、自动（按
// 视口的宽高比：竖着的屏幕用横条，横着的用竖缝）、自动（反向）（同一个判断，结果反过来：竖着的屏幕用竖缝，横着的用横条）。
// store、设置分区、命令面板与 stage 共用这一份。
// 两种「自动」只看视口形状，不判断是不是手机：竖着拿的平板、拉成竖长条的桌面窗口一样算竖着的屏幕。高至少是宽的 1.1 倍才算竖着，
// 接近方形的窗口在拖动时不会来回换方向。

export type LibraryWallSeamDirection = 'auto' | 'auto-reverse' | 'vertical' | 'horizontal';

/** 设置分区与命令面板列出的顺序。 */
export const LIBRARY_WALL_SEAM_DIRECTIONS: readonly LibraryWallSeamDirection[] = Object.freeze(['auto', 'auto-reverse', 'vertical', 'horizontal'] as const);

export const DEFAULT_LIBRARY_WALL_SEAM_DIRECTION: LibraryWallSeamDirection = 'auto';

export const isLibraryWallSeamDirection = (value: unknown): value is LibraryWallSeamDirection => (
    value === 'auto' || value === 'auto-reverse' || value === 'vertical' || value === 'horizontal'
);

/** 存储或导入的取值：认识的原样返回，其余回默认（自动）。 */
export const normalizeLibraryWallSeamDirection = (value: unknown): LibraryWallSeamDirection => (
    isLibraryWallSeamDirection(value) ? value : DEFAULT_LIBRARY_WALL_SEAM_DIRECTION
);

/** 各取值的界面名与说明（设置分区、命令面板 picker、导入确认框共用）。 */
export const LIBRARY_WALL_SEAM_DIRECTION_TEXT: Readonly<Record<LibraryWallSeamDirection, { label: string; description: string }>> = Object.freeze({
    auto: { label: 'options.bravaisSeamDirectionAuto', description: 'options.bravaisSeamDirectionAutoDesc' },
    'auto-reverse': { label: 'options.bravaisSeamDirectionAutoReverse', description: 'options.bravaisSeamDirectionAutoReverseDesc' },
    vertical: { label: 'options.bravaisSeamDirectionVertical', description: 'options.bravaisSeamDirectionVerticalDesc' },
    horizontal: { label: 'options.bravaisSeamDirectionHorizontal', description: 'options.bravaisSeamDirectionHorizontalDesc' },
});

/** 「竖着的屏幕」：高 ≥ 宽 × 1.1（宽高比 ≤ 10 / 11）。 */
export const LIBRARY_WALL_PORTRAIT_QUERY = '(max-aspect-ratio: 10/11)';

/** 此刻信息条该不该横着开：自动时竖着的屏幕横着开，自动（反向）时横着的屏幕横着开。 */
export const resolveLibraryWallSeamHorizontal = (direction: LibraryWallSeamDirection, portrait: boolean): boolean => {
    if (direction === 'auto') return portrait;
    if (direction === 'auto-reverse') return !portrait;
    return direction === 'horizontal';
};

/** 按宽高比判断是否满足「竖着的屏幕」（高 ≥ 宽 × 1.1）。 */
export const isPortraitViewportRatio = (width: number, height: number): boolean => (
    width > 0 && height > 0 && height >= width * 1.1
);

export type StableWallPortraitInput = {
    mediaPortrait: boolean;
    prevPortrait: boolean;
    prevWidth: number;
    currentWidth: number;
    screenWidth: number;
    screenHeight: number;
    isMobileRuntime: boolean;
    isTextEditing: boolean;
};

/**
 * 防止手机软键盘 RESIZE 压扁可视高度后把竖屏误判成横屏，从而引发书库信息条换轴翻牌与 active.blur()。
 * 仅在「原本竖屏、当前宽度未明显变化（非真横竖屏旋转）」且「正在输入或移动设备物理屏幕仍为竖屏」时保持竖屏。
 */
export const resolveStableWallPortrait = ({
    mediaPortrait,
    prevPortrait,
    prevWidth,
    currentWidth,
    screenWidth,
    screenHeight,
    isMobileRuntime,
    isTextEditing,
}: StableWallPortraitInput): boolean => {
    const widthUnchanged = prevWidth > 0 && Math.abs(currentWidth - prevWidth) <= 24;
    if (prevPortrait && !mediaPortrait && widthUnchanged) {
        if (isTextEditing) return true;
        if (isMobileRuntime && isPortraitViewportRatio(screenWidth, screenHeight)) return true;
    }
    return mediaPortrait;
};
