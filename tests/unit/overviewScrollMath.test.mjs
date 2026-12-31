import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    MAX_ZOOM,
    MINIMAP_RAMP_SPAN_PX,
    SCROLL_AXIS_LOCK_TIMEOUT_MS,
    TOUCHPAD_SCROLL_STEP_PX,
    USER_MIN_ZOOM,
    WHEEL_SCROLL_STEP_PX,
    ZOOM_SCROLL_STEP,
    classifyOverviewScrollEvent,
    computeAnchoredZoomScroll,
    computeEffectiveMaxZoom,
    computeEmptyStripGeometry,
    computeEnsureWindowScroll,
    computeMinimapBottomReserve,
    computeOverviewOriginY,
    computeStripScrollBounds,
    createScrollClassifierState,
    isEmptyStripAreaCurrent,
    resetScrollClassifierState,
} from '../../overview/strip/overviewScrollMath.js';

function approx(actual, expected, eps = 1e-6) {
    assert.ok(
        Math.abs(actual - expected) <= eps,
        `expected ${actual} to be within ${eps} of ${expected}`
    );
}

function makeEvent(overrides = {}) {
    return {
        direction: 'smooth',
        source: 'wheel',
        dx: 0,
        dy: 0,
        ctrlHeld: false,
        shiftHeld: false,
        pointerEmulated: false,
        finishFlags: 0,
        timeMs: 1000,
        canScroll: true,
        ...overrides,
    };
}

