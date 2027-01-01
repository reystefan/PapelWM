import { SPRING_PRESETS } from '../motion/math.js';
import { driver as MotionDriver, animationsAllowed } from '../motion/driver.js';
import {
    computeInitialDropScale,
    computeVisualOriginFromBox,
    projectVisualOriginToStripOffset,
    resolveInitialDropOpacity,
    shouldAnimateOffset,
} from './overviewMotionMath.js';

const SLOT_OFFSET_X_PROP = '_motion_overview_slot_dx';
const SLOT_OFFSET_Y_PROP = '_motion_overview_slot_dy';
const SLOT_SCALE_PROP = 'scale_x';
const SLOT_OPACITY_PROP = '_motion_overview_slot_opacity';

/**
 * @typedef {{
 *   x: number,
 *   y: number,
 *   width: number,
 *   height: number,
 *   anchorCenter: boolean,
 *   startOpacity?: number,
 * }} VisualBox
 *
 * @typedef {{
 *   workspace: object,
 *   preview: object,
 *   curOffsetX: number,
 *   curOffsetY: number,
 *   curScale: number,
 *   curOpacity: number,
 *   scaleActive: boolean,
 *   opacityActive: boolean,
 *   pausedForCommit: boolean,
 *   pendingVelocities: { vx0: number, vy0: number, vScale0: number, vOpacity0: number } | null,
 *   destroyId: number,
 *   generation: number,
 * }} MotionState
 */

/** @type {Map<object, MotionState>|null} */
let activeMotions = null;
/** @type {Map<object, Map<object, VisualBox>>|null} */
let pendingSnapshots = null;
/** @type {Set<object>|null} */
let commitHeldPreviews = null;
/** @type {{ invalidateStripSlots: (workspace: object, rebuildTopology?: boolean) => void }|null} */
let host = null;

/**
 * Inject runtime host callbacks so `overview/overviewSlotMotion.js` stays acyclic
 * from `overview/overviewDnd.js`.
 * @param {{ invalidateStripSlots: (workspace: object, rebuildTopology?: boolean) => void } | null} callbacks
 */
export function setHost(callbacks) {
    host = callbacks;
}

function readPreviewAllocationBox(container, preview) {
    if (!container || !preview || !preview.visible || preview.get_parent() !== container)
        return null;

    // Read allocation directly: child insertions queue relayout (has_allocation() === false)
    // while preview.allocation still holds the last rendered box (0x0 if never allocated).
    const alloc = preview.allocation;
    const width = alloc.x2 - alloc.x1;
    const height = alloc.y2 - alloc.y1;
    if (!Number.isFinite(alloc.x1) || !Number.isFinite(alloc.y1) ||
        !Number.isFinite(width) || !Number.isFinite(height) ||
        width <= 0 || height <= 0) {
        return null;
    }

    return {
        x: alloc.x1,
        y: alloc.y1,
        width,
        height,
        anchorCenter: false,
    };
}

function ensureWorkspaceSnapshotMap(workspace) {
    let wsSnapshot = pendingSnapshots.get(workspace);
    if (!wsSnapshot) {
        wsSnapshot = new Map();
        pendingSnapshots.set(workspace, wsSnapshot);
    }
    return wsSnapshot;
}

function hasPendingMotion(motion) {
    return Math.abs(motion.curOffsetX) >= 0.1 ||
        Math.abs(motion.curOffsetY) >= 0.1 ||
        motion.scaleActive ||
        motion.opacityActive;
}

function removeMotion(preview, { disconnectDestroy = true } = {}) {
    const motion = activeMotions?.get(preview);
    if (!motion)
        return;

    activeMotions.delete(preview);
    MotionDriver.cancelProperty(preview, SLOT_OFFSET_X_PROP);
    MotionDriver.cancelProperty(preview, SLOT_OFFSET_Y_PROP);
    MotionDriver.cancelProperty(preview, SLOT_SCALE_PROP);
    MotionDriver.cancelProperty(preview, SLOT_OPACITY_PROP);

    if (disconnectDestroy) {
        preview.set_scale(1, 1);
        preview.set_pivot_point(0, 0);
        preview.opacity = 255;
    }

    if (motion.destroyId !== 0) {
        const destroyId = motion.destroyId;
        motion.destroyId = 0;
        if (disconnectDestroy)
            preview.disconnect(destroyId);
    }
}

