import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { NIRI_PRESETS } from './math.js';
import { NiriOpenCloseEffect } from './shaders.js';
import { driver as NiriDriver, animationsAllowed } from './driver.js';

const PENDING_CLOSE_TTL_MS = 250;
const CLOSE_EFFECT_NAME = 'paperwm-niri-close';

const activeClosingActors = new Map();
const pendingCloses = new Map();
const closingAnimated = new WeakSet();
let isWindowResizingFn = () => false;
let enabled = false;

/**
 * Capture an immutable GPU texture snapshot of a mapped, stage-attached Meta.WindowActor.
 * @param {Meta.WindowActor} actor
 * @returns {Clutter.Actor|null}
 */
export function captureWindowSnapshot(actor) {
    if (!actor || actor.is_destroyed() || !actor.mapped || actor.get_stage() === null)
        return null;
    if (actor.width <= 0 || actor.height <= 0)
        return null;

    let content = null;
    try {
        content = actor.paint_to_content(null);
    } catch (e) {
        return null;
    }
    if (!content)
        return null;

    const metaWindow = actor.get_meta_window?.();
    if (!metaWindow)
        return null;

    const frame = metaWindow.get_frame_rect();
    const buffer = metaWindow.get_buffer_rect();

    return new Clutter.Actor({
        content,
        x: buffer.x - frame.x,
        y: buffer.y - frame.y,
        width: buffer.width,
        height: buffer.height,
        reactive: false,
    });
}

/**
 * Disconnect and clear a tracked list of `[gobject, signalId]` tuples.
 * @param {Array<[object, number]>} signalIds
 */
export function disconnectSignalList(signalIds) {
    for (const [obj, id] of signalIds) {
        try {
            obj.disconnect(id);
        } catch (e) {
            // Object may already be disposed on C side
        }
    }
    signalIds.length = 0;
}

/**
 * Discard any pre-captured close snapshot queued for @metaWindow.
 * @param {Meta.Window} metaWindow
 */
export function discardPendingClose(metaWindow) {
    const rec = pendingCloses.get(metaWindow);
    if (!rec)
        return;

    pendingCloses.delete(metaWindow);
    if (rec.timerId) {
        GLib.Source.remove(rec.timerId);
        rec.timerId = 0;
    }
    disconnectSignalList(rec.signalIds);

    if (rec.snapshot && !rec.snapshotDestroyed) {
        rec.snapshotDestroyed = true;
        try {
            if (rec.snapshot.get_parent())
                rec.snapshot.get_parent().remove_child(rec.snapshot);
            rec.snapshot.destroy();
        } catch (e) {
            // Snapshot may already be disposed
        }
    }
}

/**
 * Capture a window snapshot and its clone geometry before Space.removeWindow()
 * detaches the clone and relayouts neighbors, avoiding close races with _destroyWindow.
 * @param {Meta.Window} metaWindow
 * @param {object} space
 */
export function prepareWindowClose(metaWindow, space) {
    if (!enabled || !animationsAllowed() || Main.overview.visible)
        return;
    if (!space || !space._visible || !space.cloneContainer || !metaWindow)
        return;
    if (closingAnimated.has(metaWindow) || pendingCloses.has(metaWindow))
        return;
    if (isWindowResizingFn(metaWindow))
        return;

    const actor = metaWindow.get_compositor_private();
    const snapshot = captureWindowSnapshot(actor);
    if (!snapshot)
        return;

    const frame = metaWindow.get_frame_rect();
    const clone = metaWindow.clone;
    const x = clone ? clone.x : (frame.x - space.monitor.x - space.cloneContainer.x);
    const y = clone ? clone.y : (frame.y - space.monitor.y);

    const rec = {
        space,
        x,
        y,
        width: frame.width,
        height: frame.height,
        snapshot,
        snapshotDestroyed: false,
        timerId: 0,
        signalIds: [],
    };
    pendingCloses.set(metaWindow, rec);

    rec.signalIds.push([
        snapshot,
        snapshot.connect('destroy', () => {
            rec.snapshotDestroyed = true;
        }),
    ]);
    rec.signalIds.push([
        actor,
        actor.connect('destroy', () => {
            // If _destroyWindow never runs for this actor, TTL cleanup handles snapshot
        }),
    ]);
    rec.timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, PENDING_CLOSE_TTL_MS, () => {
        rec.timerId = 0;
        discardPendingClose(metaWindow);
        return GLib.SOURCE_REMOVE;
    });
}

/**
 * Check whether a pre-captured close snapshot is queued for @metaWindow.
 * @param {Meta.Window} metaWindow
 * @returns {boolean}
 */
