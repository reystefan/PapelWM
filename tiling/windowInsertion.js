/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2017-2026 PaperWM contributors (https://github.com/paperwm/PaperWM)
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import * as WindowState from '../core/windowState.js';
import { shouldSkipWorkspaceWindowAdded } from '../core/windowStabilizerGuards.js';
import { driver as MotionDriver } from '../motion/animator.js';
import * as OverviewDnd from '../overview/overviewDnd.js';
import { shouldConsumePendingAppDrop } from '../overview/dnd/appDropQueue.js';
import { SlurpInsertPosition } from './constants.js';
import {
    isTransient,
    isMaximized,
    unmaximize,
} from './windowPredicates.js';
import {
    getOpenWindowPositionIndex,
    ensureViewport,
} from './viewport.js';
import { toggleMaximizeHorizontally } from './resizeCommands.js';
import {
    activateWindowAfterRendered,
    slurp,
} from './windowCommands.js';
import {
    addPositionHandler,
    addResizeHandler,
    resizeHandler,
} from './windowGeometry.js';
import {
    registerWindow,
    allocateClone,
    callbackOnActorShow,
    focus_handler,
    showWindow,
    animateWindow,
    isWindowAnimating,
} from './windowLifecycle.js';

let host = null;

/**
 * Inject runtime host callbacks from `tiling/tiling.js`.
 * @param {{
 *   getSpaces: () => object | null,
 *   getInGrab: () => object | boolean | null,
 *   getSignals: () => import('../core/utils.js').Signals | null,
 *   scheduleLater: (type: Meta.LaterType, callback: () => void) => number,
 *   setFullscreenStartTimeout: (timeout: number | null) => void,
 *   clearFullscreenStartTimeout: () => void,
 *   setStackSlurpTimeout: (timeout: number | null) => void,
 *   clearStackSlurpTimeout: () => void,
 *   isScratchWindow: (metaWindow: Meta.Window) => boolean,
 *   makeScratch: (metaWindow: Meta.Window) => void,
 * } | null} newHost
 */
export function setHost(newHost) {
    host = newHost;
}

/**
 * Types of windows which should never be tiled.
 */
export function add_filter(meta_window) {
    if (isTransient(meta_window))
        return false;

    if (meta_window.window_type !== Meta.WindowType.NORMAL)
        return false;

    if (meta_window.is_on_all_workspaces())
        return false;

    if (host.isScratchWindow(meta_window))
        return false;

    return true;
}

/**
 * Handle windows leaving workspaces.
 */
export function remove_handler(workspace, meta_window) {
    // Note: If `meta_window` was closed and had focus at the time, the next
    // window has already received the `focus` signal at this point.
    const space = host.getSpaces().spaceOf(workspace);
    space.removeWindow(meta_window);
    space.enableWindowPositionBar();

    const actor = meta_window.get_compositor_private();
    if (!actor) {
        host.getSignals().disconnect(meta_window);
        if (meta_window.clone && meta_window.clone.mapped) {
            meta_window.clone.destroy();
            meta_window.clone = null;
        }
    }
}

/**
 * Handle windows entering workspaces.
 */
export function add_handler(ws, metaWindow) {
    const inGrab = host.getInGrab();
    const actor = metaWindow.get_compositor_private();
    const spaces = host.getSpaces();

    if (shouldSkipWorkspaceWindowAdded({
        hasActor: Boolean(actor),
        hasClone: Boolean(metaWindow.clone),
        isMapped: Boolean(metaWindow.mapped),
        isPendingCreation: Boolean(spaces?.hasPendingCreation(metaWindow)),
        isStabilizing: WindowState.isStabilizing(metaWindow),
        isResizing: WindowState.isResizing(metaWindow),
        isOverviewPending: WindowState.isOverviewPending(metaWindow),
        isGrabbed: Boolean(inGrab && inGrab.window === metaWindow),
    }))
        return;

    const targetSpace = spaces?.spaceOf(ws) ?? spaces?.spaceOfWindow(metaWindow);
    const overviewDropTarget = targetSpace
        ? OverviewDnd.consumePendingInterDrop(metaWindow, targetSpace)
        : null;
    insertWindow(metaWindow, {
        existing: !metaWindow.redirected,
        overviewDropTarget,
    });
    delete metaWindow.redirected;
}

function connectWindowGeometryHandlers(metaWindow, tiled) {
    if (tiled)
        animateWindow(metaWindow);

    addResizeHandler(metaWindow);
    addPositionHandler(metaWindow);
    delete metaWindow.unmapped;
}

function redirectToSelectedSpaceIfNeeded(spaces, metaWindow, existing, pendingAppDrop) {
    if (existing ||
        pendingAppDrop ||
        Main.overview.visible ||
        metaWindow.is_on_all_workspaces() ||
        !spaces.selectedSpace?.workspace ||
        metaWindow.get_workspace() === spaces.selectedSpace.workspace) {
        return false;
    }

    if (WindowState.isStabilizing(metaWindow)) {
        // add_handler() skips stabilizing windows, so redirect and continue
        // inserting directly into spaces.selectedSpace.
        metaWindow.change_workspace(spaces.selectedSpace.workspace);
        return false;
    }

    metaWindow.redirected = true;
    metaWindow.change_workspace(spaces.selectedSpace.workspace);
    return true;
}

function resolveNewWindowWinprops(metaWindow, pendingAppDrop) {
    let addToScratch = false;
    let overwriteSpace;
    let focusOnOpen = false;

    const winprop = Settings.find_winprop(metaWindow);
    if (!winprop)
        return { addToScratch, overwriteSpace, focusOnOpen };

    if (winprop.oneshot)
        Settings.winprops.splice(Settings.winprops.indexOf(winprop), 1);

    if (winprop.scratch_layer) {
        console.debug('#winprops', `Move ${metaWindow?.title} to scratch`);
        addToScratch = true;
        return { addToScratch, overwriteSpace, focusOnOpen };
    }

    if (pendingAppDrop?.dropTarget?.kind !== 'stack')
        metaWindow.preferredWidth = winprop.preferredWidth;

    if (!pendingAppDrop) {
        overwriteSpace = winprop.spaceIndex;
        if (overwriteSpace !== undefined) {
            if (typeof overwriteSpace !== 'number') {
                console.error('#winprops', `${overwriteSpace} is not a valid index. Ignoring.`);
                overwriteSpace = undefined;
            } else if (winprop.focus) {
                console.debug('#winprops', `setting ${metaWindow?.title} to focusOnOpen`);
                focusOnOpen = true;
            }
        }
    }

    return { addToScratch, overwriteSpace, focusOnOpen };
}

/**
 * Windows that open already fullscreen are inserted as normal first and
 * re-fullscreened after a short delay on actor show (PaperWM#638).
 */
function scheduleFullscreenReapplyOnShow(actor, metaWindow) {
    animateWindow(metaWindow);
    callbackOnActorShow(actor, () => {
        host.clearFullscreenStartTimeout();
        host.setFullscreenStartTimeout(GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            if (Main.overview.visible || WindowState.isUnmanaging(metaWindow) ||
                !metaWindow.get_compositor_private()) {
                host?.setFullscreenStartTimeout(null);
                return GLib.SOURCE_REMOVE;
            }
            metaWindow.unmake_fullscreen();
            showWindow(metaWindow);
            metaWindow.make_fullscreen();
            host?.setFullscreenStartTimeout(null);
            return GLib.SOURCE_REMOVE;
        }));
    });
}