describe('computeStripScrollBounds', () => {
    it('is continuous at zoomFactor = 1.0 for non-overflowing strips', () => {
        const base = {
            totalStripWidth: 900,
            workAreaWidth: 1920,
            workAreaOffsetX: 0,
            currentSpaceScrollX: -480,
            userScrolled: true,
            centerFocusMode: false,
            firstCol: { x: 480, width: 900 },
            lastCol: { x: 480, width: 900 },
        };

        const at1 = computeStripScrollBounds({ ...base, zoomFactor: 1.0 });
        const at099 = computeStripScrollBounds({ ...base, zoomFactor: 0.999 });
        const at055 = computeStripScrollBounds({ ...base, zoomFactor: 0.55 });
        const backTo1 = computeStripScrollBounds({ ...base, zoomFactor: 1.0 });

        approx(at1.minScrollX, -480);
        approx(at1.maxScrollX, -480);
        approx(at1.minScrollX, at099.minScrollX, 1.5);
        approx(at055.minScrollX, at055.maxScrollX);
        assert.ok(at055.minScrollX < at1.minScrollX);
        approx(backTo1.minScrollX, at1.minScrollX);
    });

    it('is continuous across the auto-zoom fit boundary for overflowing strips', () => {
        const totalStripWidth = 3200;
        const workAreaWidth = 1920;
        const fitZoom = workAreaWidth / totalStripWidth; // 0.6
        const base = {
            totalStripWidth,
            workAreaWidth,
            workAreaOffsetX: 20,
            currentSpaceScrollX: 0,
            userScrolled: true,
            centerFocusMode: false,
            firstCol: { x: 16, width: 900 },
            lastCol: { x: 2284, width: 900 },
        };

        const slightlyAboveFit = computeStripScrollBounds({ ...base, zoomFactor: fitZoom + 0.0005 });
        const atFit = computeStripScrollBounds({ ...base, zoomFactor: fitZoom });
        const slightlyBelowFit = computeStripScrollBounds({ ...base, zoomFactor: fitZoom - 0.0005 });
        const atMin = computeStripScrollBounds({ ...base, zoomFactor: USER_MIN_ZOOM });

        assert.ok(slightlyAboveFit.maxScrollX > slightlyAboveFit.minScrollX);
        approx(slightlyAboveFit.minScrollX, atFit.minScrollX, 3);
        approx(slightlyAboveFit.maxScrollX, atFit.maxScrollX, 3);
        approx(atFit.minScrollX, atFit.maxScrollX);
        approx(atFit.minScrollX, slightlyBelowFit.minScrollX, 3);
        approx(atMin.minScrollX, atMin.maxScrollX);
    });

    it('expands bounds for centerFocusMode and !userScrolled at zoom 1.0', () => {
        const base = {
            totalStripWidth: 3200,
            workAreaWidth: 1920,
            workAreaOffsetX: 0,
            zoomFactor: MAX_ZOOM,
            currentSpaceScrollX: -300,
            userScrolled: false,
            centerFocusMode: true,
            firstCol: { x: 16, width: 900 },
            lastCol: { x: 2284, width: 900 },
        };

        const bounds = computeStripScrollBounds(base);
        const expectedFirstCentered = 16 - Math.round((1920 - 900) / 2);
        const expectedLastCentered = 2284 - Math.round((1920 - 900) / 2);

        assert.equal(bounds.minScrollX, expectedFirstCentered);
        assert.equal(bounds.maxScrollX, expectedLastCentered);

        const nonCenter = computeStripScrollBounds({
            ...base,
            centerFocusMode: false,
            currentSpaceScrollX: -120,
            userScrolled: false,
        });
        assert.equal(nonCenter.minScrollX, -120);

        const userScrolled = computeStripScrollBounds({
            ...base,
            centerFocusMode: false,
            currentSpaceScrollX: -120,
            userScrolled: true,
        });
        assert.equal(userScrolled.minScrollX, 0);
    });

    it('clamps out-of-range currentSpaceScrollX when non-overflowing and !centerFocusMode', () => {
        // 3->2 cols fitting (1848 <= 1920) with stale space.targetX = -844 (scrollX = +844)
        const rightStale = computeStripScrollBounds({
            totalStripWidth: 1848,
            workAreaWidth: 1920,
            workAreaOffsetX: 0,
            zoomFactor: 1.0,
            currentSpaceScrollX: 844,
            userScrolled: false,
            centerFocusMode: false,
            firstCol: { x: 16, width: 900 },
            lastCol: { x: 932, width: 900 },
        });
        assert.equal(rightStale.minScrollX, 0);
        assert.equal(rightStale.maxScrollX, 0);

        // Left stale scrollX below totalStripWidth - workAreaWidth - workAreaOffsetX
        const leftStale = computeStripScrollBounds({
            totalStripWidth: 1848,
            workAreaWidth: 1920,
            workAreaOffsetX: 64,
            zoomFactor: 1.0,
            currentSpaceScrollX: -400,
            userScrolled: false,
            centerFocusMode: false,
            firstCol: { x: 16, width: 900 },
            lastCol: { x: 932, width: 900 },
        });
        assert.equal(leftStale.minScrollX, 1848 - 1920 - 64); // -136
        assert.equal(leftStale.maxScrollX, -136);

        // Zoomed-out non-overflowing strip also uses clamped effectiveSpaceScrollX
        const zoomedOut = computeStripScrollBounds({
            totalStripWidth: 1848,
            workAreaWidth: 1920,
            workAreaOffsetX: 0,
            zoomFactor: 0.5,
            currentSpaceScrollX: 844,
            userScrolled: false,
            centerFocusMode: false,
            firstCol: { x: 16, width: 900 },
            lastCol: { x: 932, width: 900 },
        });
        approx(zoomedOut.minScrollX, -(3840 - 1920) / 2);
        approx(zoomedOut.maxScrollX, zoomedOut.minScrollX);

        // centerFocusMode preserves currentSpaceScrollX even outside the default band
        const centered = computeStripScrollBounds({
            totalStripWidth: 900,
            workAreaWidth: 1920,
            workAreaOffsetX: 0,
            zoomFactor: 1.0,
            currentSpaceScrollX: 250,
            userScrolled: false,
            centerFocusMode: true,
            firstCol: { x: 16, width: 868 },
            lastCol: { x: 16, width: 868 },
        });
        assert.equal(centered.minScrollX, 250);
        assert.equal(centered.maxScrollX, 250);
    });

    it('adds lateral chrome breathing room on overflowing strips for left and right close buttons', () => {
        const workAreaWidth = 1920;
        const areaWidth = 1220;
        const baseScale = areaWidth / workAreaWidth;
        const zoomFactor = 0.826;
        const scale = baseScale * zoomFactor;
        const totalStripWidth = 3200;

        // Right-side close button
        const rightBtn = computeStripScrollBounds({
            totalStripWidth,
            workAreaWidth,
            workAreaOffsetX: 0,
            zoomFactor,
            currentSpaceScrollX: 0,
            userScrolled: true,
            centerFocusMode: false,
            firstCol: { x: 16, width: 1000 },
            lastCol: { x: 2184, width: 1000 },
            scale,
            leftChromeInset: 5,
            rightChromeInset: 23,
        });
        const firstLeftScreen = (0 - rightBtn.minScrollX) * scale;
        const lastRightScreen = (totalStripWidth - rightBtn.maxScrollX) * scale;
        approx(firstLeftScreen, 5, 1e-4);
        approx(areaWidth - lastRightScreen, 23, 1e-4);

        // Left-side close button
        const leftBtn = computeStripScrollBounds({
            totalStripWidth,
            workAreaWidth,
            workAreaOffsetX: 0,
            zoomFactor,
            currentSpaceScrollX: 0,
            userScrolled: true,
            centerFocusMode: false,
            firstCol: { x: 16, width: 1000 },
            lastCol: { x: 2184, width: 1000 },
            scale,
            leftChromeInset: 23,
            rightChromeInset: 5,
        });
        approx((0 - leftBtn.minScrollX) * scale, 23, 1e-4);
        approx(areaWidth - (totalStripWidth - leftBtn.maxScrollX) * scale, 5, 1e-4);
    });

    it('stays continuous across non-overflow to overflow boundary with lateral chrome insets', () => {
        const workAreaWidth = 1920;
        const areaWidth = 1220;
        const baseScale = areaWidth / workAreaWidth;
        const zoomFactor = 0.87;
        const scale = baseScale * zoomFactor;
        const leftChromeInset = 5;
        const rightChromeInset = 23;
        const visibleStripWidth = workAreaWidth / zoomFactor;
        const padStrip = (leftChromeInset + rightChromeInset) / scale;
        const boundaryTotalWidth = visibleStripWidth - padStrip;

        const base = {
            workAreaWidth,
            workAreaOffsetX: 20,
            zoomFactor,
            currentSpaceScrollX: 0,
            userScrolled: true,
            centerFocusMode: false,
            firstCol: { x: 16, width: 900 },
            lastCol: { x: 1200, width: 900 },
            scale,
            leftChromeInset,
            rightChromeInset,
        };

        const justInside = computeStripScrollBounds({
            ...base,
            totalStripWidth: boundaryTotalWidth - 0.1,
        });
        const atBoundary = computeStripScrollBounds({
            ...base,
            totalStripWidth: boundaryTotalWidth,
        });
        const justOutside = computeStripScrollBounds({
            ...base,
            totalStripWidth: boundaryTotalWidth + 0.1,
        });

        approx(justInside.minScrollX, justInside.maxScrollX);
        approx(atBoundary.minScrollX, atBoundary.maxScrollX);
        assert.ok(justOutside.maxScrollX > justOutside.minScrollX);
        approx(justInside.minScrollX, atBoundary.minScrollX, 0.2);
        approx(justOutside.minScrollX, atBoundary.minScrollX, 0.2);
        approx(justOutside.maxScrollX, atBoundary.maxScrollX, 0.2);
    });

    it('gives automatic horizontal margin without scrolling for 1-2 columns at effectiveMaxZoom', () => {
        const workAreaWidth = 1920;
        const areaWidth = 1220;
        const baseScale = areaWidth / workAreaWidth;
        const totalStripWidth = 1800;
        const maxZoom = computeEffectiveMaxZoom({
            areaHeight: 665,
            workAreaHeight: 1048,
            baseScale,
            topOversize: 23,
            bottomOversize: 24,
            bottomOverlap: 38,
            showMinimap: true,
            scaleFactor: 1,
            totalStripWidth,
            workAreaWidth,
            leftChromeInset: 5,
            rightChromeInset: 23,
        });
        const scale = baseScale * maxZoom;
        const bounds = computeStripScrollBounds({
            totalStripWidth,
            workAreaWidth,
            workAreaOffsetX: 0,
            zoomFactor: maxZoom,
            currentSpaceScrollX: 0,
            userScrolled: false,
            centerFocusMode: false,
            firstCol: { x: 16, width: 876 },
            lastCol: { x: 908, width: 876 },
            scale,
            leftChromeInset: 5,
            rightChromeInset: 23,
        });
        assert.equal(bounds.minScrollX, bounds.maxScrollX);
        const stripLeftPx = -bounds.minScrollX * scale;
        const stripRightPx = (totalStripWidth - bounds.maxScrollX) * scale;
        assert.ok(stripLeftPx > 23);
        assert.ok(areaWidth - stripRightPx > 23);
    });
});

