import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import { getMonitorScaleFactor } from '../shared/lib.js';
import * as WindowState from '../core/windowState.js';
import * as BlurCompat from '../core/blurCompat.js';
import { NIRI_PRESETS } from './math.js';
import { isResizeCommitReady, shouldIgnoreLayoutResize } from './resizeMath.js';
import { createGnomeResizeBackend } from './resizeGnomeBackend.js';
import { driver as NiriDriver, animationsAllowed } from './driver.js';

/**
 * Strategy backend contract for pluggable resize visualizers.
 *
 * Each backend lives isolated in its own module under `niri/`, installs no
 * global Mutter hooks, and stores all per-window state on `ctx.backendState`.
 *
 * @typedef {object} ResizeBackend
 * @property {string} id Unique backend identifier (e.g. `'gnome'`, `'niri'`).
 * @property {(ctx: object) => void} create Initialize actors inside `ctx.overlay` and set `ctx.backendState`.
 * @property {(ctx: object) => void} onBufferReady Called once when the first client commit arrives (or deadline fires).
 * @property {(ctx: object) => void} onBufferUpdated Called on subsequent `size-changed`/`damaged` metric updates.
 * @property {(ctx: object) => void} onRetarget Called when a resize is interrupted and retargeted in-place.
 * @property {(ctx: object, curW: number, curH: number, clampedProgress: number) => void} update Per-frame visual update driven by spring tracks.
 * @property {(ctx: object) => void} destroy Synchronous unconditional cleanup (must release backend resources even if `ctx.overlayDestroyed` is true).
 */

export const DEFAULT_RESIZE_BACKEND = 'gnome';

const BACKEND_FACTORIES = new Map([
    ['gnome', createGnomeResizeBackend],
]);

const MIN_ANIMATED_RESIZE_PX = 10;
const RESIZE_BUFFER_WAIT_MS = 120;

let activeResizes = null;
let bridge = null;
let overviewShowingId = 0;
let activeBackendId = DEFAULT_RESIZE_BACKEND;
let activeBackend = null;

/**
 * Return the list of registered resize backend identifiers.
 * @returns {string[]}
 */
export function getAvailableBackends() {
    return [...BACKEND_FACTORIES.keys()];
}

/**
 * Return the identifier of the currently selected resize backend.
 * @returns {string}
 */
export function getActiveBackendId() {
    return activeBackendId;
}

/**
 * Safely switch the active resize backend at runtime.
 * Synchronously finishes any in-flight resize transitions before swapping.
 * Unknown identifiers fall back to `DEFAULT_RESIZE_BACKEND`.
 * @param {string} backendId
 * @returns {string} Resolved active backend identifier.
 */
export function setResizeBackend(backendId) {
    const resolvedId = BACKEND_FACTORIES.has(backendId)
        ? backendId
        : DEFAULT_RESIZE_BACKEND;
    if (resolvedId === activeBackendId && activeBackend)
        return activeBackendId;

    if (activeResizes) {
        for (const metaWindow of [...activeResizes.keys()])
            finishResizeState(metaWindow, true);
    }

    activeBackendId = resolvedId;
    activeBackend = BACKEND_FACTORIES.get(resolvedId)();
    return activeBackendId;
}

/**
 * Capture an immutable GPU texture snapshot of a stage-attached Meta.WindowActor
 * when mapped directly or while represented by its mapped live Clutter.Clone
 * or Overview WindowPreview container.
 * @param {Meta.WindowActor} actor
 * @param {Clutter.Actor|null} [clone]
 * @param {Clutter.Actor|null} [mappedProxy]
 * @returns {Clutter.Actor|null}
 */
