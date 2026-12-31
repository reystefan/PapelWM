/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2017-2026 PaperWM contributors (https://github.com/paperwm/PaperWM)
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Utils from '../core/utils.js';
import { Easer } from '../core/easer.js';
import * as WindowState from '../core/windowState.js';
import { stack_margin } from './constants.js';
import { isMaximized } from './windowPredicates.js';
import { resolveTiledDropFrame } from './grabMath.js';

const pendingGrabCleanups = new Set();
const activeLaterIds = new Set();
const activeEndEases = new Set();

let virtualKeyboard = null;

/**
 * Returns a virtual keyboard used to escape a suspended Mutter drag operation.
 * @returns {Clutter.VirtualInputDevice}
 */
export function getVirtualKeyboard() {
    if (!virtualKeyboard) {
        virtualKeyboard = global.stage.get_context().get_backend()
            .get_default_seat()
            .create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    }
    return virtualKeyboard;
}

export function sendMutterGrabEscape() {
    const time = Clutter.get_current_event_time();
    // Fakes an 'Escape' keypress to break Mutter's Wayland grab (works for both Touch and Pointer)
    getVirtualKeyboard().notify_keyval(time, Clutter.KEY_Escape, Clutter.KeyState.PRESSED);
    getVirtualKeyboard().notify_keyval(time, Clutter.KEY_Escape, Clutter.KeyState.RELEASED);
}

export function resetGrabActor(actor) {
    actor.opacity = 255;
    actor.set_scale(1, 1);
    actor.set_pivot_point(0, 0);
}

export function trackEndEase(actor) {
    activeEndEases.add(actor);
}

export function consumeEndEase(actor) {
    return activeEndEases.delete(actor);
}

export function scheduleGrabLater(laterType, callback) {
    const id = Utils.later_add(laterType, () => {
        activeLaterIds.delete(id);
        return callback();
    });
    if (id)
        activeLaterIds.add(id);
    return id;
}

export function scheduleWindowActivation(metaWindow) {
    scheduleGrabLater(Meta.LaterType.IDLE, () => {
        if (!WindowState.isUnmanaging(metaWindow) &&
            metaWindow?.get_compositor_private() &&
            (metaWindow.get_workspace() || metaWindow.is_on_all_workspaces())) {
            Main.activateWindow(metaWindow);
        }
        return GLib.SOURCE_REMOVE;
    });
}

export function cancelPendingGrabCleanups(targetWindow = null, forceEscape = false) {
    for (const entry of [...pendingGrabCleanups]) {
        if (targetWindow === null || entry.metaWindow === targetWindow)
            entry.cancel(forceEscape);
    }
}

export function applyTiledDropGeometry(metaWindow, targetSpace, spaces) {
    if (!metaWindow || WindowState.isUnmanaging(metaWindow) || metaWindow.get_compositor_private() === null)
        return null;

    let curSpace = spaces?.spaceOfWindow(metaWindow) ?? null;
    if ((!curSpace || curSpace.indexOf(metaWindow) === -1) &&
        targetSpace?.signals && targetSpace.indexOf(metaWindow) !== -1) {
        if (targetSpace.workspace && metaWindow.get_workspace() !== targetSpace.workspace)
            metaWindow.change_workspace(targetSpace.workspace);
        curSpace = targetSpace;
    }

    if (!curSpace?.monitor || curSpace.indexOf(metaWindow) === -1)
        return null;

    const f = metaWindow.get_frame_rect();
    const tw = (typeof metaWindow._targetWidth === 'number' && metaWindow._targetWidth > 0)
        ? metaWindow._targetWidth
        : f.width;
    const th = (typeof metaWindow._targetHeight === 'number' && metaWindow._targetHeight > 0)
        ? metaWindow._targetHeight
        : f.height;
    const desired = resolveTiledDropFrame({
        visibleX: curSpace.visibleX(metaWindow),
        visibleY: curSpace.visibleY(metaWindow),
        targetWidth: tw,
        targetHeight: th,
        spaceWidth: curSpace.width,
        monitor: curSpace.monitor,
        stackMargin: stack_margin,
        targetCloneY: metaWindow.clone?.targetY,
    });

    delete metaWindow._clampedLayoutSize;
    // Move monitor ownership before resizing so Mutter 51 does not clamp height
    // to a shorter previous monitor after Escape reverts the drag.
    if (metaWindow.get_monitor() !== curSpace.monitor.index)
        metaWindow.move_to_monitor(curSpace.monitor.index);

    if (!metaWindow.fullscreen && !isMaximized(metaWindow) &&
        !WindowState.isStabilizing(metaWindow) && !WindowState.isResizing(metaWindow)) {
        if (metaWindow.allows_resize() && (f.width !== tw || f.height !== th))
            metaWindow.move_resize_frame(true, desired.resizeX, desired.resizeY, tw, th);
        else if (f.x !== desired.x || f.y !== desired.y)
            metaWindow.move_frame(true, desired.x, desired.y);
    }

    return curSpace;
}

export function applyFloatingDropGeometry(metaWindow, floatingTarget) {
    if (!metaWindow || !floatingTarget || WindowState.isUnmanaging(metaWindow) ||
        metaWindow.get_compositor_private() === null) {
        return;
    }

    if (floatingTarget.monitorIndex !== null && metaWindow.get_monitor() !== floatingTarget.monitorIndex)
        metaWindow.move_to_monitor(floatingTarget.monitorIndex);

    const f = metaWindow.get_frame_rect();
    if (f.x !== floatingTarget.x || f.y !== floatingTarget.y)
        metaWindow.move_frame(true, floatingTarget.x, floatingTarget.y);
}

/**
 * Cancels Mutter's suspended Wayland grab via virtual Escape and defers applying
 * final target monitor/position/dimensions until after Mutter's grab-op-end revert settles.
 */
export function scheduleMutterGrabCancel(metaWindow, {
    isTiledDrop,
    targetSpace = null,
    floatingTarget = null,
    onFloatingSettled = null,
    spaces = null,
} = {}) {
    let idleLaterId = 0;
    let grabEndSignalId = 0;
    let fallbackTimeoutId = 0;
    let redrawLaterId = 0;
    let cancelled = false;
    let triggered = false;
    let escapeSent = false;
    const waitForGrabEnd = Boolean(isTiledDrop || floatingTarget);

    const entry = {
        metaWindow,
        cancel(forceEscape = false) {
            if (cancelled)
                return;
            cancelled = true;
            if (idleLaterId) {
                Utils.later_remove(idleLaterId);
                idleLaterId = 0;
            }
            if (redrawLaterId) {
                Utils.later_remove(redrawLaterId);
                redrawLaterId = 0;
            }
            if (grabEndSignalId) {
                global.display.disconnect(grabEndSignalId);
                grabEndSignalId = 0;
            }
            if (fallbackTimeoutId) {
                Utils.timeout_remove(fallbackTimeoutId);
                fallbackTimeoutId = 0;
            }
            WindowState.setEndingGrab(metaWindow, false);
            pendingGrabCleanups.delete(entry);
            if (forceEscape && !escapeSent) {
                escapeSent = true;
                sendMutterGrabEscape();
            }
        },
    };

    const onGrabEnded = () => {
        if (cancelled || triggered)
            return;
        triggered = true;
        if (grabEndSignalId) {
            global.display.disconnect(grabEndSignalId);
            grabEndSignalId = 0;
        }
        if (fallbackTimeoutId) {
            Utils.timeout_remove(fallbackTimeoutId);
            fallbackTimeoutId = 0;
        }
        if (redrawLaterId) {
            Utils.later_remove(redrawLaterId);
            redrawLaterId = 0;
        }
        redrawLaterId = Utils.later_add(Meta.LaterType.BEFORE_REDRAW, () => {
            redrawLaterId = 0;
            pendingGrabCleanups.delete(entry);
            if (cancelled || WindowState.isUnmanaging(metaWindow) || metaWindow.get_compositor_private() === null) {
                WindowState.setEndingGrab(metaWindow, false);
                return GLib.SOURCE_REMOVE;
            }
            // Keep endingGrab true across geometry updates so any size-change or
            // show signal triggered while finalizing stays suppressed.
            if (isTiledDrop) {
                const settledSpace = applyTiledDropGeometry(metaWindow, targetSpace, spaces);
                WindowState.setEndingGrab(metaWindow, false);
                settledSpace?.moveDone();
            } else if (floatingTarget) {
                applyFloatingDropGeometry(metaWindow, floatingTarget);
                WindowState.setEndingGrab(metaWindow, false);
                onFloatingSettled?.();
            } else {
                WindowState.setEndingGrab(metaWindow, false);
            }
            scheduleWindowActivation(metaWindow);
            return GLib.SOURCE_REMOVE;
        });
    };

    pendingGrabCleanups.add(entry);
    idleLaterId = Utils.later_add(Meta.LaterType.IDLE, () => {
        idleLaterId = 0;
        if (cancelled)
            return GLib.SOURCE_REMOVE;

        if (waitForGrabEnd) {
            grabEndSignalId = global.display.connect('grab-op-end', (_display, w) => {
                if (w === metaWindow)
                    onGrabEnded();
            });
            if (fallbackTimeoutId) {
                Utils.timeout_remove(fallbackTimeoutId);
                fallbackTimeoutId = 0;
            }
            fallbackTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
                fallbackTimeoutId = 0;
                onGrabEnded();
                return GLib.SOURCE_REMOVE;
            });
        } else {
            WindowState.setEndingGrab(metaWindow, false);
            pendingGrabCleanups.delete(entry);
            scheduleWindowActivation(metaWindow);
        }

        escapeSent = true;
        sendMutterGrabEscape();
        return GLib.SOURCE_REMOVE;
    });
}

export function disableGrabDrop() {
    cancelPendingGrabCleanups(null, true);
    for (const actor of [...activeEndEases]) {
        activeEndEases.delete(actor);
        Easer.removeEase(actor);
        resetGrabActor(actor);
    }
    activeEndEases.clear();
    for (const id of activeLaterIds)
        Utils.later_remove(id);
    activeLaterIds.clear();
    virtualKeyboard = null;
}
