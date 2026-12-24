import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as WindowState from '../core/windowState.js';
import { NIRI_PRESETS } from '../niri/math.js';
import { isResizeCommitReady, shouldIgnoreLayoutResize } from '../niri/resizeMath.js';
import { createGnomeResizeBackend } from '../niri/resizeGnomeBackend.js';
import { driver as NiriDriver, animationsAllowed } from '../niri/driver.js';
import { captureWindowSnapshot } from '../niri/manualResize.js';

const MIN_ANIMATED_RESIZE_PX = 10;
const RESIZE_BUFFER_WAIT_MS = 120;
const RESIZE_HOST_NAME = 'papelwm-overview-resize-host';
const RESIZE_PROPS = [
    '_niri_overview_resize_w',
    '_niri_overview_resize_h',
    '_niri_overview_resize_x',
    '_niri_overview_resize_y',
];

/** @type {Map<object, object>|null} */
let activePreviewResizes = null;
let host = null;

/**
 * Inject runtime host callbacks so `overview/overviewResize.js` stays acyclic
 * from `overview/overviewDnd.js` and `tiling/`.
 * @param {{
 *   getWorkspaceStates: () => Map<object, object> | null,
 *   invalidateStripSlots: (workspace: object, rebuildTopology?: boolean) => void,
 *   isPaperStripLayout: (layoutManager: object | null) => boolean,
 *   getActiveDrag: () => object | null,
 *   saveFullscreenFrame: (metaWindow: object, tiled?: boolean) => void,
 * } | null} callbacks
 */
export function setHost(callbacks) {
    host = callbacks;
}

function clearWaitTimer(state) {
    if (!state.waitTimerId)
        return;
    const waitTimerId = state.waitTimerId;
    state.waitTimerId = 0;
    GLib.Source.remove(waitTimerId);
}

function disconnectStateSignals(state) {
    for (const [obj, id] of state.signalIds) {
        if (obj === state.actor && (state.actorDestroyed || obj.is_destroyed()))
            continue;
        if (obj === state.preview && state.previewDestroyed)
            continue;
        if (obj === state.windowContainer && state.windowContainerDestroyed)
            continue;
        if (obj === state.overlayContainer && state.overlayDestroyed)
            continue;
        obj.disconnect(id);
    }
    state.signalIds.length = 0;
}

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