export function hasPendingClose(metaWindow) {
    return pendingCloses.has(metaWindow);
}

/**
 * Spawn an independent Niri-style close animation in space.cloneContainer so
 * the tiling layout can close the gap immediately in parallel.
 * @param {Meta.Window} metaWindow
 * @param {Meta.WindowActor} actor
 * @param {object} space
 * @returns {boolean}
 */
export function animateWindowClose(metaWindow, actor, space) {
    if (!enabled || Main.overview.visible || !animationsAllowed() || !metaWindow) {
        discardPendingClose(metaWindow);
        return false;
    }

    let targetSpace = space;
    let x;
    let y;
    let width;
    let height;
    let snapshot = null;

    const prepared = pendingCloses.get(metaWindow);
    if (prepared) {
        pendingCloses.delete(metaWindow);
        if (prepared.timerId) {
            GLib.Source.remove(prepared.timerId);
            prepared.timerId = 0;
        }
        disconnectSignalList(prepared.signalIds);

        if (!prepared.snapshotDestroyed) {
            targetSpace = prepared.space;
            x = prepared.x;
            y = prepared.y;
            width = prepared.width;
            height = prepared.height;
            snapshot = prepared.snapshot;
        }
    } else {
        if (!targetSpace || !targetSpace._visible || !targetSpace.cloneContainer || !actor)
            return false;

        snapshot = captureWindowSnapshot(actor);
        if (!snapshot)
            return false;

        const frame = metaWindow.get_frame_rect();
        const clone = metaWindow.clone;
        x = clone ? clone.x : (frame.x - targetSpace.monitor.x - targetSpace.cloneContainer.x);
        y = clone ? clone.y : (frame.y - targetSpace.monitor.y);
        width = frame.width;
        height = frame.height;
    }

    if (!snapshot || !targetSpace || !targetSpace._visible || !targetSpace.cloneContainer) {
        if (snapshot) {
            try {
                snapshot.destroy();
            } catch (e) {
                // Ignore already-disposed snapshot
            }
        }
        return false;
    }

    closingAnimated.add(metaWindow);

    const wrapper = new Clutter.Actor({
        x,
        y,
        width,
        height,
        clip_to_allocation: true,
        reactive: false,
    });
    wrapper.add_child(snapshot);

    const effect = new NiriOpenCloseEffect('close');
    wrapper.add_effect_with_name(CLOSE_EFFECT_NAME, effect);

    targetSpace.cloneContainer.add_child(wrapper);

    let wrapperDestroyed = false;
    let destroyId = 0;

    const cleanup = (isDestroying = false) => {
        if (!activeClosingActors.has(wrapper))
            return;
        activeClosingActors.delete(wrapper);

        if (destroyId && !wrapperDestroyed) {
            try {
                wrapper.disconnect(destroyId);
            } catch (e) {
                // Wrapper may already be disposed
            }
            destroyId = 0;
        }

        NiriDriver.cancelActor(wrapper);

        if (!isDestroying && !wrapperDestroyed) {
            try {
                if (wrapper.get_parent())
                    wrapper.get_parent().remove_child(wrapper);
                wrapper.destroy();
            } catch (e) {
                // Wrapper may already be disposed
            }
        }
    };

    activeClosingActors.set(wrapper, cleanup);

    destroyId = wrapper.connect('destroy', () => {
        wrapperDestroyed = true;
        destroyId = 0;
        cleanup(true);
    });

    NiriDriver.animateEasing(wrapper, '_niri_close', NIRI_PRESETS.windowClose, {
        from: 0.0,
        to: 1.0,
        onUpdate: (_val, progress, clampedProgress) => {
            if (!wrapperDestroyed)
                effect.setProgress(progress, clampedProgress);
        },
        onComplete: () => cleanup(false),
        onStop: isDestroying => cleanup(isDestroying),
    });

    return true;
}

/**
 * Enable Niri window-close transitions.
 * @param {{ isWindowResizing?: (metaWindow: Meta.Window) => boolean }} [options]
 */
export function enable({ isWindowResizing = () => false } = {}) {
    isWindowResizingFn = typeof isWindowResizing === 'function' ? isWindowResizing : (() => false);
    enabled = true;
}

/**
 * Synchronously tear down all pending close snapshots and active closing wrappers.
 */
export function disable() {
    enabled = false;
    isWindowResizingFn = () => false;

    for (const metaWindow of [...pendingCloses.keys()])
        discardPendingClose(metaWindow);
    pendingCloses.clear();

    for (const cleanup of [...activeClosingActors.values()])
        cleanup(false);
    activeClosingActors.clear();
}
