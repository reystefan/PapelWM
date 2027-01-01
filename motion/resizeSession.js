import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { getMonitorScaleFactor } from '../shared/lib.js';
import { SPRING_PRESETS } from './math.js';
import {
    computeBufferMetrics,
    computeCombinedResizeProgress,
    haveNextBufferMetricsChanged,
    isResizeCommitReady,
} from './resizeMath.js';
import { driver as MotionDriver } from './driver.js';

/**
 * Strategy backend contract for pluggable resize visualizers.
 *
 * Each backend lives isolated in its own module under `motion/`, installs no
 * global Mutter hooks, and stores all per-window state on `ctx.backendState`.
 *
 * @typedef {object} ResizeBackend
 * @property {string} id Unique backend identifier (e.g. `'gnome'`).
 * @property {(ctx: object) => void} create Initialize actors inside `ctx.overlay` and set `ctx.backendState`.
 * @property {(ctx: object) => void} onBufferReady Called once when the first client commit arrives (or deadline fires).
 * @property {(ctx: object) => void} onBufferUpdated Called on subsequent `size-changed`/`damaged` metric updates.
 * @property {(ctx: object) => void} onRetarget Called when a resize is interrupted and retargeted in-place.
 * @property {(ctx: object, curW: number, curH: number, clampedProgress: number) => void} update Per-frame visual update driven by spring tracks.
 * @property {(ctx: object) => void} destroy Synchronous unconditional cleanup (must release backend resources even if `ctx.overlayDestroyed` is true).
 */

export const MIN_ANIMATED_RESIZE_PX = 10;
export const RESIZE_BUFFER_WAIT_MS = 120;

