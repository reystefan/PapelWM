import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import * as Utils from './utils.js';
import * as WindowState from './windowState.js';
import {
    canStartStabilizing,
    canHandOffToTiling,
    isSpaceReadyForWindow,
    readSizeHint,
    clientSizeHintToFrameSize,
    clampDimensions,
    isGeometryConverged,
    hasCommittedWindowGeometry,
} from './windowStabilizerGuards.js';
import {
    animationsAllowed,
    driver as NiriDriver,
    scaleDurationMs,
} from '../niri/animator.js';
import * as Navigator from '../tiling/navigator.js';
import * as Scratch from '../tiling/scratch.js';
import * as Tiling from '../tiling/tiling.js';
import * as OverviewDnd from '../overview/overviewDnd.js';

const PRE_FIRST_FRAME_WATCHDOG_MS = 1500;
const WAYLAND_STABILIZE_TIMEOUT_MS = 120;
const SLOW_CLIENT_STABILIZE_TIMEOUT_MS = 160;
const GEOMETRY_TOLERANCE_PX = 2;
// Mirror GNOME Shell's native _mapWindow (SHOW_WINDOW_ANIMATION_TIME) for NORMAL windows.
const OPEN_ANIMATION_DURATION_MS = 150;
const OPEN_ANIMATION_SCALE_X = 0.01;
const OPEN_ANIMATION_SCALE_Y = 0.05;

let pendingWindows = null;
let activeOpenAnimations = null;
let signals = null;

/**
 * Determine whether a newly created window should pass through the
 * pre-frame geometry/opacity stabilization barrier.
 * @param {Meta.Window} metaWindow
 * @returns {boolean}
 */
export function shouldStabilizeWindow(metaWindow) {
    if (!metaWindow)
        return false;
    if (metaWindow.window_type !== Meta.WindowType.NORMAL)
        return false;
    if (metaWindow.is_override_redirect() || metaWindow.is_skip_taskbar())
        return false;
    if (metaWindow.get_transient_for() !== null || metaWindow.is_attached_dialog())
        return false;
    if (metaWindow.is_on_all_workspaces())
        return false;
    if (Scratch.isScratchWindow(metaWindow))
        return false;

    // Bypass when peeling a tab out of Chromium/Chrome/Brave/Vivaldi to avoid grab conflicts
    const [, , mods] = global.get_pointer();
    if ((mods & Clutter.ModifierType.BUTTON1_MASK) !== 0) {
        const wmClass = (metaWindow.get_wm_class() || '').toLowerCase();
        if (wmClass.includes('chrom') || wmClass.includes('brave') || wmClass.includes('vivaldi'))
            return false;
    }

    return true;
}

/**
 * Check whether @metaWindow is currently inside the stabilization barrier.
 * @param {Meta.Window} metaWindow
 * @returns {boolean}
 */
export function isWindowStabilizing(metaWindow) {
    return pendingWindows?.has(metaWindow) ?? false;
}

export function clampTargetRect(metaWindow, targetW, targetH) {
    const frame = metaWindow.get_frame_rect();
    const client = metaWindow.frame_rect_to_client_rect(frame);
    const frameDeltaW = frame.width - client.width;
    const frameDeltaH = frame.height - client.height;
    return clampDimensions(
        frame.width,
        frame.height,
        targetW,
        targetH,
        metaWindow.allows_resize(),
        clientSizeHintToFrameSize(
            readSizeHint(metaWindow.get_min_size()),
            frameDeltaW,
            frameDeltaH
        ),
        clientSizeHintToFrameSize(
            readSizeHint(metaWindow.get_max_size()),
            frameDeltaW,
            frameDeltaH
        )
    );
}

function isSlowClient(metaWindow) {
    if (metaWindow.get_client_type() === Meta.WindowClientType.X11)
        return true;
    const wmClass = (metaWindow.get_wm_class() || '').toLowerCase();
    return wmClass.includes('chrom') ||
        wmClass.includes('electron') ||
        wmClass.includes('code') ||
        wmClass.includes('discord') ||
        wmClass.includes('slack') ||
        wmClass.includes('obsidian');
}

function clearStabilizeTimeout(rec) {
    if (rec.timeoutId) {
        GLib.Source.remove(rec.timeoutId);
        rec.timeoutId = 0;
    }
}

