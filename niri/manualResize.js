import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import * as WindowState from '../core/windowState.js';
import * as BlurCompat from '../core/blurCompat.js';
import { NIRI_PRESETS } from './math.js';
import { NiriResizeCropEffect } from './shaders.js';
import { driver as NiriDriver, animationsAllowed } from './driver.js';

const MIN_ANIMATED_RESIZE_PX = 10;
const RESIZE_BUFFER_WAIT_MS = 48;
const RESIZE_CROP_EFFECT_NAME = 'papelwm-niri-resize-crop';

let activeResizes = null;
let bridge = null;
let overviewShowingId = 0;

/**
 * Capture an immutable GPU texture snapshot of a stage-attached Meta.WindowActor
 * when mapped directly or while represented by its mapped live Clutter.Clone.
 * @param {Meta.WindowActor} actor
 * @param {Clutter.Actor|null} [clone]
 * @returns {Clutter.Actor|null}
 */
export function captureWindowSnapshot(actor, clone = null) {
    if (!actor || actor.is_destroyed() || actor.get_stage() === null)
        return null;
    if (actor.width <= 0 || actor.height <= 0)
        return null;

    const cloneMapped = Boolean(
        clone && clone.cloneActor &&
        clone.cloneActor.mapped &&
        clone.cloneActor.source === actor
    );
    if (!actor.mapped && !cloneMapped)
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
        if (obj === state.floatingBackdrop && state.floatingBackdropDestroyed)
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

    BlurCompat.syncBackdropSize(metaWindow, w, h);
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
    if (state.isTiled)
        syncOverlaySelection(state.metaWindow.clone, state.metaWindow, state.curW, state.curH);
    else if (state.floatingBackdrop && !state.floatingBackdropDestroyed)
        BlurCompat.syncOverlayBackdropSize(state.floatingBackdrop, state.curW, state.curH);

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
        const hasBlurBackdrop = state.isTiled
            ? BlurCompat.hasActiveBackdrop(state.metaWindow)
            : Boolean(state.floatingBackdrop && !state.floatingBackdropDestroyed);
        state.prevSnapshot.opacity = (state.keepNextVisible || hasBlurBackdrop)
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
    if (!showRealWindow || fromDisable || !state.isTiled)
        BlurCompat.deactivateBackdrop(metaWindow);

    const clone = metaWindow.clone;
    if (!skipCloneRestore && !state.cloneDestroyed && !WindowState.isUnmanaging(metaWindow) &&
        clone && clone.cloneActor) {
        clone.cloneActor.opacity = 255;
        bridge?.syncCloneCsdOffset(metaWindow);
        bridge?.allocateClone(metaWindow);
    }

    if (!showRealWindow && !fromDisable && metaWindow.fullscreen && !state.isTiled &&
        !WindowState.isUnmanaging(metaWindow) && state.actor && !state.actor.is_destroyed()) {
        bridge?.showWindow(metaWindow);
    }

    if (showRealWindow && !WindowState.isUnmanaging(metaWindow) && state.actor && !state.actor.is_destroyed()) {
        if (fromDisable) {
            if (!metaWindow.minimized &&
                (metaWindow.is_on_all_workspaces() ||
                 metaWindow.get_workspace() === global.workspace_manager.get_active_workspace())) {
                bridge?.showWindow(metaWindow);
            }
            return;
        }

        const wasFullscreenLocked = Boolean(metaWindow._fullscreen_lock);
        if (!metaWindow.fullscreen) {
            if (wasFullscreenLocked)
                state.space?.enableWindowPositionBar();
            delete metaWindow._fullscreen_lock;
        }

        const actual = metaWindow.get_frame_rect();
        const sizeMismatch = Math.abs(actual.width - state.targetW) > 1 ||
            Math.abs(actual.height - state.targetH) > 1;

        if (state.fromLayout && sizeMismatch) {
            // Preserve the requested layout target so clients that clamp or reject
            // a sibling resize do not re-trigger an infinite layout animation loop.
            metaWindow._targetWidth = state.targetW;
            metaWindow._targetHeight = state.targetH;
            if (!metaWindow.fullscreen && !wasFullscreenLocked)
                bridge?.saveFullscreenFrame(metaWindow, true);

            if (state.space && state.space.indexOf(metaWindow) !== -1) {
                if (actual.width !== state.startW || actual.height !== state.startH)
                    state.space.layout(true, { preset: NIRI_PRESETS.windowResize, animateResizes: false });
                state.space.moveDone();
            } else {
                bridge?.showWindow(metaWindow);
            }
            return;
        }

        const isTiled = Boolean(state.space && state.space.indexOf(metaWindow) !== -1);
        metaWindow._targetWidth = actual.width;
        metaWindow._targetHeight = actual.height;
        if (!metaWindow.fullscreen && !wasFullscreenLocked)
            bridge?.saveFullscreenFrame(metaWindow, isTiled);

        if (isTiled) {
            if (sizeMismatch)
                state.space.layout(true, { preset: NIRI_PRESETS.windowResize });
            state.space.moveDone();
        } else {
            bridge?.showWindow(metaWindow);
        }
    }
}