function isFrameCommitReady(state, targetW = state.targetW, targetH = state.targetH) {
    const frame = state.metaWindow.get_frame_rect();
    return isResizeCommitReady(
        state.preRequestW,
        state.preRequestH,
        frame.width,
        frame.height,
        targetW,
        targetH,
        4,
        state.supersededW,
        state.supersededH
    );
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
 * Build the shared commit-first resize session state expected by resize backends
 * and drivers, merging caller-specific fields from `extra`.
 * @param {object} params
 * @returns {object}
 */
export function createResizeSessionState({
    metaWindow,
    actor,
    space,
    overlay,
    backend,
    prevSnapshot,
    oldFrame,
    startW,
    startH,
    targetW,
    targetH,
    extra = {},
}) {
    const metrics = computeBufferMetrics(oldFrame, metaWindow.get_buffer_rect());

    return {
        metaWindow,
        actor,
        actorDestroyed: false,
        space,
        overlay,
        overlayDestroyed: false,
        destroyedObjects: new Set(),
        backend,
        backendState: null,
        prevSnapshot,
        prevFrameW: metrics.frameW,
        prevFrameH: metrics.frameH,
        prevBufW: metrics.bufW,
        prevBufH: metrics.bufH,
        prevCsdOffsetX: metrics.csdOffsetX,
        prevCsdOffsetY: metrics.csdOffsetY,
        nextFrameW: metrics.frameW,
        nextFrameH: metrics.frameH,
        nextBufW: metrics.bufW,
        nextBufH: metrics.bufH,
        nextCsdOffsetX: metrics.csdOffsetX,
        nextCsdOffsetY: metrics.csdOffsetY,
        startW,
        startH,
        targetW,
        targetH,
        curW: startW,
        curH: startH,
        preRequestW: oldFrame.width,
        preRequestH: oldFrame.height,
        newBufferReady: false,
        springsStarted: false,
        retargetCommitPending: false,
        supersededW: null,
        supersededH: null,
        progressW: 1.0,
        progressH: 1.0,
        lastClampedProgress: 0.0,
        signalIds: [],
        waitTimerId: 0,
        generation: 0,
        onBufferEvent: null,
        ...extra,
    };
}

/**
 * Update previous-snapshot dimensions and CSD offsets after recapturing a fresh
 * snapshot during a mid-flight retarget.
 * @param {object} state
 * @param {Clutter.Actor} snapshot
 */
export function applyPrevSnapshotMetrics(state, snapshot) {
    const curFrame = state.metaWindow.get_frame_rect();
    const metrics = computeBufferMetrics(curFrame, state.metaWindow.get_buffer_rect());
    state.prevSnapshot = snapshot;
    state.prevFrameW = metrics.frameW;
    state.prevFrameH = metrics.frameH;
    state.prevBufW = metrics.bufW;
    state.prevBufH = metrics.bufH;
    state.prevCsdOffsetX = metrics.csdOffsetX;
    state.prevCsdOffsetY = metrics.csdOffsetY;
    state.preRequestW = curFrame.width;
    state.preRequestH = curFrame.height;
}

/**
 * Refresh next-buffer frame/buffer sizes and CSD offsets from current window rects.
 * Returns `true` when any metric changed.
 * @param {object} state
 * @returns {boolean}
 */
export function syncNextBufferMetrics(state) {
    if (state.overlayDestroyed || !state.actor || state.actor.is_destroyed())
        return false;

    const metrics = computeBufferMetrics(
        state.metaWindow.get_frame_rect(),
        state.metaWindow.get_buffer_rect()
    );
    const changed = haveNextBufferMetricsChanged(state, metrics);

    state.nextFrameW = metrics.frameW;
    state.nextFrameH = metrics.frameH;
    state.nextBufW = metrics.bufW;
    state.nextBufH = metrics.bufH;
    state.nextCsdOffsetX = metrics.csdOffsetX;
    state.nextCsdOffsetY = metrics.csdOffsetY;

    return changed;
}

export function clearWaitTimer(state) {
    if (!state.waitTimerId)
        return;
    const waitTimerId = state.waitTimerId;
    state.waitTimerId = 0;
    GLib.Source.remove(waitTimerId);
}

/**
 * Schedule the commit-wait safety deadline timer, always removing any previous
 * source immediately adjacent to creating the replacement.
 * @param {object} state
 * @param {() => void} onTimeout
 * @param {number} [delayMs]
 */
export function scheduleWaitTimer(state, onTimeout, delayMs = RESIZE_BUFFER_WAIT_MS) {
    if (state.waitTimerId) {
        GLib.Source.remove(state.waitTimerId);
        state.waitTimerId = 0;
    }
    state.waitTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
        state.waitTimerId = 0;
        onTimeout();
        return GLib.SOURCE_REMOVE;
    });
}

export function connectSessionSignal(state, obj, signalName, handler, { after = false } = {}) {
    const id = after
        ? obj.connect_after(signalName, handler)
        : obj.connect(signalName, handler);
    state.signalIds.push([obj, id]);
    return id;
}

export function markObjectDestroyed(state, obj) {
    state.destroyedObjects.add(obj);
}

export function disconnectSessionSignals(state) {
    for (const [obj, id] of state.signalIds) {
        if (state.destroyedObjects.has(obj))
            continue;
        if (obj === state.actor && obj.is_destroyed())
            continue;
        obj.disconnect(id);
    }
    state.signalIds.length = 0;
}

/**
 * Connect the standard buffer-commit and window/overlay lifecycle signals shared
 * by desktop and Overview resize sessions.
 * @param {object} state
 * @param {object} callbacks
 */