function setStabilizeTimeout(rec, delayMs, callback) {
    clearStabilizeTimeout(rec);
    rec.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
        rec.timeoutId = 0;
        callback();
        return GLib.SOURCE_REMOVE;
    });
}

function cleanupPending(metaWindow, restoreOpacity = false) {
    const rec = pendingWindows?.get(metaWindow);
    if (!rec)
        return;

    pendingWindows.delete(metaWindow);
    WindowState.setStabilizing(metaWindow, false);

    clearStabilizeTimeout(rec);
    if (rec.laterId) {
        const laterId = rec.laterId;
        rec.laterId = 0;
        Utils.later_remove(laterId);
    }
    for (const [obj, id] of rec.signalIds) {
        if (obj === rec.actor && (rec.actorDestroyed || obj.is_destroyed()))
            continue;
        obj.disconnect(id);
    }
    rec.signalIds.length = 0;

    if (restoreOpacity) {
        WindowState.setOnStabilized(metaWindow, null);
        delete metaWindow.preferredWidth;
        if (rec.actor && !rec.actor.is_destroyed()) {
            rec.actor.opacity = 255;
            rec.actor.set_scale(1.0, 1.0);
            rec.actor.set_pivot_point(0, 0);
        }
        if (metaWindow.clone)
            metaWindow.clone.opacity = 255;
    }
}

function isOverviewOpen() {
    return Main.overview.visible && !Main.overview.closing;
}

function isRuntimeReadyForStabilization() {
    return canStartStabilizing({
        startingUp: Boolean(Main.layoutManager._startingUp),
        spacesReady: Boolean(Tiling.spaces?.isInitialized && Main.layoutManager.primaryMonitor),
        overviewOpen: isOverviewOpen(),
    });
}

function scheduleFirstFrameIdle(rec) {
    if (rec.firstFrameSeen || rec.revealing || rec.laterId)
        return;
    rec.laterId = Utils.later_add(Meta.LaterType.IDLE, () => {
        rec.laterId = 0;
        if (pendingWindows?.get(rec.metaWindow) === rec && !rec.firstFrameSeen)
            onFirstFrame(rec);
        return GLib.SOURCE_REMOVE;
    });
}

function startStabilizingWindow(metaWindow, actor) {
    if (!pendingWindows || pendingWindows.has(metaWindow))
        return null;

    WindowState.setStabilizing(metaWindow, true);

    // Opacity 0 blocks flashes while keeping first-frame and xdg_toplevel.configure active.
    // Never call actor.freeze(), inhibit_mapped(), or actor.hide() here.
    actor.opacity = 0;

    const rec = {
        metaWindow,
        actor,
        actorDestroyed: false,
        signalIds: [],
        timeoutId: 0,
        laterId: 0,
        firstFrameSeen: false,
        resizeIssued: false,
        targetW: 0,
        targetH: 0,
        targetX: 0,
        targetY: 0,
        revealing: false,
        waitingForOverviewHidden: false,
    };
    pendingWindows.set(metaWindow, rec);

    rec.signalIds.push([
        metaWindow,
        metaWindow.connect('unmanaging', () => cleanupPending(metaWindow, false)),
    ]);
    rec.signalIds.push([
        metaWindow,
        metaWindow.connect('unmanaged', () => cleanupPending(metaWindow, false)),
    ]);
    rec.signalIds.push([
        actor,
        actor.connect('destroy', () => {
            rec.actorDestroyed = true;
            cleanupPending(metaWindow, false);
        }),
    ]);
    rec.signalIds.push([
        actor,
        actor.connect('first-frame', () => {
            // Defer out of Mutter's paint cycle (priv->frame_in_progress is true
            // during first-frame, where change_workspace/stacking asserts in Mutter 51).
            scheduleFirstFrameIdle(rec);
        }),
    ]);
    // Inactive workspaces in Mutter 51 may omit first-frame; fall back to
    // committed frame/buffer geometry from size-changed/damaged signals.
    const maybeStartHiddenFirstFrame = () => {
        if (rec.firstFrameSeen || rec.revealing || rec.laterId)
            return;
        const space = resolveSpaceForWindow(metaWindow);
        if (!space || Tiling.spaces?.isSpaceVisible(space))
            return;
        const frame = metaWindow.get_frame_rect();
        const buffer = metaWindow.get_buffer_rect();
        if (!hasCommittedWindowGeometry(frame.width, frame.height, buffer.width, buffer.height))
            return;
        scheduleFirstFrameIdle(rec);
    };

    rec.signalIds.push([
        metaWindow,
        metaWindow.connect('size-changed', () => {
            maybeStartHiddenFirstFrame();
            checkConvergence(rec);
        }),
    ]);
    rec.signalIds.push([
        actor,
        actor.connect('damaged', () => {
            maybeStartHiddenFirstFrame();
            checkConvergence(rec);
        }),
    ]);
    maybeStartHiddenFirstFrame();

    setStabilizeTimeout(rec, PRE_FIRST_FRAME_WATCHDOG_MS, () => {
        if (!rec.firstFrameSeen)
            cleanupPending(metaWindow, true);
    });

    return rec;
}

