import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    computeScaledCsdTransform,
    computeNiriResizeGeometry,
    computeEffectiveCrossfadeProgress,
    isResizeCommitReady,
    shouldIgnoreLayoutResize,
} from '../../niri/resizeMath.js';

describe('computeScaledCsdTransform', () => {
    it('keeps frame top-left pinned to (0, 0) and bottom-right to (curW, curH) with CSD shadows', () => {
        const csdX = -26;
        const csdY = -23;
        const refW = 800;
        const refH = 600;

        for (const [curW, curH] of [
            [1600, 1200], // uniform grow 2x
            [400, 300],   // uniform shrink 0.5x
            [1200, 480],  // asymmetric (1.5x, 0.8x)
            [800, 600],   // settled 1:1
        ]) {
            const t = computeScaledCsdTransform(curW, curH, refW, refH, csdX, csdY);
            assert.equal(t.scaleX, curW / refW);
            assert.equal(t.scaleY, curH / refH);
            // Frame top-left inside scaled buffer is (-csdX, -csdY) * scale
            assert.ok(Math.abs(t.x + (-csdX) * t.scaleX) < 1e-9);
            assert.ok(Math.abs(t.y + (-csdY) * t.scaleY) < 1e-9);
            // Frame bottom-right inside scaled buffer maps to (curW, curH)
            assert.ok(Math.abs(t.x + (-csdX + refW) * t.scaleX - curW) < 1e-9);
            assert.ok(Math.abs(t.y + (-csdY + refH) * t.scaleY - curH) < 1e-9);
        }
    });

    it('returns zero offset for SSD/XWayland windows without CSD margins', () => {
        const t = computeScaledCsdTransform(900, 500, 600, 400, 0, 0);
        assert.deepEqual(t, {
            scaleX: 1.5,
            scaleY: 1.25,
            x: 0,
            y: 0,
        });
    });

    it('clamps non-positive reference dimensions safely without Infinity or NaN', () => {
        const t = computeScaledCsdTransform(300, 200, 0, -10, -20, -15);
        assert.ok(Number.isFinite(t.scaleX) && Number.isFinite(t.scaleY));
        assert.ok(Number.isFinite(t.x) && Number.isFinite(t.y));
        assert.deepEqual(t, {
            scaleX: 300,
            scaleY: 200,
            x: -6000,
            y: -3000,
        });
    });
});

describe('isResizeCommitReady', () => {
    it('accepts exact matches and commits within tolerance', () => {
        assert.equal(isResizeCommitReady(600, 500, 900, 500, 900, 500), true);
        assert.equal(isResizeCommitReady(600, 500, 896, 504, 900, 500), true);
        assert.equal(isResizeCommitReady(600, 500, 896, 504, 900, 500, 4), true);
    });

    it('accepts quantized or clamped directional progress on width-only grow/shrink', () => {
        // Terminal cell quantization on grow
        assert.equal(isResizeCommitReady(600, 500, 892, 500, 900, 500), true);
        // Partial first-stage commit on grow
        assert.equal(isResizeCommitReady(600, 500, 720, 500, 900, 500), true);
        // Clamped shrink
        assert.equal(isResizeCommitReady(900, 500, 620, 500, 600, 500), true);
    });

    it('rejects stale opposite-direction commits and unchanged damage events', () => {
        // Video/cursor damage with unchanged frame
        assert.equal(isResizeCommitReady(600, 500, 600, 500, 900, 500), false);
        // Stale opposite-direction commit (e.g. previous shrink arriving during grow)
        assert.equal(isResizeCommitReady(900, 500, 600, 500, 1200, 500), false);
        assert.equal(isResizeCommitReady(900, 500, 1100, 500, 600, 500), false);
    });

    it('requires directional progress on both axes for simultaneous 2-axis resizes', () => {
        // Only width moved so far
        assert.equal(isResizeCommitReady(600, 500, 750, 500, 900, 800), false);
        // Only height moved so far
        assert.equal(isResizeCommitReady(600, 500, 600, 650, 900, 800), false);
        // Both axes moved toward target
        assert.equal(isResizeCommitReady(600, 500, 750, 650, 900, 800), true);
        // Width grew, height shrank
        assert.equal(isResizeCommitReady(600, 800, 750, 650, 900, 500), true);
        assert.equal(isResizeCommitReady(600, 800, 750, 850, 900, 500), false);
    });

    it('returns false when neither axis changed more than 1 px and target is outside tolerance', () => {
        assert.equal(isResizeCommitReady(600, 500, 600, 500, 601, 501, 0), false);
    });
});