describe('computeEnsureWindowScroll', () => {
    it('keeps currentScrollX when span plus gap already fits within viewport', () => {
        assert.equal(computeEnsureWindowScroll({
            span: { x: 400, width: 600 },
            gap: 16,
            currentScrollX: 100,
            visibleStripWidth: 1920,
            workAreaOffsetX: 0,
            minScrollX: 0,
            maxScrollX: 1200,
        }), 100);
    });

    it('frames off-edge spans on left and right including gap padding', () => {
        // Left edge clipped by gap: spanLeft = 200 - 16 = 184 < visibleMin 300
        assert.equal(computeEnsureWindowScroll({
            span: { x: 200, width: 500 },
            gap: 16,
            currentScrollX: 300,
            visibleStripWidth: 1200,
            workAreaOffsetX: 0,
            minScrollX: 0,
            maxScrollX: 2000,
        }), 184);

        // Right edge clipped by gap: spanRight = 1400 + 16 = 1416 > visibleMax 1200
        assert.equal(computeEnsureWindowScroll({
            span: { x: 900, width: 500 },
            gap: 16,
            currentScrollX: 0,
            visibleStripWidth: 1200,
            workAreaOffsetX: 0,
            minScrollX: 0,
            maxScrollX: 2000,
        }), 216);

        // Clamps spanLeft at 0 so first column stays clean
        assert.equal(computeEnsureWindowScroll({
            span: { x: 8, width: 500 },
            gap: 16,
            currentScrollX: 100,
            visibleStripWidth: 1200,
            workAreaOffsetX: 0,
            minScrollX: 0,
            maxScrollX: 2000,
        }), 0);
    });

    it('centers tight spans whose padded width exceeds viewport and left-aligns oversized spans', () => {
        // span.width (1180) < visible (1200), but padded (1212) >= 1200
        assert.equal(computeEnsureWindowScroll({
            span: { x: 500, width: 1180 },
            gap: 16,
            currentScrollX: 0,
            visibleStripWidth: 1200,
            workAreaOffsetX: 0,
            minScrollX: 0,
            maxScrollX: 2000,
        }), 490);

        // span.width (1400) >= visible (1200) -> align span.x
        assert.equal(computeEnsureWindowScroll({
            span: { x: 500, width: 1400 },
            gap: 16,
            currentScrollX: 0,
            visibleStripWidth: 1200,
            workAreaOffsetX: 0,
            minScrollX: 0,
            maxScrollX: 2000,
        }), 500);
    });

    it('handles workAreaOffsetX, zoomed-out visibleStripWidth, and collapsed bounds', () => {
        assert.equal(computeEnsureWindowScroll({
            span: { x: 2400, width: 800 },
            gap: 16,
            currentScrollX: 0,
            visibleStripWidth: 1920 / 0.75, // 2560
            workAreaOffsetX: 64,
            minScrollX: -64,
            maxScrollX: 900,
        }), 2400 + 800 + 16 - 2560 - 64);

        // Collapsed bounds pin target cleanly regardless of span
        assert.equal(computeEnsureWindowScroll({
            span: { x: 900, width: 900 },
            gap: 16,
            currentScrollX: 500,
            visibleStripWidth: 1920,
            workAreaOffsetX: 0,
            minScrollX: 0,
            maxScrollX: 0,
        }), 0);
    });

    it('frames first and last columns with optional lateral chrome strip padding', () => {
        const leftChromeStrip = 10;
        const rightChromeStrip = 45;
        const minScrollX = -leftChromeStrip;
        const maxScrollX = 3200 + rightChromeStrip - 2300;

        assert.equal(computeEnsureWindowScroll({
            span: { x: 16, width: 800 },
            gap: 16,
            currentScrollX: 400,
            visibleStripWidth: 2300,
            workAreaOffsetX: 0,
            minScrollX,
            maxScrollX,
            leftChromeStrip,
            rightChromeStrip,
        }), minScrollX);

        assert.equal(computeEnsureWindowScroll({
            span: { x: 2384, width: 800 },
            gap: 16,
            currentScrollX: 0,
            visibleStripWidth: 2300,
            workAreaOffsetX: 0,
            minScrollX,
            maxScrollX,
            leftChromeStrip,
            rightChromeStrip,
        }), maxScrollX);
    });
});

