import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    DEFAULT_SIDEBAR_CLOSE_DELAY_MS,
    DEFAULT_SIDEBAR_OPEN_DELAY_MS,
    createSidebarHoverController,
} from '../../prefs/sidebarHoverController.js';

function createFakeClock() {
    let now = 0;
    let nextId = 1;
    const timers = new Map();
    const cleared = [];

    return {
        timers,
        cleared,
        scheduleTimer(delayMs, callback) {
            const id = nextId++;
            timers.set(id, { id, fireAt: now + delayMs, delayMs, callback });
            return id;
        },
        clearTimer(id) {
            cleared.push(id);
            timers.delete(id);
        },
        advanceBy(ms) {
            const target = now + ms;
            while (true) {
                let earliest = null;
                for (const entry of timers.values()) {
                    if (entry.fireAt <= target && (!earliest || entry.fireAt < earliest.fireAt))
                        earliest = entry;
                }
                if (!earliest)
                    break;
                now = earliest.fireAt;
                timers.delete(earliest.id);
                earliest.callback();
            }
            now = target;
        },
    };
}

describe('prefs/sidebarHoverController', () => {
    it('exports expected default hover delays', () => {
        assert.equal(DEFAULT_SIDEBAR_OPEN_DELAY_MS, 60);
        assert.equal(DEFAULT_SIDEBAR_CLOSE_DELAY_MS, 180);
    });

    it('ignores hover triggers while expanded and keeps edge trigger hidden', () => {
        const clock = createFakeClock();
        const showCalls = [];

        const controller = createSidebarHoverController({
            scheduleTimer: clock.scheduleTimer,
            clearTimer: clock.clearTimer,
            setShowSidebar: v => showCalls.push(v),
            initialCollapsed: false,
        });

        assert.equal(controller.getState().collapsed, false);
        assert.equal(controller.getState().showSidebar, true);
        assert.equal(controller.getState().edgeTriggerVisible, false);

        controller.onTriggerEnter('edge');
        clock.advanceBy(500);
        controller.onTriggerLeave('edge');
        controller.onSidebarEnter();
        controller.onSidebarLeave();
        clock.advanceBy(500);

        assert.deepEqual(showCalls, []);
        assert.equal(controller.getState().showSidebar, true);
    });

    it('opens after openDelayMs on trigger enter and closes after closeDelayMs on sidebar leave', () => {
        const clock = createFakeClock();
        const showCalls = [];

        const controller = createSidebarHoverController({
            scheduleTimer: clock.scheduleTimer,
            clearTimer: clock.clearTimer,
            setShowSidebar: v => showCalls.push(v),
            initialCollapsed: true,
        });

        assert.equal(controller.getState().edgeTriggerVisible, true);

        controller.onTriggerEnter('edge');
        assert.equal(controller.getState().hasPendingOpen, true);

        clock.advanceBy(59);
        assert.deepEqual(showCalls, []);

        clock.advanceBy(1);
        assert.deepEqual(showCalls, [true]);
        assert.equal(controller.getState().showSidebar, true);
        assert.equal(controller.getState().edgeTriggerVisible, false);

        // Edge trigger hides when sidebar opens, causing leave on trigger; moving into sidebar cancels close.
        controller.onTriggerLeave('edge');
        assert.equal(controller.getState().hasPendingClose, true);
        clock.advanceBy(50);
        controller.onSidebarEnter();
        assert.equal(controller.getState().hasPendingClose, false);

        clock.advanceBy(500);
        assert.equal(controller.getState().showSidebar, true);

        // Leaving sidebar schedules close after 180 ms.
        controller.onSidebarLeave();
        assert.equal(controller.getState().hasPendingClose, true);
        clock.advanceBy(179);
        assert.equal(controller.getState().showSidebar, true);

        clock.advanceBy(1);
        assert.deepEqual(showCalls, [true, false]);
        assert.equal(controller.getState().showSidebar, false);
        assert.equal(controller.getState().edgeTriggerVisible, true);
    });

    it('cancels pending open when pointer leaves trigger before openDelayMs', () => {
        const clock = createFakeClock();
        const showCalls = [];

        const controller = createSidebarHoverController({
            scheduleTimer: clock.scheduleTimer,
            clearTimer: clock.clearTimer,
            setShowSidebar: v => showCalls.push(v),
            initialCollapsed: true,
        });

        controller.onTriggerEnter('edge');
        clock.advanceBy(30);
        controller.onTriggerLeave('edge');
        assert.equal(controller.getState().hasPendingOpen, false);
        assert.equal(clock.cleared.length, 1);

        clock.advanceBy(200);
        assert.deepEqual(showCalls, []);
        assert.equal(controller.getState().showSidebar, false);
    });

    it('keeps sidebar open when moving between multiple triggers or re-entering sidebar during close grace period', () => {
        const clock = createFakeClock();
        const showCalls = [];

        const controller = createSidebarHoverController({
            scheduleTimer: clock.scheduleTimer,
            clearTimer: clock.clearTimer,
            setShowSidebar: v => showCalls.push(v),
            initialCollapsed: true,
        });

        controller.onTriggerEnter('button');
        controller.onTriggerEnter('edge');
        clock.advanceBy(DEFAULT_SIDEBAR_OPEN_DELAY_MS);
        assert.deepEqual(showCalls, [true]);

        // Leaving only one trigger while the other is still hovered must not schedule close.
        controller.onTriggerLeave('edge');
        assert.equal(controller.getState().hasPendingClose, false);
        clock.advanceBy(300);
        assert.equal(controller.getState().showSidebar, true);

        // Leaving last trigger schedules close, re-entering trigger cancels it.
        controller.onTriggerLeave('button');
        assert.equal(controller.getState().hasPendingClose, true);
        clock.advanceBy(100);
        controller.onTriggerEnter('button');
        assert.equal(controller.getState().hasPendingClose, false);
        clock.advanceBy(300);
        assert.equal(controller.getState().showSidebar, true);
    });

    it('blocks hover-out close while focusLocked is true and schedules close upon release', () => {
        const clock = createFakeClock();
        const showCalls = [];

        const controller = createSidebarHoverController({
            scheduleTimer: clock.scheduleTimer,
            clearTimer: clock.clearTimer,
            setShowSidebar: v => showCalls.push(v),
            initialCollapsed: true,
        });

        controller.onTriggerEnter('edge');
        clock.advanceBy(DEFAULT_SIDEBAR_OPEN_DELAY_MS);
        controller.onTriggerLeave('edge');
        controller.onSidebarEnter();
        controller.setFocusLocked(true);

        controller.onSidebarLeave();
        assert.equal(controller.getState().hasPendingClose, false);
        clock.advanceBy(500);
        assert.equal(controller.getState().showSidebar, true);

        // Releasing focus lock with pointer outside schedules close.
        controller.setFocusLocked(false);
        assert.equal(controller.getState().hasPendingClose, true);
        clock.advanceBy(DEFAULT_SIDEBAR_CLOSE_DELAY_MS);
        assert.deepEqual(showCalls, [true, false]);
    });

    it('cancels pending close when focus becomes locked mid-delay', () => {
        const clock = createFakeClock();
        const showCalls = [];

        const controller = createSidebarHoverController({
            scheduleTimer: clock.scheduleTimer,
            clearTimer: clock.clearTimer,
            setShowSidebar: v => showCalls.push(v),
            initialCollapsed: true,
            initialShowSidebar: true,
        });

        controller.onSidebarEnter();
        controller.onSidebarLeave();
        assert.equal(controller.getState().hasPendingClose, true);

        clock.advanceBy(90);
        controller.setFocusLocked(true);
        assert.equal(controller.getState().hasPendingClose, false);

        clock.advanceBy(300);
        assert.deepEqual(showCalls, []);
        assert.equal(controller.getState().showSidebar, true);
    });

    it('respects manual toggle and external show-sidebar sync without fighting user clicks', () => {
        const clock = createFakeClock();
        const showCalls = [];

        const controller = createSidebarHoverController({
            scheduleTimer: clock.scheduleTimer,
            clearTimer: clock.clearTimer,
            setShowSidebar: v => showCalls.push(v),
            initialCollapsed: true,
        });

        controller.onTriggerEnter('button');
        controller.onManualToggle(true);
        assert.equal(controller.getState().hasPendingOpen, false);
        assert.deepEqual(showCalls, [true]);

        // External backdrop click closes sidebar without echoing setShowSidebar back.
        controller.syncShowSidebar(false);
        assert.deepEqual(showCalls, [true]);
        assert.equal(controller.getState().showSidebar, false);
        assert.equal(controller.getState().edgeTriggerVisible, true);
    });

    it('closes collapsed sidebar on item activation and keeps expanded sidebar open', () => {
        const clock = createFakeClock();
        const showCalls = [];

        const controller = createSidebarHoverController({
            scheduleTimer: clock.scheduleTimer,
            clearTimer: clock.clearTimer,
            setShowSidebar: v => showCalls.push(v),
            initialCollapsed: true,
            initialShowSidebar: true,
        });

        controller.onItemActivated();
        assert.deepEqual(showCalls, [false]);
        assert.equal(controller.getState().showSidebar, false);

        controller.setCollapsed(false);
        assert.deepEqual(showCalls, [false, true]);
        controller.onItemActivated();
        assert.deepEqual(showCalls, [false, true]);
        assert.equal(controller.getState().showSidebar, true);
    });

    it('clears timers and resets sidebar visibility on setCollapsed transitions', () => {
        const clock = createFakeClock();
        const showCalls = [];
        const states = [];

        const controller = createSidebarHoverController({
            scheduleTimer: clock.scheduleTimer,
            clearTimer: clock.clearTimer,
            setShowSidebar: v => showCalls.push(v),
            onStateChange: s => states.push(s),
            initialCollapsed: false,
        });

        controller.setCollapsed(true);
        assert.deepEqual(showCalls, [false]);
        assert.equal(controller.getState().edgeTriggerVisible, true);

        controller.onTriggerEnter('edge');
        assert.equal(controller.getState().hasPendingOpen, true);

        controller.setCollapsed(false);
        assert.equal(controller.getState().hasPendingOpen, false);
        assert.deepEqual(showCalls, [false, true]);
        assert.equal(controller.getState().edgeTriggerVisible, false);
        assert.ok(states.length >= 2);
    });

    it('destroy() cancels all active timers cleanly', () => {
        const clock = createFakeClock();
        const showCalls = [];

        const controller = createSidebarHoverController({
            scheduleTimer: clock.scheduleTimer,
            clearTimer: clock.clearTimer,
            setShowSidebar: v => showCalls.push(v),
            initialCollapsed: true,
        });

        controller.onTriggerEnter('edge');
        assert.equal(clock.timers.size, 1);

        controller.destroy();
        assert.equal(clock.timers.size, 0);
        assert.equal(clock.cleared.length, 1);

        clock.advanceBy(500);
        assert.deepEqual(showCalls, []);
    });
});
