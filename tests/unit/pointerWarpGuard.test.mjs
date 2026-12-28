import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    DEFAULT_WARP_TOLERANCE_PX,
    DEFAULT_WARP_SUPPRESS_TTL_US,
    computeMonitorWarpTarget,
    createProgrammaticWarpTracker,
} from '../../core/pointerWarpGuard.js';

describe('computeMonitorWarpTarget', () => {
    const mon0 = { x: 0, y: 0, width: 1920, height: 1080 };
    const mon1 = { x: 1920, y: 0, width: 1280, height: 720 };

    it('returns null when destination monitor is missing or empty', () => {
        assert.equal(computeMonitorWarpTarget({ toMonitor: null }), null);
        assert.equal(computeMonitorWarpTarget({ toMonitor: undefined }), null);
        assert.equal(computeMonitorWarpTarget({ toMonitor: { x: 0, y: 0, width: 0, height: 1080 } }), null);
        assert.equal(computeMonitorWarpTarget({ toMonitor: { x: 0, y: 0, width: 1920, height: 0 } }), null);
    });

    it('warps to center when requested or when source monitor is unavailable', () => {
        assert.deepEqual(
            computeMonitorWarpTarget({
                pointerX: 100,
                pointerY: 200,
                fromMonitor: mon0,
                toMonitor: mon1,
                center: true,
            }),
            { x: 2560, y: 360 }
        );
        assert.deepEqual(
            computeMonitorWarpTarget({
                pointerX: 100,
                pointerY: 200,
                fromMonitor: null,
                toMonitor: mon1,
                center: false,
            }),
            { x: 2560, y: 360 }
        );
    });

    it('maps coordinates proportionally across mixed resolutions and HiDPI scales', () => {
        assert.deepEqual(
            computeMonitorWarpTarget({
                pointerX: 960,
                pointerY: 540,
                fromMonitor: mon0,
                toMonitor: mon1,
            }),
            { x: 2560, y: 360 }
        );
        assert.deepEqual(
            computeMonitorWarpTarget({
                pointerX: 2560,
                pointerY: 180,
                fromMonitor: mon1,
                toMonitor: mon0,
            }),
            { x: 960, y: 270 }
        );
    });

    it('clamps destination coordinates strictly inside non-zero-origin monitor bounds', () => {
        const offsetMon = { x: 1280, y: 200, width: 1000, height: 600 };
        assert.deepEqual(
            computeMonitorWarpTarget({
                pointerX: 1920,
                pointerY: 1080,
                fromMonitor: mon0,
                toMonitor: offsetMon,
            }),
            { x: 2279, y: 799 }
        );
        assert.deepEqual(
            computeMonitorWarpTarget({
                pointerX: -50,
                pointerY: -10,
                fromMonitor: mon0,
                toMonitor: offsetMon,
            }),
            { x: 1280, y: 200 }
        );
    });
});

describe('createProgrammaticWarpTracker', () => {
    it('exports sensible default tolerance and TTL constants', () => {
        assert.equal(DEFAULT_WARP_TOLERANCE_PX, 2);
        assert.equal(DEFAULT_WARP_SUPPRESS_TTL_US, 250_000);
    });

    it('suppresses synchronous signals emitted while a warp is in flight', () => {
        const tracker = createProgrammaticWarpTracker();
        tracker.beginWarp(2560, 360, 1_000_000);
        assert.equal(tracker.consumeIfProgrammatic(2560, 360, 1_000_010), true);
        // Second synchronous update during the same warp is still suppressed.
        assert.equal(tracker.consumeIfProgrammatic(2561, 359, 1_000_020), true);
        tracker.endWarp();
        // Matching pending entry was already consumed.
        assert.equal(tracker.consumeIfProgrammatic(2560, 360, 1_000_030), false);
    });

    it('suppresses a single matching async update within tolerance and TTL', () => {
        const tracker = createProgrammaticWarpTracker({ tolerancePx: 2, ttlUs: 250_000 });
        tracker.beginWarp(2560, 360, 1_000_000);
        tracker.endWarp();

        assert.equal(tracker.consumeIfProgrammatic(2562, 358, 1_100_000), true);
        // Consumed once: subsequent updates pass through.
        assert.equal(tracker.consumeIfProgrammatic(2560, 360, 1_110_000), false);
    });

    it('lets real user movement pass through and clears pending warp', () => {
        const tracker = createProgrammaticWarpTracker();
        tracker.beginWarp(2560, 360, 1_000_000);
        tracker.endWarp();

        assert.equal(tracker.consumeIfProgrammatic(500, 400, 1_050_000), false);
        assert.equal(tracker.consumeIfProgrammatic(2560, 360, 1_060_000), false);
    });

    it('expires pending warps on TTL overrun or backwards clock jump', () => {
        const tracker = createProgrammaticWarpTracker({ ttlUs: 100_000 });
        tracker.beginWarp(100, 200, 1_000_000);
        tracker.endWarp();
        assert.equal(tracker.consumeIfProgrammatic(100, 200, 1_100_001), false);

        tracker.beginWarp(100, 200, 2_000_000);
        tracker.endWarp();
        assert.equal(tracker.consumeIfProgrammatic(100, 200, 1_999_999), false);
    });

    it('reports pending warp containment per monitor rect and supports reset()', () => {
        const tracker = createProgrammaticWarpTracker({ ttlUs: 250_000 });
        const mon0 = { x: 0, y: 0, width: 1920, height: 1080 };
        const mon1 = { x: 1920, y: 0, width: 1280, height: 720 };

        tracker.beginWarp(2560, 360, 1_000_000);
        tracker.endWarp();

        assert.equal(tracker.isPendingWarpInRect(mon1, 1_050_000), true);
        assert.equal(tracker.isPendingWarpInRect(mon0, 1_050_000), false);
        assert.equal(tracker.isPendingWarpInRect(mon1, 1_300_000), false);
        assert.equal(tracker.isPendingWarpInRect(mon1, 1_060_000), false);

        tracker.beginWarp(2560, 360, 2_000_000);
        tracker.reset();
        assert.equal(tracker.isPendingWarpInRect(mon1, 2_010_000), false);
        assert.equal(tracker.consumeIfProgrammatic(2560, 360, 2_010_000), false);
    });
});