function launchMotionSprings(motion, { vx0 = 0, vy0 = 0, vScale0 = 0, vOpacity0 = 0 } = {}) {
    const { preview } = motion;
    motion.pausedForCommit = false;
    motion.pendingVelocities = null;

    let doneX = Math.abs(motion.curOffsetX) < 0.1 && Math.abs(vx0) < 0.5;
    let doneY = Math.abs(motion.curOffsetY) < 0.1 && Math.abs(vy0) < 0.5;
    let doneScale = !motion.scaleActive ||
        (Math.abs(1.0 - motion.curScale) <= 1e-4 && Math.abs(vScale0) <= 1e-3);
    let doneOpacity = !motion.opacityActive ||
        (Math.abs(255 - motion.curOpacity) < 0.5 && Math.abs(vOpacity0) < 0.5);

    if (doneX)
        motion.curOffsetX = 0;
    if (doneY)
        motion.curOffsetY = 0;
    if (doneScale && motion.scaleActive) {
        motion.scaleActive = false;
        motion.curScale = 1.0;
        preview.set_scale(1, 1);
        preview.set_pivot_point(0, 0);
    }
    if (doneOpacity && motion.opacityActive) {
        motion.opacityActive = false;
        motion.curOpacity = 255;
        preview.opacity = 255;
    }

    const generation = ++motion.generation;
    const isAlive = () =>
        activeMotions?.get(preview) === motion && motion.generation === generation;

    const checkAllDone = () => {
        if (!isAlive())
            return;
        if (doneX && doneY && doneScale && doneOpacity) {
            const ws = motion.workspace;
            removeMotion(preview);
            if (ws)
                host?.invalidateStripSlots(ws, false);
        }
    };

    if (!doneX && isAlive()) {
        MotionDriver.animateSpring(preview, SLOT_OFFSET_X_PROP, 0, SPRING_PRESETS.windowMovement, {
            from: motion.curOffsetX,
            initialVelocity: vx0,
            onUpdate: value => {
                if (!isAlive())
                    return;
                motion.curOffsetX = value;
                if (!MotionDriver.isAnimating(preview, SLOT_OFFSET_Y_PROP))
                    host?.invalidateStripSlots(motion.workspace, false);
            },
            onComplete: () => {
                doneX = true;
                motion.curOffsetX = 0;
                checkAllDone();
            },
        });
    }

    if (!doneY && isAlive()) {
        MotionDriver.animateSpring(preview, SLOT_OFFSET_Y_PROP, 0, SPRING_PRESETS.windowMovement, {
            from: motion.curOffsetY,
            initialVelocity: vy0,
            onUpdate: value => {
                if (!isAlive())
                    return;
                motion.curOffsetY = value;
                host?.invalidateStripSlots(motion.workspace, false);
            },
            onComplete: () => {
                doneY = true;
                motion.curOffsetY = 0;
                checkAllDone();
            },
        });
    }

    if (!doneScale && isAlive()) {
        preview.remove_transition('scale-y');
        MotionDriver.animateSpring(preview, SLOT_SCALE_PROP, 1.0, SPRING_PRESETS.windowMovement, {
            from: motion.curScale,
            initialVelocity: vScale0,
            onUpdate: value => {
                if (!isAlive())
                    return;
                motion.curScale = value;
                preview.scale_y = value;
            },
            onComplete: () => {
                if (!isAlive())
                    return;
                doneScale = true;
                motion.scaleActive = false;
                motion.curScale = 1.0;
                preview.set_scale(1, 1);
                preview.set_pivot_point(0, 0);
                checkAllDone();
            },
        });
    }

    if (!doneOpacity && isAlive()) {
        preview.remove_transition('opacity');
        MotionDriver.animateSpring(preview, SLOT_OPACITY_PROP, 255, SPRING_PRESETS.windowMovement, {
            from: motion.curOpacity,
            initialVelocity: vOpacity0,
            onUpdate: value => {
                if (!isAlive())
                    return;
                motion.curOpacity = value;
                preview.opacity = Math.round(Math.max(0, Math.min(255, value)));
            },
            onComplete: () => {
                if (!isAlive())
                    return;
                doneOpacity = true;
                motion.opacityActive = false;
                motion.curOpacity = 255;
                preview.opacity = 255;
                checkAllDone();
            },
        });
    }

    if (doneX && doneY && doneScale && doneOpacity)
        checkAllDone();
}

/**
 * Initialize Overview slot position offset tracking.
 */