function runDirectResizeFallback(metaWindow, space, destX, destY, clampedW, clampedH, customAllocators, fromLayout) {
    if (activeResizes?.has(metaWindow))
        finishResizeState(metaWindow, true);
    if (!fromLayout && customAllocators && space && space.indexOf(metaWindow) !== -1) {
        space.layout(false, { customAllocators });
    } else if (!WindowState.isStabilizing(metaWindow) &&
        !WindowState.isEndingGrab(metaWindow) &&
        !WindowState.isUnmanaging(metaWindow)) {
        metaWindow.move_resize_frame(true, destX, destY, clampedW, clampedH);
    }
}

function evaluateResizeRequest(metaWindow, space, targetW, targetH, options) {
    const {
        cropOnGrow = true,
        targetX = null,
        targetY = null,
        customAllocators = null,
        fromLayout = false,
    } = options;

    if (!metaWindow)
        return { eligible: false, alreadyActive: false };

    const oldFrame = metaWindow.get_frame_rect();
    const [clampedW, clampedH] = bridge?.clampTargetRect
        ? bridge.clampTargetRect(metaWindow, targetW, targetH)
        : [Math.round(targetW), Math.round(targetH)];
    const destX = targetX !== null ? Math.round(targetX) : oldFrame.x;
    const destY = targetY !== null ? Math.round(targetY) : oldFrame.y;

    const existing = activeResizes?.get(metaWindow) ?? null;
    if (fromLayout && existing && !existing.overlayDestroyed &&
        clampedW === existing.targetW && clampedH === existing.targetH) {
        return { eligible: false, alreadyActive: true };
    }

    const isTiled = Boolean(space && space.indexOf(metaWindow) !== -1);
    const cloneOpenTransition = Boolean(metaWindow.clone && (
        metaWindow.clone.get_transition('opacity') ||
        metaWindow.clone.get_transition('scale-x')
    ));
    if (!activeResizes || Main.overview.visible || !animationsAllowed() ||
        (fromLayout && !isTiled) || !metaWindow.allows_resize() ||
        WindowState.isStabilizing(metaWindow) ||
        WindowState.isEndingGrab(metaWindow) ||
        WindowState.isUnmanaging(metaWindow) ||
        cloneOpenTransition) {
        runDirectResizeFallback(metaWindow, space, destX, destY, clampedW, clampedH, customAllocators, fromLayout);
        return { eligible: false, alreadyActive: false };
    }

    const actor = metaWindow.get_compositor_private();
    const clone = isTiled ? metaWindow.clone : null;
    if (!actor || actor.is_destroyed() || (isTiled && !clone)) {
        runDirectResizeFallback(metaWindow, space, destX, destY, clampedW, clampedH, customAllocators, fromLayout);
        return { eligible: false, alreadyActive: false };
    }

    const startW = existing ? existing.curW : oldFrame.width;
    const startH = existing ? existing.curH : oldFrame.height;
    const startX = existing ? existing.curX : oldFrame.x;
    const startY = existing ? existing.curY : oldFrame.y;
    const dw = Math.abs(clampedW - startW);
    const dh = Math.abs(clampedH - startH);

    if (dw <= MIN_ANIMATED_RESIZE_PX && dh <= MIN_ANIMATED_RESIZE_PX) {
        if (existing)
            finishResizeState(metaWindow, true);
        if (!fromLayout && customAllocators && isTiled) {
            space.layout(true, { preset: NIRI_PRESETS.windowResize, customAllocators });
        } else if (!fromLayout || oldFrame.width !== clampedW || oldFrame.height !== clampedH || existing) {
            metaWindow.move_resize_frame(true, destX, destY, clampedW, clampedH);
        }
        return { eligible: false, alreadyActive: false };
    }

    return {
        eligible: true,
        alreadyActive: false,
        oldFrame,
        clampedW,
        clampedH,
        destX,
        destY,
        existing,
        isTiled,
        startW,
        startH,
        startX,
        startY,
        actor,
        clone,
        cropOnGrow,
        customAllocators,
        fromLayout,
    };
}