function onWindowCreated(_display, metaWindow) {
    if (!signals || !isRuntimeReadyForStabilization())
        return;
    if (!shouldStabilizeWindow(metaWindow))
        return;

    const actor = metaWindow.get_compositor_private();
    if (!actor || actor.is_destroyed())
        return;

    startStabilizingWindow(metaWindow, actor);
}

function adoptPendingOverviewWindows() {
    if (!signals || !isRuntimeReadyForStabilization())
        return;

    const pending = Tiling.spaces?.consumeUninsertedOverviewWindows();
    if (!pending || pending.length === 0)
        return;

    for (const metaWindow of pending) {
        if (!metaWindow || WindowState.isUnmanaging(metaWindow) || pendingWindows.has(metaWindow))
            continue;
        if (!shouldStabilizeWindow(metaWindow))
            continue;

        const actor = metaWindow.get_compositor_private();
        if (!actor || actor.is_destroyed())
            continue;

        const rec = startStabilizingWindow(metaWindow, actor);
        if (!rec)
            continue;

        if (metaWindow.clone)
            metaWindow.clone.opacity = 0;

        // If the client already committed a buffer before Overview started closing,
        // first-frame will not fire again; drive convergence immediately on IDLE.
        const frame = metaWindow.get_frame_rect();
        const buffer = metaWindow.get_buffer_rect();
        if (hasCommittedWindowGeometry(frame.width, frame.height, buffer.width, buffer.height))
            scheduleFirstFrameIdle(rec);
    }
}

function resolveSpaceForWindow(metaWindow) {
    const spaces = Tiling.spaces;
    if (!spaces?.isInitialized)
        return null;
    const direct = spaces.spaceOfWindow(metaWindow);
    if (isSpaceReadyForWindow(spaces, direct) && direct.monitor)
        return direct;
    const ws = metaWindow.get_workspace();
    const space = ws ? spaces.spaceOf(ws) : null;
    return isSpaceReadyForWindow(spaces, space) && space.monitor ? space : null;
}

function computeTargetColumnSize(space, metaWindow) {
    const workArea = space.workArea();
    const minMargin = Settings.prefs.minimum_margin ?? 0;
    const hMargin = Settings.prefs.horizontal_margin ?? 0;
    const maxW = Math.max(200, workArea.width - 2 * minMargin);

    let targetW = metaWindow._targetWidth;
    let targetH = metaWindow._targetHeight;

    if (!(targetW > 0)) {
        const frame = metaWindow.get_frame_rect();
        targetW = frame.width > 0 ? Math.min(frame.width, maxW) : Math.round(maxW * 0.5);

        const pref = metaWindow.preferredWidth ?? Settings.find_winprop(metaWindow)?.preferredWidth;
        if (pref) {
            if (pref.unit === '%') {
                const availW = workArea.width - hMargin * 2 - (Settings.prefs.window_gap ?? 0);
                targetW = Math.floor(availW * Math.min(pref.value / 100.0, 1.0));
            } else if (pref.unit === 'px') {
                targetW = Math.round(pref.value);
            }
        }
        targetW = Math.max(200, Math.min(targetW, maxW));
    }

    if (!(targetH > 0))
        targetH = Math.max(200, workArea.height);

    return [Math.round(targetW), Math.round(targetH)];
}