function moveWindowToPendingAppDropSpace(metaWindow, pendingAppDrop) {
    const { targetSpace } = pendingAppDrop;
    if (metaWindow.get_workspace() !== targetSpace.workspace) {
        // Guard against synchronous re-entrant Workspace::window-added -> add_handler()
        // when overviewPending was already cleared in _completePendingCreation().
        const wasOverviewPending = WindowState.isOverviewPending(metaWindow);
        if (!wasOverviewPending)
            WindowState.setOverviewPending(metaWindow, true);
        metaWindow.change_workspace(targetSpace.workspace);
        if (!wasOverviewPending)
            WindowState.setOverviewPending(metaWindow, false);
    }
    if (targetSpace.monitor && metaWindow.get_monitor() !== targetSpace.monitor.index)
        metaWindow.move_to_monitor(targetSpace.monitor.index);
}

function redirectWindowToOverwriteSpace(spaces, space, metaWindow, overwriteSpace, focusOnOpen) {
    const newspace = spaces.spaceOfIndex(overwriteSpace);
    if (!newspace) {
        Main.notify(
            `PapelWM [winprop]: cannot open window on workspace ${overwriteSpace} (index)`,
            `"${metaWindow?.title}" cannot be opened on workspace with index ${overwriteSpace} \n` +
            '(workspace not found). Opening on current workspace instead.'
        );
        console.warn(
            '#winprops',
            `overwriteSpace with index ${overwriteSpace} does not exist. ` +
            `Opening "${metaWindow?.title}" on current space.`
        );
        return false;
    }

    console.debug('#winprops', `inserting window into space ${newspace.name}`);
    metaWindow.overwriteSpace = overwriteSpace;
    if (focusOnOpen)
        metaWindow.focusOnOpen = true;
    metaWindow.change_workspace(newspace.workspace);
    metaWindow.foreach_transient(t => {
        space.addFloating(t);
    });
    connectWindowGeometryHandlers(metaWindow, true);
    insertWindow(metaWindow, { existing: true });
    delete metaWindow.overwriteSpace;
    delete metaWindow.focusOnOpen;
    if (WindowState.isStabilizing(metaWindow)) {
        WindowState.setOnStabilized(metaWindow, () => {
            delete metaWindow.preferredWidth;
            ensureViewport(metaWindow, newspace);
        });
    } else {
        delete metaWindow.preferredWidth;
    }
    return true;
}