function reuseResizeOverlayState(existing, space, startW, startH, clampedW, clampedH, destX, destY, cropOnGrow, fromLayout) {
    // Reuse the live overlay in-place because the real actor is hidden during resize
    const vx0 = NiriDriver.getVelocity(existing.overlay, '_niri_resize_w');
    const vy0 = NiriDriver.getVelocity(existing.overlay, '_niri_resize_h');
    const vPosX0 = existing.isTiled ? 0.0 : NiriDriver.getVelocity(existing.overlay, '_niri_resize_x');
    const vPosY0 = existing.isTiled ? 0.0 : NiriDriver.getVelocity(existing.overlay, '_niri_resize_y');
    NiriDriver.cancelActor(existing.overlay);

    existing.space = space;
    existing.startW = startW;
    existing.startH = startH;
    existing.targetW = clampedW;
    existing.targetH = clampedH;
    existing.targetX = destX;
    existing.targetY = destY;
    existing.cropOnGrow = cropOnGrow;
    existing.fromLayout = fromLayout;
    existing.growing = clampedW >= startW && clampedH >= startH;
    existing.lastClampedProgress = 0.0;
    if (existing.newBufferReady)
        existing.keepNextVisible = true;
    if (existing.isTiled) {
        BlurCompat.activateBackdrop(existing.metaWindow);
        BlurCompat.syncBackdropSize(existing.metaWindow, startW, startH);
    } else if (existing.floatingBackdrop && !existing.floatingBackdropDestroyed) {
        BlurCompat.syncOverlayBackdropSize(existing.floatingBackdrop, startW, startH);
    }

    return { state: existing, vx0, vy0, vPosX0, vPosY0 };
}