describe('computeEffectiveMaxZoom', () => {
    it('computes safe zoom ceilings for 1080p with and without minimap scroll', () => {
        const baseScale = 1220 / 1920;
        const common = {
            areaHeight: 665,
            workAreaHeight: 1048,
            baseScale,
            topOversize: 23,
            bottomOversize: 24,
            bottomOverlap: 38,
            scaleFactor: 1,
            workAreaWidth: 1920,
            leftChromeInset: 5,
            rightChromeInset: 23,
        };

        const noScroll = computeEffectiveMaxZoom({
            ...common,
            showMinimap: true,
            totalStripWidth: 1800,
        });
        const withScroll = computeEffectiveMaxZoom({
            ...common,
            showMinimap: true,
            totalStripWidth: 3200,
        });
        const scrollNoMinimap = computeEffectiveMaxZoom({
            ...common,
            showMinimap: false,
            totalStripWidth: 3200,
        });

        assert.ok(noScroll > 0.86 && noScroll < 0.89, `expected ~0.87, got ${noScroll}`);
        assert.ok(withScroll > 0.81 && withScroll < 0.84, `expected ~0.83, got ${withScroll}`);
        approx(scrollNoMinimap, noScroll);
    });

    it('handles smaller 768p screens, extreme tiny cards, and HiDPI scaleFactor = 2', () => {
        const smallCommon = {
            areaHeight: 460,
            workAreaHeight: 736,
            baseScale: 860 / 1366,
            topOversize: 23,
            bottomOversize: 24,
            bottomOverlap: 38,
            showMinimap: true,
            scaleFactor: 1,
            workAreaWidth: 1366,
            leftChromeInset: 5,
            rightChromeInset: 23,
        };
        const smallNoScroll = computeEffectiveMaxZoom({ ...smallCommon, totalStripWidth: 1200 });
        const smallWithScroll = computeEffectiveMaxZoom({ ...smallCommon, totalStripWidth: 2400 });
        assert.ok(smallNoScroll > USER_MIN_ZOOM && smallNoScroll < MAX_ZOOM);
        assert.ok(smallWithScroll > USER_MIN_ZOOM && smallWithScroll < smallNoScroll);

        // Extreme tiny card clamps cleanly at USER_MIN_ZOOM
        assert.equal(computeEffectiveMaxZoom({
            areaHeight: 120,
            workAreaHeight: 120,
            baseScale: 1,
            topOversize: 30,
            bottomOversize: 30,
            bottomOverlap: 40,
            showMinimap: true,
            scaleFactor: 1,
            scrollSpan: 200,
        }), USER_MIN_ZOOM);

        // HiDPI 2x scales chrome and minimap reserve proportionally
        const hidpiCommon = {
            areaHeight: 1330,
            workAreaHeight: 2096,
            baseScale: 2440 / 3840,
            topOversize: 46,
            bottomOversize: 48,
            bottomOverlap: 76,
            showMinimap: true,
            scaleFactor: 2,
            workAreaWidth: 3840,
            leftChromeInset: 10,
            rightChromeInset: 46,
        };
        const hidpiNoScroll = computeEffectiveMaxZoom({ ...hidpiCommon, totalStripWidth: 3600 });
        const hidpiWithScroll = computeEffectiveMaxZoom({ ...hidpiCommon, totalStripWidth: 6400 });
        assert.ok(hidpiNoScroll > 0.86 && hidpiNoScroll < 0.89);
        assert.ok(hidpiWithScroll > 0.81 && hidpiWithScroll < 0.84);
    });

    it('ramps continuously without oscillation across the overflow boundary', () => {
        const common = {
            areaHeight: 665,
            workAreaHeight: 1048,
            baseScale: 1220 / 1920,
            topOversize: 23,
            bottomOversize: 24,
            bottomOverlap: 38,
            showMinimap: true,
            scaleFactor: 1,
            workAreaWidth: 1920,
            leftChromeInset: 5,
            rightChromeInset: 23,
        };

        let prev = computeEffectiveMaxZoom({ ...common, totalStripWidth: 2000 });
        for (let w = 2050; w <= 2400; w += 5) {
            const cur = computeEffectiveMaxZoom({ ...common, totalStripWidth: w });
            assert.ok(cur <= prev + 1e-9, `expected monotonic decrease at w=${w}: ${cur} > ${prev}`);
            assert.ok(Math.abs(cur - prev) < 0.01, `unexpected jump at w=${w}: ${prev} -> ${cur}`);
            prev = cur;
        }

        // Explicit scrollSpan follows MINIMAP_RAMP_SPAN_PX
        const r0 = computeEffectiveMaxZoom({ ...common, scrollSpan: 0 });
        const rMid = computeEffectiveMaxZoom({ ...common, scrollSpan: MINIMAP_RAMP_SPAN_PX / 2 });
        const rFull = computeEffectiveMaxZoom({ ...common, scrollSpan: MINIMAP_RAMP_SPAN_PX });
        const rLarge = computeEffectiveMaxZoom({ ...common, scrollSpan: 400 });
        assert.ok(r0 > rMid && rMid > rFull);
        approx(rFull, rLarge);
        approx(computeMinimapBottomReserve({ areaHeight: 665, showMinimap: true, scrollSpan: 0 }), 0);
        approx(computeMinimapBottomReserve({ areaHeight: 665, showMinimap: false, scrollSpan: 100 }), 0);
    });

    it('returns MAX_ZOOM for zero chrome when card fits or degenerate dimensions', () => {
        const baseScale = 1220 / 1920;
        assert.equal(computeEffectiveMaxZoom({
            areaHeight: 666, workAreaHeight: 1048, baseScale,
        }), MAX_ZOOM);
        approx(computeEffectiveMaxZoom({
            areaHeight: 665, workAreaHeight: 1048, baseScale,
        }), 665 / (1048 * baseScale));
        assert.equal(computeEffectiveMaxZoom({
            areaHeight: 0, workAreaHeight: 1048, baseScale: 0.6, topOversize: 23,
        }), MAX_ZOOM);
        assert.equal(computeEffectiveMaxZoom({
            areaHeight: 665, workAreaHeight: 0, baseScale: 0.6, topOversize: 23,
        }), MAX_ZOOM);
    });
});