export function enable() {
    activeMotions = new Map();
    pendingSnapshots = new Map();
    commitHeldPreviews = new Set();
}

/**
 * Synchronously tear down all Overview slot offset motions, snapshots, and host callbacks.
 */
export function disable() {
    finishAll();
    activeMotions = null;
    pendingSnapshots = null;
    commitHeldPreviews = null;
    host = null;
}

/**
 * Capture current on-screen allocations for all previews in `workspace` before a
 * topology rebuild or drop. Reuses an existing unconsumed snapshot map for the
 * same workspace so multiple `invalidateStripSlots()` calls cannot clobber Frame-0 anchors.
 * @param {object} workspace
 * @param {{
 *   droppedPreview?: object | null,
 *   droppedVisualRect?: VisualBox | null,
 *   excludePreview?: object | null,
 * }} [options]
 */
export function captureWorkspaceSnapshot(workspace, {
    droppedPreview = null,
    droppedVisualRect = null,
    excludePreview = null,
} = {}) {
    if (!activeMotions || !pendingSnapshots || !workspace)
        return;

    const container = workspace._container;
    const windows = container?.layout_manager?._windows;
    if (!container || !windows)
        return;

    const wsSnapshot = ensureWorkspaceSnapshotMap(workspace);
    if (excludePreview && excludePreview !== droppedPreview)
        wsSnapshot.delete(excludePreview);
    if (droppedPreview && droppedVisualRect)
        wsSnapshot.set(droppedPreview, droppedVisualRect);

    for (const preview of windows.keys()) {
        if (preview === excludePreview || wsSnapshot.has(preview))
            continue;
        const box = readPreviewAllocationBox(container, preview);
        if (box)
            wsSnapshot.set(preview, box);
    }

    if (wsSnapshot.size === 0)
        pendingSnapshots.delete(workspace);
}

/**
 * Capture a single preview's current on-screen allocation if no snapshot is already pending.
 * Used when layout resizing begins before `invalidateStripSlots(workspace, true)`.
 * @param {object} workspace
 * @param {object} preview
 */
export function capturePreviewIfNeeded(workspace, preview) {
    if (!activeMotions || !pendingSnapshots || !workspace || !preview)
        return;

    const existingMap = pendingSnapshots.get(workspace);
    if (existingMap?.has(preview))
        return;

    const box = readPreviewAllocationBox(workspace._container, preview);
    if (!box)
        return;

    const wsSnapshot = existingMap ?? ensureWorkspaceSnapshotMap(workspace);
    wsSnapshot.set(preview, box);
}

/**
 * Pause position offset springs for `preview` while `OverviewResize` waits for
 * the client's first commit so position and size springs launch in lock-step.
 * @param {object} preview
 */
export function holdForResizeCommit(preview) {
    if (!commitHeldPreviews || !preview)
        return;

    commitHeldPreviews.add(preview);
    const motion = activeMotions?.get(preview);
    if (!motion || motion.pausedForCommit)
        return;

    const vx0 = MotionDriver.getVelocity(preview, SLOT_OFFSET_X_PROP);
    const vy0 = MotionDriver.getVelocity(preview, SLOT_OFFSET_Y_PROP);
    const vScale0 = motion.scaleActive ? MotionDriver.getVelocity(preview, SLOT_SCALE_PROP) : 0;
    const vOpacity0 = motion.opacityActive ? MotionDriver.getVelocity(preview, SLOT_OPACITY_PROP) : 0;
    MotionDriver.cancelProperty(preview, SLOT_OFFSET_X_PROP);
    MotionDriver.cancelProperty(preview, SLOT_OFFSET_Y_PROP);
    MotionDriver.cancelProperty(preview, SLOT_SCALE_PROP);
    MotionDriver.cancelProperty(preview, SLOT_OPACITY_PROP);
    motion.pausedForCommit = true;
    motion.pendingVelocities = { vx0, vy0, vScale0, vOpacity0 };
}

/**
 * Release the commit hold on `preview` and resume/start any deferred offset springs.
 * @param {object} preview
 */
export function releaseCommitHold(preview) {
    if (!commitHeldPreviews || !preview)
        return;

    commitHeldPreviews.delete(preview);
    const motion = activeMotions?.get(preview);
    if (!motion || !motion.pausedForCommit)
        return;

    const velocities = motion.pendingVelocities ?? { vx0: 0, vy0: 0, vScale0: 0, vOpacity0: 0 };
    if (animationsAllowed() && hasPendingMotion(motion)) {
        launchMotionSprings(motion, velocities);
    } else {
        const ws = motion.workspace;
        removeMotion(preview);
        if (ws)
            host?.invalidateStripSlots(ws, false);
    }
}