describe('shouldIgnoreLayoutResize', () => {
    it('ignores layout divergences within threshold (default 10 px)', () => {
        assert.equal(shouldIgnoreLayoutResize(900, 500, 900, 500), true);
        assert.equal(shouldIgnoreLayoutResize(900, 500, 901, 499), true);
        assert.equal(shouldIgnoreLayoutResize(900, 500, 910, 490), true);
    });

    it('accepts layout divergences larger than threshold on either axis', () => {
        assert.equal(shouldIgnoreLayoutResize(900, 500, 911, 500), false);
        assert.equal(shouldIgnoreLayoutResize(900, 500, 900, 489), false);
        assert.equal(shouldIgnoreLayoutResize(900, 500, 900, 520, 10), false);
    });
});

function sampleUv(offsetX, offsetY, scaleX, scaleY, geom, localX, localY) {
    const qx = (localX - geom.drawX) / geom.drawW;
    const qy = (localY - geom.drawY) / geom.drawH;
    return [offsetX + qx * scaleX, offsetY + qy * scaleY];
}

describe('computeNiriResizeGeometry', () => {
    it('aligns frame corners accurately across CSD-to-CSD grow, shrink, asymmetric, and 1:1', () => {
        const prev = { frameW: 800, frameH: 600, bufW: 852, bufH: 646, csdOffsetX: -26, csdOffsetY: -23 };
        const next = { frameW: 1200, frameH: 900, bufW: 1252, bufH: 946, csdOffsetX: -26, csdOffsetY: -23 };

        for (const [curW, curH] of [
            [800, 600],
            [1000, 750],
            [1200, 900],
            [1400, 500],
            [500, 400],
        ]) {
            const g = computeNiriResizeGeometry(curW, curH, prev, next);
            assert.equal(g.hasNext, true);
            assert.ok(g.drawX < 0 && g.drawY < 0);
            assert.ok(g.drawX + g.drawW > curW);
            assert.ok(g.drawY + g.drawH > curH);

            const [p0x, p0y] = sampleUv(g.prevUvX, g.prevUvY, g.prevUvW, g.prevUvH, g, 0, 0);
            const [p1x, p1y] = sampleUv(g.prevUvX, g.prevUvY, g.prevUvW, g.prevUvH, g, curW, curH);
            assert.ok(Math.abs(p0x - (-prev.csdOffsetX / prev.bufW)) < 1e-9);
            assert.ok(Math.abs(p0y - (-prev.csdOffsetY / prev.bufH)) < 1e-9);
            assert.ok(Math.abs(p1x - ((-prev.csdOffsetX + prev.frameW) / prev.bufW)) < 1e-9);
            assert.ok(Math.abs(p1y - ((-prev.csdOffsetY + prev.frameH) / prev.bufH)) < 1e-9);

            const [n0x, n0y] = sampleUv(g.nextUvX, g.nextUvY, g.nextUvW, g.nextUvH, g, 0, 0);
            const [n1x, n1y] = sampleUv(g.nextUvX, g.nextUvY, g.nextUvW, g.nextUvH, g, curW, curH);
            assert.ok(Math.abs(n0x - (-next.csdOffsetX / next.bufW)) < 1e-9);
            assert.ok(Math.abs(n0y - (-next.csdOffsetY / next.bufH)) < 1e-9);
            assert.ok(Math.abs(n1x - ((-next.csdOffsetX + next.frameW) / next.bufW)) < 1e-9);
            assert.ok(Math.abs(n1y - ((-next.csdOffsetY + next.frameH) / next.bufH)) < 1e-9);
        }
    });

    it('produces exact unit UVs for SSD-to-SSD windows without CSD margins', () => {
        const prev = { frameW: 600, frameH: 400, bufW: 600, bufH: 400, csdOffsetX: 0, csdOffsetY: 0 };
        const next = { frameW: 1000, frameH: 700, bufW: 1000, bufH: 700, csdOffsetX: 0, csdOffsetY: 0 };
        const g = computeNiriResizeGeometry(800, 550, prev, next);

        assert.equal(g.drawX, 0);
        assert.equal(g.drawY, 0);
        assert.equal(g.drawW, 800);
        assert.equal(g.drawH, 550);
        assert.equal(g.prevUvX, 0);
        assert.equal(g.prevUvY, 0);
        assert.equal(g.prevUvW, 1);
        assert.equal(g.prevUvH, 1);
        assert.equal(g.nextUvX, 0);
        assert.equal(g.nextUvY, 0);
        assert.equal(g.nextUvW, 1);
        assert.equal(g.nextUvH, 1);
    });

    it('handles mixed CSD-to-maximized/SSD transitions using union draw box', () => {
        const csd = { frameW: 900, frameH: 700, bufW: 952, bufH: 746, csdOffsetX: -26, csdOffsetY: -23 };
        const max = { frameW: 1880, frameH: 1000, bufW: 1880, bufH: 1000, csdOffsetX: 0, csdOffsetY: 0 };
        const g = computeNiriResizeGeometry(1200, 800, csd, max);

        assert.ok(g.drawX < 0 && g.drawY < 0);
        // Maximized texture UVs extend outside [0, 1] inside the CSD shadow margin
        assert.ok(g.nextUvX < 0 && g.nextUvY < 0);
        assert.ok(g.nextUvX + g.nextUvW > 1 && g.nextUvY + g.nextUvH > 1);
        // Yet frame corners map exactly to [0, 1]
        const [n0x, n0y] = sampleUv(g.nextUvX, g.nextUvY, g.nextUvW, g.nextUvH, g, 0, 0);
        const [n1x, n1y] = sampleUv(g.nextUvX, g.nextUvY, g.nextUvW, g.nextUvH, g, 1200, 800);
        assert.ok(Math.abs(n0x) < 1e-9 && Math.abs(n0y) < 1e-9);
        assert.ok(Math.abs(n1x - 1) < 1e-9 && Math.abs(n1y - 1) < 1e-9);
    });

    it('supports single-texture fallback when nextMetrics is null', () => {
        const prev = { frameW: 700, frameH: 500, bufW: 740, bufH: 540, csdOffsetX: -20, csdOffsetY: -20 };
        const g = computeNiriResizeGeometry(1000, 500, prev, null);

        assert.equal(g.hasNext, false);
        assert.equal(g.nextUvX, 0);
        assert.equal(g.nextUvY, 0);
        assert.equal(g.nextUvW, 1);
        assert.equal(g.nextUvH, 1);
        const [p0x, p0y] = sampleUv(g.prevUvX, g.prevUvY, g.prevUvW, g.prevUvH, g, 0, 0);
        const [p1x, p1y] = sampleUv(g.prevUvX, g.prevUvY, g.prevUvW, g.prevUvH, g, 1000, 500);
        assert.ok(Math.abs(p0x - (20 / 740)) < 1e-9);
        assert.ok(Math.abs(p0y - (20 / 540)) < 1e-9);
        assert.ok(Math.abs(p1x - (720 / 740)) < 1e-9);
        assert.ok(Math.abs(p1y - (520 / 540)) < 1e-9);
    });

    it('clamps non-positive dimensions safely without NaN or Infinity', () => {
        const bad = { frameW: 0, frameH: -5, bufW: -1, bufH: 0, csdOffsetX: -10, csdOffsetY: -10 };
        const g = computeNiriResizeGeometry(0, -20, bad, bad);
        for (const value of Object.values(g)) {
            if (typeof value === 'number')
                assert.ok(Number.isFinite(value), `expected finite number, got ${value}`);
        }
    });
});