function computeFinalMonitorPosition(space, metaWindow, clampedW, _clampedH) {
    const workArea = space.workArea();
    const min = workArea.x;
    const max = min + workArea.width;
    const hMargin = Settings.prefs.horizontal_margin ?? 0;
    const minMargin = Settings.prefs.minimum_margin ?? 0;
    const gap = Settings.prefs.window_gap ?? 0;
    const clone = metaWindow.clone;
    const index = space.indexOf(metaWindow);

    let relX = clone ? Math.round(clone.targetX) + space.targetX : min + hMargin;

    if (space.length === 1) {
        relX = min + Math.round((workArea.width - clampedW) / 2);
    } else if (space.focusMode === Tiling.FocusModes.CENTER) {
        relX = min + Math.round((workArea.width - clampedW) / 2);
    } else if (metaWindow.fullscreen) {
        relX = 0;
    } else if (space.focusMode === Tiling.FocusModes.EDGE) {
        if (index === 0 || (Math.abs(relX - min) < Math.abs(relX + clampedW - max) &&
            index !== space.length - 1))
            relX = min + hMargin;
        else
            relX = max - hMargin - clampedW;
    } else if (clampedW > workArea.width * 0.9 - 2 * (hMargin + gap)) {
        relX = min + Math.round((workArea.width - clampedW) / 2);
    } else if (relX + hMargin + clampedW > max) {
        relX = max - hMargin - clampedW;
    } else if (relX < min + hMargin) {
        relX = min + hMargin;
    } else if (relX + clampedW === max) {
        relX = max - minMargin - clampedW;
    } else if (relX === min) {
        relX = min + minMargin;
    }

    const relY = Number.isFinite(clone?.targetY) ? clone.targetY : workArea.y;
    return {
        x: Math.round(space.monitor.x + relX),
        y: Math.round(space.monitor.y + relY),
    };
}

function onFirstFrame(rec) {
    if (rec.firstFrameSeen || rec.revealing)
        return;
    rec.firstFrameSeen = true;

    clearStabilizeTimeout(rec);

    const { metaWindow, actor } = rec;

    if (!actor || actor.is_destroyed() || WindowState.isUnmanaging(metaWindow)) {
        cleanupPending(metaWindow, false);
        return;
    }

    const startingUp = Boolean(Main.layoutManager._startingUp);
    const spacesReady = Boolean(Tiling.spaces?.isInitialized);

    // Revalidate after first-frame when Wayland wm_class / transient hints are populated
    if (!shouldStabilizeWindow(metaWindow)) {
        cleanupPending(metaWindow, true);
        const space = resolveSpaceForWindow(metaWindow);
        const ready = canHandOffToTiling({
            startingUp,
            spacesReady,
            spacePopulated: Boolean(space?._populated),
            hasClone: Boolean(metaWindow.clone),
            isOnAllWorkspaces: metaWindow.is_on_all_workspaces(),
        });
        if (!ready)
            return;
        Tiling.spaces.cancelPendingCreation(metaWindow);
        Tiling.allocateClone(metaWindow);
        Tiling.insertWindow(metaWindow, { existing: false });
        return;
    }

    let space = resolveSpaceForWindow(metaWindow);
    const ready = canHandOffToTiling({
        startingUp,
        spacesReady,
        spacePopulated: Boolean(space?._populated),
        hasClone: Boolean(metaWindow.clone),
    });
    if (!ready) {
        cleanupPending(metaWindow, true);
        return;
    }

    Tiling.allocateClone(metaWindow);
    if (!metaWindow.clone) {
        cleanupPending(metaWindow, true);
        return;
    }
    metaWindow.clone.opacity = 0;

    if (space.indexOf(metaWindow) === -1)
        Tiling.insertWindow(metaWindow, { existing: false });

    if (Scratch.isScratchWindow(metaWindow)) {
        Tiling.spaces.cancelPendingCreation(metaWindow);
        revealScratchWindow(rec);
        return;
    }

    // Re-resolve after insertWindow (handles workspace redirection / overwriteSpace)
    space = resolveSpaceForWindow(metaWindow);
    if (!space || !metaWindow.clone || space.indexOf(metaWindow) === -1) {
        cleanupPending(metaWindow, true);
        return;
    }

    if (metaWindow.is_maximized() || metaWindow.maximized_horizontally || metaWindow.maximized_vertically)
        metaWindow.unmaximize();

    const [desiredW, desiredH] = computeTargetColumnSize(space, metaWindow);
    const [clampedW, clampedH] = clampTargetRect(metaWindow, desiredW, desiredH);
    const { x: targetX, y: targetY } = computeFinalMonitorPosition(space, metaWindow, clampedW, clampedH);

    rec.targetW = clampedW;
    rec.targetH = clampedH;
    rec.targetX = targetX;
    rec.targetY = targetY;
    rec.resizeIssued = true;

    metaWindow._targetWidth = clampedW;
    metaWindow._targetHeight = clampedH;

    const frame = metaWindow.get_frame_rect();
    const needsResize =
        Math.abs(frame.width - clampedW) > GEOMETRY_TOLERANCE_PX ||
        Math.abs(frame.height - clampedH) > GEOMETRY_TOLERANCE_PX;
    const needsMove =
        Math.abs(frame.x - targetX) > GEOMETRY_TOLERANCE_PX ||
        Math.abs(frame.y - targetY) > GEOMETRY_TOLERANCE_PX;

    if (needsResize || needsMove) {
        if (space.monitor && metaWindow.get_monitor() !== space.monitor.index)
            metaWindow.move_to_monitor(space.monitor.index);
        metaWindow.move_resize_frame(false, targetX, targetY, clampedW, clampedH);
    }

    if (!needsResize) {
        scheduleTwoStageReveal(rec);
    } else {
        const deadlineMs = isSlowClient(metaWindow)
            ? SLOW_CLIENT_STABILIZE_TIMEOUT_MS
            : WAYLAND_STABILIZE_TIMEOUT_MS;
        setStabilizeTimeout(rec, deadlineMs, () => {
            scheduleTwoStageReveal(rec);
        });
        checkConvergence(rec);
    }
}