/**
 * Resolve any pending Frame-0 visual snapshot for `preview` against its new slot
 * target and return the active strip-space offset `(offsetX, offsetY)`.
 * @param {object | null} workspace
 * @param {object | null} preview
 * @param {number} targetX
 * @param {number} targetY
 * @param {number} slotW
 * @param {number} slotH
 * @param {number} scale
 * @returns {{ offsetX: number, offsetY: number }}
 */
export function resolveAndGetOffset(workspace, preview, targetX, targetY, slotW, slotH, scale) {
    if (!activeMotions || !pendingSnapshots || !preview)
        return { offsetX: 0, offsetY: 0 };

    const wsSnapshot = workspace ? pendingSnapshots.get(workspace) : null;
    if (wsSnapshot?.has(preview)) {
        const box = wsSnapshot.get(preview);
        wsSnapshot.delete(preview);

        const origin = computeVisualOriginFromBox(box, slotW, slotH);
        if (!origin)
            return { offsetX: 0, offsetY: 0 };

        const { offsetX, offsetY } = projectVisualOriginToStripOffset({
            visX: origin.visX,
            visY: origin.visY,
            targetX,
            targetY,
            scale,
        });

        preview.remove_transition('allocation');

        if (!animationsAllowed()) {
            removeMotion(preview);
            return { offsetX: 0, offsetY: 0 };
        }

        const startScale = computeInitialDropScale(box, slotW, slotH);
        const startOpacity = resolveInitialDropOpacity(box);
        const hasScaleMotion = startScale !== null;
        const hasOpacityMotion = startOpacity !== null;
        const hasOffsetMotion = shouldAnimateOffset(offsetX, offsetY, scale);

        const existing = activeMotions.get(preview) ?? null;
        if (existing && !existing.pausedForCommit && !commitHeldPreviews.has(preview) &&
            !hasScaleMotion && !hasOpacityMotion &&
            Math.abs(offsetX - existing.curOffsetX) < 0.5 &&
            Math.abs(offsetY - existing.curOffsetY) < 0.5) {
            return { offsetX: existing.curOffsetX, offsetY: existing.curOffsetY };
        }

        let vx0 = 0;
        let vy0 = 0;
        let vScale0 = 0;
        let vOpacity0 = 0;
        if (existing) {
            if (existing.pausedForCommit) {
                vx0 = existing.pendingVelocities?.vx0 ?? 0;
                vy0 = existing.pendingVelocities?.vy0 ?? 0;
                vScale0 = existing.pendingVelocities?.vScale0 ?? 0;
                vOpacity0 = existing.pendingVelocities?.vOpacity0 ?? 0;
            } else {
                vx0 = MotionDriver.getVelocity(preview, SLOT_OFFSET_X_PROP);
                vy0 = MotionDriver.getVelocity(preview, SLOT_OFFSET_Y_PROP);
                vScale0 = existing.scaleActive ? MotionDriver.getVelocity(preview, SLOT_SCALE_PROP) : 0;
                vOpacity0 = existing.opacityActive ? MotionDriver.getVelocity(preview, SLOT_OPACITY_PROP) : 0;
            }
            MotionDriver.cancelProperty(preview, SLOT_OFFSET_X_PROP);
            MotionDriver.cancelProperty(preview, SLOT_OFFSET_Y_PROP);
            MotionDriver.cancelProperty(preview, SLOT_SCALE_PROP);
            MotionDriver.cancelProperty(preview, SLOT_OPACITY_PROP);
        }

        const keepExistingScale = Boolean(existing?.scaleActive) && !hasScaleMotion;
        const keepExistingOpacity = Boolean(existing?.opacityActive) && !hasOpacityMotion;
        if (!hasOffsetMotion && !hasScaleMotion && !hasOpacityMotion &&
            !keepExistingScale && !keepExistingOpacity) {
            if (existing)
                removeMotion(preview);
            return { offsetX: 0, offsetY: 0 };
        }

        const resolvedOffsetX = hasOffsetMotion ? offsetX : 0;
        const resolvedOffsetY = hasOffsetMotion ? offsetY : 0;
        const nextVx0 = hasOffsetMotion ? vx0 : 0;
        const nextVy0 = hasOffsetMotion ? vy0 : 0;

        let motion = existing;
        if (!motion) {
            motion = {
                workspace,
                preview,
                curOffsetX: resolvedOffsetX,
                curOffsetY: resolvedOffsetY,
                curScale: 1.0,
                curOpacity: 255,
                scaleActive: false,
                opacityActive: false,
                pausedForCommit: false,
                pendingVelocities: null,
                destroyId: 0,
                generation: 0,
            };
            motion.destroyId = preview.connect('destroy', () => {
                commitHeldPreviews?.delete(preview);
                removeMotion(preview, { disconnectDestroy: false });
            });
            activeMotions.set(preview, motion);
        } else {
            motion.workspace = workspace;
            motion.curOffsetX = resolvedOffsetX;
            motion.curOffsetY = resolvedOffsetY;
        }

        if (hasScaleMotion) {
            motion.curScale = startScale;
            motion.scaleActive = true;
            vScale0 = 0;
            preview.remove_transition('scale-x');
            preview.remove_transition('scale-y');
            preview.set_pivot_point(0.5, 0.5);
            preview.set_scale(startScale, startScale);
        }
        if (hasOpacityMotion) {
            motion.curOpacity = startOpacity;
            motion.opacityActive = true;
            vOpacity0 = 0;
            preview.remove_transition('opacity');
            preview.opacity = startOpacity;
        }

        if (commitHeldPreviews.has(preview)) {
            motion.pausedForCommit = true;
            motion.pendingVelocities = { vx0: nextVx0, vy0: nextVy0, vScale0, vOpacity0 };
        } else {
            launchMotionSprings(motion, { vx0: nextVx0, vy0: nextVy0, vScale0, vOpacity0 });
        }

        return { offsetX: resolvedOffsetX, offsetY: resolvedOffsetY };
    }

    const active = activeMotions.get(preview);
    if (active)
        return { offsetX: active.curOffsetX, offsetY: active.curOffsetY };

    return { offsetX: 0, offsetY: 0 };
}