function syncClonePositionToSpace(space, metaWindow) {
    const clone = metaWindow.clone;
    let ok, x, y;
    // Compute matching coordinates before reparenting the clone into cloneContainer
    if (isWindowAnimating(metaWindow)) {
        const point = clone.apply_transform_to_point(new Graphene.Point3D({ x: 0, y: 0 }));
        [ok, x, y] = space.cloneContainer.transform_stage_point(point.x, point.y);
    } else {
        const frame = metaWindow.get_frame_rect();
        [ok, x, y] = space.cloneContainer.transform_stage_point(frame.x, frame.y);
    }
    if (ok)
        clone.set_position(x, y);
}

function applyOpenPositionSlurp(active, metaWindow, dropCallback, useTimeout) {
    let slurpPosition;
    switch (Settings.prefs.open_window_position) {
    case Settings.OpenWindowPositions.DOWN:
        slurpPosition = SlurpInsertPosition.BELOW;
        break;
    case Settings.OpenWindowPositions.UP:
        slurpPosition = SlurpInsertPosition.ABOVE;
        break;
    }

    if (!slurpPosition) {
        dropCallback(metaWindow);
        return;
    }

    if (!useTimeout) {
        slurp(active, slurpPosition);
        dropCallback(metaWindow);
        return;
    }

    host.clearStackSlurpTimeout();
    host.setStackSlurpTimeout(GLib.timeout_add(
        GLib.PRIORITY_DEFAULT,
        100,
        () => {
            host?.setStackSlurpTimeout(null);
            slurp(active, slurpPosition);
            dropCallback(metaWindow);
            return GLib.SOURCE_REMOVE;
        }
    ));
}