function createResizeOverlayState(
    metaWindow, actor, clone, space, oldFrame,
    startW, startH, clampedW, clampedH,
    isTiled, startX, startY, destX, destY,
    cropOnGrow, fromLayout = false
) {
    if (actor.mapped)
        actor.remove_clip();

    const preparedBlurSnapshot = BlurCompat.prepareResizeSnapshot(metaWindow);
    const prevSnapshot = captureWindowSnapshot(actor, metaWindow.clone ?? null);
    if (!prevSnapshot) {
        if (preparedBlurSnapshot)
            BlurCompat.restoreResizeSnapshot(metaWindow);
        return null;
    }

    WindowState.setResizing(metaWindow, true);

    const overlay = new Clutter.Actor({
        x: isTiled ? 0 : startX,
        y: isTiled ? 0 : startY,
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

    let floatingBackdrop = null;
    if (isTiled) {
        bridge?.animateWindow(metaWindow);
        BlurCompat.syncBackdropSize(metaWindow, startW, startH);
        clone.cloneActor.opacity = 0;
        clone.add_child(overlay);
    } else {
        floatingBackdrop = BlurCompat.createOverlayBackdrop(metaWindow, overlay, startW, startH);
        if (preparedBlurSnapshot && !floatingBackdrop)
            BlurCompat.restoreResizeSnapshot(metaWindow);
        if (metaWindow.clone?.cloneActor)
            metaWindow.clone.cloneActor.opacity = 0;
        if (actor.get_parent() === global.window_group)
            global.window_group.insert_child_above(overlay, actor);
        else
            Main.uiGroup.insert_child_above(overlay, global.window_group);
        actor.hide();
    }

    const initBuf = metaWindow.get_buffer_rect();
    const state = {
        metaWindow,
        actor,
        actorDestroyed: false,
        clone,
        space,
        isTiled,
        overlay,
        overlayDestroyed: false,
        cloneDestroyed: false,
        floatingBackdrop,
        floatingBackdropDestroyed: false,
        prevSnapshot,
        nextClone,
        nextCropEffect,
        startW,
        startH,
        targetW: clampedW,
        targetH: clampedH,
        targetX: destX,
        targetY: destY,
        curW: startW,
        curH: startH,
        curX: startX,
        curY: startY,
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
        fromLayout,
        growing: clampedW >= startW && clampedH >= startH,
        signalIds: [],
        waitTimerId: 0,
        generation: 0,
        onBufferEvent: null,
    };
    activeResizes.set(metaWindow, state);

    state.signalIds.push(
        [metaWindow, metaWindow.connect('size-changed', () => {
            if (state.onBufferEvent)
                state.onBufferEvent();
        })],
        [actor, actor.connect('damaged', () => {
            if (state.onBufferEvent)
                state.onBufferEvent();
        })],
        [metaWindow, metaWindow.connect('notify::minimized', () => {
            if (metaWindow.minimized)
                finishResizeState(metaWindow, false);
        })],
        [metaWindow, metaWindow.connect('notify::fullscreen', () => {
            finishResizeState(metaWindow, !metaWindow.fullscreen);
        })],
        [metaWindow, metaWindow.connect('unmanaging', () => finishResizeState(metaWindow, false))],
        [metaWindow, metaWindow.connect('unmanaged', () => finishResizeState(metaWindow, false))],
        [actor, actor.connect('destroy', () => {
            state.actorDestroyed = true;
            finishResizeState(metaWindow, false);
        })],
        [overlay, overlay.connect('destroy', () => {
            state.overlayDestroyed = true;
            finishResizeState(metaWindow, false, { skipCloneRestore: true });
        })]
    );
    if (isTiled) {
        state.signalIds.push(
            [clone, clone.connect('destroy', () => {
                state.cloneDestroyed = true;
                finishResizeState(metaWindow, false, { skipCloneRestore: true });
            })]
        );
    } else if (floatingBackdrop) {
        state.signalIds.push(
            [floatingBackdrop, floatingBackdrop.connect('destroy', () => {
                state.floatingBackdropDestroyed = true;
                state.floatingBackdrop = null;
            })]
        );
    }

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
            updateVisualBlend(state, state.lastClampedProgress);
            if (Math.abs(curFrame.width - state.targetW) <= 4 &&
                Math.abs(curFrame.height - state.targetH) <= 4 &&
                state.waitTimerId) {
                const waitTimerId = state.waitTimerId;
                state.waitTimerId = 0;
                GLib.Source.remove(waitTimerId);
            }
            return;
        }

        if (!state.newBufferReady &&
            Math.abs(curFrame.width - state.targetW) <= 4 &&
            Math.abs(curFrame.height - state.targetH) <= 4) {
            if (state.waitTimerId) {
                const waitTimerId = state.waitTimerId;
                state.waitTimerId = 0;
                GLib.Source.remove(waitTimerId);
            }
            revealOrSyncNextBuffer();
        }
    };

    metaWindow.move_resize_frame(true, destX, destY, clampedW, clampedH);

    if (state.waitTimerId) {
        const prevTimerId = state.waitTimerId;
        state.waitTimerId = 0;
        GLib.Source.remove(prevTimerId);
    }
    state.waitTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RESIZE_BUFFER_WAIT_MS, () => {
        state.waitTimerId = 0;
        revealOrSyncNextBuffer();
        return GLib.SOURCE_REMOVE;
    });
}

