import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import * as WindowState from '../core/windowState.js';
import { NIRI_PRESETS } from './math.js';
import { NiriResizeCropEffect } from './shaders.js';
import { driver as NiriDriver, animationsAllowed } from './driver.js';

const MIN_ANIMATED_RESIZE_PX = 10;
const RESIZE_BUFFER_WAIT_MS = 48;
const RESIZE_CROP_EFFECT_NAME = 'papelwm-niri-resize-crop';

let activeResizes = null;
let bridge = null;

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

    const metaWindow = actor.get_meta_window();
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
 * Disconnect and clear tracked signal connections for a resize state,
 * skipping actors that have already been destroyed.
 * @param {object} state
 */
function disconnectStateSignals(state) {
    for (const [obj, id] of state.signalIds) {
        if (obj === state.actor && (state.actorDestroyed || obj.is_destroyed()))
            continue;
        if (obj === state.clone && state.cloneDestroyed)
            continue;
        if (obj === state.overlay && state.overlayDestroyed)
            continue;
        obj.disconnect(id);
    }
    state.signalIds.length = 0;
}

/**
 * Keep the window clone's shade and selection border aligned with the animated resize dimensions.
 * @param {Clutter.Actor|null} clone
 * @param {Meta.Window} metaWindow
 * @param {number} w
 * @param {number} h
 */
