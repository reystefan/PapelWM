import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    computeScaledCsdTransform,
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
