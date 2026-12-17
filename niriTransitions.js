import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { Settings, Tiling } from './imports.js';
import {
    driver as NiriDriver,
    NIRI_PRESETS,
    NiriOpenCloseEffect,
    NiriResizeCropEffect,
    animationsAllowed,
} from './niriAnimator.js';
import { syncCloneCsdOffset, clampTargetRect } from './windowStabilizer.js';
import * as WindowState from './core/windowState.js';

const MIN_ANIMATED_RESIZE_PX = 10;
const RESIZE_BUFFER_WAIT_MS = 48;
const PENDING_CLOSE_TTL_MS = 250;
const CLOSE_EFFECT_NAME = 'paperwm-niri-close';
const RESIZE_CROP_EFFECT_NAME = 'paperwm-niri-resize-crop';

const activeClosingActors = new Set();
const pendingCloses = new Map();
const closingAnimated = new WeakSet();
const activeResizes = new Map();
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

function disconnectSignalList(signalIds) {
    for (const [obj, id] of signalIds) {
        try {
            obj.disconnect(id);
        } catch (e) {
            // Object may already be disposed on C side
        }
    }
    signalIds.length = 0;
}

function discardPendingClose(metaWindow) {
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
    if (activeResizes.has(metaWindow))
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
    activeClosingActors.add(wrapper);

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

function syncOverlaySelection(clone, metaWindow, w, h) {
    if (!clone)
        return;

    clone.set_size(w, h);
    if (clone.shade) {
        clone.shade.set_position(-1, -1);
        clone.shade.set_size(w + 2, h + 2);
    }

    if (clone.first_child?.name === 'selection') {
        const selection = clone.first_child;
        const vMax = metaWindow.maximized_vertically;
        const hMax = metaWindow.maximized_horizontally;
        const protrusion = Math.min(
            Settings.prefs.selection_border_size,
            Settings.prefs.vertical_margin,
            Settings.prefs.window_gap
        );

        selection.x = hMax ? 0 : -protrusion;
        selection.y = vMax ? 0 : -protrusion;
        selection.set_size(
            w + (hMax ? 0 : protrusion * 2),
            h + (vMax ? 0 : protrusion * 2)
        );
    }
}

function syncNextCloneGeometry(state) {
    if (state.overlayDestroyed || !state.actor || state.actor.is_destroyed())
        return;

    const curFrame = state.metaWindow.get_frame_rect();
    const curBuf = state.metaWindow.get_buffer_rect();

    state.frameOffsetX = Math.max(0, curFrame.x - curBuf.x);
    state.frameOffsetY = Math.max(0, curFrame.y - curBuf.y);
    state.nextFrameW = Math.max(1, curFrame.width);
    state.nextFrameH = Math.max(1, curFrame.height);
    state.nextBufW = Math.max(1, curBuf.width);
    state.nextBufH = Math.max(1, curBuf.height);

    state.nextClone.set_position(curBuf.x - curFrame.x, curBuf.y - curFrame.y);
    state.nextClone.set_size(curBuf.width, curBuf.height);
}

function updateVisualBlend(state, clampedProgress) {
    if (state.overlayDestroyed)
        return;

    state.lastClampedProgress = clampedProgress;
    state.overlay.set_size(state.curW, state.curH);
    syncOverlaySelection(state.metaWindow.clone, state.metaWindow, state.curW, state.curH);

    if (!state.newBufferReady) {
        state.prevSnapshot.opacity = 255;
        state.nextClone.opacity = 0;
        return;
    }

    if (state.cropOnGrow && state.growing) {
        const clipX = state.curW >= state.nextFrameW - 0.5
            ? 1.0
            : Math.min(1.0, (state.frameOffsetX + state.curW) / state.nextBufW);
        const clipY = state.curH >= state.nextFrameH - 0.5
            ? 1.0
            : Math.min(1.0, (state.frameOffsetY + state.curH) / state.nextBufH);
        state.nextCropEffect.setCrop(clipX, clipY, 1.0);
        state.prevSnapshot.opacity = state.keepNextVisible
            ? 0
            : Math.round((1.0 - clampedProgress) * 255);
    } else if (state.keepNextVisible) {
        // Keep the live clone opaque on interrupted retargets instead of flashing an older snapshot
        state.nextCropEffect.setCrop(1.0, 1.0, 1.0);
        state.prevSnapshot.opacity = 0;
    } else {
        const p = Math.max(0.0, Math.min(1.0, clampedProgress));
        state.nextCropEffect.setCrop(1.0, 1.0, p);
        state.prevSnapshot.opacity = Math.round((1.0 - p) * 255);
    }
}

function finishResizeState(metaWindow, showRealWindow = true, { fromDisable = false, skipCloneRestore = false } = {}) {
    const state = activeResizes.get(metaWindow);
    if (!state)
        return;

    activeResizes.delete(metaWindow);
    WindowState.setResizing(metaWindow, false);

    if (state.waitTimerId) {
        GLib.Source.remove(state.waitTimerId);
        state.waitTimerId = 0;
    }
    disconnectSignalList(state.signalIds);

    if (!state.overlayDestroyed) {
        NiriDriver.cancelActor(state.overlay);
        state.overlayDestroyed = true;
        try {
            if (state.overlay.get_parent())
                state.overlay.get_parent().remove_child(state.overlay);
            state.overlay.destroy();
        } catch (e) {
            // Overlay may already be disposed
        }
    }

    const clone = metaWindow.clone;
    if (!skipCloneRestore && !state.cloneDestroyed && !WindowState.isUnmanaging(metaWindow) &&
        clone && clone.cloneActor) {
        clone.cloneActor.opacity = 255;
        syncCloneCsdOffset(metaWindow);
        Tiling.allocateClone(metaWindow);
    }

    if (showRealWindow && !WindowState.isUnmanaging(metaWindow) && state.actor && !state.actor.is_destroyed()) {
        if (fromDisable) {
            Tiling.showWindow(metaWindow);
            return;
        }

        const actual = metaWindow.get_frame_rect();
        metaWindow._targetWidth = actual.width;
        metaWindow._targetHeight = actual.height;
        Tiling.saveFullscreenFrame(metaWindow, true);

        if (state.space && state.space.indexOf(metaWindow) !== -1) {
            if (Math.abs(actual.width - state.targetW) > 1 || Math.abs(actual.height - state.targetH) > 1)
                state.space.layout(true, { preset: NIRI_PRESETS.windowResize });
            state.space.moveDone();
        } else {
            Tiling.showWindow(metaWindow);
        }
    }
}

/**
 * Animate a manual resize (width/height cycle, increment, or column maximize) using
 * GPU snapshots, crop-on-grow / crossfade, and synchronized spring neighbors.
 * @param {Meta.Window} metaWindow
 * @param {object} space
 * @param {number} targetW
 * @param {number} targetH
 * @param {object} [options]
 * @returns {boolean}
 */
export function animateManualResize(metaWindow, space, targetW, targetH, options = {}) {
    const {
        cropOnGrow = true,
        targetX = null,
        targetY = null,
        customAllocators = null,
    } = options;

    if (!metaWindow)
        return false;

    const oldFrame = metaWindow.get_frame_rect();
    const [clampedW, clampedH] = clampTargetRect(metaWindow, targetW, targetH);
    const destX = targetX !== null ? Math.round(targetX) : oldFrame.x;
    const destY = targetY !== null ? Math.round(targetY) : oldFrame.y;

    const runDirectFallback = () => {
        if (activeResizes.has(metaWindow))
            finishResizeState(metaWindow, true);
        if (customAllocators && space && space.indexOf(metaWindow) !== -1)
            space.layout(false, { customAllocators });
        else
            metaWindow.move_resize_frame(true, destX, destY, clampedW, clampedH);
    };

    if (!enabled || Main.overview.visible || !animationsAllowed() || !space ||
        space.indexOf(metaWindow) === -1 || !metaWindow.allows_resize()) {
        runDirectFallback();
        return false;
    }

    const actor = metaWindow.get_compositor_private();
    const clone = metaWindow.clone;
    if (!actor || actor.is_destroyed() || !clone) {
        runDirectFallback();
        return false;
    }

    const existing = activeResizes.get(metaWindow);
    const startW = existing ? existing.curW : oldFrame.width;
    const startH = existing ? existing.curH : oldFrame.height;
    const dw = Math.abs(clampedW - startW);
    const dh = Math.abs(clampedH - startH);

    if (dw <= MIN_ANIMATED_RESIZE_PX && dh <= MIN_ANIMATED_RESIZE_PX) {
        if (existing)
            finishResizeState(metaWindow, true);
        if (customAllocators)
            space.layout(true, { preset: NIRI_PRESETS.windowResize, customAllocators });
        else
            metaWindow.move_resize_frame(true, destX, destY, clampedW, clampedH);
        return false;
    }

    let state;
    let vx0 = 0.0;
    let vy0 = 0.0;

    if (existing && !existing.overlayDestroyed) {
        // Reuse the live overlay in-place because the real actor is hidden during resize
        vx0 = NiriDriver.getVelocity(existing.overlay, '_niri_resize_w');
        vy0 = NiriDriver.getVelocity(existing.overlay, '_niri_resize_h');
        NiriDriver.cancelActor(existing.overlay);

        if (existing.waitTimerId) {
            GLib.Source.remove(existing.waitTimerId);
            existing.waitTimerId = 0;
        }

        existing.space = space;
        existing.startW = startW;
        existing.startH = startH;
        existing.targetW = clampedW;
        existing.targetH = clampedH;
        existing.cropOnGrow = cropOnGrow;
        existing.growing = clampedW >= startW && clampedH >= startH;
        existing.lastClampedProgress = 0.0;
        if (existing.newBufferReady)
            existing.keepNextVisible = true;
        state = existing;
    } else {
        if (existing)
            finishResizeState(metaWindow, false);

        const prevSnapshot = captureWindowSnapshot(actor);
        if (!prevSnapshot) {
            runDirectFallback();
            return false;
        }

        WindowState.setResizing(metaWindow, true);

        const overlay = new Clutter.Actor({
            x: 0,
            y: 0,
            width: startW,
            height: startH,
            clip_to_allocation: true,
            reactive: false,
        });

        const nextClone = new Clutter.Clone({
            source: actor,
            reactive: false,
            opacity: 0,
        });
        const nextCropEffect = new NiriResizeCropEffect();
        nextCropEffect.setCrop(0.0, 0.0, 0.0);
        nextClone.add_effect_with_name(RESIZE_CROP_EFFECT_NAME, nextCropEffect);

        overlay.add_child(prevSnapshot);
        overlay.add_child(nextClone);

        Tiling.animateWindow(metaWindow);
        clone.cloneActor.opacity = 0;
        clone.add_child(overlay);

        const initBuf = metaWindow.get_buffer_rect();
        state = {
            metaWindow,
            actor,
            space,
            overlay,
            overlayDestroyed: false,
            cloneDestroyed: false,
            prevSnapshot,
            nextClone,
            nextCropEffect,
            startW,
            startH,
            targetW: clampedW,
            targetH: clampedH,
            curW: startW,
            curH: startH,
            frameOffsetX: Math.max(0, oldFrame.x - initBuf.x),
            frameOffsetY: Math.max(0, oldFrame.y - initBuf.y),
            nextFrameW: Math.max(1, oldFrame.width),
            nextFrameH: Math.max(1, oldFrame.height),
            nextBufW: Math.max(1, initBuf.width),
            nextBufH: Math.max(1, initBuf.height),
            newBufferReady: false,
            keepNextVisible: false,
            lastClampedProgress: 0.0,
            cropOnGrow,
            growing: clampedW >= startW && clampedH >= startH,
            signalIds: [],
            waitTimerId: 0,
            generation: 0,
            onBufferEvent: null,
        };
        activeResizes.set(metaWindow, state);

        state.signalIds.push([
            metaWindow,
            metaWindow.connect('size-changed', () => state.onBufferEvent?.()),
        ]);
        state.signalIds.push([
            actor,
            actor.connect('damaged', () => state.onBufferEvent?.()),
        ]);
        state.signalIds.push([
            metaWindow,
            metaWindow.connect('unmanaging', () => finishResizeState(metaWindow, false)),
        ]);
        state.signalIds.push([
            metaWindow,
            metaWindow.connect('unmanaged', () => finishResizeState(metaWindow, false)),
        ]);
        state.signalIds.push([
            actor,
            actor.connect('destroy', () => finishResizeState(metaWindow, false)),
        ]);
        state.signalIds.push([
            clone,
            clone.connect('destroy', () => {
                state.cloneDestroyed = true;
                finishResizeState(metaWindow, false, { skipCloneRestore: true });
            }),
        ]);
        state.signalIds.push([
            overlay,
            overlay.connect('destroy', () => {
                state.overlayDestroyed = true;
                finishResizeState(metaWindow, false, { skipCloneRestore: true });
            }),
        ]);
    }

    metaWindow._targetWidth = clampedW;
    metaWindow._targetHeight = clampedH;

    const revealOrSyncNextBuffer = () => {
        if (activeResizes.get(metaWindow) !== state || state.overlayDestroyed ||
            !state.actor || state.actor.is_destroyed())
            return;

        state.newBufferReady = true;
        syncNextCloneGeometry(state);
        state.nextClone.opacity = 255;
        updateVisualBlend(state, state.lastClampedProgress);
    };

    state.onBufferEvent = () => {
        if (activeResizes.get(metaWindow) !== state)
            return;

        const curFrame = metaWindow.get_frame_rect();
        if (state.newBufferReady && state.keepNextVisible) {
            syncNextCloneGeometry(state);
            if (Math.abs(curFrame.width - state.targetW) <= 4 &&
                Math.abs(curFrame.height - state.targetH) <= 4 &&
                state.waitTimerId) {
                GLib.Source.remove(state.waitTimerId);
                state.waitTimerId = 0;
            }
            return;
        }

        if (!state.newBufferReady &&
            Math.abs(curFrame.width - state.targetW) <= 4 &&
            Math.abs(curFrame.height - state.targetH) <= 4) {
            if (state.waitTimerId) {
                GLib.Source.remove(state.waitTimerId);
                state.waitTimerId = 0;
            }
            revealOrSyncNextBuffer();
        }
    };

    metaWindow.move_resize_frame(true, destX, destY, clampedW, clampedH);

    state.waitTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RESIZE_BUFFER_WAIT_MS, () => {
        state.waitTimerId = 0;
        revealOrSyncNextBuffer();
        return GLib.SOURCE_REMOVE;
    });

    const scaleFactor = Main.layoutManager.monitors[space.monitor.index]?.geometry_scale || 1.0;

    let doneW = Math.abs(clampedW - startW) < 1;
    let doneH = Math.abs(clampedH - startH) < 1;
    const generation = ++state.generation;

    const checkAllDone = () => {
        if (activeResizes.get(metaWindow) !== state || state.generation !== generation)
            return;
        if (doneW && doneH)
            finishResizeState(metaWindow, true);
    };

    if (!doneW) {
        NiriDriver.animateSpring(state.overlay, '_niri_resize_w', clampedW, NIRI_PRESETS.windowResize, {
            from: startW,
            initialVelocity: vx0,
            snapToPixel: true,
            scaleFactor,
            onUpdate: (w, _p, cp) => {
                if (activeResizes.get(metaWindow) !== state || state.generation !== generation)
                    return;
                state.curW = w;
                updateVisualBlend(state, cp);
            },
            onComplete: () => {
                doneW = true;
                checkAllDone();
            },
        });
    }

    if (!doneH) {
        NiriDriver.animateSpring(state.overlay, '_niri_resize_h', clampedH, NIRI_PRESETS.windowResize, {
            from: startH,
            initialVelocity: vy0,
            snapToPixel: true,
            scaleFactor,
            onUpdate: (h, _p, cp) => {
                if (activeResizes.get(metaWindow) !== state || state.generation !== generation)
                    return;
                state.curH = h;
                updateVisualBlend(state, cp);
            },
            onComplete: () => {
                doneH = true;
                checkAllDone();
            },
        });
    }

    if (doneW && doneH) {
        checkAllDone();
        return true;
    }

    const layoutOptions = {
        preset: NIRI_PRESETS.windowResize,
        ensure: false,
        centerIfOne: false,
    };
    if (customAllocators)
        layoutOptions.customAllocators = customAllocators;
    space.layout(true, layoutOptions);

    const workArea = space.workArea();
    const viewX = space.length === 1
        ? workArea.x + Math.round((workArea.width - clampedW) / 2)
        : Tiling.ensuredX(metaWindow, space);
    Tiling.move_to(space, metaWindow, {
        x: viewX,
        animate: true,
        preset: NIRI_PRESETS.windowResize,
    });

    return true;
}

