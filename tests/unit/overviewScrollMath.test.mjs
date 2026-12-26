import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    MAX_ZOOM,
    SCROLL_AXIS_LOCK_TIMEOUT_MS,
    TOUCHPAD_SCROLL_STEP_PX,
    USER_MIN_ZOOM,
    WHEEL_SCROLL_STEP_PX,
    ZOOM_SCROLL_STEP,
    classifyOverviewScrollEvent,
    computeAnchoredZoomScroll,
    computeEmptyStripGeometry,
    computeOverviewOriginY,
    computeStripScrollBounds,
    createScrollClassifierState,
    resetScrollClassifierState,
} from '../../overview/overviewScrollMath.js';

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
});

describe('computeOverviewOriginY', () => {
    it('returns areaY at zoom 1.0 and ramps smoothly across the minimap threshold', () => {
        const base = {
            areaY: 100,
            areaHeight: 800,
            workAreaHeight: 1030,
            scale: 0.6,
            zoomFactor: 0.7,
            showMinimap: true,
            scaleFactor: 1,
        };

        assert.equal(computeOverviewOriginY({ ...base, zoomFactor: 1.0, scrollSpan: 500 }), 100);

        const y0 = computeOverviewOriginY({ ...base, scrollSpan: 0 });
        const y1 = computeOverviewOriginY({ ...base, scrollSpan: 1 });
        const y20 = computeOverviewOriginY({ ...base, scrollSpan: 20 });
        const y40 = computeOverviewOriginY({ ...base, scrollSpan: 40 });
        const y400 = computeOverviewOriginY({ ...base, scrollSpan: 400 });

        assert.ok(Math.abs(y1 - y0) < 0.5);
        assert.ok(y0 > y20 && y20 > y40);
        approx(y40, y400);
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