describe('computeOverviewOriginY', () => {
    it('centers asymmetrically inside chrome insets and ramps smoothly across minimap threshold', () => {
        const base = {
            areaY: 100,
            areaHeight: 800,
            workAreaHeight: 1030,
            scale: 0.6,
            topOversize: 23,
            bottomOversize: 24,
            bottomOverlap: 38,
            showMinimap: true,
            scaleFactor: 1,
        };

        // Even at zoomFactor = 1.0, top chrome offset is preserved (no areaY shortcut)
        const atZoom1 = computeOverviewOriginY({
            ...base,
            zoomFactor: 1.0,
            scale: 0.6,
            scrollSpan: 0,
        });
        const expectedNoMinimap = 100 + 23 + (800 - 23 - 62 - 1030 * 0.6) / 2;
        approx(atZoom1, expectedNoMinimap);

        const y0 = computeOverviewOriginY({ ...base, scrollSpan: 0 });
        const y1 = computeOverviewOriginY({ ...base, scrollSpan: 1 });
        const y20 = computeOverviewOriginY({ ...base, scrollSpan: 20 });
        const y40 = computeOverviewOriginY({ ...base, scrollSpan: 40 });
        const y400 = computeOverviewOriginY({ ...base, scrollSpan: 400 });

        assert.ok(Math.abs(y1 - y0) < 0.5);
        assert.ok(y0 > y20 && y20 > y40);
        approx(y40, y400);

        // At effectiveMaxZoom with and without scroll, originY equals areaY + topOversize
        const maxNoScroll = computeEffectiveMaxZoom({
            areaHeight: 665,
            workAreaHeight: 1048,
            baseScale: 1220 / 1920,
            topOversize: 23,
            bottomOversize: 24,
            bottomOverlap: 38,
            showMinimap: true,
            scaleFactor: 1,
            scrollSpan: 0,
        });
        approx(computeOverviewOriginY({
            areaY: 50,
            areaHeight: 665,
            workAreaHeight: 1048,
            scale: (1220 / 1920) * maxNoScroll,
            topOversize: 23,
            bottomOversize: 24,
            bottomOverlap: 38,
            showMinimap: true,
            scrollSpan: 0,
            scaleFactor: 1,
        }), 50 + 23, 1e-4);

        const maxWithScroll = computeEffectiveMaxZoom({
            areaHeight: 665,
            workAreaHeight: 1048,
            baseScale: 1220 / 1920,
            topOversize: 23,
            bottomOversize: 24,
            bottomOverlap: 38,
            showMinimap: true,
            scaleFactor: 1,
            scrollSpan: 200,
        });
        approx(computeOverviewOriginY({
            areaY: 50,
            areaHeight: 665,
            workAreaHeight: 1048,
            scale: (1220 / 1920) * maxWithScroll,
            topOversize: 23,
            bottomOversize: 24,
            bottomOverlap: 38,
            showMinimap: true,
            scrollSpan: 200,
            scaleFactor: 1,
        }), 50 + 23, 1e-4);

        // Falls back cleanly without overflowing below card when stripHeight > usableHeight
        const tight = computeOverviewOriginY({
            areaY: 100,
            areaHeight: 300,
            workAreaHeight: 280,
            scale: 1,
            topOversize: 30,
            bottomOversize: 40,
            bottomOverlap: 40,
            showMinimap: true,
            scrollSpan: 100,
            scaleFactor: 1,
        });
        approx(tight, 120);
    });
});