export function captureWindowSnapshot(actor, clone = null, mappedProxy = null) {
    if (!actor || actor.is_destroyed() || actor.get_stage() === null)
        return null;
    if (actor.width <= 0 || actor.height <= 0)
        return null;

    const cloneMapped = Boolean(
        clone && clone.cloneActor &&
        clone.cloneActor.mapped &&
        clone.cloneActor.source === actor
    );
    const proxyMapped = Boolean(mappedProxy && mappedProxy.mapped);
    if (!actor.mapped && !cloneMapped && !proxyMapped)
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

function clearWaitTimer(state) {
    if (!state.waitTimerId)
        return;
    const waitTimerId = state.waitTimerId;
    state.waitTimerId = 0;
    GLib.Source.remove(waitTimerId);
}

function syncHasBlurBackdrop(state) {
    state.hasBlurBackdrop = state.isTiled
        ? BlurCompat.hasActiveBackdrop(state.metaWindow)
        : Boolean(state.floatingBackdrop && !state.floatingBackdropDestroyed);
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
    if (clone.shade?.visible) {
        clone.shade.set_position(-1, -1);
        clone.shade.set_size(w + 2, h + 2);
    }

    if (Settings.prefs.selection_border_size > 0 && clone.first_child?.name === 'selection') {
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
 * Refresh next-buffer frame/buffer sizes and CSD offsets from current window rects.
 * Returns `true` when any metric changed.
 * @param {object} state
 * @returns {boolean}
 */
function syncNextBufferMetrics(state) {
    if (state.overlayDestroyed || !state.actor || state.actor.is_destroyed())
        return false;

    const curFrame = state.metaWindow.get_frame_rect();
    const curBuf = state.metaWindow.get_buffer_rect();
    const nextFrameW = Math.max(1, curFrame.width);
    const nextFrameH = Math.max(1, curFrame.height);
    const nextBufW = Math.max(1, curBuf.width);
    const nextBufH = Math.max(1, curBuf.height);
    const nextCsdOffsetX = curBuf.x - curFrame.x;
    const nextCsdOffsetY = curBuf.y - curFrame.y;

    const changed =
        nextFrameW !== state.nextFrameW ||
        nextFrameH !== state.nextFrameH ||
        nextBufW !== state.nextBufW ||
        nextBufH !== state.nextBufH ||
        nextCsdOffsetX !== state.nextCsdOffsetX ||
        nextCsdOffsetY !== state.nextCsdOffsetY;

    state.nextFrameW = nextFrameW;
    state.nextFrameH = nextFrameH;
    state.nextBufW = nextBufW;
    state.nextBufH = nextBufH;
    state.nextCsdOffsetX = nextCsdOffsetX;
    state.nextCsdOffsetY = nextCsdOffsetY;

    return changed;
}

/**
 * Update overlay chrome/backdrop dimensions and delegate visual updates to the active backend.
 * @param {object} state
 * @param {number} clampedProgress
 */
function syncFrameUi(state, clampedProgress) {
    if (state.overlayDestroyed)
        return;

    state.lastClampedProgress = clampedProgress;
    state.overlay.set_size(state.curW, state.curH);
    if (state.isTiled)
        syncOverlaySelection(state.metaWindow.clone, state.metaWindow, state.curW, state.curH);
    else if (state.floatingBackdrop && !state.floatingBackdropDestroyed)
        BlurCompat.syncOverlayBackdropSize(state.floatingBackdrop, state.curW, state.curH);

    syncHasBlurBackdrop(state);
    state.backend.update(state, state.curW, state.curH, clampedProgress);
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

    clearWaitTimer(state);
    disconnectStateSignals(state);

    // Always tear down backend state first so cleanup invariants run
    // unconditionally on every exit path, even when overlay is already destroyed.
    state.backend.destroy(state);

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
                 Boolean(bridge?.isActiveWorkspace(metaWindow.get_workspace())))) {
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
            if (state.space?.monitor &&
                state.startMonitorIndex === state.space.monitor.index &&
                metaWindow.get_monitor() === state.space.monitor.index) {
                metaWindow._clampedLayoutSize = {
                    monitorIndex: state.space.monitor.index,
                    width: state.targetW,
                    height: state.targetH,
                };
            }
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

        delete metaWindow._clampedLayoutSize;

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

function ensureWindowOnSpaceMonitor(metaWindow, space) {
    // Mutter 51 constrains move_resize_frame() against the window's pre-move
    // monitor before updating it for the target (x, y).
    if (space?.monitor && metaWindow.get_monitor() !== space.monitor.index)
        metaWindow.move_to_monitor(space.monitor.index);
}

function runDirectResizeFallback(metaWindow, space, destX, destY, clampedW, clampedH, customAllocators, fromLayout) {
    if (activeResizes?.has(metaWindow))
        finishResizeState(metaWindow, true);
    if (fromLayout) {
        metaWindow._targetWidth = clampedW;
        metaWindow._targetHeight = clampedH;
    }
    if (!fromLayout && customAllocators && space && space.indexOf(metaWindow) !== -1) {
        space.layout(false, { customAllocators });
    } else if (!WindowState.isStabilizing(metaWindow) &&
        !WindowState.isEndingGrab(metaWindow) &&
        !WindowState.isUnmanaging(metaWindow)) {
        if (space && space.indexOf(metaWindow) !== -1)
            ensureWindowOnSpaceMonitor(metaWindow, space);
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
        shouldIgnoreLayoutResize(existing.targetW, existing.targetH, clampedW, clampedH, MIN_ANIMATED_RESIZE_PX)) {
        return { eligible: false, alreadyActive: true };
    }

    const isTiled = Boolean(space && space.indexOf(metaWindow) !== -1);
    if (!fromLayout && existing && !existing.overlayDestroyed && existing.isTiled === isTiled &&
        Math.abs(clampedW - existing.targetW) <= 1 && Math.abs(clampedH - existing.targetH) <= 1 &&
        (isTiled || (Math.abs(destX - existing.targetX) <= 1 && Math.abs(destY - existing.targetY) <= 1))) {
        return { eligible: false, alreadyActive: true };
    }

    const actor = metaWindow.get_compositor_private();
    const clone = isTiled ? metaWindow.clone : null;
    const actorOpenTransition = Boolean(actor && !actor.is_destroyed() && (
        actor.get_transition('opacity') ||
        actor.get_transition('scale-x')
    ));
    const cloneOpenTransition = Boolean(metaWindow.clone && (
        metaWindow.clone.get_transition('opacity') ||
        metaWindow.clone.get_transition('scale-x')
    ));
    if (!activeResizes || !activeBackend || Main.overview.visible || !animationsAllowed() ||
        (fromLayout && !isTiled) || !metaWindow.allows_resize() ||
        !actor || actor.is_destroyed() || (isTiled && !clone) ||
        WindowState.isStabilizing(metaWindow) ||
        WindowState.isEndingGrab(metaWindow) ||
        WindowState.isUnmanaging(metaWindow) ||
        actorOpenTransition ||
        cloneOpenTransition) {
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
        if (fromLayout) {
            metaWindow._targetWidth = clampedW;
            metaWindow._targetHeight = clampedH;
        }
        if (!fromLayout && customAllocators && isTiled) {
            space.layout(true, { preset: NIRI_PRESETS.windowResize, customAllocators });
        } else if (!fromLayout || oldFrame.width !== clampedW || oldFrame.height !== clampedH || existing) {
            if (isTiled)
                ensureWindowOnSpaceMonitor(metaWindow, space);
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

    const prevTargetW = existing.targetW;
    const prevTargetH = existing.targetH;
    existing.supersededW = prevTargetW;
    existing.supersededH = prevTargetH;
    clearWaitTimer(existing);

    existing.space = space;
    existing.startMonitorIndex = existing.metaWindow.get_monitor();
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
    existing.progressW = 0.0;
    existing.progressH = 0.0;

    if (existing.springsStarted && !existing.retargetCommitPending) {
        const preparedBlurSnapshot = BlurCompat.prepareResizeSnapshot(existing.metaWindow);
        const freshSnapshot = captureWindowSnapshot(
            existing.actor,
            existing.clone,
            existing.backendState?.nextClone ?? null
        );
        if (freshSnapshot) {
            const curFrame = existing.metaWindow.get_frame_rect();
            const curBuf = existing.metaWindow.get_buffer_rect();
            existing.prevSnapshot = freshSnapshot;
            existing.prevFrameW = Math.max(1, curFrame.width);
            existing.prevFrameH = Math.max(1, curFrame.height);
            existing.prevBufW = Math.max(1, curBuf.width);
            existing.prevBufH = Math.max(1, curBuf.height);
            existing.prevCsdOffsetX = curBuf.x - curFrame.x;
            existing.prevCsdOffsetY = curBuf.y - curFrame.y;
            existing.preRequestW = curFrame.width;
            existing.preRequestH = curFrame.height;
            existing.retargetCommitPending = true;
        } else if (preparedBlurSnapshot) {
            BlurCompat.restoreResizeSnapshot(existing.metaWindow);
        }
    }

    if (existing.isTiled) {
        BlurCompat.activateBackdrop(existing.metaWindow);
        BlurCompat.syncBackdropSize(existing.metaWindow, startW, startH);
    } else if (existing.floatingBackdrop && !existing.floatingBackdropDestroyed) {
        BlurCompat.syncOverlayBackdropSize(existing.floatingBackdrop, startW, startH);
    }
    syncHasBlurBackdrop(existing);
    existing.backend.onRetarget(existing);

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
    const prevFrameW = Math.max(1, oldFrame.width);
    const prevFrameH = Math.max(1, oldFrame.height);
    const prevBufW = Math.max(1, initBuf.width);
    const prevBufH = Math.max(1, initBuf.height);
    const prevCsdOffsetX = initBuf.x - oldFrame.x;
    const prevCsdOffsetY = initBuf.y - oldFrame.y;

    const state = {
        metaWindow,
        actor,
        actorDestroyed: false,
        clone,
        space,
        startMonitorIndex: metaWindow.get_monitor(),
        isTiled,
        overlay,
        overlayDestroyed: false,
        cloneDestroyed: false,
        floatingBackdrop,
        floatingBackdropDestroyed: false,
        hasBlurBackdrop: false,
        backend: activeBackend,
        backendState: null,
        prevSnapshot,
        prevFrameW,
        prevFrameH,
        prevBufW,
        prevBufH,
        prevCsdOffsetX,
        prevCsdOffsetY,
        nextFrameW: prevFrameW,
        nextFrameH: prevFrameH,
        nextBufW: prevBufW,
        nextBufH: prevBufH,
        nextCsdOffsetX: prevCsdOffsetX,
        nextCsdOffsetY: prevCsdOffsetY,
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
        preRequestW: oldFrame.width,
        preRequestH: oldFrame.height,
        newBufferReady: false,
        springsStarted: false,
        retargetCommitPending: false,
        supersededW: null,
        supersededH: null,
        pendingSyncNeighbors: false,
        pendingCustomAllocators: null,
        progressW: 1.0,
        progressH: 1.0,
        lastClampedProgress: 0.0,
        cropOnGrow,
        fromLayout,
        growing: clampedW >= startW && clampedH >= startH,
        signalIds: [],
        waitTimerId: 0,
        generation: 0,
        onBufferEvent: null,
    };
    syncHasBlurBackdrop(state);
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
                state.hasBlurBackdrop = false;
            })]
        );
    }

    // Initialize backend AFTER state registration and signal hooks so any teardown
    // path is guaranteed to run cleanly.
    state.backend.create(state);

    return state;
}