function shouldFlushFrame(state, propName) {
    const idx = RESIZE_PROPS.indexOf(propName);
    if (idx === -1)
        return true;
    for (let i = idx + 1; i < RESIZE_PROPS.length; i++) {
        if (NiriDriver.isAnimating(state.overlay, RESIZE_PROPS[i]))
            return false;
    }
    return true;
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

function syncFrameUi(state, clampedProgress) {
    if (state.overlayDestroyed || state.previewDestroyed)
        return;

    state.lastClampedProgress = clampedProgress;
    state.overlay.set_size(state.curW, state.curH);
    state.backend?.update(state, state.curW, state.curH, clampedProgress);
    host?.invalidateStripSlots(state.workspace, false);
}

function findMatchingPreviewTargets(space, metaWindow) {
    const workspaceStates = host?.getWorkspaceStates?.();
    if (!workspaceStates || !space || !metaWindow)
        return [];

    const matches = [];
    for (const [ws, stripState] of workspaceStates) {
        if (!ws || !stripState)
            continue;
        if (stripState.metaWorkspace !== space.workspace ||
            stripState.monitorIndex !== space.monitor?.index) {
            continue;
        }
        if (!host?.isPaperStripLayout(ws._container?.layout_manager))
            continue;
        const preview = ws._windows?.find(p => p?.metaWindow === metaWindow) ?? null;
        if (!preview || !preview.window_container)
            continue;
        matches.push({ workspace: ws, stripState, preview });
    }
    return matches;
}

function hasAttachedDialogsOrMismatchedBox(preview, oldFrame) {
    const layoutWins = preview.window_container?.layout_manager?.get_windows?.();
    if (Array.isArray(layoutWins) && layoutWins.length > 1)
        return true;

    const bbox = preview.boundingBox;
    if (!bbox || bbox.width <= 0 || bbox.height <= 0)
        return true;
    return Math.abs(bbox.width - oldFrame.width) > 2 ||
        Math.abs(bbox.height - oldFrame.height) > 2;
}

function finishPreviewResize(preview, {
    completedNormally = false,
    rebuildTopology = false,
    fromDisable = false,
    fromHiding = false,
} = {}) {
    const state = activePreviewResizes?.get(preview);
    if (!state)
        return;

    activePreviewResizes.delete(preview);
    clearWaitTimer(state);
    disconnectStateSignals(state);

    state.backend?.destroy(state);

    if (state.scaleXBinding) {
        state.scaleXBinding.unbind();
        state.scaleXBinding = null;
    }
    if (state.scaleYBinding) {
        state.scaleYBinding.unbind();
        state.scaleYBinding = null;
    }

    if (!state.overlayDestroyed) {
        NiriDriver.cancelActor(state.overlay);
        state.overlayDestroyed = true;
        const parent = state.overlayContainer.get_parent();
        if (parent)
            parent.remove_child(state.overlayContainer);
        state.overlayContainer.destroy();
    }

    if (!state.previewDestroyed && !state.windowContainerDestroyed && state.windowContainer)
        state.windowContainer.opacity = 255;

    if (!state.previewDestroyed && state.preview)
        state.preview.remove_transition('allocation');

    if (completedNormally && !fromDisable && !fromHiding &&
        !WindowState.isUnmanaging(state.metaWindow) &&
        state.actor && !state.actor.is_destroyed()) {
        const actual = state.metaWindow.get_frame_rect();
        const sizeMismatch = Math.abs(actual.width - state.targetW) > 1 ||
            Math.abs(actual.height - state.targetH) > 1;
        state.metaWindow._targetWidth = sizeMismatch ? state.targetW : actual.width;
        state.metaWindow._targetHeight = sizeMismatch ? state.targetH : actual.height;
        if (!state.metaWindow.fullscreen && !state.metaWindow._fullscreen_lock)
            host?.saveFullscreenFrame?.(state.metaWindow, true);
        if (sizeMismatch && state.space && state.space.indexOf(state.metaWindow) !== -1 &&
            (actual.width !== state.startW || actual.height !== state.startH)) {
            state.space.layout(false, { animateResizes: false });
        }
        state.space?.syncWindowFrames?.();
    }

    if (rebuildTopology && !fromDisable && !fromHiding && !Main.overview.closing && state.workspace)
        host?.invalidateStripSlots(state.workspace, true);
}

function createPreviewResizeState(
    workspace, stripState, preview, metaWindow, actor, space, oldFrame,
    startW, startH, clampedW, clampedH,
    startCloneX, startCloneY, targetCloneX, targetCloneY
) {
    const windowContainer = preview.window_container;
    const prevSnapshot = captureWindowSnapshot(actor, null, windowContainer);
    if (!prevSnapshot)
        return null;

    const stripScale = stripState.scale > 0 ? stripState.scale : 1.0;

    const overlayContainer = new Clutter.Actor({
        name: RESIZE_HOST_NAME,
        reactive: false,
        clip_to_allocation: false,
        pivot_point: new Graphene.Point({ x: 0.5, y: 0.5 }),
    });
    Shell.util_set_hidden_from_pick(overlayContainer, true);
    overlayContainer.add_constraint(new Clutter.BindConstraint({
        source: windowContainer,
        coordinate: Clutter.BindCoordinate.ALL,
    }));
    const scaleXBinding = windowContainer.bind_property(
        'scale-x', overlayContainer, 'scale-x', GObject.BindingFlags.SYNC_CREATE
    );
    const scaleYBinding = windowContainer.bind_property(
        'scale-y', overlayContainer, 'scale-y', GObject.BindingFlags.SYNC_CREATE
    );

    const overlay = new Clutter.Actor({
        x: 0,
        y: 0,
        width: startW,
        height: startH,
        clip_to_allocation: false,
        reactive: false,
        pivot_point: new Graphene.Point({ x: 0, y: 0 }),
        scale_x: stripScale,
        scale_y: stripScale,
    });
    overlayContainer.add_child(overlay);
    preview.insert_child_above(overlayContainer, windowContainer);
    windowContainer.opacity = 0;

    const initBuf = metaWindow.get_buffer_rect();
    const prevFrameW = Math.max(1, oldFrame.width);
    const prevFrameH = Math.max(1, oldFrame.height);
    const prevBufW = Math.max(1, initBuf.width);
    const prevBufH = Math.max(1, initBuf.height);
    const prevCsdOffsetX = initBuf.x - oldFrame.x;
    const prevCsdOffsetY = initBuf.y - oldFrame.y;

    const state = {
        workspace,
        stripState,
        preview,
        windowContainer,
        metaWindow,
        actor,
        space,
        overlayContainer,
        overlay,
        scaleXBinding,
        scaleYBinding,
        stripScale,
        actorDestroyed: false,
        previewDestroyed: false,
        windowContainerDestroyed: false,
        overlayDestroyed: false,
        backend: createGnomeResizeBackend(),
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
        curW: startW,
        curH: startH,
        startCloneX,
        startCloneY,
        targetCloneX,
        targetCloneY,
        curCloneX: startCloneX,
        curCloneY: startCloneY,
        preRequestW: oldFrame.width,
        preRequestH: oldFrame.height,
        newBufferReady: false,
        springsStarted: false,
        progressW: 1.0,
        progressH: 1.0,
        lastClampedProgress: 0.0,
        signalIds: [],
        waitTimerId: 0,
        generation: 0,
        onBufferEvent: null,
    };

    activePreviewResizes.set(preview, state);

    state.signalIds.push(
        [metaWindow, metaWindow.connect('size-changed', () => state.onBufferEvent?.())],
        [metaWindow, metaWindow.connect_after('size-changed', () => consumeNeedsLayoutIfResizing(workspace))],
        [actor, actor.connect('damaged', () => state.onBufferEvent?.())],
        [metaWindow, metaWindow.connect('notify::minimized', () => {
            if (metaWindow.minimized)
                finishPreviewResize(preview, { rebuildTopology: true });
        })],
        [metaWindow, metaWindow.connect('notify::fullscreen', () => {
            finishPreviewResize(preview, { rebuildTopology: true });
        })],
        [metaWindow, metaWindow.connect('unmanaging', () => {
            finishPreviewResize(preview, { rebuildTopology: false });
        })],
        [metaWindow, metaWindow.connect('unmanaged', () => {
            finishPreviewResize(preview, { rebuildTopology: false });
        })],
        [actor, actor.connect('destroy', () => {
            state.actorDestroyed = true;
            finishPreviewResize(preview, { rebuildTopology: false });
        })],
        [preview, preview.connect('destroy', () => {
            state.previewDestroyed = true;
            finishPreviewResize(preview, { rebuildTopology: false });
        })],
        [windowContainer, windowContainer.connect('destroy', () => {
            state.windowContainerDestroyed = true;
            finishPreviewResize(preview, { rebuildTopology: false });
        })],
        [overlayContainer, overlayContainer.connect('destroy', () => {
            state.overlayDestroyed = true;
            finishPreviewResize(preview, { rebuildTopology: false });
        })]
    );

    // Create backend actors after state registration so teardown invariants always hold
    state.backend.create(state);
    return state;
}

function reusePreviewResizeState(existing, space, clampedW, clampedH, targetCloneX, targetCloneY) {
    const vx0 = NiriDriver.getVelocity(existing.overlay, '_niri_overview_resize_w');
    const vy0 = NiriDriver.getVelocity(existing.overlay, '_niri_overview_resize_h');
    const vPosX0 = NiriDriver.getVelocity(existing.overlay, '_niri_overview_resize_x');
    const vPosY0 = NiriDriver.getVelocity(existing.overlay, '_niri_overview_resize_y');
    NiriDriver.cancelActor(existing.overlay);

    existing.space = space;
    existing.startW = existing.curW;
    existing.startH = existing.curH;
    existing.targetW = clampedW;
    existing.targetH = clampedH;
    existing.startCloneX = existing.curCloneX;
    existing.startCloneY = existing.curCloneY;
    existing.targetCloneX = targetCloneX;
    existing.targetCloneY = targetCloneY;
    existing.lastClampedProgress = 0.0;
    existing.progressW = 0.0;
    existing.progressH = 0.0;
    existing.backend?.onRetarget(existing);

    return { vx0, vy0, vPosX0, vPosY0 };
}

function startPreviewSprings(state, vx0 = 0, vy0 = 0, vPosX0 = 0, vPosY0 = 0) {
    const monitorIndex = state.space?.monitor?.index ?? state.metaWindow.get_monitor();
    const scaleFactor = Main.layoutManager.monitors[monitorIndex]?.geometry_scale || 1.0;

    let doneW = Math.abs(state.targetW - state.startW) < 1;
    let doneH = Math.abs(state.targetH - state.startH) < 1;
    let doneX = Math.abs(state.targetCloneX - state.startCloneX) < 1;
    let doneY = Math.abs(state.targetCloneY - state.startCloneY) < 1;

    state.progressW = doneW ? 1.0 : 0.0;
    state.progressH = doneH ? 1.0 : 0.0;
    if (doneW)
        state.curW = state.targetW;
    if (doneH)
        state.curH = state.targetH;
    if (doneX)
        state.curCloneX = state.targetCloneX;
    if (doneY)
        state.curCloneY = state.targetCloneY;

    const generation = ++state.generation;
    const isAlive = () =>
        activePreviewResizes?.get(state.preview) === state && state.generation === generation;

    const checkAllDone = () => {
        if (!isAlive())
            return;
        if (doneW && doneH && doneX && doneY)
            finishPreviewResize(state.preview, { completedNormally: true, rebuildTopology: true });
    };

    if (!doneW) {
        const propName = '_niri_overview_resize_w';
        NiriDriver.animateSpring(state.overlay, propName, state.targetW, NIRI_PRESETS.windowResize, {
            from: state.startW,
            initialVelocity: vx0,
            snapToPixel: true,
            scaleFactor,
            onUpdate: (w, _p, cp) => {
                if (!isAlive())
                    return;
                state.curW = w;
                state.progressW = cp;
                if (shouldFlushFrame(state, propName))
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
        const propName = '_niri_overview_resize_h';
        NiriDriver.animateSpring(state.overlay, propName, state.targetH, NIRI_PRESETS.windowResize, {
            from: state.startH,
            initialVelocity: vy0,
            snapToPixel: true,
            scaleFactor,
            onUpdate: (h, _p, cp) => {
                if (!isAlive())
                    return;
                state.curH = h;
                state.progressH = cp;
                if (shouldFlushFrame(state, propName))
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
        const propName = '_niri_overview_resize_x';
        NiriDriver.animateSpring(state.overlay, propName, state.targetCloneX, NIRI_PRESETS.windowResize, {
            from: state.startCloneX,
            initialVelocity: vPosX0,
            snapToPixel: true,
            scaleFactor,
            onUpdate: x => {
                if (!isAlive())
                    return;
                state.curCloneX = x;
                if (shouldFlushFrame(state, propName))
                    syncFrameUi(state, getCombinedProgress(state, doneW, doneH));
            },
            onComplete: () => {
                doneX = true;
                checkAllDone();
            },
        });
    }

    if (!doneY) {
        const propName = '_niri_overview_resize_y';
        NiriDriver.animateSpring(state.overlay, propName, state.targetCloneY, NIRI_PRESETS.windowResize, {
            from: state.startCloneY,
            initialVelocity: vPosY0,
            snapToPixel: true,
            scaleFactor,
            onUpdate: y => {
                if (!isAlive())
                    return;
                state.curCloneY = y;
                if (shouldFlushFrame(state, propName))
                    syncFrameUi(state, getCombinedProgress(state, doneW, doneH));
            },
            onComplete: () => {
                doneY = true;
                checkAllDone();
            },
        });
    }

    if (doneW && doneH && doneX && doneY)
        checkAllDone();
}

function launchPendingTransition(state, velocities = null) {
    if (activePreviewResizes?.get(state.preview) !== state ||
        state.overlayDestroyed || state.springsStarted) {
        return;
    }

    clearWaitTimer(state);
    state.newBufferReady = true;
    state.springsStarted = true;

    syncNextBufferMetrics(state);
    state.backend?.onBufferReady(state);

    startPreviewSprings(
        state,
        velocities?.vx0 ?? 0,
        velocities?.vy0 ?? 0,
        velocities?.vPosX0 ?? 0,
        velocities?.vPosY0 ?? 0
    );
}

function armPendingCommit(state, destX, destY, clampedW, clampedH, sendMoveResize, velocities = null) {
    const { metaWindow } = state;
    const preFrame = metaWindow.get_frame_rect();
    state.preRequestW = preFrame.width;
    state.preRequestH = preFrame.height;
    state.springsStarted = false;

    state.onBufferEvent = () => {
        if (activePreviewResizes?.get(state.preview) !== state ||
            state.overlayDestroyed ||
            !state.actor || state.actor.is_destroyed()) {
            return;
        }

        if (!state.springsStarted) {
            const curFrame = metaWindow.get_frame_rect();
            if (isResizeCommitReady(
                state.preRequestW,
                state.preRequestH,
                curFrame.width,
                curFrame.height,
                state.targetW,
                state.targetH
            )) {
                launchPendingTransition(state, velocities);
            }
            return;
        }

        if (syncNextBufferMetrics(state))
            state.backend?.onBufferUpdated(state);
    };

    metaWindow._targetWidth = clampedW;
    metaWindow._targetHeight = clampedH;
    if (sendMoveResize)
        metaWindow.move_resize_frame(true, destX, destY, clampedW, clampedH);

    // Check immediately for synchronous commits (e.g., XWayland)
    const afterFrame = metaWindow.get_frame_rect();
    if (isResizeCommitReady(
        state.preRequestW,
        state.preRequestH,
        afterFrame.width,
        afterFrame.height,
        clampedW,
        clampedH
    )) {
        launchPendingTransition(state, velocities);
        return;
    }

    clearWaitTimer(state);
    state.waitTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RESIZE_BUFFER_WAIT_MS, () => {
        state.waitTimerId = 0;
        launchPendingTransition(state, velocities);
        return GLib.SOURCE_REMOVE;
    });

    // Lock the slot at start geometry while waiting for the first client commit
    host?.invalidateStripSlots(state.workspace, false);
}

/**
 * Initialize Overview resize state tracking.
 */
export function enable() {
    activePreviewResizes = new Map();
}

/**
 * Synchronously tear down all active Overview resize transitions and clear host callbacks.
 */
export function disable() {
    finishAll({ fromDisable: true });
    activePreviewResizes = null;
    host = null;
}

/**
 * Start or retarget a GNOME-style Overview resize animation for a tiled window
 * inside all matching Overview Workspace cards. Returns `false` when the caller
 * should perform a direct `move_resize_frame()` fallback instead.
 * @param {Meta.Window} metaWindow
 * @param {object} space
 * @param {number} targetW
 * @param {number} targetH
 * @param {{
 *   oldCloneX?: number,
 *   oldCloneY?: number,
 *   targetCloneX?: number,
 *   targetCloneY?: number,
 *   targetX?: number,
 *   targetY?: number,
 * }} [options]
 * @returns {boolean}
 */
export function animateOverviewLayoutResize(metaWindow, space, targetW, targetH, options = {}) {
    if (!activePreviewResizes || !metaWindow || !space ||
        !Main.overview.visible || Main.overview.closing || Main.overview.animationInProgress ||
        !animationsAllowed() || !metaWindow.allows_resize() ||
        WindowState.isStabilizing(metaWindow) ||
        WindowState.isEndingGrab(metaWindow) ||
        WindowState.isUnmanaging(metaWindow)) {
        return false;
    }

    if (space.indexOf(metaWindow) === -1)
        return false;

    const actor = metaWindow.get_compositor_private();
    if (!actor || actor.is_destroyed())
        return false;

    const matches = findMatchingPreviewTargets(space, metaWindow);
    if (matches.length === 0)
        return false;

    const oldFrame = metaWindow.get_frame_rect();
    const [clampedW, clampedH] = host?.clampTargetRect
        ? host.clampTargetRect(metaWindow, targetW, targetH)
        : [Math.round(targetW), Math.round(targetH)];
    const destX = options.targetX !== undefined ? Math.round(options.targetX) : oldFrame.x;
    const destY = options.targetY !== undefined ? Math.round(options.targetY) : oldFrame.y;
    const targetCloneX = options.targetCloneX ?? (metaWindow.clone?.targetX ?? 0);
    const targetCloneY = options.targetCloneY ?? (metaWindow.clone?.targetY ?? 0);
    const activeDrag = host?.getActiveDrag?.();

    const eligible = [];
    for (const target of matches) {
        if (activeDrag?.preview === target.preview)
            continue;
        if (hasAttachedDialogsOrMismatchedBox(target.preview, oldFrame))
            continue;
        eligible.push(target);
    }
    if (eligible.length === 0)
        return false;

    let handledAny = false;
    let moveResizeSent = false;

    for (const { workspace, stripState, preview } of eligible) {
        const existing = activePreviewResizes.get(preview) ?? null;
        if (existing && !existing.overlayDestroyed &&
            shouldIgnoreLayoutResize(existing.targetW, existing.targetH, clampedW, clampedH, MIN_ANIMATED_RESIZE_PX) &&
            Math.abs(targetCloneX - existing.targetCloneX) <= 1 &&
            Math.abs(targetCloneY - existing.targetCloneY) <= 1) {
            handledAny = true;
            continue;
        }

        const startW = existing ? existing.curW : oldFrame.width;
        const startH = existing ? existing.curH : oldFrame.height;
        const startCloneX = existing ? existing.curCloneX : (options.oldCloneX ?? targetCloneX);
        const startCloneY = existing ? existing.curCloneY : (options.oldCloneY ?? targetCloneY);
        const dw = Math.abs(clampedW - startW);
        const dh = Math.abs(clampedH - startH);

        if (dw <= MIN_ANIMATED_RESIZE_PX && dh <= MIN_ANIMATED_RESIZE_PX) {
            if (existing)
                finishPreviewResize(preview, { rebuildTopology: true });
            continue;
        }

        const shouldSendMoveResize = !moveResizeSent;
        if (existing && !existing.overlayDestroyed) {
            const velocities = reusePreviewResizeState(
                existing, space, clampedW, clampedH, targetCloneX, targetCloneY
            );
            armPendingCommit(existing, destX, destY, clampedW, clampedH, shouldSendMoveResize, velocities);
            if (shouldSendMoveResize)
                moveResizeSent = true;
            handledAny = true;
            continue;
        }

        const state = createPreviewResizeState(
            workspace, stripState, preview, metaWindow, actor, space, oldFrame,
            startW, startH, clampedW, clampedH,
            startCloneX, startCloneY, targetCloneX, targetCloneY
        );
        if (!state)
            continue;

        armPendingCommit(state, destX, destY, clampedW, clampedH, shouldSendMoveResize);
        if (shouldSendMoveResize)
            moveResizeSent = true;
        handledAny = true;
    }

    return handledAny;
}

/**
 * Return the live animated slot rectangle in Space clone coordinates for a resizing preview.
 * @param {object} preview
 * @returns {{ cloneTargetX: number, cloneTargetY: number, width: number, height: number } | null}
 */
export function getAnimatedEntryRect(preview) {
    const state = activePreviewResizes?.get(preview);
    if (!state || state.overlayDestroyed)
        return null;
    return {
        cloneTargetX: state.curCloneX,
        cloneTargetY: state.curCloneY,
        width: state.curW,
        height: state.curH,
    };
}

/**
 * Return the target size of an active Overview resize for `metaWindow`, if any.
 * @param {Meta.Window} metaWindow
 * @returns {{ width: number, height: number } | null}
 */
export function getActiveTargetSize(metaWindow) {
    if (!activePreviewResizes || !metaWindow)
        return null;
    for (const state of activePreviewResizes.values()) {
        if (state.metaWindow === metaWindow && !state.overlayDestroyed)
            return { width: state.targetW, height: state.targetH };
    }
    return null;
}

/**
 * Keep the logical-coordinate overlay scaled in lock-step with the Overview strip scale.
 * @param {object} preview
 * @param {number} scale
 */
export function syncPreviewOverlayScale(preview, scale) {
    const state = activePreviewResizes?.get(preview);
    if (!state || state.overlayDestroyed || !(scale > 0))
        return;
    if (Math.abs(scale - state.stripScale) > 1e-5) {
        state.stripScale = scale;
        state.overlay.set_scale(scale, scale);
    }
}

function consumeNeedsLayoutIfResizing(workspace) {
    if (!workspace || !hasResizingPreviewInWorkspace(workspace))
        return;
    const lm = workspace._container?.layout_manager;
    if (!lm || !lm._needsLayout || !lm._workarea || !host?.isPaperStripLayout(lm))
        return;
    lm._layout = lm._createBestLayout(lm._workarea);
    lm._needsLayout = false;
    lm._lastBox = null;
    lm.layout_changed();
}

export function hasResizingPreviewInWorkspace(workspace) {
    if (!activePreviewResizes || !workspace)
        return false;
    for (const state of activePreviewResizes.values()) {
        if (state.workspace === workspace && !state.overlayDestroyed)
            return true;
    }
    return false;
}

export function isResizingPreview(preview) {
    return Boolean(activePreviewResizes?.has(preview));
}

export function isResizingWindow(metaWindow) {
    if (!activePreviewResizes || !metaWindow)
        return false;
    for (const state of activePreviewResizes.values()) {
        if (state.metaWindow === metaWindow)
            return true;
    }
    return false;
}

export function finishForPreview(preview, options = {}) {
    finishPreviewResize(preview, options);
}

export function finishForWindow(metaWindow, options = {}) {
    if (!activePreviewResizes || !metaWindow)
        return;
    for (const [preview, state] of [...activePreviewResizes.entries()]) {
        if (state.metaWindow === metaWindow)
            finishPreviewResize(preview, options);
    }
}

export function finishForWorkspace(workspace, options = {}) {
    if (!activePreviewResizes || !workspace)
        return;
    for (const [preview, state] of [...activePreviewResizes.entries()]) {
        if (state.workspace === workspace)
            finishPreviewResize(preview, options);
    }
}

export function finishAll(options = {}) {
    if (!activePreviewResizes)
        return;
    for (const preview of [...activePreviewResizes.keys()])
        finishPreviewResize(preview, options);
}
