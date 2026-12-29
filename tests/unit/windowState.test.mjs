import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import * as WindowState from '../../core/windowState.js';

function makeWindow(id) {
    return { get_id: () => id };
}

describe('core/windowState', () => {
    beforeEach(() => {
        WindowState.disable();
    });

    it('sets, gets, clears, and prunes all 6 window state properties', () => {
        const win = makeWindow(101);
        assert.equal(WindowState.isStabilizing(win), false);
        assert.equal(WindowState.isResizing(win), false);
        assert.equal(WindowState.isUnmanaging(win), false);
        assert.equal(WindowState.isEndingGrab(win), false);
        assert.equal(WindowState.isOverviewPending(win), false);
        assert.equal(WindowState.getOnStabilized(win), null);
        assert.equal(WindowState.isTransitioning(win), false);
        assert.equal(WindowState.isBusy(win), false);
        assert.equal(WindowState.getTrackedWindowCount(), 0);

        WindowState.setStabilizing(win, true);
        WindowState.setResizing(win, true);
        WindowState.setEndingGrab(win, true);
        WindowState.setOverviewPending(win, true);
        const cb = () => 'stabilized';
        WindowState.setOnStabilized(win, cb);

        assert.equal(WindowState.isStabilizing(win), true);
        assert.equal(WindowState.isResizing(win), true);
        assert.equal(WindowState.isEndingGrab(win), true);
        assert.equal(WindowState.isOverviewPending(win), true);
        assert.equal(WindowState.getOnStabilized(win), cb);
        assert.equal(WindowState.isTransitioning(win), true);
        assert.equal(WindowState.isBusy(win), true);
        assert.equal(WindowState.getTrackedWindowCount(), 1);

        assert.equal(WindowState.consumeOnStabilized(win), cb);
        assert.equal(WindowState.getOnStabilized(win), null);
        assert.equal(WindowState.consumeOnStabilized(win), null);

        WindowState.setStabilizing(win, false);
        WindowState.setResizing(win, false);
        assert.equal(WindowState.isTransitioning(win), true);

        WindowState.setEndingGrab(win, false);
        assert.equal(WindowState.isTransitioning(win), false);
        assert.equal(WindowState.isBusy(win), false);
        assert.equal(WindowState.getTrackedWindowCount(), 1);

        WindowState.setOverviewPending(win, false);
        assert.equal(WindowState.getTrackedWindowCount(), 0);
    });

    it('shares state across distinct GJS wrapper instances with the same get_id()', () => {
        const wrapperA = makeWindow(42);
        const wrapperB = makeWindow(42);
        assert.notEqual(wrapperA, wrapperB);

        const cb = () => 123;
        WindowState.setStabilizing(wrapperA, true);
        WindowState.setResizing(wrapperA, true);
        WindowState.setEndingGrab(wrapperA, true);
        WindowState.setOverviewPending(wrapperA, true);
        WindowState.setOnStabilized(wrapperA, cb);

        assert.equal(WindowState.isStabilizing(wrapperB), true);
        assert.equal(WindowState.isResizing(wrapperB), true);
        assert.equal(WindowState.isEndingGrab(wrapperB), true);
        assert.equal(WindowState.isOverviewPending(wrapperB), true);
        assert.equal(WindowState.getOnStabilized(wrapperB), cb);
        assert.equal(WindowState.isTransitioning(wrapperB), true);
        assert.equal(WindowState.isBusy(wrapperB), true);

        assert.equal(WindowState.consumeOnStabilized(wrapperB), cb);
        assert.equal(WindowState.getOnStabilized(wrapperA), null);

        WindowState.markUnmanaging(wrapperB);
        assert.equal(WindowState.isUnmanaging(wrapperA), true);
        assert.equal(WindowState.isStabilizing(wrapperA), false);

        WindowState.forgetWindow(wrapperA);
        assert.equal(WindowState.isUnmanaging(wrapperB), false);
        assert.equal(WindowState.getTrackedWindowCount(), 0);
    });

    it('handles null, undefined, and invalid window objects safely', () => {
        for (const bad of [null, undefined, {}, { get_id: () => null }, { get_id: () => NaN }, { get_id: 'nope' }]) {
            assert.equal(WindowState.isStabilizing(bad), false);
            assert.equal(WindowState.isResizing(bad), false);
            assert.equal(WindowState.isUnmanaging(bad), false);
            assert.equal(WindowState.isEndingGrab(bad), false);
            assert.equal(WindowState.isOverviewPending(bad), false);
            assert.equal(WindowState.getOnStabilized(bad), null);
            assert.equal(WindowState.consumeOnStabilized(bad), null);
            assert.equal(WindowState.isTransitioning(bad), false);
            assert.equal(WindowState.isBusy(bad), false);

            WindowState.setStabilizing(bad, true);
            WindowState.setResizing(bad, true);
            WindowState.markUnmanaging(bad);
            WindowState.setEndingGrab(bad, true);
            WindowState.setOverviewPending(bad, true);
            WindowState.setOnStabilized(bad, () => {});
            WindowState.clearTransientFlags(bad);
            WindowState.forgetWindow(bad);
        }
        assert.equal(WindowState.getTrackedWindowCount(), 0);

        const win = makeWindow(5);
        WindowState.setOnStabilized(win, 'not-a-function');
        assert.equal(WindowState.getOnStabilized(win), null);
        assert.equal(WindowState.getTrackedWindowCount(), 0);
    });

    it('handles markUnmanaging, clearTransientFlags, deferred purge, and forgetWindow', () => {
        const scheduled = [];
        let cancelledCount = 0;
        WindowState.setPurgeScheduler(cb => {
            const entry = { cb, cancelled: false };
            scheduled.push(entry);
            return () => {
                entry.cancelled = true;
                cancelledCount++;
            };
        });

        const win = makeWindow(77);
        WindowState.setStabilizing(win, true);
        WindowState.setResizing(win, true);
        WindowState.setEndingGrab(win, true);
        WindowState.setOverviewPending(win, true);
        WindowState.setOnStabilized(win, () => {});

        WindowState.markUnmanaging(win);
        assert.equal(WindowState.isUnmanaging(win), true);
        assert.equal(WindowState.hasUnmanagingWindows(), true);
        assert.equal(WindowState.isStabilizing(win), false);
        assert.equal(WindowState.isResizing(win), false);
        assert.equal(WindowState.isEndingGrab(win), false);
        assert.equal(WindowState.isOverviewPending(win), false);
        assert.equal(WindowState.getOnStabilized(win), null);
        assert.equal(WindowState.isTransitioning(win), false);
        assert.equal(WindowState.isBusy(win), true);
        assert.equal(scheduled.length, 1);
        assert.equal(WindowState.getPendingPurgeCount(), 1);

        // clearTransientFlags must preserve unmanaging
        WindowState.setResizing(win, true);
        WindowState.clearTransientFlags(win);
        assert.equal(WindowState.isResizing(win), false);
        assert.equal(WindowState.isUnmanaging(win), true);
        assert.equal(WindowState.hasUnmanagingWindows(), true);
        assert.equal(WindowState.getTrackedWindowCount(), 1);

        // Duplicate markUnmanaging does not stack duplicate purges
        WindowState.markUnmanaging(win);
        assert.equal(scheduled.length, 1);

        // Running the deferred purge removes the entry
        scheduled[0].cb();
        assert.equal(WindowState.isUnmanaging(win), false);
        assert.equal(WindowState.hasUnmanagingWindows(), false);
        assert.equal(WindowState.getTrackedWindowCount(), 0);
        assert.equal(WindowState.getPendingPurgeCount(), 0);

        // forgetWindow/clearWindow cancels any pending purge immediately
        const win2 = makeWindow(78);
        WindowState.setResizing(makeWindow(79), true);
        assert.equal(WindowState.hasUnmanagingWindows(), false);
        WindowState.markUnmanaging(win2);
        assert.equal(WindowState.hasUnmanagingWindows(), true);
        assert.equal(WindowState.getPendingPurgeCount(), 1);
        WindowState.clearWindow(win2);
        assert.equal(cancelledCount, 1);
        assert.equal(WindowState.getPendingPurgeCount(), 0);
        assert.equal(WindowState.isUnmanaging(win2), false);
        assert.equal(WindowState.hasUnmanagingWindows(), false);
    });

    it('enforces MAX_WINDOW_RECORDS cap without unbounded growth', () => {
        for (let i = 1; i <= WindowState.MAX_WINDOW_RECORDS + 20; i++) {
            const win = makeWindow(i);
            WindowState.markUnmanaging(win);
        }
        assert.equal(WindowState.getTrackedWindowCount(), WindowState.MAX_WINDOW_RECORDS);
        assert.equal(WindowState.isUnmanaging(makeWindow(1)), false);
        assert.equal(WindowState.isUnmanaging(makeWindow(WindowState.MAX_WINDOW_RECORDS + 20)), true);
    });

    it('manages Space overviewFocusOverride safely', () => {
        const spaceA = { name: 'A' };
        const spaceB = { name: 'B' };
        const win1 = makeWindow(1);
        const win2 = makeWindow(2);

        assert.equal(WindowState.getOverviewFocusOverride(null), null);
        assert.equal(WindowState.consumeOverviewFocusOverride(null), null);
        WindowState.setOverviewFocusOverride(null, win1);
        WindowState.clearOverviewFocusOverride(null);
        assert.equal(WindowState.getOverviewFocusOverrideCount(), 0);

        WindowState.setOverviewFocusOverride(spaceA, win1);
        WindowState.setOverviewFocusOverride(spaceB, win2);
        assert.equal(WindowState.getOverviewFocusOverride(spaceA), win1);
        assert.equal(WindowState.getOverviewFocusOverride(spaceB), win2);
        assert.equal(WindowState.getOverviewFocusOverrideCount(), 2);

        assert.equal(WindowState.consumeOverviewFocusOverride(spaceA), win1);
        assert.equal(WindowState.getOverviewFocusOverride(spaceA), null);
        assert.equal(WindowState.getOverviewFocusOverrideCount(), 1);

        WindowState.setOverviewFocusOverride(spaceB, null);
        assert.equal(WindowState.getOverviewFocusOverride(spaceB), null);
        assert.equal(WindowState.getOverviewFocusOverrideCount(), 0);

        WindowState.setOverviewFocusOverride(spaceA, win1);
        WindowState.clearOverviewFocusOverride(spaceA);
        assert.equal(WindowState.getOverviewFocusOverrideCount(), 0);
    });

    it('clearAll() and disable() reset all window states, space overrides, and pending purges', () => {
        let cancelled = 0;
        WindowState.setPurgeScheduler(() => () => {
            cancelled++;
        });

        const win = makeWindow(90);
        const space = { name: 'S' };
        WindowState.setStabilizing(win, true);
        WindowState.markUnmanaging(makeWindow(91));
        WindowState.setOverviewFocusOverride(space, win);

        assert.equal(WindowState.getTrackedWindowCount(), 2);
        assert.equal(WindowState.getPendingPurgeCount(), 1);
        assert.equal(WindowState.getOverviewFocusOverrideCount(), 1);

        WindowState.clearAll();
        assert.equal(cancelled, 1);
        assert.equal(WindowState.getTrackedWindowCount(), 0);
        assert.equal(WindowState.getPendingPurgeCount(), 0);
        assert.equal(WindowState.getOverviewFocusOverrideCount(), 0);

        // disable() also detaches purgeScheduler
        WindowState.markUnmanaging(makeWindow(92));
        assert.equal(WindowState.getPendingPurgeCount(), 1);
        WindowState.disable();
        assert.equal(cancelled, 2);
        assert.equal(WindowState.getTrackedWindowCount(), 0);
        assert.equal(WindowState.getPendingPurgeCount(), 0);

        WindowState.markUnmanaging(makeWindow(93));
        assert.equal(WindowState.getPendingPurgeCount(), 0);
    });
});