function getCombinedProgress(state, doneW, doneH) {
    if (!doneW && !doneH)
        return Math.min(state.progressW, state.progressH);
    if (!doneW)
        return state.progressW;
    if (!doneH)
        return state.progressH;
    return 1.0;
}

function startResizeSprings(state, startW, startH, clampedW, clampedH, startX, startY, destX, destY, vx0, vy0, vPosX0, vPosY0) {
    const { metaWindow, space } = state;
    const monitorIndex = space ? space.monitor.index : metaWindow.get_monitor();
    const scaleFactor = getMonitorScaleFactor(monitorIndex, Main.layoutManager.monitors);

    let doneW = Math.abs(clampedW - startW) < 1;
    let doneH = Math.abs(clampedH - startH) < 1;
    let doneX = state.isTiled || Math.abs(destX - startX) < 1;
    let doneY = state.isTiled || Math.abs(destY - startY) < 1;
    state.progressW = doneW ? 1.0 : 0.0;
    state.progressH = doneH ? 1.0 : 0.0;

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
                state.progressW = cp;
                // _niri_resize_h is always registered after _niri_resize_w on state.overlay and
                // runs later in the same _tick(), so let it flush syncFrameUi once with both axes.
                if (!NiriDriver.isAnimating(state.overlay, '_niri_resize_h'))
                    syncFrameUi(state, getCombinedProgress(state, doneW, doneH));
            },
            onComplete: () => {
                doneW = true;
                state.progressW = 1.0;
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
                state.progressH = cp;
                syncFrameUi(state, getCombinedProgress(state, doneW, doneH));
            },
            onComplete: () => {
                doneH = true;
                state.progressH = 1.0;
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

    const hasMoveTo = Boolean(bridge?.move_to);
    const layoutOptions = {
        preset: NIRI_PRESETS.windowResize,
        ensure: false,
        centerIfOne: false,
        skipMoveDone: hasMoveTo,
    };
    if (customAllocators)
        layoutOptions.customAllocators = customAllocators;
    space.layout(true, layoutOptions);

    if (!hasMoveTo)
        return;

    const workArea = space.workArea();
    const viewX = space.length === 1
        ? workArea.x + Math.round((workArea.width - clampedW) / 2)
        : (bridge ? bridge.ensuredX(metaWindow, space) : 0);
    bridge.move_to(space, metaWindow, {
        x: viewX,
        animate: true,
        preset: NIRI_PRESETS.windowResize,
    });
}

