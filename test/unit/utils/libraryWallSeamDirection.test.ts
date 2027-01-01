import { describe, expect, it } from 'vitest';
import {
    DEFAULT_LIBRARY_WALL_SEAM_DIRECTION,
    LIBRARY_WALL_PORTRAIT_QUERY,
    LIBRARY_WALL_SEAM_DIRECTIONS,
    isLibraryWallSeamDirection,
    isPortraitViewportRatio,
    normalizeLibraryWallSeamDirection,
    resolveLibraryWallSeamHorizontal,
    resolveStableWallPortrait,
} from '@/utils/libraryWallSeamDirection';

// test/unit/utils/libraryWallSeamDirection.test.ts
// bravais 信息条方向的取值规则：四个取值、默认自动、非法值回默认；自动时只有明显竖着的视口（高 ≥ 宽 × 1.1）开横条，
// 自动（反向）正好反过来。

/** 按 CSS 的 max-aspect-ratio 语义算这条查询在某个视口上命不命中（宽 / 高 ≤ 比值）。 */
const matchesPortraitQuery = (width: number, height: number) => {
    const ratio = /max-aspect-ratio:\s*(\d+)\s*\/\s*(\d+)/.exec(LIBRARY_WALL_PORTRAIT_QUERY);
    if (!ratio) throw new Error('portrait query is not a max-aspect-ratio query');
    return width * Number(ratio[2]) <= height * Number(ratio[1]);
};

describe('libraryWallSeamDirection', () => {
    it('lists auto / auto-reverse / vertical / horizontal, defaults to auto and normalizes anything else to it', () => {
        expect(LIBRARY_WALL_SEAM_DIRECTIONS).toEqual(['auto', 'auto-reverse', 'vertical', 'horizontal']);
        expect(DEFAULT_LIBRARY_WALL_SEAM_DIRECTION).toBe('auto');
        expect(LIBRARY_WALL_SEAM_DIRECTIONS.every(isLibraryWallSeamDirection)).toBe(true);
        expect(normalizeLibraryWallSeamDirection('vertical')).toBe('vertical');
        for (const value of [undefined, null, '', 'Horizontal', 'sideways', 'autoReverse', 1, true]) {
            expect(normalizeLibraryWallSeamDirection(value)).toBe('auto');
        }
    });

    it('opens rows on portrait screens when automatic, on landscape ones when reversed, and follows a fixed choice otherwise', () => {
        expect(resolveLibraryWallSeamHorizontal('auto', true)).toBe(true);
        expect(resolveLibraryWallSeamHorizontal('auto', false)).toBe(false);
        expect(resolveLibraryWallSeamHorizontal('auto-reverse', true)).toBe(false);
        expect(resolveLibraryWallSeamHorizontal('auto-reverse', false)).toBe(true);
        expect(resolveLibraryWallSeamHorizontal('horizontal', false)).toBe(true);
        expect(resolveLibraryWallSeamHorizontal('vertical', true)).toBe(false);
    });

    it('counts only clearly tall viewports as portrait, so near-square windows do not flip back and forth', () => {
        expect(matchesPortraitQuery(390, 844)).toBe(true);
        expect(matchesPortraitQuery(768, 1024)).toBe(true);
        expect(matchesPortraitQuery(1000, 1100)).toBe(true);
        expect(matchesPortraitQuery(1000, 1099)).toBe(false);
        expect(matchesPortraitQuery(900, 950)).toBe(false);
        expect(matchesPortraitQuery(1440, 900)).toBe(false);
        expect(matchesPortraitQuery(852, 393)).toBe(false);
    });

    it('keeps portrait seam orientation when soft keyboard shrinks height without changing width', () => {
        expect(isPortraitViewportRatio(412, 915)).toBe(true);
        expect(isPortraitViewportRatio(915, 412)).toBe(false);
        expect(resolveStableWallPortrait({
            mediaPortrait: false,
            prevPortrait: true,
            prevWidth: 412,
            currentWidth: 412,
            screenWidth: 412,
            screenHeight: 915,
            isMobileRuntime: true,
            isTextEditing: true,
        })).toBe(true);
        expect(resolveStableWallPortrait({
            mediaPortrait: false,
            prevPortrait: true,
            prevWidth: 412,
            currentWidth: 412,
            screenWidth: 412,
            screenHeight: 915,
            isMobileRuntime: true,
            isTextEditing: false,
        })).toBe(true);
        expect(resolveStableWallPortrait({
            mediaPortrait: false,
            prevPortrait: true,
            prevWidth: 412,
            currentWidth: 412,
            screenWidth: 915,
            screenHeight: 412,
            isMobileRuntime: false,
            isTextEditing: true,
        })).toBe(true);
    });

    it('switches to landscape on genuine width rotation and follows desktop non-editing resize', () => {
        expect(resolveStableWallPortrait({
            mediaPortrait: false,
            prevPortrait: true,
            prevWidth: 412,
            currentWidth: 915,
            screenWidth: 915,
            screenHeight: 412,
            isMobileRuntime: true,
            isTextEditing: true,
        })).toBe(false);
        expect(resolveStableWallPortrait({
            mediaPortrait: false,
            prevPortrait: true,
            prevWidth: 800,
            currentWidth: 800,
            screenWidth: 1440,
            screenHeight: 900,
            isMobileRuntime: false,
            isTextEditing: false,
        })).toBe(false);
    });
});