function insertPendingAppDropWindow(spaces, space, metaWindow, actor, clone, dropTarget) {
    metaWindow.unmake_above();
    if (isMaximized(metaWindow)) {
        unmaximize(metaWindow);
        if (!WindowState.isStabilizing(metaWindow))
            toggleMaximizeHorizontally(metaWindow);
    }
    if (dropTarget.kind === 'stack')
        delete metaWindow.preferredWidth;

    if (Main.overview.visible && !Main.overview.closing) {
        space.moveWindowInOverview(metaWindow, dropTarget);
        focus_handler(metaWindow);
        connectWindowGeometryHandlers(metaWindow, true);
        delete metaWindow.preferredWidth;
        WindowState.setOverviewFocusOverride(space, metaWindow);
        space.setSpaceTopbarElementsVisible(true);
        ensureViewport(metaWindow, space, { force: true, animate: false });
        space.syncWindowFrames();
        OverviewDnd.syncWindowAddedToOverview(space, metaWindow);
        return;
    }

    const isSpaceVisible = spaces.isSpaceVisible(space);
    const placed = space.insertNewWindowAtDropTarget(metaWindow, dropTarget, {
        animate: false,
        skipMoveDone: !isSpaceVisible,
    });
    if (!placed)
        return;

    MotionDriver.cancelProperty(clone, 'x');
    MotionDriver.cancelProperty(clone, 'y');
    clone.x = clone.targetX;
    clone.y = clone.targetY;

    const hasCustom = Object.keys(placed.customAllocators).length > 0;
    const isStabilizing = WindowState.isStabilizing(metaWindow);

    if (isSpaceVisible) {
        const isStabilizingSingle = isStabilizing && space.length === 1;
        space.layout(
            !Main.overview.visible && !isStabilizingSingle,
            hasCustom ? { customAllocators: placed.customAllocators } : undefined
        );
    } else {
        space.finishHiddenLayout();
    }

    if (isStabilizing) {
        if (isSpaceVisible && space.length === 1) {
            MotionDriver.cancelProperty(space.cloneContainer, 'x');
            space.cloneContainer.x = space.targetX;
        }
        connectWindowGeometryHandlers(metaWindow, true);
        WindowState.setOnStabilized(metaWindow, () => {
            delete metaWindow.preferredWidth;
            const currentSpaces = host?.getSpaces();
            if (currentSpaces?.isSpaceVisible(space)) {
                focus_handler(metaWindow);
                Main.activateWindow(metaWindow);
                ensureViewport(metaWindow, space);
            } else {
                space.selectedWindow = metaWindow;
                ensureViewport(metaWindow, space, { force: true, animate: false });
            }
            space.setSpaceTopbarElementsVisible(true);
            space.updateWindowPositionBar();
        });
        return;
    }

    connectWindowGeometryHandlers(metaWindow, true);
    delete metaWindow.preferredWidth;
    if (isSpaceVisible) {
        focus_handler(metaWindow);
        resizeHandler(metaWindow);
        const onActorShown = () => {
            Main.activateWindow(metaWindow);
            ensureViewport(metaWindow, space);
            space.setSpaceTopbarElementsVisible(true);
            space.updateWindowPositionBar();
        };
        if (actor.visible)
            onActorShown();
        else
            callbackOnActorShow(actor, onActorShown);
    } else {
        space.selectedWindow = metaWindow;
        ensureViewport(metaWindow, space, { force: true, animate: false });
        space.setSpaceTopbarElementsVisible(true);
        space.updateWindowPositionBar();
        space.detachHiddenCloneSource(metaWindow);
    }
}