function startResizeSprings(state, startW, startH, clampedW, clampedH, startX, startY, destX, destY, vx0, vy0, vPosX0, vPosY0) {
    const { metaWindow, space } = state;
    const monitorIndex = space ? space.monitor.index : metaWindow.get_monitor();
    const scaleFactor = Main.layoutManager.monitors[monitorIndex]?.geometry_scale || 1.0;

    let doneW = Math.abs(clampedW - startW) < 1;
    let doneH = Math.abs(clampedH - startH) < 1;
    let doneX = state.isTiled || Math.abs(destX - startX) < 1;
    let doneY = state.isTiled || Math.abs(destY - startY) < 1;
    if (doneW)
        state.curW = clampedW;
    if (doneH)
        state.curH = clampedH;
    if (!state.isTiled) {
        if (doneX) {
            state.curX = destX;
            state.overlay.x = destX;
        }
        if (doneY) {
            state.curY = destY;
            state.overlay.y = destY;
        }
    }
    const generation = ++state.generation;

    const checkAllDone = () => {
        if (activeResizes?.get(metaWindow) !== state || state.generation !== generation)
            return;
        if (doneW && doneH && doneX && doneY)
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

    if (!doneX) {
        NiriDriver.animateSpring(state.overlay, '_niri_resize_x', destX, NIRI_PRESETS.windowResize, {
            from: startX,
            initialVelocity: vPosX0,
            snapToPixel: true,
            scaleFactor,
            onUpdate: x => {
                if (activeResizes?.get(metaWindow) !== state || state.generation !== generation)
                    return;
                state.curX = x;
                state.overlay.x = x;
            },
            onComplete: () => {
                doneX = true;
                checkAllDone();
            },
        });
    }

    if (!doneY) {
        NiriDriver.animateSpring(state.overlay, '_niri_resize_y', destY, NIRI_PRESETS.windowResize, {
            from: startY,
            initialVelocity: vPosY0,
            snapToPixel: true,
            scaleFactor,
            onUpdate: y => {
                if (activeResizes?.get(metaWindow) !== state || state.generation !== generation)
                    return;
                state.curY = y;
                state.overlay.y = y;
            },
            onComplete: () => {
                doneY = true;
                checkAllDone();
            },
        });
    }

    if (doneW && doneH && doneX && doneY) {
        checkAllDone();
        return false;
    }

    return true;
}

function syncNeighborsForResize(metaWindow, space, clampedW, customAllocators) {
    if (!space || space.indexOf(metaWindow) === -1)
        return;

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

function startWindowResizeTransition(metaWindow, space, targetW, targetH, options = {}) {
    const req = evaluateResizeRequest(metaWindow, space, targetW, targetH, options);
    if (!req.eligible)
        return req.alreadyActive;

    const {
        oldFrame, clampedW, clampedH, destX, destY,
        existing, isTiled, startW, startH, startX, startY,
        actor, clone, cropOnGrow, customAllocators, fromLayout,
    } = req;

    let state;
    let vx0 = 0.0;
    let vy0 = 0.0;
    let vPosX0 = 0.0;
    let vPosY0 = 0.0;

    if (existing && !existing.overlayDestroyed && existing.isTiled === isTiled) {
        ({ state, vx0, vy0, vPosX0, vPosY0 } = reuseResizeOverlayState(
            existing, space, startW, startH, clampedW, clampedH, destX, destY, cropOnGrow, fromLayout
        ));
    } else {
        if (existing)
            finishResizeState(metaWindow, existing.isTiled !== isTiled);

        state = createResizeOverlayState(
            metaWindow, actor, clone, space, oldFrame,
            startW, startH, clampedW, clampedH,
            isTiled, startX, startY, destX, destY,
            cropOnGrow, fromLayout
        );
        if (!state) {
            runDirectResizeFallback(metaWindow, space, destX, destY, clampedW, clampedH, customAllocators, fromLayout);
            return false;
        }
    }

    armResizeBufferWait(state, destX, destY, clampedW, clampedH);

    const started = startResizeSprings(
        state, startW, startH, clampedW, clampedH, startX, startY, destX, destY, vx0, vy0, vPosX0, vPosY0
    );
    if (started && !fromLayout && isTiled)
        syncNeighborsForResize(metaWindow, space, clampedW, customAllocators);

    return started;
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
    if (metaWindow)
        delete metaWindow.preferredWidth;
    return startWindowResizeTransition(metaWindow, space, targetW, targetH, {
        ...options,
        fromLayout: false,
    });
}

/**
 * Animate a layout-driven sibling resize without recursively triggering neighbor layout.
 * @param {Meta.Window} metaWindow
 * @param {object} space
 * @param {number} targetW
 * @param {number} targetH
 * @param {object} [options]
 * @returns {boolean}
 */
export function animateLayoutResize(metaWindow, space, targetW, targetH, options = {}) {
    return startWindowResizeTransition(metaWindow, space, targetW, targetH, {
        ...options,
        fromLayout: true,
        customAllocators: null,
    });
}

/**
 * Cancel an active resize overlay for @metaWindow if one exists.
 * @param {Meta.Window} metaWindow
 * @param {boolean} [showRealWindow]
 */
export function cancelWindowResize(metaWindow, showRealWindow = false) {
    if (activeResizes?.has(metaWindow))
        finishResizeState(metaWindow, showRealWindow);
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
    if (overviewShowingId) {
        Main.overview.disconnect(overviewShowingId);
        overviewShowingId = 0;
    }

    bridge = hostBridge;
    activeResizes = new Map();
    overviewShowingId = Main.overview.connect('showing', () => {
        if (!activeResizes)
            return;
        for (const [metaWindow, state] of [...activeResizes.entries()])
            finishResizeState(metaWindow, !state.isTiled);
    });
}

/**
 * Synchronously tear down all active resize overlays and clear bridge references.
 */
export function disable() {
    if (overviewShowingId) {
        Main.overview.disconnect(overviewShowingId);
        overviewShowingId = 0;
    }

    if (activeResizes) {
        for (const metaWindow of [...activeResizes.keys()])
            finishResizeState(metaWindow, true, { fromDisable: true });
        activeResizes.clear();
        activeResizes = null;
    }

    bridge = null;
}