function checkConvergence(rec) {
    if (!rec.resizeIssued || rec.revealing)
        return;

    const frame = rec.metaWindow.get_frame_rect();
    const converged = isGeometryConverged(
        frame.width,
        frame.height,
        rec.targetW,
        rec.targetH,
        GEOMETRY_TOLERANCE_PX
    );

    if (converged)
        scheduleTwoStageReveal(rec);
}

function scheduleTwoStageReveal(rec) {
    if (rec.revealing)
        return;
    rec.revealing = true;

    clearStabilizeTimeout(rec);

    if (rec.laterId) {
        Utils.later_remove(rec.laterId);
        rec.laterId = 0;
    }

    const space = resolveSpaceForWindow(rec.metaWindow);
    if (space && !Tiling.spaces?.isSpaceVisible(space)) {
        rec.laterId = Utils.later_add(Meta.LaterType.IDLE, () => {
            rec.laterId = 0;
            revealWindow(rec);
            return GLib.SOURCE_REMOVE;
        });
        return;
    }

    rec.laterId = Utils.later_add(Meta.LaterType.BEFORE_REDRAW, () => {
        rec.laterId = Utils.later_add(Meta.LaterType.BEFORE_REDRAW, () => {
            rec.laterId = 0;
            revealWindow(rec);
            return GLib.SOURCE_REMOVE;
        });
        return GLib.SOURCE_REMOVE;
    });
}

function resolveOverviewSpaceForScratch(metaWindow) {
    return resolveSpaceForWindow(metaWindow) ??
        Tiling.spaces?.getVisibleSpaceForMonitorIndex(metaWindow.get_monitor()) ??
        Tiling.spaces?.activeSpace ??
        null;
}

function resetOpenVisuals(actor) {
    actor.remove_transition('opacity');
    actor.remove_transition('scale-x');
    actor.remove_transition('scale-y');
    actor.opacity = 255;
    actor.set_scale(1.0, 1.0);
    actor.set_pivot_point(0, 0);
}

function waitForOverviewHidden(rec, onHidden) {
    if (rec.waitingForOverviewHidden)
        return;
    rec.waitingForOverviewHidden = true;
    const hiddenId = Main.overview.connect('hidden', () => {
        rec.waitingForOverviewHidden = false;
        const idx = rec.signalIds.findIndex(([o, i]) => o === Main.overview && i === hiddenId);
        if (idx !== -1) {
            rec.signalIds.splice(idx, 1);
            Main.overview.disconnect(hiddenId);
        }
        if (pendingWindows?.get(rec.metaWindow) === rec)
            onHidden(rec);
    });
    rec.signalIds.push([Main.overview, hiddenId]);
}