export function connectResizeLifecycleSignals(state, {
    overlayOwner = state.overlay,
    afterSizeChanged = null,
    onMinimized,
    onFullscreen,
    onUnmanaging,
    onActorDestroy,
    onOverlayDestroy,
}) {
    const { metaWindow, actor } = state;

    connectSessionSignal(state, metaWindow, 'size-changed', () => {
        if (state.onBufferEvent)
            state.onBufferEvent();
    });
    if (afterSizeChanged)
        connectSessionSignal(state, metaWindow, 'size-changed', afterSizeChanged, { after: true });
    connectSessionSignal(state, actor, 'damaged', () => {
        if (state.onBufferEvent)
            state.onBufferEvent();
    });
    connectSessionSignal(state, metaWindow, 'notify::minimized', () => {
        if (metaWindow.minimized)
            onMinimized();
    });
    connectSessionSignal(state, metaWindow, 'notify::fullscreen', () => onFullscreen());
    connectSessionSignal(state, metaWindow, 'unmanaging', () => onUnmanaging());
    connectSessionSignal(state, metaWindow, 'unmanaged', () => onUnmanaging());
    connectSessionSignal(state, actor, 'destroy', () => {
        state.actorDestroyed = true;
        markObjectDestroyed(state, actor);
        onActorDestroy();
    });
    connectSessionSignal(state, overlayOwner, 'destroy', () => {
        state.overlayDestroyed = true;
        markObjectDestroyed(state, overlayOwner);
        onOverlayDestroy();
    });
}

/**
 * Install the commit-first buffer event listener handling initial commits,
 * optional mid-flight retarget commits, and post-commit metric updates.
 * @param {object} state
 * @param {object} handlers
 */
export function setBufferEventListener(state, {
    isAlive,
    onInitialCommit,
    onRetargetCommit = null,
}) {
    state.onBufferEvent = () => {
        if (!isAlive(state) || state.overlayDestroyed ||
            !state.actor || state.actor.is_destroyed()) {
            return;
        }

        if (!state.springsStarted) {
            if (isFrameCommitReady(state))
                onInitialCommit(state);
            return;
        }

        if (state.retargetCommitPending && onRetargetCommit) {
            if (isFrameCommitReady(state))
                onRetargetCommit(state);
            return;
        }

        // Keep reacting to subsequent commits/two-stage resizes (no post-deadline dead zone)
        if (syncNextBufferMetrics(state))
            state.backend.onBufferUpdated(state);
    };
}

export function completeInitialCommit(state, isAlive) {
    if (!isAlive(state) || state.overlayDestroyed || state.springsStarted)
        return false;

    clearWaitTimer(state);
    state.newBufferReady = true;
    state.springsStarted = true;
    state.supersededW = null;
    state.supersededH = null;

    syncNextBufferMetrics(state);
    state.backend.onBufferReady(state);
    return true;
}

export function completeRetargetCommit(state, isAlive) {
    if (!isAlive(state) || state.overlayDestroyed || !state.retargetCommitPending)
        return false;

    clearWaitTimer(state);
    state.retargetCommitPending = false;
    state.supersededW = null;
    state.supersededH = null;

    syncNextBufferMetrics(state);
    state.backend.onBufferReady(state);
    return true;
}

/**
 * Arm commit-first buffer wait: record pre-request dimensions, install the buffer
 * listener, optionally issue `move_resize_frame()`, handle synchronous commits
 * immediately, and otherwise schedule the fallback deadline timer.
 * @param {object} state
 * @param {object} options
 */
export function armPendingCommit(state, {
    destX,
    destY,
    targetW,
    targetH,
    sendMoveResize = true,
    beforeMoveResize = null,
    isAlive,
    onCommitReady,
    onRetargetCommit = null,
    onWaiting = null,
}) {
    const { metaWindow } = state;
    const preFrame = metaWindow.get_frame_rect();
    state.preRequestW = preFrame.width;
    state.preRequestH = preFrame.height;
    state.springsStarted = false;

    setBufferEventListener(state, {
        isAlive,
        onInitialCommit: onCommitReady,
        onRetargetCommit,
    });

    metaWindow._targetWidth = targetW;
    metaWindow._targetHeight = targetH;
    if (beforeMoveResize)
        beforeMoveResize();
    if (sendMoveResize)
        metaWindow.move_resize_frame(true, destX, destY, targetW, targetH);

    // Guard against synchronous commits (e.g. XWayland) that already launched springs
    if (!isAlive(state) || state.springsStarted)
        return;

    if (isFrameCommitReady(state, targetW, targetH)) {
        onCommitReady(state);
        return;
    }

    scheduleWaitTimer(state, () => onCommitReady(state));
    if (onWaiting)
        onWaiting();
}