describe('computeAnchoredZoomScroll', () => {
    it('keeps the strip coordinate under the cursor fraction invariant across zooms', () => {
        const workAreaWidth = 1920;
        const workAreaOffsetX = 32;
        const fracX = 0.37;
        const startZoom = 0.85;
        const startScrollX = 410;

        const { anchorStripX } = computeAnchoredZoomScroll({
            currentScrollX: startScrollX,
            workAreaWidth,
            workAreaOffsetX,
            currentZoom: startZoom,
            nextZoom: startZoom,
            fracX,
        });

        for (const nextZoom of [0.35, 0.5, 0.65, 0.85, 1.0]) {
            const { scrollX } = computeAnchoredZoomScroll({
                currentScrollX: startScrollX,
                workAreaWidth,
                workAreaOffsetX,
                currentZoom: startZoom,
                nextZoom,
                fracX,
                anchorStripX,
            });
            const visW = workAreaWidth / nextZoom;
            const mappedStripX = scrollX + workAreaOffsetX + fracX * visW;
            approx(mappedStripX, anchorStripX, 1e-6);
        }
    });
});

describe('classifyOverviewScrollEvent', () => {
    it('handles Ctrl+wheel discrete pair once and hi-res wheel smoothly', () => {
        const st = createScrollClassifierState();

        const smooth = classifyOverviewScrollEvent(st, makeEvent({
            direction: 'smooth', source: 'wheel', dy: -1, ctrlHeld: true, timeMs: 100,
        }));
        assert.equal(smooth.action, 'zoom');
        approx(smooth.delta, ZOOM_SCROLL_STEP);

        const companion = classifyOverviewScrollEvent(st, makeEvent({
            direction: 'up', source: 'wheel', ctrlHeld: true, timeMs: 100,
        }));
        assert.equal(companion.action, 'stop');

        // Standalone discrete event with new timestamp
        const standalone = classifyOverviewScrollEvent(st, makeEvent({
            direction: 'down', source: 'wheel', ctrlHeld: true, timeMs: 250,
        }));
        assert.equal(standalone.action, 'zoom');
        approx(standalone.delta, -ZOOM_SCROLL_STEP);

        // Hi-res fractional wheel followed by detent at same timestamp
        const hires = classifyOverviewScrollEvent(st, makeEvent({
            direction: 'smooth', source: 'wheel', dy: 0.25, ctrlHeld: true, timeMs: 300,
        }));
        assert.equal(hires.action, 'zoom');
        approx(hires.delta, -0.25 * ZOOM_SCROLL_STEP);
        const detent = classifyOverviewScrollEvent(st, makeEvent({
            direction: 'down', source: 'wheel', ctrlHeld: true, timeMs: 300,
        }));
        assert.equal(detent.action, 'stop');
    });

    it('handles Shift+wheel once and suppresses when strip cannot scroll', () => {
        const st = createScrollClassifierState();

        const s1 = classifyOverviewScrollEvent(st, makeEvent({
            direction: 'smooth', source: 'wheel', dy: 1, shiftHeld: true, timeMs: 100,
        }));
        assert.equal(s1.action, 'scroll');
        approx(s1.delta, WHEEL_SCROLL_STEP_PX);

        const d1 = classifyOverviewScrollEvent(st, makeEvent({
            direction: 'down', source: 'wheel', shiftHeld: true, timeMs: 100,
        }));
        assert.equal(d1.action, 'stop');

        const sNoScroll = classifyOverviewScrollEvent(st, makeEvent({
            direction: 'smooth', source: 'wheel', dy: 1, shiftHeld: true, canScroll: false, timeMs: 200,
        }));
        assert.equal(sNoScroll.action, 'stop');

        const dNoScroll = classifyOverviewScrollEvent(st, makeEvent({
            direction: 'down', source: 'wheel', shiftHeld: true, canScroll: false, timeMs: 250,
        }));
        assert.equal(dNoScroll.action, 'stop');
    });

    it('axis-locks touchpad 2-finger horizontal gestures and consumes emulated/finish events', () => {
        const st = createScrollClassifierState();

        const first = classifyOverviewScrollEvent(st, makeEvent({
            direction: 'smooth', source: 'finger', dx: 1.5, dy: 0.2, timeMs: 100,
        }));
        assert.equal(first.action, 'scroll');
        approx(first.delta, 1.5 * TOUCHPAD_SCROLL_STEP_PX);

        // Emulated discrete RIGHT event
        const emulated = classifyOverviewScrollEvent(st, makeEvent({
            direction: 'right', source: 'finger', pointerEmulated: true, timeMs: 100,
        }));
        assert.equal(emulated.action, 'stop');

        // Mid-gesture diagonal wobble with |dy| > |dx|
        const wobble = classifyOverviewScrollEvent(st, makeEvent({
            direction: 'smooth', source: 'finger', dx: 0.3, dy: 2.0, timeMs: 116,
        }));
        assert.equal(wobble.action, 'scroll');
        approx(wobble.delta, 0.3 * TOUCHPAD_SCROLL_STEP_PX);

        // Finger lift (0, 0) finish event stops and resets axis lock
        const finish = classifyOverviewScrollEvent(st, makeEvent({
            direction: 'smooth', source: 'finger', dx: 0, dy: 0, finishFlags: 1, timeMs: 132,
        }));
        assert.equal(finish.action, 'stop');
        assert.equal(st.touchpadMode, null);

        // Next plain vertical finger gesture propagates cleanly
        const vert = classifyOverviewScrollEvent(st, makeEvent({
            direction: 'smooth', source: 'finger', dx: 0.1, dy: 1.2, timeMs: 180,
        }));
        assert.equal(vert.action, 'propagate');
    });

    it('handles horizontal wheel left/right and preserves plain vertical workspace switching', () => {
        const st = createScrollClassifierState();

        const right = classifyOverviewScrollEvent(st, makeEvent({
            direction: 'right', source: 'wheel', canScroll: true, timeMs: 100,
        }));
        assert.equal(right.action, 'scroll');
        approx(right.delta, WHEEL_SCROLL_STEP_PX);

        const leftNoScroll = classifyOverviewScrollEvent(st, makeEvent({
            direction: 'left', source: 'wheel', canScroll: false, timeMs: 200,
        }));
        assert.equal(leftNoScroll.action, 'propagate');

        // Plain vertical wheel (smooth + discrete) always propagates
        const plainSmooth = classifyOverviewScrollEvent(st, makeEvent({
            direction: 'smooth', source: 'wheel', dy: 1, timeMs: 300,
        }));
        assert.equal(plainSmooth.action, 'propagate');
        const plainDiscrete = classifyOverviewScrollEvent(st, makeEvent({
            direction: 'down', source: 'wheel', timeMs: 300,
        }));
        assert.equal(plainDiscrete.action, 'propagate');
    });

    it('auto-resets touchpad axis lock after timeout or explicit reset', () => {
        const st = createScrollClassifierState();
        classifyOverviewScrollEvent(st, makeEvent({
            direction: 'smooth', source: 'finger', dx: 2, dy: 0, timeMs: 100,
        }));
        assert.equal(st.touchpadMode, 'horizontal');

        const afterTimeout = classifyOverviewScrollEvent(st, makeEvent({
            direction: 'smooth', source: 'finger', dx: 0, dy: 2,
            timeMs: 100 + SCROLL_AXIS_LOCK_TIMEOUT_MS + 50,
        }));
        assert.equal(afterTimeout.action, 'propagate');
        assert.equal(st.touchpadMode, 'vertical');

        resetScrollClassifierState(st);
        assert.equal(st.touchpadMode, null);
        assert.equal(st.lastTouchpadTimeMs, 0);
        assert.equal(st.lastSmoothTimeMs, -1);
        assert.equal(st.lastSmoothAxis, null);
    });
});