export function syncOverlaySelection(clone, metaWindow, w, h) {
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

/**
 * Synchronize the live next-buffer clone geometry and CSD offsets from current window rects.
 * @param {object} state
 */
export function syncNextCloneGeometry(state) {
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

/**
 * Update the resize overlay dimensions, crop ratio, and crossfade alpha for the current frame.
 * @param {object} state
 * @param {number} clampedProgress
 */
export function updateVisualBlend(state, clampedProgress) {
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

/**
 * Clean up an active manual resize transition and restore real actor/clone visibility.
 * @param {Meta.Window} metaWindow
 * @param {boolean} [showRealWindow]
 * @param {object} [options]
 */
export function finishResizeState(metaWindow, showRealWindow = true, { fromDisable = false, skipCloneRestore = false } = {}) {
    const state = activeResizes?.get(metaWindow);
    if (!state)
        return;

    activeResizes.delete(metaWindow);
    WindowState.setResizing(metaWindow, false);

    if (state.waitTimerId) {
        const waitTimerId = state.waitTimerId;
        state.waitTimerId = 0;
        GLib.Source.remove(waitTimerId);
    }
    disconnectStateSignals(state);

    if (!state.overlayDestroyed) {
        NiriDriver.cancelActor(state.overlay);
        state.overlayDestroyed = true;
        const parent = state.overlay.get_parent();
        if (parent)
            parent.remove_child(state.overlay);
        state.overlay.destroy();
    }

    const clone = metaWindow.clone;
    if (!skipCloneRestore && !state.cloneDestroyed && !WindowState.isUnmanaging(metaWindow) &&
        clone && clone.cloneActor) {
        clone.cloneActor.opacity = 255;
        bridge?.syncCloneCsdOffset(metaWindow);
        bridge?.allocateClone(metaWindow);
    }

    if (showRealWindow && !WindowState.isUnmanaging(metaWindow) && state.actor && !state.actor.is_destroyed()) {
        if (fromDisable) {
            bridge?.showWindow(metaWindow);
            return;
        }

        const actual = metaWindow.get_frame_rect();
        metaWindow._targetWidth = actual.width;
        metaWindow._targetHeight = actual.height;
        bridge?.saveFullscreenFrame(metaWindow, true);

        if (state.space && state.space.indexOf(metaWindow) !== -1) {
            if (Math.abs(actual.width - state.targetW) > 1 || Math.abs(actual.height - state.targetH) > 1)
                state.space.layout(true, { preset: NIRI_PRESETS.windowResize });
            state.space.moveDone();
        } else {
            bridge?.showWindow(metaWindow);
        }
    }
}

function runDirectResizeFallback(metaWindow, space, destX, destY, clampedW, clampedH, customAllocators) {
    if (activeResizes?.has(metaWindow))
        finishResizeState(metaWindow, true);
    if (customAllocators && space && space.indexOf(metaWindow) !== -1)
        space.layout(false, { customAllocators });
    else
        metaWindow.move_resize_frame(true, destX, destY, clampedW, clampedH);
}

function evaluateResizeRequest(metaWindow, space, targetW, targetH, options) {
    const {
        cropOnGrow = true,
        targetX = null,
        targetY = null,
        customAllocators = null,
    } = options;

    if (!metaWindow)
        return { eligible: false };

    const oldFrame = metaWindow.get_frame_rect();
    const [clampedW, clampedH] = bridge?.clampTargetRect
        ? bridge.clampTargetRect(metaWindow, targetW, targetH)
        : [Math.round(targetW), Math.round(targetH)];
    const destX = targetX !== null ? Math.round(targetX) : oldFrame.x;
    const destY = targetY !== null ? Math.round(targetY) : oldFrame.y;

    if (!activeResizes || Main.overview.visible || !animationsAllowed() || !space ||
        space.indexOf(metaWindow) === -1 || !metaWindow.allows_resize() ||
        WindowState.isStabilizing(metaWindow) ||
        Boolean(metaWindow.clone && (
            metaWindow.clone.get_transition('opacity') ||
            metaWindow.clone.get_transition('scale-x')
        ))) {
        runDirectResizeFallback(metaWindow, space, destX, destY, clampedW, clampedH, customAllocators);
        return { eligible: false };
    }

    const actor = metaWindow.get_compositor_private();
    const clone = metaWindow.clone;
    if (!actor || actor.is_destroyed() || !clone) {
        runDirectResizeFallback(metaWindow, space, destX, destY, clampedW, clampedH, customAllocators);
        return { eligible: false };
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
        return { eligible: false };
    }

    return {
        eligible: true,
        oldFrame,
        clampedW,
        clampedH,
        destX,
        destY,
        existing,
        startW,
        startH,
        actor,
        clone,
        cropOnGrow,
        customAllocators,
    };
}

function reuseResizeOverlayState(existing, space, startW, startH, clampedW, clampedH, cropOnGrow) {
    // Reuse the live overlay in-place because the real actor is hidden during resize
    const vx0 = NiriDriver.getVelocity(existing.overlay, '_niri_resize_w');
    const vy0 = NiriDriver.getVelocity(existing.overlay, '_niri_resize_h');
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

    return { state: existing, vx0, vy0 };
}

function createResizeOverlayState(metaWindow, actor, clone, space, oldFrame, startW, startH, clampedW, clampedH, cropOnGrow) {
    const prevSnapshot = captureWindowSnapshot(actor);
    if (!prevSnapshot)
        return null;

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

    bridge?.animateWindow(metaWindow);
    clone.cloneActor.opacity = 0;
    clone.add_child(overlay);

    const initBuf = metaWindow.get_buffer_rect();
    const state = {
        metaWindow,
        actor,
        actorDestroyed: false,
        clone,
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

    state.signalIds.push(
        [metaWindow, metaWindow.connect('size-changed', () => state.onBufferEvent?.())],
        [actor, actor.connect('damaged', () => state.onBufferEvent?.())],
        [metaWindow, metaWindow.connect('unmanaging', () => finishResizeState(metaWindow, false))],
        [metaWindow, metaWindow.connect('unmanaged', () => finishResizeState(metaWindow, false))],
        [actor, actor.connect('destroy', () => {
            state.actorDestroyed = true;
            finishResizeState(metaWindow, false);
        })],
        [clone, clone.connect('destroy', () => {
            state.cloneDestroyed = true;
            finishResizeState(metaWindow, false, { skipCloneRestore: true });
        })],
        [overlay, overlay.connect('destroy', () => {
            state.overlayDestroyed = true;
            finishResizeState(metaWindow, false, { skipCloneRestore: true });
        })]
    );

    return state;
}

function armResizeBufferWait(state, destX, destY, clampedW, clampedH) {
    const { metaWindow } = state;
    metaWindow._targetWidth = clampedW;
    metaWindow._targetHeight = clampedH;

    const revealOrSyncNextBuffer = () => {
        if (activeResizes?.get(metaWindow) !== state || state.overlayDestroyed ||
            !state.actor || state.actor.is_destroyed())
            return;

        state.newBufferReady = true;
        syncNextCloneGeometry(state);
        state.nextClone.opacity = 255;
        updateVisualBlend(state, state.lastClampedProgress);
    };

    state.onBufferEvent = () => {
        if (activeResizes?.get(metaWindow) !== state)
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
}

function startResizeSprings(state, startW, startH, clampedW, clampedH, vx0, vy0) {
    const { metaWindow, space } = state;
    const scaleFactor = Main.layoutManager.monitors[space.monitor.index]?.geometry_scale || 1.0;

    let doneW = Math.abs(clampedW - startW) < 1;
    let doneH = Math.abs(clampedH - startH) < 1;
    const generation = ++state.generation;

    const checkAllDone = () => {
        if (activeResizes?.get(metaWindow) !== state || state.generation !== generation)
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
                if (activeResizes?.get(metaWindow) !== state || state.generation !== generation)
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
                if (activeResizes?.get(metaWindow) !== state || state.generation !== generation)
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
        return false;
    }

    return true;
}

function syncNeighborsForResize(metaWindow, space, clampedW, customAllocators) {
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
        : (bridge ? bridge.ensuredX(metaWindow, space) : 0);
    bridge?.move_to(space, metaWindow, {
        x: viewX,
        animate: true,
        preset: NIRI_PRESETS.windowResize,
    });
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
    const req = evaluateResizeRequest(metaWindow, space, targetW, targetH, options);
    if (!req.eligible)
        return false;

    const {
        oldFrame, clampedW, clampedH, destX, destY,
        existing, startW, startH, actor, clone, cropOnGrow, customAllocators,
    } = req;

    let state;
    let vx0 = 0.0;
    let vy0 = 0.0;

    if (existing && !existing.overlayDestroyed) {
        ({ state, vx0, vy0 } = reuseResizeOverlayState(
            existing, space, startW, startH, clampedW, clampedH, cropOnGrow
        ));
    } else {
        if (existing)
            finishResizeState(metaWindow, false);

        state = createResizeOverlayState(
            metaWindow, actor, clone, space, oldFrame, startW, startH, clampedW, clampedH, cropOnGrow
        );
        if (!state) {
            runDirectResizeFallback(metaWindow, space, destX, destY, clampedW, clampedH, customAllocators);
            return false;
        }
    }

    armResizeBufferWait(state, destX, destY, clampedW, clampedH);

    if (startResizeSprings(state, startW, startH, clampedW, clampedH, vx0, vy0))
        syncNeighborsForResize(metaWindow, space, clampedW, customAllocators);

    return true;
}

/**
 * Check whether @metaWindow is currently undergoing a Niri manual resize.
 * @param {Meta.Window} metaWindow
 * @returns {boolean}
 */
export function isWindowResizing(metaWindow) {
    return activeResizes?.has(metaWindow) ?? false;
}

/**
 * Return the active resize target dimensions for @metaWindow, or null if idle.
 * @param {Meta.Window} metaWindow
 * @returns {{ width: number, height: number } | null}
 */
export function getResizeTarget(metaWindow) {
    const state = activeResizes?.get(metaWindow);
    return state ? { width: state.targetW, height: state.targetH } : null;
}

/**
 * Enable Niri manual resize transitions with an injected Tiling/Stabilizer bridge.
 * @param {object} hostBridge
 */
export function enable(hostBridge = null) {
    bridge = hostBridge;
    activeResizes = new Map();
}

/**
 * Synchronously tear down all active resize overlays and clear bridge references.
 */
export function disable() {
    if (activeResizes) {
        for (const metaWindow of [...activeResizes.keys()])
            finishResizeState(metaWindow, true, { fromDisable: true });
        activeResizes.clear();
        activeResizes = null;
    }

    bridge = null;
}
