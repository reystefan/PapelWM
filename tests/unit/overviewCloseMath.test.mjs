import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    OVERVIEW_CLOSE_DURATION_MS,
    OVERVIEW_CLOSE_TARGET_SCALE,
    shouldAnimateOverviewClose,
    isSlotVisibleInContainer,
    computeCloseGhostGeometry,
} from '../../overview/overviewCloseMath.js';

describe('overview/overviewCloseMath', () => {
    it('exports GNOME Shell 51 native close duration and target scale constants', () => {
        assert.equal(OVERVIEW_CLOSE_DURATION_MS, 150);
        assert.equal(OVERVIEW_CLOSE_TARGET_SCALE, 0.8);
    });

    it('enforces all Overview close animation eligibility guards', () => {
        const valid = {
            active: true,
            overviewVisible: true,
            overviewClosing: false,
            overviewAnimating: false,
            enableAnimations: true,
            isClosingReason: true,
            inDrag: false,
            inContainer: true,
        };

        assert.equal(shouldAnimateOverviewClose(valid), true);
        assert.equal(shouldAnimateOverviewClose(), false);
        assert.equal(shouldAnimateOverviewClose({ ...valid, active: false }), false);
        assert.equal(shouldAnimateOverviewClose({ ...valid, overviewVisible: false }), false);
        assert.equal(shouldAnimateOverviewClose({ ...valid, overviewClosing: true }), false);
        assert.equal(shouldAnimateOverviewClose({ ...valid, overviewAnimating: true }), false);
        assert.equal(shouldAnimateOverviewClose({ ...valid, enableAnimations: false }), false);
        assert.equal(shouldAnimateOverviewClose({ ...valid, isClosingReason: false }), false);
        assert.equal(shouldAnimateOverviewClose({ ...valid, inDrag: true }), false);
        assert.equal(shouldAnimateOverviewClose({ ...valid, inContainer: false }), false);
    });

    it('detects slot visibility inside Workspace container bounds', () => {
        // Fully inside
        assert.equal(
            isSlotVisibleInContainer({ x1: 100, y1: 50, x2: 500, y2: 400 }, 1200, 700),
            true
        );
        // Partially clipped at each edge
        assert.equal(
            isSlotVisibleInContainer({ x1: -120, y1: 50, x2: 20, y2: 400 }, 1200, 700),
            true
        );
        assert.equal(
            isSlotVisibleInContainer({ x1: 1180, y1: 50, x2: 1500, y2: 400 }, 1200, 700),
            true
        );
        assert.equal(
            isSlotVisibleInContainer({ x1: 100, y1: -40, x2: 500, y2: 10 }, 1200, 700),
            true
        );
        assert.equal(
            isSlotVisibleInContainer({ x1: 100, y1: 690, x2: 500, y2: 900 }, 1200, 700),
            true
        );

        // Completely outside each edge (including exact boundary touch)
        assert.equal(
            isSlotVisibleInContainer({ x1: -400, y1: 50, x2: 0, y2: 400 }, 1200, 700),
            false
        );
        assert.equal(
            isSlotVisibleInContainer({ x1: 1200, y1: 50, x2: 1600, y2: 400 }, 1200, 700),
            false
        );
        assert.equal(
            isSlotVisibleInContainer({ x1: 100, y1: -300, x2: 500, y2: 0 }, 1200, 700),
            false
        );
        assert.equal(
            isSlotVisibleInContainer({ x1: 100, y1: 700, x2: 500, y2: 1000 }, 1200, 700),
            false
        );

        // Degenerate / invalid boxes and container dimensions
        assert.equal(isSlotVisibleInContainer(null, 1200, 700), false);
        assert.equal(
            isSlotVisibleInContainer({ x1: 100, y1: 50, x2: 100, y2: 400 }, 1200, 700),
            false
        );
        assert.equal(
            isSlotVisibleInContainer({ x1: 100, y1: 400, x2: 500, y2: 50 }, 1200, 700),
            false
        );
        assert.equal(
            isSlotVisibleInContainer({ x1: NaN, y1: 50, x2: 500, y2: 400 }, 1200, 700),
            false
        );
        assert.equal(
            isSlotVisibleInContainer({ x1: 100, y1: 50, x2: 500, y2: 400 }, 0, 700),
            false
        );
        assert.equal(
            isSlotVisibleInContainer({ x1: 100, y1: 50, x2: 500, y2: 400 }, 1200, -10),
            false
        );
    });

    it('computes default geometry for a standard unhovered window (1.0 -> 0.8)', () => {
        const geom = computeCloseGhostGeometry({
            alloc: { x1: 120, y1: 48, x2: 600, y2: 348 },
            frameRect: { x: 200, y: 100, width: 960, height: 600 },
            boundingBox: { x: 200, y: 100, width: 960, height: 600 },
        });

        assert.deepEqual(geom, {
            slotX: 120,
            slotY: 48,
            slotW: 480,
            slotH: 300,
            frameOffsetX: 0,
            frameOffsetY: 0,
            fitScaleX: 0.5,
            fitScaleY: 0.5,
            startScaleX: 1,
            startScaleY: 1,
            endScaleX: 0.8,
            endScaleY: 0.8,
            startOpacity: 255,
        });
    });

    it('preserves hover scale from window_container into start and target scale', () => {
        const geom = computeCloseGhostGeometry({
            alloc: { x1: 10, y1: 20, x2: 410, y2: 320 },
            frameRect: { x: 0, y: 0, width: 800, height: 600 },
            containerScaleX: 1.02,
            containerScaleY: 1.02,
        });

        assert.ok(geom !== null);
        assert.ok(Math.abs(geom.startScaleX - 1.02) < 1e-12);
        assert.ok(Math.abs(geom.startScaleY - 1.02) < 1e-12);
        assert.ok(Math.abs(geom.endScaleX - 0.816) < 1e-12);
        assert.ok(Math.abs(geom.endScaleY - 0.816) < 1e-12);
        assert.equal(geom.startOpacity, 255);
    });

    it('composes OverviewSlotMotion preview scale and opacity with container hover scale', () => {
        const geom = computeCloseGhostGeometry({
            alloc: { x1: 50, y1: 60, x2: 450, y2: 360 },
            frameRect: { x: 0, y: 0, width: 800, height: 600 },
            previewScaleX: 0.6,
            previewScaleY: 0.6,
            containerScaleX: 1.02,
            containerScaleY: 1.02,
            previewOpacity: 180.4,
        });

        assert.ok(geom !== null);
        assert.ok(Math.abs(geom.startScaleX - 0.612) < 1e-12);
        assert.ok(Math.abs(geom.startScaleY - 0.612) < 1e-12);
        assert.ok(Math.abs(geom.endScaleX - 0.4896) < 1e-12);
        assert.ok(Math.abs(geom.endScaleY - 0.4896) < 1e-12);
        assert.equal(geom.startOpacity, 180);
    });

    it('keeps scale constant (pure opacity fade) when reduced motion disables motion', () => {
        const geom = computeCloseGhostGeometry({
            alloc: { x1: 50, y1: 60, x2: 450, y2: 360 },
            frameRect: { x: 0, y: 0, width: 800, height: 600 },
            previewScaleX: 0.75,
            previewScaleY: 0.75,
            containerScaleX: 1.02,
            containerScaleY: 1.02,
            previewOpacity: 210,
            useMotion: false,
        });

        assert.ok(geom !== null);
        assert.equal(geom.endScaleX, geom.startScaleX);
        assert.equal(geom.endScaleY, geom.startScaleY);
        assert.equal(geom.startOpacity, 210);
    });

    it('aligns main window frame inside an enlarged attached-dialog boundingBox', () => {
        const geom = computeCloseGhostGeometry({
            alloc: { x1: 100, y1: 40, x2: 600, y2: 440 },
            frameRect: { x: 300, y: 200, width: 800, height: 600 },
            boundingBox: { x: 200, y: 100, width: 1000, height: 800 },
        });

        assert.ok(geom !== null);
        assert.equal(geom.fitScaleX, 0.5);
        assert.equal(geom.fitScaleY, 0.5);
        assert.equal(geom.frameOffsetX, 50);
        assert.equal(geom.frameOffsetY, 50);
    });

    it('falls back to frameRect when boundingBox is missing or zero-sized', () => {
        const geom = computeCloseGhostGeometry({
            alloc: { x1: 0, y1: 0, x2: 400, y2: 300 },
            frameRect: { x: 100, y: 50, width: 800, height: 600 },
            boundingBox: { x: 0, y: 0, width: 0, height: 0 },
        });

        assert.ok(geom !== null);
        assert.equal(geom.fitScaleX, 0.5);
        assert.equal(geom.fitScaleY, 0.5);
        assert.equal(geom.frameOffsetX, 0);
        assert.equal(geom.frameOffsetY, 0);
    });

    it('rejects degenerate, non-finite, or invisible inputs safely', () => {
        const base = {
            alloc: { x1: 0, y1: 0, x2: 400, y2: 300 },
            frameRect: { x: 0, y: 0, width: 800, height: 600 },
        };

        assert.equal(computeCloseGhostGeometry(), null);
        assert.equal(computeCloseGhostGeometry({ ...base, alloc: null }), null);
        assert.equal(
            computeCloseGhostGeometry({ ...base, alloc: { x1: 10, y1: 10, x2: 10, y2: 100 } }),
            null
        );
        assert.equal(
            computeCloseGhostGeometry({ ...base, alloc: { x1: 0, y1: 0, x2: Infinity, y2: 300 } }),
            null
        );
        assert.equal(computeCloseGhostGeometry({ ...base, frameRect: null }), null);
        assert.equal(
            computeCloseGhostGeometry({ ...base, frameRect: { x: 0, y: 0, width: 0, height: 600 } }),
            null
        );
        assert.equal(
            computeCloseGhostGeometry({ ...base, frameRect: { x: NaN, y: 0, width: 800, height: 600 } }),
            null
        );
        assert.equal(computeCloseGhostGeometry({ ...base, previewScaleX: 0 }), null);
        assert.equal(computeCloseGhostGeometry({ ...base, containerScaleY: -1 }), null);
        assert.equal(computeCloseGhostGeometry({ ...base, previewScaleY: NaN }), null);
        assert.equal(computeCloseGhostGeometry({ ...base, targetScale: 0 }), null);
        assert.equal(computeCloseGhostGeometry({ ...base, previewOpacity: 0 }), null);
        assert.equal(computeCloseGhostGeometry({ ...base, previewOpacity: -10 }), null);
        assert.equal(computeCloseGhostGeometry({ ...base, previewOpacity: 0.4 }), null);
        assert.equal(computeCloseGhostGeometry({ ...base, previewOpacity: NaN }), null);
    });
});