describe('computeEmptyStripGeometry', () => {
    it('computes scaled geometry for an empty card with topbar workArea offset', () => {
        const geom = computeEmptyStripGeometry({
            areaX: 20,
            areaY: 12,
            areaWidth: 960,
            areaHeight: 520,
            monitorX: 0,
            workAreaX: 40,
            workAreaWidth: 1920,
            workAreaHeight: 1040,
            verticalMargin: 16,
            verticalMarginBottom: 24,
            scaleFactor: 1,
            showMinimap: true,
        });

        assert.ok(geom);
        assert.deepEqual(geom.area, { x: 20, y: 12, width: 960, height: 520 });
        approx(geom.baseScale, 0.5);
        approx(geom.scale, 0.5);
        assert.equal(geom.zoomFactor, MAX_ZOOM);
        assert.equal(geom.workAreaWidth, 1920);
        assert.equal(geom.workAreaOffsetX, 40);
        approx(geom.originX, 20 + (0 - 40) * 0.5);
        assert.equal(geom.originY, 12);
        assert.equal(geom.stripTopY, 16);
        assert.equal(geom.workAreaHeight, 1000);
    });

    it('returns null for degenerate card or workArea dimensions', () => {
        assert.equal(computeEmptyStripGeometry({
            areaWidth: 0, areaHeight: 500, workAreaWidth: 1920, workAreaHeight: 1040,
        }), null);
        assert.equal(computeEmptyStripGeometry({
            areaWidth: 960, areaHeight: 0, workAreaWidth: 1920, workAreaHeight: 1040,
        }), null);
        assert.equal(computeEmptyStripGeometry({
            areaWidth: 960, areaHeight: 500, workAreaWidth: 0, workAreaHeight: 1040,
        }), null);
    });
});

