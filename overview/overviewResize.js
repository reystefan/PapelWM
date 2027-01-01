import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as BlurCompat from '../core/blurCompat.js';
import * as WindowState from '../core/windowState.js';
import { isAnimatedResizeDelta, shouldIgnoreLayoutResize } from '../motion/resizeMath.js';
import { createGnomeResizeBackend } from '../motion/resizeGnomeBackend.js';
import { animationsAllowed } from '../motion/driver.js';
import {
    MIN_ANIMATED_RESIZE_PX,
    armPendingCommit,
    captureWindowSnapshot,
    completeInitialCommit,
    connectResizeLifecycleSignals,
    connectSessionSignal,
    createResizeSessionState,
    markObjectDestroyed,
    retargetResizeSession,
    startResizeSessionSprings,
    syncResizeFrameUi,
    teardownResizeSession,
} from '../motion/resizeSession.js';
import * as OverviewSlotMotion from './overviewSlotMotion.js';

const RESIZE_HOST_NAME = 'papelwm-overview-resize-host';
const PROP_W = '_motion_overview_resize_w';
const PROP_H = '_motion_overview_resize_h';

/** @type {Map<object, object>|null} */
let activePreviewResizes = null;
let host = null;

function isStateAlive(state) {
    return activePreviewResizes?.get(state.preview) === state;
}

/**
 * Inject runtime host callbacks so `overview/overviewResize.js` stays acyclic
 * from `overview/overviewDnd.js` and `tiling/`.
 * @param {{
 *   getWorkspaceStates: () => Map<object, object> | null,
 *   invalidateStripSlots: (workspace: object, rebuildTopology?: boolean) => void,
 *   isPaperStripLayout: (layoutManager: object | null) => boolean,
 *   getActiveDrag: () => object | null,
 *   saveFullscreenFrame: (metaWindow: object, tiled?: boolean) => void,
 *   clampTargetRect: (metaWindow: object, width: number, height: number) => [number, number],
 * } | null} callbacks
 */
export function setHost(callbacks) {
    host = callbacks;
}

function syncFrameUi(state, clampedProgress) {
    syncResizeFrameUi(state, clampedProgress, {
        canSync: current => !current.previewDestroyed,
        afterUpdate: current => host?.invalidateStripSlots(current.workspace, false),
    });
}

function findMatchingPreviewTargets(space, metaWindow) {
    const workspaceStates = host?.getWorkspaceStates();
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
    const layoutWins = preview.window_container.layout_manager.get_windows();
    if (layoutWins.length > 1)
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
    OverviewSlotMotion.releaseCommitHold(preview);

    teardownResizeSession(state, {
        overlayActor: state.overlayContainer,
        beforeOverlayDestroy: () => {
            if (state.scaleXBinding) {
                state.scaleXBinding.unbind();
                state.scaleXBinding = null;
            }
            if (state.scaleYBinding) {
                state.scaleYBinding.unbind();
                state.scaleYBinding = null;
            }
        },
    });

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
            host?.saveFullscreenFrame(state.metaWindow, true);
        if (sizeMismatch && state.space && state.space.indexOf(state.metaWindow) !== -1 &&
            (actual.width !== state.startW || actual.height !== state.startH)) {
            state.space.layout(false, { animateResizes: false });
        }
        state.space?.syncWindowFrames();
    }

    if (rebuildTopology && !fromDisable && !fromHiding && !Main.overview.closing && state.workspace)
        host?.invalidateStripSlots(state.workspace, true);
}

