import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import * as WindowState from '../core/windowState.js';
import * as BlurCompat from '../core/blurCompat.js';
import { SPRING_PRESETS } from './math.js';
import { isAnimatedResizeDelta, shouldIgnoreLayoutResize } from './resizeMath.js';
import { createGnomeResizeBackend } from './resizeGnomeBackend.js';
import { animationsAllowed } from './driver.js';
import {
    MIN_ANIMATED_RESIZE_PX,
    applyPrevSnapshotMetrics,
    armPendingCommit,
    armPendingRetargetCommit,
    captureWindowSnapshot,
    completeInitialCommit,
    completeRetargetCommit,
    connectResizeLifecycleSignals,
    connectSessionSignal,
    createResizeSessionState,
    markObjectDestroyed,
    retargetResizeSession,
    setBufferEventListener,
    startResizeSessionSprings,
    syncResizeFrameUi,
    teardownResizeSession,
} from './resizeSession.js';

export { captureWindowSnapshot } from './resizeSession.js';

export const DEFAULT_RESIZE_BACKEND = 'gnome';

const BACKEND_FACTORIES = new Map([
    ['gnome', createGnomeResizeBackend],
]);

const PROP_W = '_motion_resize_w';
const PROP_H = '_motion_resize_h';
const PROP_X = '_motion_resize_x';
const PROP_Y = '_motion_resize_y';

let activeResizes = null;
let bridge = null;
let overviewShowingId = 0;
let activeBackendId = DEFAULT_RESIZE_BACKEND;
let activeBackend = null;

function isStateAlive(state) {
    return activeResizes?.get(state.metaWindow) === state;
}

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

function syncFrameUi(state, clampedProgress) {
    syncResizeFrameUi(state, clampedProgress, {
        beforeUpdate: current => {
            if (current.isTiled) {
                syncOverlaySelection(
                    current.metaWindow.clone,
                    current.metaWindow,
                    current.curW,
                    current.curH
                );
            } else if (current.floatingBackdrop && !current.floatingBackdropDestroyed) {
                BlurCompat.syncOverlayBackdropSize(
                    current.floatingBackdrop,
                    current.curW,
                    current.curH
                );
            }
            syncHasBlurBackdrop(current);
        },
    });
}

/**
 * Clean up an active manual resize transition and restore real actor/clone visibility.
 * @param {Meta.Window} metaWindow
 * @param {boolean} [showRealWindow]
 * @param {object} [options]
 */
export function finishResizeState(
    metaWindow,
    showRealWindow = true,
    { fromDisable = false, skipCloneRestore = false } = {}
) {
    const state = activeResizes?.get(metaWindow);
    if (!state)
        return;

    activeResizes.delete(metaWindow);
    WindowState.setResizing(metaWindow, false);

    teardownResizeSession(state);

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

    if (!showRealWindow || WindowState.isUnmanaging(metaWindow) ||
        !state.actor || state.actor.is_destroyed()) {
        return;
    }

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
            if (actual.width !== state.startW || actual.height !== state.startH) {
                state.space.layout(true, {
                    preset: SPRING_PRESETS.windowResize,
                    animateResizes: false,
                });
            }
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
            state.space.layout(true, { preset: SPRING_PRESETS.windowResize });
        state.space.moveDone();
    } else {
        bridge?.showWindow(metaWindow);
    }
}

function ensureWindowOnSpaceMonitor(metaWindow, space) {
    // Mutter 51 constrains move_resize_frame() against the window's pre-move
    // monitor before updating it for the target (x, y).
    if (space?.monitor && metaWindow.get_monitor() !== space.monitor.index)
        metaWindow.move_to_monitor(space.monitor.index);
}

