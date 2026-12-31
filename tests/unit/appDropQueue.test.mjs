import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    DEFAULT_APP_DROP_TTL_US,
    MAX_PENDING_APP_DROPS,
    canHandleOverviewAppDrop,
    shouldConsumePendingAppDrop,
    createAppDropQueue,
} from '../../overview/dnd/appDropQueue.js';

describe('createAppDropQueue', () => {
    it('consumes entries FIFO per appId across interleaved apps and duplicate drops', () => {
        const queue = createAppDropQueue();
        const space0 = { id: 's0' };
        const space1 = { id: 's1' };
        const winA = { id: 'winA' };
        const winB = { id: 'winB' };

        queue.enqueue({
            appId: 'app.a',
            targetSpace: space0,
            dropTarget: { kind: 'column', col: 0, row: 0, beforeWindow: winA, anchorWindow: null },
            nowUs: 1_000,
        });
        queue.enqueue({
            appId: 'app.b',
            targetSpace: space1,
            dropTarget: { kind: 'stack', col: 1, row: 1, beforeWindow: null, anchorWindow: winB },
            nowUs: 2_000,
        });
        queue.enqueue({
            appId: 'app.a',
            targetSpace: space1,
            dropTarget: { kind: 'column', col: 2, row: 0, beforeWindow: null, anchorWindow: null },
            nowUs: 3_000,
        });

        assert.equal(queue.size(), 3);

        const firstA = queue.consumeForApp({ appId: 'app.a', nowUs: 4_000 });
        assert.equal(firstA.targetSpace, space0);
        assert.deepEqual(firstA.dropTarget, {
            kind: 'column',
            col: 0,
            row: 0,
            beforeWindow: winA,
            anchorWindow: null,
        });

        const firstB = queue.consumeForApp({ appId: 'app.b', nowUs: 4_500 });
        assert.equal(firstB.targetSpace, space1);
        assert.deepEqual(firstB.dropTarget, {
            kind: 'stack',
            col: 1,
            row: 1,
            beforeWindow: null,
            anchorWindow: winB,
        });

        const secondA = queue.consumeForApp({ appId: 'app.a', nowUs: 5_000 });
        assert.equal(secondA.targetSpace, space1);
        assert.equal(secondA.dropTarget.col, 2);
        assert.equal(queue.size(), 0);
        assert.equal(queue.consumeForApp({ appId: 'app.a', nowUs: 5_500 }), null);
    });

    it('stores a shallow copy of dropTarget without leaking later mutations', () => {
        const queue = createAppDropQueue();
        const target = {
            kind: 'stack',
            col: 0,
            row: 1,
            beforeWindow: null,
            anchorWindow: { id: 'anchor' },
            indicatorRect: { x: 10, y: 20, width: 300, height: 14 },
        };

        queue.enqueue({
            appId: 'app.copy',
            targetSpace: { id: 's0' },
            dropTarget: target,
            nowUs: 100,
        });

        target.kind = 'column';
        target.col = 9;
        target.row = 9;
        target.anchorWindow = null;

        const consumed = queue.consumeForApp({ appId: 'app.copy', nowUs: 200 });
        assert.equal(consumed.dropTarget.kind, 'stack');
        assert.equal(consumed.dropTarget.col, 0);
        assert.equal(consumed.dropTarget.row, 1);
        assert.deepEqual(consumed.dropTarget.anchorWindow, { id: 'anchor' });
        assert.equal('indicatorRect' in consumed.dropTarget, false);
    });

    it('expires entries strictly past ttlUs and keeps entries at the exact boundary', () => {
        const queue = createAppDropQueue({ ttlUs: 1_000 });
        queue.enqueue({
            appId: 'app.old',
            targetSpace: { id: 's0' },
            dropTarget: { kind: 'column', col: 0 },
            nowUs: 10_000,
        });
        queue.enqueue({
            appId: 'app.edge',
            targetSpace: { id: 's1' },
            dropTarget: { kind: 'column', col: 1 },
            nowUs: 10_500,
        });

        assert.equal(queue.pruneExpired(11_000), 0);
        assert.equal(queue.size(), 2);

        const expiredOld = queue.consumeForApp({ appId: 'app.old', nowUs: 11_001 });
        assert.equal(expiredOld, null);
        assert.equal(queue.size(), 1);

        const validEdge = queue.consumeForApp({ appId: 'app.edge', nowUs: 11_500 });
        assert.ok(validEdge);
        assert.equal(validEdge.dropTarget.col, 1);
        assert.equal(DEFAULT_APP_DROP_TTL_US, 15_000_000);
    });

    it('enforces maxEntries FIFO eviction and supports removeEntry and clear', () => {
        assert.equal(MAX_PENDING_APP_DROPS, 16);
        const queue = createAppDropQueue({ maxEntries: 3 });

        const e0 = queue.enqueue({
            appId: 'app.x',
            targetSpace: { id: 's0' },
            dropTarget: { kind: 'column', col: 0 },
            nowUs: 1,
        });
        const e1 = queue.enqueue({
            appId: 'app.x',
            targetSpace: { id: 's1' },
            dropTarget: { kind: 'column', col: 1 },
            nowUs: 2,
        });
        const e2 = queue.enqueue({
            appId: 'app.x',
            targetSpace: { id: 's2' },
            dropTarget: { kind: 'column', col: 2 },
            nowUs: 3,
        });
        const e3 = queue.enqueue({
            appId: 'app.x',
            targetSpace: { id: 's3' },
            dropTarget: { kind: 'column', col: 3 },
            nowUs: 4,
        });

        assert.equal(queue.size(), 3);
        assert.equal(queue.removeEntry(e0), false);
        assert.equal(queue.removeEntry(e2), true);
        assert.equal(queue.size(), 2);

        assert.equal(queue.consumeForApp({ appId: 'app.x', nowUs: 5 }).targetSpace.id, e1.targetSpace.id);
        assert.equal(queue.consumeForApp({ appId: 'app.x', nowUs: 5 }).targetSpace.id, e3.targetSpace.id);

        queue.enqueue({
            appId: 'app.y',
            targetSpace: { id: 'sy' },
            dropTarget: { kind: 'column', col: 0 },
            nowUs: 6,
        });
        assert.equal(queue.size(), 1);
        queue.clear();
        assert.equal(queue.size(), 0);
    });

    it('discards invalid entries without discarding subsequent valid entries for the same app', () => {
        const queue = createAppDropQueue();
        const deadSpace = { id: 'dead', alive: false };
        const liveSpace = { id: 'live', alive: true };

        queue.enqueue({
            appId: 'app.dup',
            targetSpace: deadSpace,
            dropTarget: { kind: 'column', col: 0 },
            nowUs: 100,
        });
        queue.enqueue({
            appId: 'app.dup',
            targetSpace: liveSpace,
            dropTarget: { kind: 'stack', col: 1, row: 0 },
            nowUs: 200,
        });

        const result = queue.consumeForApp({
            appId: 'app.dup',
            nowUs: 300,
            isEntryValid: entry => entry.targetSpace.alive,
        });

        assert.ok(result);
        assert.equal(result.targetSpace, liveSpace);
        assert.equal(result.dropTarget.kind, 'stack');
        assert.equal(queue.size(), 0);
    });

    it('peeks the latest live entry for a targetSpace without consuming and returns cloned targets', () => {
        const queue = createAppDropQueue({ ttlUs: 1_000 });
        const space0 = { id: 's0' };
        const space1 = { id: 's1' };

        queue.enqueue({
            appId: 'app.a',
            targetSpace: space0,
            dropTarget: { kind: 'column', col: 0 },
            nowUs: 1_000,
        });
        queue.enqueue({
            appId: 'app.b',
            targetSpace: space1,
            dropTarget: { kind: 'column', col: 1 },
            nowUs: 1_200,
        });
        queue.enqueue({
            appId: 'app.c',
            targetSpace: space0,
            dropTarget: { kind: 'stack', col: 2, row: 1 },
            nowUs: 1_500,
        });

        const latest0 = queue.peekLatestForSpace(space0, 1_600);
        assert.equal(latest0.appId, 'app.c');
        assert.deepEqual(latest0.dropTarget, {
            kind: 'stack',
            col: 2,
            row: 1,
            beforeWindow: null,
            anchorWindow: null,
        });
        assert.equal(queue.size(), 3);

        // Mutating the returned target must not mutate the queued entry
        latest0.dropTarget.col = 99;
        assert.equal(queue.peekLatestForSpace(space0, 1_600).dropTarget.col, 2);

        // Consuming app.c falls back to the earlier live drop on space0
        assert.ok(queue.consumeForApp({ appId: 'app.c', nowUs: 1_700 }));
        assert.equal(queue.peekLatestForSpace(space0, 1_700).appId, 'app.a');

        // After app.a expires, space0 returns null while space1 remains live
        assert.equal(queue.peekLatestForSpace(space0, 2_001), null);
        assert.equal(queue.peekLatestForSpace(space1, 2_001).appId, 'app.b');
        assert.equal(queue.peekLatestForSpace(null, 2_001), null);
    });

    it('computes exact next expiration delay in milliseconds past strict TTL', () => {
        const queue = createAppDropQueue({ ttlUs: 10_000 });
        assert.equal(queue.getNextExpirationDelayMs(5_000), null);

        queue.enqueue({
            appId: 'app.first',
            targetSpace: { id: 's0' },
            dropTarget: { kind: 'column', col: 0 },
            nowUs: 1_000, // expires strictly past 11_000
        });
        queue.enqueue({
            appId: 'app.second',
            targetSpace: { id: 's1' },
            dropTarget: { kind: 'column', col: 1 },
            nowUs: 4_000, // expires strictly past 14_000
        });

        const delayMs = queue.getNextExpirationDelayMs(5_000);
        // Remaining = 11_000 - 5_000 + 1 = 6_001 us -> 7 ms
        assert.equal(delayMs, 7);
        // Waking up at 5_000 + delayMs * 1000 must strictly expire the earliest entry
        assert.equal(queue.pruneExpired(5_000 + delayMs * 1000), 1);
        assert.equal(queue.size(), 1);

        // Next expiration now tracks app.second
        const nextDelayMs = queue.getNextExpirationDelayMs(12_000);
        assert.equal(nextDelayMs, 3);
        assert.equal(queue.pruneExpired(12_000 + nextDelayMs * 1000), 1);
        assert.equal(queue.size(), 0);
        assert.equal(queue.getNextExpirationDelayMs(15_000), null);
    });
});