/**
 * Discard any unconsumed snapshot entries for `workspace` after `computeWindowSlots()`
 * so closed or unplaced previews never retain stale boxes.
 * @param {object} workspace
 */
export function clearPendingSnapshot(workspace) {
    pendingSnapshots?.delete(workspace);
}

/**
 * Return whether `workspace` has active slot offset springs or an unconsumed snapshot.
 * @param {object} workspace
 * @returns {boolean}
 */
export function hasActiveOrPendingForWorkspace(workspace) {
    if (!workspace)
        return false;
    if (pendingSnapshots?.get(workspace)?.size > 0)
        return true;
    if (!activeMotions)
        return false;
    for (const motion of activeMotions.values()) {
        if (motion.workspace === workspace)
            return true;
    }
    return false;
}

/**
 * Return whether `preview` currently has an active or commit-held slot offset motion.
 * @param {object} preview
 * @returns {boolean}
 */
export function isAnimatingPreview(preview) {
    return Boolean(activeMotions?.has(preview));
}

/**
 * Synchronously finish and clear slot offset motion for a single preview.
 * @param {object} preview
 */
export function finishForPreview(preview) {
    commitHeldPreviews?.delete(preview);
    if (pendingSnapshots && preview) {
        for (const [ws, wsSnapshot] of pendingSnapshots) {
            if (wsSnapshot.delete(preview) && wsSnapshot.size === 0)
                pendingSnapshots.delete(ws);
        }
    }
    removeMotion(preview);
}

/**
 * Synchronously finish all slot offset motions and pending snapshots for `workspace`.
 * @param {object} workspace
 */
export function finishForWorkspace(workspace) {
    if (!workspace)
        return;
    pendingSnapshots?.delete(workspace);
    if (!activeMotions)
        return;
    for (const [preview, motion] of [...activeMotions.entries()]) {
        if (motion.workspace === workspace) {
            commitHeldPreviews?.delete(preview);
            removeMotion(preview);
        }
    }
}

/**
 * Synchronously finish all slot offset motions, commit holds, and pending snapshots.
 */
export function finishAll() {
    pendingSnapshots?.clear();
    commitHeldPreviews?.clear();
    if (!activeMotions)
        return;
    for (const preview of [...activeMotions.keys()])
        removeMotion(preview);
}