function createPreviewResizeState(
    workspace, stripState, preview, metaWindow, actor, space, oldFrame,
    startW, startH, clampedW, clampedH
) {
    const windowContainer = preview.window_container;
    const preparedBlurSnapshot = BlurCompat.prepareResizeSnapshot(metaWindow);
    const prevSnapshot = captureWindowSnapshot(actor, null, windowContainer);
    if (!prevSnapshot) {
        if (preparedBlurSnapshot)
            BlurCompat.restoreResizeSnapshot(metaWindow);
        return null;
    }
    if (preparedBlurSnapshot)
        BlurCompat.scheduleOverviewSyncForWorkspace(workspace);

    const stripScale = stripState.scale > 0 ? stripState.scale : 1.0;

    const overlayContainer = new Clutter.Actor({
        name: RESIZE_HOST_NAME,
        x: 0,
        y: 0,
        reactive: false,
        clip_to_allocation: false,
        pivot_point: new Graphene.Point({ x: 0.5, y: 0.5 }),
    });
    Shell.util_set_hidden_from_pick(overlayContainer, true);
    overlayContainer.add_constraint(new Clutter.BindConstraint({
        source: preview,
        coordinate: Clutter.BindCoordinate.SIZE,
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

    const state = createResizeSessionState({
        metaWindow,
        actor,
        space,
        overlay,
        backend: createGnomeResizeBackend(),
        prevSnapshot,
        oldFrame,
        startW,
        startH,
        targetW: clampedW,
        targetH: clampedH,
        extra: {
            workspace,
            stripState,
            preview,
            windowContainer,
            overlayContainer,
            scaleXBinding,
            scaleYBinding,
            stripScale,
            previewDestroyed: false,
            windowContainerDestroyed: false,
        },
    });
    activePreviewResizes.set(preview, state);

    connectResizeLifecycleSignals(state, {
        overlayOwner: overlayContainer,
        afterSizeChanged: () => consumeNeedsLayoutIfResizing(workspace),
        onMinimized: () => finishPreviewResize(preview, { rebuildTopology: true }),
        onFullscreen: () => finishPreviewResize(preview, { rebuildTopology: true }),
        onUnmanaging: () => finishPreviewResize(preview, { rebuildTopology: false }),
        onActorDestroy: () => finishPreviewResize(preview, { rebuildTopology: false }),
        onOverlayDestroy: () => finishPreviewResize(preview, { rebuildTopology: false }),
    });
    connectSessionSignal(state, preview, 'destroy', () => {
        state.previewDestroyed = true;
        markObjectDestroyed(state, preview);
        finishPreviewResize(preview, { rebuildTopology: false });
    });
    connectSessionSignal(state, windowContainer, 'destroy', () => {
        state.windowContainerDestroyed = true;
        markObjectDestroyed(state, windowContainer);
        finishPreviewResize(preview, { rebuildTopology: false });
    });

    // Create backend actors after state registration so teardown invariants always hold
    state.backend.create(state);
    return state;
}

function reusePreviewResizeState(existing, space, clampedW, clampedH) {
    const { vx0, vy0 } = retargetResizeSession(existing, {
        space,
        startW: existing.curW,
        startH: existing.curH,
        targetW: clampedW,
        targetH: clampedH,
        propW: PROP_W,
        propH: PROP_H,
    });
    existing.backend.onRetarget(existing);
    return { vx0, vy0 };
}

function startPreviewSprings(state, vx0 = 0, vy0 = 0) {
    startResizeSessionSprings(state, {
        propW: PROP_W,
        propH: PROP_H,
        startW: state.startW,
        startH: state.startH,
        targetW: state.targetW,
        targetH: state.targetH,
        vx0,
        vy0,
        isAlive: isStateAlive,
        onSyncFrame: syncFrameUi,
        onAllComplete: current => finishPreviewResize(current.preview, {
            completedNormally: true,
            rebuildTopology: true,
        }),
    });
}

function launchPendingTransition(state, velocities = null) {
    if (!completeInitialCommit(state, isStateAlive))
        return;

    startPreviewSprings(state, velocities?.vx0 ?? 0, velocities?.vy0 ?? 0);
    OverviewSlotMotion.releaseCommitHold(state.preview);
}

function armPreviewPendingCommit(
    state, destX, destY, clampedW, clampedH, sendMoveResize, velocities = null
) {
    armPendingCommit(state, {
        destX,
        destY,
        targetW: clampedW,
        targetH: clampedH,
        sendMoveResize,
        isAlive: isStateAlive,
        onCommitReady: current => launchPendingTransition(current, velocities),
        // Lock the slot at start geometry while waiting for the first client commit
        onWaiting: () => host?.invalidateStripSlots(state.workspace, false),
    });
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
    const activeDrag = host?.getActiveDrag();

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
            shouldIgnoreLayoutResize(
                existing.targetW,
                existing.targetH,
                clampedW,
                clampedH,
                MIN_ANIMATED_RESIZE_PX
            )) {
            handledAny = true;
            continue;
        }

        const startW = existing ? existing.curW : oldFrame.width;
        const startH = existing ? existing.curH : oldFrame.height;

        if (!isAnimatedResizeDelta(startW, startH, clampedW, clampedH, MIN_ANIMATED_RESIZE_PX)) {
            if (existing)
                finishPreviewResize(preview, { rebuildTopology: true });
            continue;
        }

        const shouldSendMoveResize = !moveResizeSent;
        if (existing && !existing.overlayDestroyed) {
            OverviewSlotMotion.capturePreviewIfNeeded(workspace, preview);
            const velocities = reusePreviewResizeState(existing, space, clampedW, clampedH);
            OverviewSlotMotion.holdForResizeCommit(preview);
            armPreviewPendingCommit(
                existing, destX, destY, clampedW, clampedH, shouldSendMoveResize, velocities
            );
            if (shouldSendMoveResize)
                moveResizeSent = true;
            handledAny = true;
            continue;
        }

        // Capture pre-layout allocation before createPreviewResizeState mutates preview children.
        OverviewSlotMotion.capturePreviewIfNeeded(workspace, preview);
        const state = createPreviewResizeState(
            workspace, stripState, preview, metaWindow, actor, space, oldFrame,
            startW, startH, clampedW, clampedH
        );
        if (!state)
            continue;

        OverviewSlotMotion.holdForResizeCommit(preview);
        armPreviewPendingCommit(state, destX, destY, clampedW, clampedH, shouldSendMoveResize);
        if (shouldSendMoveResize)
            moveResizeSent = true;
        handledAny = true;
    }

    return handledAny;
}

/**
 * Return the live animated logical size for a resizing preview.
 * @param {object} preview
 * @returns {{ width: number, height: number } | null}
 */
export function getAnimatedEntrySize(preview) {
    const state = activePreviewResizes?.get(preview);
    if (!state || state.overlayDestroyed)
        return null;
    return {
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

// Consume lm._needsLayout right after size-changed: in GNOME Shell 51 leaving
// it true triggers a competing 200 ms native animateAllocation on Frame 0 while
// OverviewResize or OverviewSlotMotion already drives the preview.
function consumeNeedsLayoutIfResizing(workspace) {
    if (!workspace || (!hasResizingPreviewInWorkspace(workspace) &&
        !OverviewSlotMotion.hasActiveOrPendingForWorkspace(workspace))) {
        return;
    }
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