function finalizeNewTiledWindow(space, metaWindow, actor, active, dropCallback) {
    const clone = metaWindow.clone;
    MotionDriver.cancelProperty(clone, 'x');
    MotionDriver.cancelProperty(clone, 'y');
    clone.x = clone.targetX;
    clone.y = clone.targetY;

    const isStabilizing = WindowState.isStabilizing(metaWindow);
    const isStabilizingSingle = isStabilizing && space.length === 1;
    space.layout(!Main.overview.visible && !isStabilizingSingle);

    if (isStabilizing) {
        if (space.length === 1) {
            MotionDriver.cancelProperty(space.cloneContainer, 'x');
            space.cloneContainer.x = space.targetX;
        }
        connectWindowGeometryHandlers(metaWindow, true);
        WindowState.setOnStabilized(metaWindow, () => {
            delete metaWindow.preferredWidth;
            focus_handler(metaWindow);
            Main.activateWindow(metaWindow);
            ensureViewport(space.selectedWindow, space);
            space.setSpaceTopbarElementsVisible(true);
            applyOpenPositionSlurp(active, metaWindow, dropCallback, true);
        });
        return;
    }

    if (Main.overview.visible) {
        focus_handler(metaWindow);
        connectWindowGeometryHandlers(metaWindow, true);
        delete metaWindow.preferredWidth;
        WindowState.setOverviewFocusOverride(space, metaWindow);
        space.setSpaceTopbarElementsVisible(true);
        applyOpenPositionSlurp(active, metaWindow, dropCallback, false);
        ensureViewport(metaWindow, space, { force: true, animate: false });
        OverviewDnd.syncWindowAddedToOverview(space, metaWindow);
        return;
    }

    focus_handler(metaWindow);
    resizeHandler(metaWindow);
    connectWindowGeometryHandlers(metaWindow, true);

    const onActorShown = () => {
        delete metaWindow.preferredWidth;
        Main.activateWindow(metaWindow);
        ensureViewport(space.selectedWindow, space);
        space.setSpaceTopbarElementsVisible(true);
        applyOpenPositionSlurp(active, metaWindow, dropCallback, true);
    };
    if (!actor || actor.visible)
        onActorShown();
    else
        callbackOnActorShow(actor, onActorShown);
}

function finalizeExistingTiledWindow(spaces, space, metaWindow, active, dropping, dropCallback) {
    space.layout(!Main.overview.visible);
    animateWindow(metaWindow);

    if (metaWindow.overwriteSpace !== undefined) {
        delete metaWindow.overwriteSpace;
        if (!metaWindow.focusOnOpen || Main.overview.visible) {
            delete metaWindow.focusOnOpen;
            if (!Main.overview.visible)
                return;
        } else {
            delete metaWindow.focusOnOpen;
            console.debug('#winprops', 'focusing space of inserted window');
            host.scheduleLater(Meta.LaterType.IDLE, () => {
                const currentSpaces = host?.getSpaces();
                if (!currentSpaces || WindowState.isUnmanaging(metaWindow))
                    return;
                currentSpaces.spaceOfWindow(metaWindow)?.activateWithFocus(metaWindow, false, true);
            });
        }
    }

    if (metaWindow === global.display.focus_window) {
        focus_handler(metaWindow);
    } else if (!Main.overview.visible && space === spaces.activeSpace) {
        Main.activateWindow(metaWindow);
    } else {
        ensureViewport(space.selectedWindow, space, {
            force: Main.overview.visible,
            animate: !Main.overview.visible,
        });
    }

    if (Main.overview.visible)
        OverviewDnd.syncWindowAddedToOverview(space, metaWindow);

    if (dropping)
        applyOpenPositionSlurp(active, metaWindow, dropCallback, false);
}

/**
 * Insert the window into its space if appropriate. Requires MetaWindowActor.
 *
 * Called from `Workspace::window-added` if the window already exists,
 * and from `Display::window-created` (via PendingWindowTracker) for new windows
 * once the MetaWindowActor exists.
 */