function revealScratchWindow(rec) {
    const { metaWindow, actor } = rec;
    rec.revealing = true;

    if (!actor || actor.is_destroyed() || WindowState.isUnmanaging(metaWindow)) {
        cleanupPending(metaWindow, false);
        return;
    }

    if (Main.overview.visible && Main.overview.closing) {
        waitForOverviewHidden(rec, revealScratchWindow);
        return;
    }

    WindowState.setOnStabilized(metaWindow, null);
    cleanupPending(metaWindow, false);
    delete metaWindow.preferredWidth;
    if (metaWindow.clone)
        metaWindow.clone.opacity = 255;

    if (isOverviewOpen()) {
        resetOpenVisuals(actor);
        OverviewDnd.syncWindowAddedToOverview(
            resolveOverviewSpaceForScratch(metaWindow),
            metaWindow
        );
        return;
    }

    if (metaWindow.minimized || !animationsAllowed()) {
        resetOpenVisuals(actor);
        return;
    }

    const prevCancel = activeOpenAnimations?.get(actor);
    if (prevCancel)
        prevCancel();

    let actorDestroyed = false;
    let settled = false;
    let destroyId = 0;

    const detachTracking = () => {
        activeOpenAnimations?.delete(actor);
        if (destroyId && !actorDestroyed && !actor.is_destroyed()) {
            const id = destroyId;
            destroyId = 0;
            actor.disconnect(id);
        }
    };

    const cancelOpen = () => {
        if (settled)
            return;
        settled = true;
        detachTracking();
        if (!actorDestroyed && !actor.is_destroyed())
            resetOpenVisuals(actor);
    };

    activeOpenAnimations?.set(actor, cancelOpen);
    destroyId = actor.connect('destroy', () => {
        actorDestroyed = true;
        destroyId = 0;
        settled = true;
        activeOpenAnimations?.delete(actor);
    });

    const useMotion = St.Settings.get().reducedMotion !== St.ReducedMotion.REDUCE;
    actor.set_pivot_point(0.5, 1.0);
    actor.opacity = 0;
    if (useMotion)
        actor.set_scale(OPEN_ANIMATION_SCALE_X, OPEN_ANIMATION_SCALE_Y);

    actor.ease({
        opacity: 255,
        scale_x: 1.0,
        scale_y: 1.0,
        duration: scaleDurationMs(OPEN_ANIMATION_DURATION_MS, NiriDriver.getAnimationSpeed()),
        mode: Clutter.AnimationMode.EASE_OUT_EXPO,
        onStopped: isFinished => {
            if (settled)
                return;
            settled = true;
            detachTracking();
            // Avoid overwriting _minimizeWindow / _destroyWindow / replacement actor transitions.
            if (isFinished ||
                (!actorDestroyed &&
                    !actor.is_destroyed() &&
                    !actor.get_transition('opacity') &&
                    !actor.get_transition('scale-x') &&
                    !metaWindow.minimized &&
                    !WindowState.isUnmanaging(metaWindow))) {
                if (!actorDestroyed && !actor.is_destroyed())
                    resetOpenVisuals(actor);
            }
        },
    });
}