/**
 * Check for an immediate post-retarget commit or arm the deadline timer while
 * mid-flight springs continue running at C1 velocity.
 * @param {object} state
 * @param {object} options
 */
export function armPendingRetargetCommit(state, {
    targetW,
    targetH,
    isAlive,
    onRetargetCommit,
}) {
    if (!isAlive(state) || !state.retargetCommitPending)
        return;

    if (isFrameCommitReady(state, targetW, targetH)) {
        onRetargetCommit(state);
        return;
    }

    scheduleWaitTimer(state, () => onRetargetCommit(state));
}

/**
 * Reuse a live resize overlay in-place by sampling current spring velocities,
 * cancelling active tracks/timers, recording superseded targets, and resetting
 * progress for the next target.
 * @param {object} state
 * @param {object} options
 * @returns {{ vx0: number, vy0: number, vPosX0: number, vPosY0: number }}
 */
export function retargetResizeSession(state, {
    space,
    startW,
    startH,
    targetW,
    targetH,
    propW,
    propH,
    propX = null,
    propY = null,
    readPositionVelocity = false,
}) {
    const vx0 = MotionDriver.getVelocity(state.overlay, propW);
    const vy0 = MotionDriver.getVelocity(state.overlay, propH);
    const vPosX0 = readPositionVelocity && propX
        ? MotionDriver.getVelocity(state.overlay, propX)
        : 0.0;
    const vPosY0 = readPositionVelocity && propY
        ? MotionDriver.getVelocity(state.overlay, propY)
        : 0.0;

    MotionDriver.cancelActor(state.overlay);
    clearWaitTimer(state);

    state.supersededW = state.targetW;
    state.supersededH = state.targetH;
    state.space = space;
    state.startW = startW;
    state.startH = startH;
    state.targetW = targetW;
    state.targetH = targetH;
    state.lastClampedProgress = 0.0;
    state.progressW = 0.0;
    state.progressH = 0.0;

    return { vx0, vy0, vPosX0, vPosY0 };
}

/**
 * Update overlay dimensions and delegate visual updates to the active backend,
 * preserving caller-specific pre/post UI sync hooks.
 * @param {object} state
 * @param {number} clampedProgress
 * @param {object} [hooks]
 */
export function syncResizeFrameUi(state, clampedProgress, {
    canSync = null,
    beforeUpdate = null,
    afterUpdate = null,
} = {}) {
    if (state.overlayDestroyed || (canSync && !canSync(state)))
        return;

    state.lastClampedProgress = clampedProgress;
    state.overlay.set_size(state.curW, state.curH);
    if (beforeUpdate)
        beforeUpdate(state);
    state.backend.update(state, state.curW, state.curH, clampedProgress);
    if (afterUpdate)
        afterUpdate(state);
}

/**
 * Launch synchronized MotionDriver size springs (and optional floating position
 * springs) on `state.overlay`, coalescing `onSyncFrame()` so simultaneous width
 * and height updates flush the backend at most once per frame.
 * @param {object} state
 * @param {object} options
 * @returns {boolean} `true` when at least one spring track remains running.
 */