describe('canHandleOverviewAppDrop', () => {
    it('allows only enabled paper-strip cards whose Space matches card monitor', () => {
        const base = {
            enabled: true,
            hasTargetSpace: true,
            targetSpaceMonitorIndex: 0,
            cardMonitorIndex: 0,
            isPaperStripCard: true,
            onlyScratchInOverview: false,
        };

        assert.equal(canHandleOverviewAppDrop(base), true);
        assert.equal(canHandleOverviewAppDrop({ ...base, enabled: false }), false);
        assert.equal(canHandleOverviewAppDrop({ ...base, hasTargetSpace: false }), false);
        assert.equal(canHandleOverviewAppDrop({ ...base, isPaperStripCard: false }), false);
        assert.equal(canHandleOverviewAppDrop({ ...base, onlyScratchInOverview: true }), false);
        assert.equal(canHandleOverviewAppDrop({
            ...base,
            targetSpaceMonitorIndex: 1,
            cardMonitorIndex: 0,
        }), false);
        assert.equal(canHandleOverviewAppDrop({
            ...base,
            targetSpaceMonitorIndex: 1,
            cardMonitorIndex: 1,
        }), true);
    });
});

describe('shouldConsumePendingAppDrop', () => {
    it('rejects existing, pre-targeted, filtered, skip-taskbar, and scratch windows', () => {
        const base = {
            existing: false,
            hasOverviewDropTarget: false,
            passesAddFilter: true,
            isSkipTaskbar: false,
            isScratchWinprop: false,
        };

        assert.equal(shouldConsumePendingAppDrop(base), true);
        assert.equal(shouldConsumePendingAppDrop({ ...base, existing: true }), false);
        assert.equal(shouldConsumePendingAppDrop({ ...base, hasOverviewDropTarget: true }), false);
        assert.equal(shouldConsumePendingAppDrop({ ...base, passesAddFilter: false }), false);
        assert.equal(shouldConsumePendingAppDrop({ ...base, isSkipTaskbar: true }), false);
        assert.equal(shouldConsumePendingAppDrop({ ...base, isScratchWinprop: true }), false);
    });
});