function revealWindow(rec) {
    const { metaWindow, actor } = rec;

    if (!actor || actor.is_destroyed() || WindowState.isUnmanaging(metaWindow)) {
        cleanupPending(metaWindow, false);
        return;
    }

    // Overview is currently closing (e.g., app launched from Overview/search):
    // keep stabilizing until Overview finishes hiding so the window reveals cleanly
    // on the workspace without racing Space's hidden handler or leaking _mapWindow.
    if (Main.overview.visible && Main.overview.closing) {
        const closingSpace = resolveSpaceForWindow(metaWindow);
        if (closingSpace && closingSpace.indexOf(metaWindow) !== -1)
            WindowState.setOverviewFocusOverride(closingSpace, metaWindow);

        waitForOverviewHidden(rec, revealWindow);
        return;
    }

    const onStabilized = WindowState.consumeOnStabilized(metaWindow);

    cleanupPending(metaWindow, false);

    const space = resolveSpaceForWindow(metaWindow);
    if (!space || !metaWindow.clone || space.indexOf(metaWindow) === -1) {
        delete metaWindow.preferredWidth;
        actor.opacity = 255;
        actor.set_scale(1.0, 1.0);
        if (metaWindow.clone)
            metaWindow.clone.opacity = 255;
        return;
    }

    syncCloneCsdOffset(metaWindow);
    Tiling.allocateClone(metaWindow);

    if (isOverviewOpen()) {
        finalizeWindowForOverview(metaWindow);
        return;
    }

    if (!Tiling.spaces?.isSpaceVisible(space)) {
        actor.opacity = 255;
        actor.set_scale(1.0, 1.0);
        metaWindow.clone.opacity = 255;
        delete metaWindow.preferredWidth;
        if (onStabilized)
            onStabilized();
        else
            Tiling.ensureViewport(metaWindow, space, { force: true, animate: false });
        space.layout(false, { ensure: false, skipMoveDone: true });
        space.finishHiddenLayout();
        Tiling.animateWindow(metaWindow);
        space.detachHiddenCloneSource(metaWindow);
        return;
    }

    actor.opacity = 255;
    actor.set_scale(1.0, 1.0);

    if (!animationsAllowed()) {
        metaWindow.clone.opacity = 255;

        space.layout(space.length > 1);
        delete metaWindow.preferredWidth;
        if (onStabilized)
            onStabilized();
        else
            Tiling.ensureViewport(metaWindow, space);

        if (space._isAnimating) {
            Tiling.animateWindow(metaWindow);
            return;
        }

        if (!actor.is_destroyed()) {
            if (!metaWindow.fullscreen && !metaWindow.is_maximized()) {
                const frame = metaWindow.get_frame_rect();
                const finalX = Math.round(space.monitor.x + space.targetX + metaWindow.clone.targetX);
                const finalY = Math.round(space.monitor.y + metaWindow.clone.targetY);
                if (frame.x !== finalX || frame.y !== finalY)
                    metaWindow.move_frame(false, finalX, finalY);
            }
            Tiling.showWindow(metaWindow);
        }
        return;
    }

    const clone = metaWindow.clone;
    Tiling.animateWindow(metaWindow);

    const prevCancel = activeOpenAnimations?.get(clone);
    if (prevCancel)
        prevCancel();

    let cloneDestroyed = false;
    let settled = false;
    let destroyId = 0;

    const resetCloneVisuals = () => {
        if (!cloneDestroyed)
            resetOpenVisuals(clone);
    };

    const detachTracking = () => {
        activeOpenAnimations?.delete(clone);
        if (destroyId && !cloneDestroyed) {
            const id = destroyId;
            destroyId = 0;
            clone.disconnect(id);
        }
    };

    const cancelOpen = () => {
        if (settled)
            return;
        settled = true;
        detachTracking();
        resetCloneVisuals();
    };

    activeOpenAnimations?.set(clone, cancelOpen);
    destroyId = clone.connect('destroy', () => {
        cloneDestroyed = true;
        destroyId = 0;
        settled = true;
        activeOpenAnimations?.delete(clone);
    });

    // Same shape as GNOME Shell's native map: grow from the bottom center,
    // skipping the scale when the user asked for reduced motion.
    const useMotion = St.Settings.get().reducedMotion !== St.ReducedMotion.REDUCE;
    clone.set_pivot_point(0.5, 1.0);
    clone.opacity = 0;
    if (useMotion)
        clone.set_scale(OPEN_ANIMATION_SCALE_X, OPEN_ANIMATION_SCALE_Y);

    // Start the open transitions before layout/ensureViewport so Easer.isEasing(clone)
    // keeps Space.moveDone() from prematurely calling showWindow().
    clone.ease({
        opacity: 255,
        scale_x: 1.0,
        scale_y: 1.0,
        duration: scaleDurationMs(OPEN_ANIMATION_DURATION_MS, NiriDriver.getAnimationSpeed()),
        mode: Clutter.AnimationMode.EASE_OUT_EXPO,
        onStopped: isFinished => {
            if (settled)
                return;
            settled = true;
            detachTracking();
            resetCloneVisuals();

            if (!isFinished)
                return;

            const cloneNow = metaWindow.clone;
            if (WindowState.isUnmanaging(metaWindow) ||
                !actor || actor.is_destroyed() ||
                !cloneNow ||
                !metaWindow.get_compositor_private() ||
                !metaWindow.get_workspace())
                return;

            const currentSpace = resolveSpaceForWindow(metaWindow);
            if (!currentSpace || currentSpace.indexOf(metaWindow) === -1)
                return;

            if (currentSpace._isAnimating || Navigator.navigating || Tiling.inPreview || Main.overview.visible)
                return;

            if (!metaWindow.fullscreen && !metaWindow.is_maximized()) {
                const frame = metaWindow.get_frame_rect();
                const finalX = Math.round(currentSpace.monitor.x + currentSpace.targetX + cloneNow.targetX);
                const finalY = Math.round(currentSpace.monitor.y + cloneNow.targetY);
                if (frame.x !== finalX || frame.y !== finalY)
                    metaWindow.move_frame(false, finalX, finalY);
            }
            currentSpace.applyClipToClone(metaWindow);
            Tiling.showWindow(metaWindow);
        },
    });

    space.layout(space.length > 1);
    delete metaWindow.preferredWidth;
    if (onStabilized)
        onStabilized();
    else
        Tiling.ensureViewport(metaWindow, space);
}