export function startResizeSessionSprings(state, {
    propW,
    propH,
    propX = null,
    propY = null,
    startW,
    startH,
    targetW,
    targetH,
    vx0 = 0.0,
    vy0 = 0.0,
    animatePosition = false,
    startX = 0,
    startY = 0,
    targetX = 0,
    targetY = 0,
    vPosX0 = 0.0,
    vPosY0 = 0.0,
    isAlive,
    onSyncFrame,
    onAllComplete,
}) {
    const monitorIndex = state.space?.monitor?.index ?? state.metaWindow.get_monitor();
    const scaleFactor = getMonitorScaleFactor(monitorIndex, Main.layoutManager.monitors);

    let doneW = Math.abs(targetW - startW) < 1;
    let doneH = Math.abs(targetH - startH) < 1;
    let doneX = !animatePosition || !propX || Math.abs(targetX - startX) < 1;
    let doneY = !animatePosition || !propY || Math.abs(targetY - startY) < 1;

    state.progressW = doneW ? 1.0 : 0.0;
    state.progressH = doneH ? 1.0 : 0.0;
    if (doneW)
        state.curW = targetW;
    if (doneH)
        state.curH = targetH;
    if (animatePosition) {
        if (doneX) {
            state.curX = targetX;
            state.overlay.x = targetX;
        }
        if (doneY) {
            state.curY = targetY;
            state.overlay.y = targetY;
        }
    }

    const generation = ++state.generation;
    const isCurrentGeneration = () => isAlive(state) && state.generation === generation;

    const checkAllDone = () => {
        if (!isCurrentGeneration())
            return;
        if (doneW && doneH && doneX && doneY)
            onAllComplete(state);
    };

    const animateAxis = (prop, from, to, initialVelocity, onUpdate, onComplete) => {
        MotionDriver.animateSpring(state.overlay, prop, to, SPRING_PRESETS.windowResize, {
            from,
            initialVelocity,
            snapToPixel: true,
            scaleFactor,
            onUpdate: (value, _p, cp) => {
                if (!isCurrentGeneration())
                    return;
                onUpdate(value, cp);
            },
            onComplete: () => {
                onComplete();
                checkAllDone();
            },
        });
    };

    if (!doneW) {
        animateAxis(propW, startW, targetW, vx0, (w, cp) => {
            state.curW = w;
            state.progressW = cp;
            // propH is registered right after propW on state.overlay and runs later
            // in the same _tick(), so let it flush onSyncFrame once with both axes.
            if (!MotionDriver.isAnimating(state.overlay, propH)) {
                onSyncFrame(
                    state,
                    computeCombinedResizeProgress(state.progressW, state.progressH, doneW, doneH)
                );
            }
        }, () => {
            doneW = true;
            state.progressW = 1.0;
        });
    }

    if (!doneH) {
        animateAxis(propH, startH, targetH, vy0, (h, cp) => {
            state.curH = h;
            state.progressH = cp;
            onSyncFrame(
                state,
                computeCombinedResizeProgress(state.progressW, state.progressH, doneW, doneH)
            );
        }, () => {
            doneH = true;
            state.progressH = 1.0;
        });
    }

    if (!doneX) {
        animateAxis(propX, startX, targetX, vPosX0, x => {
            state.curX = x;
            state.overlay.x = x;
        }, () => {
            doneX = true;
        });
    }

    if (!doneY) {
        animateAxis(propY, startY, targetY, vPosY0, y => {
            state.curY = y;
            state.overlay.y = y;
        }, () => {
            doneY = true;
        });
    }

    if (doneW && doneH && doneX && doneY) {
        checkAllDone();
        return false;
    }

    return true;
}

/**
 * Tear down timers, signals, backend state, and overlay container for an ending
 * resize session in deterministic order.
 * @param {object} state
 * @param {object} [options]
 */
export function teardownResizeSession(state, {
    overlayActor = state.overlay,
    beforeOverlayDestroy = null,
} = {}) {
    clearWaitTimer(state);
    disconnectSessionSignals(state);

    // Always tear down backend state first so cleanup invariants run
    // unconditionally on every exit path, even when overlay is already destroyed.
    state.backend.destroy(state);

    if (beforeOverlayDestroy)
        beforeOverlayDestroy();

    if (!state.overlayDestroyed) {
        MotionDriver.cancelActor(state.overlay);
        state.overlayDestroyed = true;
        const parent = overlayActor.get_parent();
        if (parent)
            parent.remove_child(overlayActor);
        overlayActor.destroy();
    }
}
