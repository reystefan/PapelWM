/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2017-2026 PaperWM contributors (https://github.com/paperwm/PaperWM)
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Ripples from 'resource:///org/gnome/shell/ui/ripples.js';

import {
    computeMonitorWarpTarget,
    createProgrammaticWarpTracker,
} from './pointerWarpGuard.js';

let warpRipple = null;
let warpTracker = null;
let touchEventId = 0;
let touchCoords = null;
let inTouch = false;

export function enable() {
    warpRipple = new Ripples.Ripples(0.5, 0.5, 'ripple-pointer-location');
    warpRipple.addTo(Main.uiGroup);
    warpTracker = createProgrammaticWarpTracker();

    touchEventId = global.stage.connect('touch-event', (_actor, event) => {
        switch (event.type()) {
        case Clutter.EventType.TOUCH_BEGIN:
        case Clutter.EventType.TOUCH_UPDATE:
            inTouch = true;
            break;
        case Clutter.EventType.TOUCH_END:
        case Clutter.EventType.TOUCH_CANCEL:
            inTouch = false;
            break;
        default:
            return Clutter.EVENT_PROPAGATE;
        }

        touchCoords = event.get_coords();
        return Clutter.EVENT_PROPAGATE;
    });
}

export function disable() {
    if (touchEventId) {
        global.stage.disconnect(touchEventId);
        touchEventId = 0;
    }
    if (warpTracker) {
        warpTracker.reset();
        warpTracker = null;
    }
    if (warpRipple) {
        warpRipple.destroy();
        warpRipple = null;
    }
    inTouch = false;
    touchCoords = null;
}

function isInRect(x, y, rect) {
    return rect.x <= x && x < rect.x + rect.width &&
        rect.y <= y && y < rect.y + rect.height;
}

/**
 * Retrieves global pointer coordinates taking touch events into account.
 */
export function getPointerCoords() {
    if (inTouch && touchCoords)
        return touchCoords;
    return global.get_pointer();
}

/**
 * Returns the monitor containing `(gx, gy)` using half-open monitor bounds.
 */
export function monitorAtPoint(gx, gy) {
    for (const monitor of Main.layoutManager.monitors) {
        if (isInRect(gx, gy, monitor))
            return monitor;
    }
    return null;
}

/**
 * Returns the monitor at the current pointer coordinates.
 */
export function monitorAtCurrentPoint() {
    const [gx, gy] = getPointerCoords();
    return monitorAtPoint(gx, gy);
}

/**
 * Warps the pointer onto `monitor` (proportionally or centered) while
 * avoiding redundant warps when already on `monitor` or when a matching warp
 * is already in flight.
 */
export function warpPointerToMonitor(monitor, params = { center: false, ripple: true }) {
    if (!monitor)
        return;

    const center = params?.center ?? false;
    const ripple = params?.ripple ?? true;

    const currMonitor = monitorAtCurrentPoint();
    if (currMonitor === monitor)
        return;
    if (warpTracker && warpTracker.isPendingWarpInRect(monitor, GLib.get_monotonic_time()))
        return;

    const [x, y] = global.get_pointer();
    const target = computeMonitorWarpTarget({
        pointerX: x,
        pointerY: y,
        fromMonitor: currMonitor,
        toMonitor: monitor,
        center,
    });
    if (target)
        warpPointer(target.x, target.y, ripple);
}

/**
 * Warps the pointer to `(x, y)` and optionally plays a ripple effect.
 */
export function warpPointer(x, y, ripple = true) {
    const seat = global.stage.get_context().get_backend().get_default_seat();
    if (warpTracker)
        warpTracker.beginWarp(x, y, GLib.get_monotonic_time());
    try {
        seat.warp_pointer(x, y);
    } finally {
        if (warpTracker)
            warpTracker.endWarp();
    }
    if (ripple && warpRipple)
        warpRipple.playAnimation(x, y);
}

/**
 * Consume a pending programmatic pointer warp matching `(x, y)`.
 * @param {number} x
 * @param {number} y
 * @returns {boolean}
 */
export function consumeProgrammaticWarp(x, y) {
    return warpTracker
        ? warpTracker.consumeIfProgrammatic(x, y, GLib.get_monotonic_time())
        : false;
}

/**
 * Return current modifier state (OR'ed `Clutter.ModifierType.*`).
 */
export function getModiferState() {
    const [, , mods] = global.get_pointer();
    return mods;
}

/**
 * Returns the monitor containing `(x, y)` using inclusive bounds (used when
 * `get_monitor_index_for_rect` would otherwise fall back to the primary monitor).
 */
export function monitorOfPoint(x, y) {
    for (const monitor of Main.layoutManager.monitors) {
        if (monitor.x <= x && x <= monitor.x + monitor.width &&
            monitor.y <= y && y <= monitor.y + monitor.height) {
            return monitor;
        }
    }
    return null;
}