/**
 * Synchronize the clone child's CSD shadow/border offset (`buffer_rect - frame_rect`)
 * and outer clone frame dimensions.
 * @param {Meta.Window} metaWindow
 */
export function syncCloneCsdOffset(metaWindow) {
    const clone = metaWindow?.clone;
    if (!clone || !clone.cloneActor)
        return;
    const frame = metaWindow.get_frame_rect();
    const buffer = metaWindow.get_buffer_rect();
    clone.cloneActor.set_position(buffer.x - frame.x, buffer.y - frame.y);
    clone.cloneActor.set_size(buffer.width, buffer.height);
    clone.set_size(frame.width, frame.height);
}

function finalizeWindowForOverview(metaWindow) {
    const actor = metaWindow?.get_compositor_private();
    if (!actor || actor.is_destroyed() || WindowState.isUnmanaging(metaWindow))
        return;

    actor.opacity = 255;
    actor.set_scale(1.0, 1.0);
    actor.set_pivot_point(0, 0);
    if (metaWindow.clone)
        metaWindow.clone.opacity = 255;
    delete metaWindow.preferredWidth;
    delete metaWindow.unmapped;

    if (Scratch.isScratchWindow(metaWindow)) {
        Tiling.spaces?.cancelPendingCreation(metaWindow);
        OverviewDnd.syncWindowAddedToOverview(
            resolveOverviewSpaceForScratch(metaWindow),
            metaWindow
        );
        return;
    }

    const space = resolveSpaceForWindow(metaWindow);
    if (space && metaWindow.clone && space.indexOf(metaWindow) !== -1) {
        syncCloneCsdOffset(metaWindow);
        Tiling.allocateClone(metaWindow);
        Tiling.animateWindow(metaWindow);
        WindowState.setOverviewFocusOverride(space, metaWindow);
        space.layout(false);
        Tiling.ensureViewport(space.selectedWindow, space, { force: true, animate: false });
        Tiling.spaces?.cancelPendingCreation(metaWindow);
        OverviewDnd.syncWindowAddedToOverview(space, metaWindow);
    }
}

/**
 * Enable the Wayland window opening stabilizer.
 */
export function enable() {
    pendingWindows = new Map();
    activeOpenAnimations = new Map();
    signals = new Utils.Signals();
    signals.connect(global.display, 'window-created', onWindowCreated);
    signals.connect(Main.overview, 'hiding', () => {
        adoptPendingOverviewWindows();
    });
    signals.connect(Main.overview, 'showing', () => {
        if (activeOpenAnimations) {
            for (const cancel of [...activeOpenAnimations.values()])
                cancel();
            activeOpenAnimations.clear();
        }

        if (pendingWindows) {
            for (const [metaWindow, rec] of [...pendingWindows.entries()]) {
                const wasFirstFrameSeen = rec.firstFrameSeen;
                const actor = rec.actor;
                cleanupPending(metaWindow, true);
                if (!actor || actor.is_destroyed() || WindowState.isUnmanaging(metaWindow))
                    continue;

                if (!wasFirstFrameSeen)
                    Tiling.spaces?.handleOverviewPendingWindow(metaWindow);
                else
                    finalizeWindowForOverview(metaWindow);
            }
        }
    });
}

/**
 * Synchronously disable the stabilizer and restore any pending windows.
 */
export function disable() {
    if (signals) {
        signals.destroy();
        signals = null;
    }
    if (activeOpenAnimations) {
        for (const cancel of [...activeOpenAnimations.values()])
            cancel();
        activeOpenAnimations.clear();
        activeOpenAnimations = null;
    }
    if (pendingWindows) {
        for (const metaWindow of [...pendingWindows.keys()])
            cleanupPending(metaWindow, true);
        pendingWindows.clear();
        pendingWindows = null;
    }
}
