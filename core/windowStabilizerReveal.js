/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Clutter from 'gi://Clutter';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as WindowState from './windowState.js';
import {
    animationsAllowed,
    driver as MotionDriver,
    scaleDurationMs,
} from '../motion/animator.js';
import * as Navigator from '../tiling/navigator.js';
import * as Scratch from '../tiling/scratch.js';
import * as Tiling from '../tiling/tiling.js';
import * as OverviewDnd from '../overview/overviewDnd.js';

// Mirror GNOME Shell's native _mapWindow (SHOW_WINDOW_ANIMATION_TIME) for NORMAL windows.
const OPEN_ANIMATION_DURATION_MS = 150;
const OPEN_ANIMATION_SCALE_X = 0.01;
const OPEN_ANIMATION_SCALE_Y = 0.05;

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

/**
 * Cancel any in-flight open reveal animations tracked in @activeOpenAnimations.
 * @param {Map<Clutter.Actor, () => void> | null} activeOpenAnimations
 */
export function cancelAllOpenAnimations(activeOpenAnimations) {
    if (!activeOpenAnimations)
        return;
    for (const cancel of [...activeOpenAnimations.values()])
        cancel();
    activeOpenAnimations.clear();
}

function resolveOverviewSpaceForScratch(metaWindow, resolveSpaceForWindow) {
    return resolveSpaceForWindow(metaWindow) ??
        Tiling.spaces?.getVisibleSpaceForMonitorIndex(metaWindow.get_monitor()) ??
        Tiling.spaces?.activeSpace ??
        null;
}

export function resetOpenVisuals(actor) {
    actor.remove_transition('opacity');
    actor.remove_transition('scale-x');
    actor.remove_transition('scale-y');
    actor.opacity = 255;
    actor.set_scale(1.0, 1.0);
    actor.set_pivot_point(0, 0);
}

export function waitForOverviewHidden(rec, pendingWindows, onHidden) {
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

export function finalizeWindowForOverview(metaWindow, resolveSpaceForWindow) {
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
            resolveOverviewSpaceForScratch(metaWindow, resolveSpaceForWindow),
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

export function revealScratchWindow(rec, ctx) {
    const {
        pendingWindows,
        activeOpenAnimations,
        cleanupPending,
        resolveSpaceForWindow,
        isOverviewOpen,
    } = ctx;
    const { metaWindow, actor } = rec;
    rec.revealing = true;

    if (!actor || actor.is_destroyed() || WindowState.isUnmanaging(metaWindow)) {
        cleanupPending(metaWindow, false);
        return;
    }

    if (Main.overview.visible && Main.overview.closing) {
        waitForOverviewHidden(rec, pendingWindows, nextRec => revealScratchWindow(nextRec, ctx));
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
            resolveOverviewSpaceForScratch(metaWindow, resolveSpaceForWindow),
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
        duration: scaleDurationMs(OPEN_ANIMATION_DURATION_MS, MotionDriver.getAnimationSpeed()),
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

export function revealWindow(rec, ctx) {
    const {
        pendingWindows,
        activeOpenAnimations,
        cleanupPending,
        resolveSpaceForWindow,
        isOverviewOpen,
    } = ctx;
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

        waitForOverviewHidden(rec, pendingWindows, nextRec => revealWindow(nextRec, ctx));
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
        finalizeWindowForOverview(metaWindow, resolveSpaceForWindow);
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
        duration: scaleDurationMs(OPEN_ANIMATION_DURATION_MS, MotionDriver.getAnimationSpeed()),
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