describe('isEmptyStripAreaCurrent', () => {
    it('returns false when cached area is null or zero-sized', () => {
        assert.equal(isEmptyStripAreaCurrent(null, 0, 0, 1442, 787), false);
        assert.equal(
            isEmptyStripAreaCurrent({ x: 0, y: 0, width: 0, height: 787 }, 0, 0, 1442, 787),
            false
        );
        assert.equal(
            isEmptyStripAreaCurrent({ x: 0, y: 0, width: 1442, height: 0 }, 0, 0, 1442, 787),
            false
        );
    });

    it('returns true when position and positive dimensions match', () => {
        const area = { x: 239, y: 128, width: 1442, height: 787 };
        assert.equal(isEmptyStripAreaCurrent(area, 239, 128, 1442, 787), true);
    });

    it('returns false when card dimensions change across WINDOW_PICKER and APP_GRID', () => {
        const pickerArea = { x: 239, y: 128, width: 1442, height: 787 };
        assert.equal(isEmptyStripAreaCurrent(pickerArea, 239, 128, 288, 157), false);

        const gridArea = { x: 239, y: 128, width: 288, height: 157 };
        assert.equal(isEmptyStripAreaCurrent(gridArea, 239, 128, 1442, 787), false);
    });

    it('returns false when origin shifts even with identical dimensions', () => {
        const area = { x: 239, y: 128, width: 1442, height: 787 };
        assert.equal(isEmptyStripAreaCurrent(area, 240, 128, 1442, 787), false);
        assert.equal(isEmptyStripAreaCurrent(area, 239, 129, 1442, 787), false);
    });

    it('returns false when incoming container box dimensions are zero', () => {
        const area = { x: 0, y: 0, width: 1442, height: 787 };
        assert.equal(isEmptyStripAreaCurrent(area, 0, 0, 0, 0), false);
        assert.equal(isEmptyStripAreaCurrent(area, 0, 0, 1442, 0), false);
        assert.equal(isEmptyStripAreaCurrent(area, 0, 0, 0, 787), false);
    });
});