function runDirectResizeFallback(
    metaWindow, space, destX, destY, clampedW, clampedH, customAllocators, fromLayout
) {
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
        shouldIgnoreLayoutResize(
            existing.targetW,
            existing.targetH,
            clampedW,
            clampedH,
            MIN_ANIMATED_RESIZE_PX
        )) {
        return { eligible: false, alreadyActive: true };
    }

    const isTiled = Boolean(space && space.indexOf(metaWindow) !== -1);
    if (!fromLayout && existing && !existing.overlayDestroyed && existing.isTiled === isTiled &&
        Math.abs(clampedW - existing.targetW) <= 1 &&
        Math.abs(clampedH - existing.targetH) <= 1 &&
        (isTiled || (Math.abs(destX - existing.targetX) <= 1 &&
            Math.abs(destY - existing.targetY) <= 1))) {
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
        runDirectResizeFallback(
            metaWindow, space, destX, destY, clampedW, clampedH, customAllocators, fromLayout
        );
        return { eligible: false, alreadyActive: false };
    }

    const startW = existing ? existing.curW : oldFrame.width;
    const startH = existing ? existing.curH : oldFrame.height;
    const startX = existing ? existing.curX : oldFrame.x;
    const startY = existing ? existing.curY : oldFrame.y;

    if (!isAnimatedResizeDelta(startW, startH, clampedW, clampedH, MIN_ANIMATED_RESIZE_PX)) {
        if (existing)
            finishResizeState(metaWindow, true);
        if (fromLayout) {
            metaWindow._targetWidth = clampedW;
            metaWindow._targetHeight = clampedH;
        }
        if (!fromLayout && customAllocators && isTiled) {
            space.layout(true, { preset: SPRING_PRESETS.windowResize, customAllocators });
        } else if (!fromLayout || oldFrame.width !== clampedW ||
            oldFrame.height !== clampedH || existing) {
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

function reuseResizeOverlayState(
    existing, space, startW, startH, clampedW, clampedH, destX, destY, cropOnGrow, fromLayout
) {
    // Reuse the live overlay in-place because the real actor is hidden during resize
    const { vx0, vy0, vPosX0, vPosY0 } = retargetResizeSession(existing, {
        space,
        startW,
        startH,
        targetW: clampedW,
        targetH: clampedH,
        propW: PROP_W,
        propH: PROP_H,
        propX: PROP_X,
        propY: PROP_Y,
        readPositionVelocity: !existing.isTiled,
    });

    existing.startMonitorIndex = existing.metaWindow.get_monitor();
    existing.targetX = destX;
    existing.targetY = destY;
    existing.cropOnGrow = cropOnGrow;
    existing.fromLayout = fromLayout;
    existing.growing = clampedW >= startW && clampedH >= startH;

    if (existing.springsStarted && !existing.retargetCommitPending) {
        const preparedBlurSnapshot = BlurCompat.prepareResizeSnapshot(existing.metaWindow);
        const freshSnapshot = captureWindowSnapshot(
            existing.actor,
            existing.clone,
            existing.backendState?.nextClone ?? null
        );
        if (freshSnapshot) {
            applyPrevSnapshotMetrics(existing, freshSnapshot);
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

    const state = createResizeSessionState({
        metaWindow,
        actor,
        space,
        overlay,
        backend: activeBackend,
        prevSnapshot,
        oldFrame,
        startW,
        startH,
        targetW: clampedW,
        targetH: clampedH,
        extra: {
            clone,
            startMonitorIndex: metaWindow.get_monitor(),
            isTiled,
            cloneDestroyed: false,
            floatingBackdrop,
            floatingBackdropDestroyed: false,
            hasBlurBackdrop: false,
            targetX: destX,
            targetY: destY,
            curX: startX,
            curY: startY,
            pendingSyncNeighbors: false,
            pendingCustomAllocators: null,
            cropOnGrow,
            fromLayout,
            growing: clampedW >= startW && clampedH >= startH,
        },
    });
    syncHasBlurBackdrop(state);
    activeResizes.set(metaWindow, state);

    connectResizeLifecycleSignals(state, {
        onMinimized: () => finishResizeState(metaWindow, false),
        onFullscreen: () => finishResizeState(metaWindow, !metaWindow.fullscreen),
        onUnmanaging: () => finishResizeState(metaWindow, false),
        onActorDestroy: () => finishResizeState(metaWindow, false),
        onOverlayDestroy: () => finishResizeState(metaWindow, false, { skipCloneRestore: true }),
    });
    if (isTiled) {
        connectSessionSignal(state, clone, 'destroy', () => {
            state.cloneDestroyed = true;
            markObjectDestroyed(state, clone);
            finishResizeState(metaWindow, false, { skipCloneRestore: true });
        });
    } else if (floatingBackdrop) {
        connectSessionSignal(state, floatingBackdrop, 'destroy', () => {
            state.floatingBackdropDestroyed = true;
            markObjectDestroyed(state, floatingBackdrop);
            state.floatingBackdrop = null;
            state.hasBlurBackdrop = false;
        });
    }

    // Initialize backend AFTER state registration and signal hooks so any teardown
    // path is guaranteed to run cleanly.
    state.backend.create(state);
    return state;
}

function startResizeSprings(
    state, startW, startH, clampedW, clampedH,
    startX, startY, destX, destY, vx0, vy0, vPosX0, vPosY0
) {
    return startResizeSessionSprings(state, {
        propW: PROP_W,
        propH: PROP_H,
        propX: PROP_X,
        propY: PROP_Y,
        startW,
        startH,
        targetW: clampedW,
        targetH: clampedH,
        vx0,
        vy0,
        animatePosition: !state.isTiled,
        startX,
        startY,
        targetX: destX,
        targetY: destY,
        vPosX0,
        vPosY0,
        isAlive: isStateAlive,
        onSyncFrame: syncFrameUi,
        onAllComplete: current => finishResizeState(current.metaWindow, true),
    });
}

function syncNeighborsForResize(metaWindow, space, clampedW, customAllocators) {
    if (!space || space.indexOf(metaWindow) === -1)
        return;

    const hasMoveTo = Boolean(bridge?.move_to);
    const layoutOptions = {
        preset: SPRING_PRESETS.windowResize,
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
        preset: SPRING_PRESETS.windowResize,
    });
}

function launchRetargetCommit(state) {
    completeRetargetCommit(state, isStateAlive);
}

function launchPendingTransition(state) {
    if (!completeInitialCommit(state, isStateAlive))
        return;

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
        syncNeighborsForResize(state.metaWindow, state.space, state.targetW, allocs);
    }
}

function armPendingResizeCommit(
    state, destX, destY, clampedW, clampedH, customAllocators, fromLayout
) {
    state.pendingSyncNeighbors = !fromLayout && state.isTiled;
    state.pendingCustomAllocators = customAllocators;

    armPendingCommit(state, {
        destX,
        destY,
        targetW: clampedW,
        targetH: clampedH,
        beforeMoveResize: () => {
            if (state.isTiled)
                ensureWindowOnSpaceMonitor(state.metaWindow, state.space);
            state.startMonitorIndex = state.metaWindow.get_monitor();
        },
        isAlive: isStateAlive,
        onCommitReady: launchPendingTransition,
        onRetargetCommit: launchRetargetCommit,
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
            runDirectResizeFallback(
                metaWindow, space, destX, destY, clampedW, clampedH, customAllocators, fromLayout
            );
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
    setBufferEventListener(state, {
        isAlive: isStateAlive,
        onInitialCommit: launchPendingTransition,
        onRetargetCommit: launchRetargetCommit,
    });
    if (isTiled)
        ensureWindowOnSpaceMonitor(metaWindow, space);
    state.startMonitorIndex = metaWindow.get_monitor();
    metaWindow.move_resize_frame(true, destX, destY, clampedW, clampedH);

    const started = startResizeSprings(
        state, startW, startH, clampedW, clampedH, startX, startY, destX, destY, vx0, vy0, vPosX0, vPosY0
    );
    if (started) {
        armPendingRetargetCommit(state, {
            targetW: clampedW,
            targetH: clampedH,
            isAlive: isStateAlive,
            onRetargetCommit: launchRetargetCommit,
        });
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
 * Check whether @metaWindow is currently undergoing a manual resize.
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
 * Enable manual resize transitions with an injected Tiling/Stabilizer bridge.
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
