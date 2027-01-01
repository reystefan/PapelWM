import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    computeBufferMetrics,
    computeCombinedResizeProgress,
    computePrevSnapshotOpacity,
    computeScaledCsdTransform,
    haveNextBufferMetricsChanged,
    isAnimatedResizeDelta,
    isResizeCommitReady,
    shouldIgnoreLayoutResize,
} from '../../motion/resizeMath.js';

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

    it('rejects stale commits matching a superseded target while active target differs', () => {
        // Rapid taps: 700 -> 930 -> 1149, late commit for 930 arrives
        assert.equal(isResizeCommitReady(700, 500, 930, 500, 1149, 500, 4, 930, 500), false);
        assert.equal(isResizeCommitReady(700, 500, 928, 502, 1149, 500, 4, 930, 500), false);
        // Actual new target (exact or quantized) is accepted
        assert.equal(isResizeCommitReady(700, 500, 1149, 500, 1149, 500, 4, 930, 500), true);
        assert.equal(isResizeCommitReady(700, 500, 1140, 500, 1149, 500, 4, 930, 500), true);
        // When new target equals superseded target, exact check wins first
        assert.equal(isResizeCommitReady(700, 500, 930, 500, 930, 500, 4, 930, 500), true);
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

describe('computePrevSnapshotOpacity', () => {
    it('fades from 255 to 0 across standard progress', () => {
        assert.equal(computePrevSnapshotOpacity(0, 255), 255);
        assert.equal(computePrevSnapshotOpacity(0.25, 255), 191);
        assert.equal(computePrevSnapshotOpacity(0.5, 255), 128);
        assert.equal(computePrevSnapshotOpacity(1.0, 255), 0);
    });

    it('normalizes deferred post-commit crossfades over [fadeStartProgress, 1]', () => {
        // Commit arrived at p0 = 0.4
        assert.equal(computePrevSnapshotOpacity(0.2, 255, 255, 0.4), 255);
        assert.equal(computePrevSnapshotOpacity(0.4, 255, 255, 0.4), 255);
        assert.equal(computePrevSnapshotOpacity(0.7, 255, 255, 0.4), 128);
        assert.equal(computePrevSnapshotOpacity(1.0, 255, 128, 0.4), 0);

        // Late commit at p0 = 1.0 finishes cleanly at 0
        assert.equal(computePrevSnapshotOpacity(1.0, 255, 255, 1.0), 0);
    });

    it('preserves remaining opacity for fallback retargets without recapture', () => {
        assert.equal(computePrevSnapshotOpacity(0, 191, 191, 0.0), 191);
        assert.equal(computePrevSnapshotOpacity(0.5, 191, 191, 0.0), 96);
        assert.equal(computePrevSnapshotOpacity(1.0, 191, 96, 0.0), 0);
    });

    it('keeps already-hidden snapshots at 0 and clamps monotonically', () => {
        assert.equal(computePrevSnapshotOpacity(0, 0, 0, 0.0), 0);
        assert.equal(computePrevSnapshotOpacity(0, 0, 128, 0.0), 0);
        assert.equal(computePrevSnapshotOpacity(0.5, 255, 0, 0.4), 0);
        // Never increases above currentOpacity if progress regresses
        assert.equal(computePrevSnapshotOpacity(0.1, 255, 120, 0.0), 120);
        assert.equal(computePrevSnapshotOpacity(-0.5, 191, 191, 0.0), 191);
        assert.equal(computePrevSnapshotOpacity(1.5, 191, 191, 0.0), 0);
    });
});

describe('computeBufferMetrics & haveNextBufferMetricsChanged', () => {
    it('extracts positive frame/buffer sizes and CSD shadow offsets', () => {
        const metrics = computeBufferMetrics(
            { x: 100, y: 80, width: 800, height: 600 },
            { x: 74, y: 57, width: 852, height: 646 }
        );
        assert.deepEqual(metrics, {
            frameW: 800,
            frameH: 600,
            bufW: 852,
            bufH: 646,
            csdOffsetX: -26,
            csdOffsetY: -23,
        });
    });

    it('clamps zero or negative dimensions to 1 px safely', () => {
        const metrics = computeBufferMetrics(
            { x: 0, y: 0, width: 0, height: -5 },
            { x: 0, y: 0, width: -10, height: 0 }
        );
        assert.deepEqual(metrics, {
            frameW: 1,
            frameH: 1,
            bufW: 1,
            bufH: 1,
            csdOffsetX: 0,
            csdOffsetY: 0,
        });
    });

    it('detects changes across any frame, buffer, or CSD offset field', () => {
        const state = {
            nextFrameW: 800,
            nextFrameH: 600,
            nextBufW: 852,
            nextBufH: 646,
            nextCsdOffsetX: -26,
            nextCsdOffsetY: -23,
        };
        const same = {
            frameW: 800,
            frameH: 600,
            bufW: 852,
            bufH: 646,
            csdOffsetX: -26,
            csdOffsetY: -23,
        };
        assert.equal(haveNextBufferMetricsChanged(state, same), false);
        assert.equal(haveNextBufferMetricsChanged(state, { ...same, frameW: 900 }), true);
        assert.equal(haveNextBufferMetricsChanged(state, { ...same, frameH: 500 }), true);
        assert.equal(haveNextBufferMetricsChanged(state, { ...same, bufW: 952 }), true);
        assert.equal(haveNextBufferMetricsChanged(state, { ...same, bufH: 546 }), true);
        assert.equal(haveNextBufferMetricsChanged(state, { ...same, csdOffsetX: -20 }), true);
        assert.equal(haveNextBufferMetricsChanged(state, { ...same, csdOffsetY: -18 }), true);
    });
});

describe('computeCombinedResizeProgress', () => {
    it('returns the minimum progress while both axes are still animating', () => {
        assert.equal(computeCombinedResizeProgress(0.3, 0.7, false, false), 0.3);
        assert.equal(computeCombinedResizeProgress(0.8, 0.4, false, false), 0.4);
    });

    it('uses the single remaining active axis when the other has settled', () => {
        assert.equal(computeCombinedResizeProgress(0.65, 1.0, false, true), 0.65);
        assert.equal(computeCombinedResizeProgress(1.0, 0.25, true, false), 0.25);
    });

    it('returns 1.0 once both axes are done', () => {
        assert.equal(computeCombinedResizeProgress(0.4, 0.9, true, true), 1.0);
    });
});

describe('isAnimatedResizeDelta', () => {
    it('returns false when both axes stay within threshold (inclusive)', () => {
        assert.equal(isAnimatedResizeDelta(800, 600, 800, 600), false);
        assert.equal(isAnimatedResizeDelta(800, 600, 810, 590), false);
        assert.equal(isAnimatedResizeDelta(800, 600, 790, 610, 10), false);
    });

    it('returns true when either width or height changes strictly beyond threshold', () => {
        assert.equal(isAnimatedResizeDelta(800, 600, 811, 600), true);
        assert.equal(isAnimatedResizeDelta(800, 600, 800, 589), true);
        assert.equal(isAnimatedResizeDelta(800, 600, 900, 700, 10), true);
        assert.equal(isAnimatedResizeDelta(800, 600, 805, 600, 4), true);
    });
});