function ensureBufferEventListener(state) {
    const { metaWindow } = state;
    state.onBufferEvent = () => {
        if (activeResizes?.get(metaWindow) !== state || state.overlayDestroyed ||
            !state.actor || state.actor.is_destroyed())
            return;

        if (!state.springsStarted) {
            const curFrame = metaWindow.get_frame_rect();
            if (isResizeCommitReady(
                state.preRequestW,
                state.preRequestH,
                curFrame.width,
                curFrame.height,
                state.targetW,
                state.targetH,
                4,
                state.supersededW,
                state.supersededH
            )) {
                launchPendingTransition(state);
            }
            return;
        }

        if (state.retargetCommitPending) {
            const curFrame = metaWindow.get_frame_rect();
            if (isResizeCommitReady(
                state.preRequestW,
                state.preRequestH,
                curFrame.width,
                curFrame.height,
                state.targetW,
                state.targetH,
                4,
                state.supersededW,
                state.supersededH
            )) {
                launchRetargetCommit(state);
            }
            return;
        }

        // Keep reacting to subsequent commits/two-stage resizes (no post-deadline dead zone)
        if (syncNextBufferMetrics(state))
            state.backend.onBufferUpdated(state);
    };
}

function launchRetargetCommit(state) {
    const { metaWindow } = state;
    if (activeResizes?.get(metaWindow) !== state || state.overlayDestroyed || !state.retargetCommitPending)
        return;

    clearWaitTimer(state);
    state.retargetCommitPending = false;
    state.supersededW = null;
    state.supersededH = null;

    syncNextBufferMetrics(state);
    state.backend.onBufferReady(state);
}