/**
 * Check whether @metaWindow is currently undergoing a Niri manual resize.
 * @param {Meta.Window} metaWindow
 * @returns {boolean}
 */
export function isWindowResizing(metaWindow) {
    return activeResizes.has(metaWindow);
}

/**
 * Return the active resize target dimensions for @metaWindow, or null if idle.
 * @param {Meta.Window} metaWindow
 * @returns {{ width: number, height: number } | null}
 */
export function getResizeTarget(metaWindow) {
    const state = activeResizes.get(metaWindow);
    return state ? { width: state.targetW, height: state.targetH } : null;
}

/**
 * Enable Niri close and manual resize transitions.
 */
export function enable() {
    enabled = true;
}

/**
 * Synchronously tear down all pending close snapshots, active resizes, and closing wrappers.
 */
export function disable() {
    enabled = false;

    for (const metaWindow of [...pendingCloses.keys()])
        discardPendingClose(metaWindow);
    pendingCloses.clear();

    for (const metaWindow of [...activeResizes.keys()])
        finishResizeState(metaWindow, true, { fromDisable: true });
    activeResizes.clear();

    for (const wrapper of [...activeClosingActors]) {
        activeClosingActors.delete(wrapper);
        NiriDriver.cancelActor(wrapper);
        try {
            if (wrapper.get_parent())
                wrapper.get_parent().remove_child(wrapper);
            wrapper.destroy();
        } catch (e) {
            // Wrapper may already be disposed during Space.destroy()
        }
    }
    activeClosingActors.clear();
}