export function insertWindow(metaWindow, options = {}) {
    const spaces = host?.getSpaces();
    if (!spaces || !spaces.isInitialized)
        return;

    const actor = metaWindow.get_compositor_private();
    if (!actor)
        return;

    const existing = options?.existing ?? false;
    const dropping = options?.dropping ?? false;
    const dropCallback = options?.dropCallback ?? function() {};

    let pendingAppDrop = null;
    if (shouldConsumePendingAppDrop({
        existing,
        hasOverviewDropTarget: Boolean(options?.overviewDropTarget),
        passesAddFilter: add_filter(metaWindow),
        isSkipTaskbar: metaWindow.is_skip_taskbar(),
        isScratchWinprop: Boolean(Settings.find_winprop(metaWindow)?.scratch_layer),
    })) {
        pendingAppDrop = OverviewDnd.consumePendingAppDrop(metaWindow, spaces);
    }

    if (redirectToSelectedSpaceIfNeeded(spaces, metaWindow, existing, pendingAppDrop))
        return;

    let overwriteSpace;
    let focusOnOpen = false;
    if (!existing) {
        const resolved = resolveNewWindowWinprops(metaWindow, pendingAppDrop);
        overwriteSpace = resolved.overwriteSpace;
        focusOnOpen = resolved.focusOnOpen;

        if (resolved.addToScratch) {
            connectWindowGeometryHandlers(metaWindow, false);
            host.makeScratch(metaWindow);
            if (Main.overview.visible)
                OverviewDnd.syncWindowAddedToOverview(spaces.spaceOfWindow(metaWindow), metaWindow);
            else
                activateWindowAfterRendered(actor, metaWindow);
            delete metaWindow.preferredWidth;
            return;
        }

        if (metaWindow.fullscreen)
            scheduleFullscreenReapplyOnShow(actor, metaWindow);
    }

    if (metaWindow.is_on_all_workspaces()) {
        connectWindowGeometryHandlers(metaWindow, false);
        showWindow(metaWindow);
        delete metaWindow.preferredWidth;
        return;
    }

    if (host.isScratchWindow(metaWindow)) {
        host.makeScratch(metaWindow);
        delete metaWindow.preferredWidth;
        return;
    }

    if (pendingAppDrop)
        moveWindowToPendingAppDropSpace(metaWindow, pendingAppDrop);

    const space = spaces.spaceOfWindow(metaWindow);
    if (!space || !space._populated)
        return;

    if (overwriteSpace !== undefined &&
        redirectWindowToOverwriteSpace(spaces, space, metaWindow, overwriteSpace, focusOnOpen)) {
        return;
    }

    const active = space.selectedWindow;
    if (!metaWindow.clone) {
        if (!registerWindow(metaWindow))
            return;
        allocateClone(metaWindow);
    }

    if (!add_filter(metaWindow)) {
        connectWindowGeometryHandlers(metaWindow, false);
        space.addFloating(metaWindow);
        if (space.monitor)
            metaWindow.move_to_monitor(space.monitor.index);
        showWindow(metaWindow);
        // Keep floating dialogs above tiled windows in the space
        if (!existing)
            metaWindow.make_above();
        delete metaWindow.preferredWidth;
        return;
    }

    if (space.indexOf(metaWindow) !== -1)
        return;

    syncClonePositionToSpace(space, metaWindow);

    if (options?.overviewDropTarget && Main.overview.visible) {
        metaWindow.unmake_above();
        if (isMaximized(metaWindow))
            unmaximize(metaWindow);
        space.moveWindowInOverview(metaWindow, options.overviewDropTarget);
        animateWindow(metaWindow);
        if (metaWindow === global.display.focus_window)
            focus_handler(metaWindow);
        OverviewDnd.syncWindowAddedToOverview(space, metaWindow);
        return;
    }

    if (pendingAppDrop) {
        insertPendingAppDropWindow(spaces, space, metaWindow, actor, metaWindow.clone, pendingAppDrop.dropTarget);
        return;
    }

    if (!space.addWindow(metaWindow, getOpenWindowPositionIndex(space)))
        return;

    metaWindow.unmake_above();
    if (isMaximized(metaWindow)) {
        unmaximize(metaWindow);
        if (!WindowState.isStabilizing(metaWindow))
            toggleMaximizeHorizontally(metaWindow);
    }

    // Run a non-animated pre-layout to compute initial target positions/sizes
    space.layout(false, { consumePreferredWidth: false, clampTargetX: false });

    if (!existing)
        finalizeNewTiledWindow(space, metaWindow, actor, active, dropCallback);
    else
        finalizeExistingTiledWindow(spaces, space, metaWindow, active, dropping, dropCallback);
}