function launchPendingTransition(state) {
    const { metaWindow } = state;
    if (activeResizes?.get(metaWindow) !== state || state.overlayDestroyed || state.springsStarted)
        return;

    clearWaitTimer(state);
    state.newBufferReady = true;
    state.springsStarted = true;
    state.supersededW = null;
    state.supersededH = null;

    syncNextBufferMetrics(state);
    state.backend.onBufferReady(state);

    const started = startResizeSprings(
        state,
        state.startW,
        state.startH,
        state.targetW,
        state.targetH,
        state.curX,
        state.curY,
        state.targetX,
        state.targetY,
        0.0,
        0.0,
        0.0,
        0.0
    );

    if (started && state.pendingSyncNeighbors) {
        state.pendingSyncNeighbors = false;
        const allocs = state.pendingCustomAllocators;
        state.pendingCustomAllocators = null;
        syncNeighborsForResize(metaWindow, state.space, state.targetW, allocs);
    }
}

function armPendingResizeCommit(state, destX, destY, clampedW, clampedH, customAllocators, fromLayout) {
    const { metaWindow, isTiled } = state;
    const preFrame = metaWindow.get_frame_rect();
    state.preRequestW = preFrame.width;
    state.preRequestH = preFrame.height;
    state.pendingSyncNeighbors = !fromLayout && isTiled;
    state.pendingCustomAllocators = customAllocators;

    metaWindow._targetWidth = clampedW;
    metaWindow._targetHeight = clampedH;

    ensureBufferEventListener(state);
    if (state.isTiled)
        ensureWindowOnSpaceMonitor(metaWindow, state.space);
    state.startMonitorIndex = metaWindow.get_monitor();
    metaWindow.move_resize_frame(true, destX, destY, clampedW, clampedH);

    clearWaitTimer(state);
    // Guard against synchronous commits (e.g. XWayland) that already launched springs
    if (activeResizes?.get(metaWindow) === state && !state.springsStarted) {
        state.waitTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RESIZE_BUFFER_WAIT_MS, () => {
            state.waitTimerId = 0;
            launchPendingTransition(state);
            return GLib.SOURCE_REMOVE;
        });
    }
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

    // Phase 1 (fresh start or double-tap before first commit): hold stable snapshot until
    // the client commits the new buffer (or the safety deadline fires), then launch springs.
    if (!state.springsStarted) {
        armPendingResizeCommit(state, destX, destY, clampedW, clampedH, customAllocators, fromLayout);
        return true;
    }

    // Phase 2 (mid-flight retarget): preserve C1 spring velocity immediately while keeping
    // the buffer listener alive to absorb subsequent commits dynamically.
    metaWindow._targetWidth = clampedW;
    metaWindow._targetHeight = clampedH;
    ensureBufferEventListener(state);
    if (isTiled)
        ensureWindowOnSpaceMonitor(metaWindow, space);
    state.startMonitorIndex = metaWindow.get_monitor();
    metaWindow.move_resize_frame(true, destX, destY, clampedW, clampedH);

    const started = startResizeSprings(
        state, startW, startH, clampedW, clampedH, startX, startY, destX, destY, vx0, vy0, vPosX0, vPosY0
    );
    if (started && activeResizes?.get(metaWindow) === state && state.retargetCommitPending) {
        const afterFrame = metaWindow.get_frame_rect();
        if (isResizeCommitReady(
            state.preRequestW,
            state.preRequestH,
            afterFrame.width,
            afterFrame.height,
            clampedW,
            clampedH,
            4,
            state.supersededW,
            state.supersededH
        )) {
            launchRetargetCommit(state);
        } else {
            clearWaitTimer(state);
            state.waitTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RESIZE_BUFFER_WAIT_MS, () => {
                state.waitTimerId = 0;
                launchRetargetCommit(state);
                return GLib.SOURCE_REMOVE;
            });
        }
    }
    if (started && !fromLayout && isTiled)
        syncNeighborsForResize(metaWindow, space, clampedW, customAllocators);

    return started;
}

/**
 * Animate a manual resize (width/height cycle, increment, or column maximize) using
 * the active pluggable resize backend and synchronized spring neighbors.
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
    const factory = BACKEND_FACTORIES.get(activeBackendId) ?? BACKEND_FACTORIES.get(DEFAULT_RESIZE_BACKEND);
    if (!BACKEND_FACTORIES.has(activeBackendId))
        activeBackendId = DEFAULT_RESIZE_BACKEND;
    activeBackend = factory();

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

    activeBackend = null;
    bridge = null;
}