describe('computeEffectiveCrossfadeProgress', () => {
    it('passes progress through unchanged when fadeStartProgress is 0', () => {
        assert.equal(computeEffectiveCrossfadeProgress(0, 0), 0);
        assert.equal(computeEffectiveCrossfadeProgress(0.35, 0), 0.35);
        assert.equal(computeEffectiveCrossfadeProgress(1, 0), 1);
    });

    it('remaps late-arriving commits smoothly from 0 to 1', () => {
        assert.equal(computeEffectiveCrossfadeProgress(0.2, 0.4), 0);
        assert.equal(computeEffectiveCrossfadeProgress(0.4, 0.4), 0);
        assert.ok(Math.abs(computeEffectiveCrossfadeProgress(0.7, 0.4) - 0.5) < 1e-9);
        assert.equal(computeEffectiveCrossfadeProgress(1.0, 0.4), 1);
    });

    it('handles boundary start >= 0.999 and out-of-range clamping', () => {
        assert.equal(computeEffectiveCrossfadeProgress(0.999, 0.999), 1.0);
        assert.equal(computeEffectiveCrossfadeProgress(-0.5, 0), 0);
        assert.equal(computeEffectiveCrossfadeProgress(1.5, 0.3), 1);
        assert.equal(computeEffectiveCrossfadeProgress(0.5, -1), 0.5);
        assert.equal(computeEffectiveCrossfadeProgress(0.5, 2), 1.0);
    });
});
