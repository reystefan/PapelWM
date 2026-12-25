import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    MIN_SLOT_OFFSET_PX,
    computeVisualOriginFromBox,
    projectVisualOriginToStripOffset,
    shouldAnimateOffset,
    applySlotOffset,
} from '../../overview/overviewMotionMath.js';

describe('overview/overviewMotionMath', () => {
    it('exports the expected minimum screen-pixel animation threshold', () => {
        assert.equal(MIN_SLOT_OFFSET_PX, 1.0);
    });

    it('computes visual origin from plain allocation and center-anchored drop thumbnail boxes', () => {
        assert.equal(computeVisualOriginFromBox(null, 400, 300), null);
        assert.equal(computeVisualOriginFromBox({ x: NaN, y: 10, width: 100, height: 100 }, 100, 100), null);

        assert.deepEqual(
            computeVisualOriginFromBox({ x: 120, y: 40, width: 500, height: 600, anchorCenter: false }, 500, 300),
            { visX: 120, visY: 40 }
        );

        assert.deepEqual(
            computeVisualOriginFromBox({ x: 400, y: 200, width: 256, height: 180, anchorCenter: true }, 560, 400),
            { visX: 400 + (256 - 560) / 2, visY: 200 + (180 - 400) / 2 }
        );
    });

    it('projects Frame-0 visual origin across scroll, origin, and scale changes with zero error', () => {
        // Reproduces [A], [B] stack scenario: B stayed at visX for old scrollX=-236
        // while the centered 1-column layout jumps to newScrollX=-594 (oldCloneX was 732).
        const cases = [
            { scale: 1.0, originX: 0, originY: 0, oldScrollX: -236, newScrollX: -594, entryX: 16, entryY: 20, visX: 252, visY: 20 },
            { scale: 0.808, originX: 184, originY: 64, oldScrollX: -236, newScrollX: -594, entryX: 16, entryY: 20, visX: 184 + (732 - (-236)) * 0.808, visY: 80.16 },
            { scale: 0.55, originX: 432, originY: 140, oldScrollX: 400, newScrollX: -120, entryX: 16, entryY: 36, visX: 780, visY: 190 },
        ];

        for (const c of cases) {
            const targetX = c.originX + (c.entryX - c.newScrollX) * c.scale;
            const targetY = c.originY + c.entryY * c.scale;
            const { offsetX, offsetY } = projectVisualOriginToStripOffset({
                visX: c.visX,
                visY: c.visY,
                targetX,
                targetY,
                scale: c.scale,
            });
            const frame0 = applySlotOffset(targetX, targetY, offsetX, offsetY, c.scale);
            assert.ok(Math.abs(frame0.x - c.visX) < 1e-9, `Frame-0 X drift: ${frame0.x} vs ${c.visX}`);
            assert.ok(Math.abs(frame0.y - c.visY) < 1e-9, `Frame-0 Y drift: ${frame0.y} vs ${c.visY}`);

            const settled = applySlotOffset(targetX, targetY, 0, 0, c.scale);
            assert.equal(settled.x, targetX);
            assert.equal(settled.y, targetY);
        }
    });

    it('falls back safely on degenerate scales without NaN or Infinity', () => {
        const res = projectVisualOriginToStripOffset({
            visX: 300,
            visY: 100,
            targetX: 250,
            targetY: 100,
            scale: 0,
        });
        assert.deepEqual(res, { offsetX: 50, offsetY: 0 });
        assert.deepEqual(applySlotOffset(250, 100, res.offsetX, res.offsetY, 0), { x: 300, y: 100 });
    });

    it('evaluates screen-pixel animation threshold across scales', () => {
        assert.equal(shouldAnimateOffset(1.0, 0, 1.0), false);
        assert.equal(shouldAnimateOffset(1.01, 0, 1.0), true);
        assert.equal(shouldAnimateOffset(0, -1.5, 0.55), false); // 0.825 px on screen
        assert.equal(shouldAnimateOffset(0, -2.0, 0.55), true);  // 1.1 px on screen
        assert.equal(shouldAnimateOffset(0.5, 0.5, 0.8), false);
        assert.equal(shouldAnimateOffset(1.5, 0, 0.8), true);
    });
});
