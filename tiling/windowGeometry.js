/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2017-2026 PaperWM contributors (https://github.com/paperwm/PaperWM)
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import * as WindowState from '../core/windowState.js';
import * as OverviewDnd from '../overview/overviewDnd.js';
import { computeMonitorSafeResizeOrigin } from './constants.js';
import {
    isMaximized,
    isMaximizedHorizontal,
} from './windowPredicates.js';
import { move_to } from './viewport.js';
import { centerWindow } from './windowCommands.js';

let host = null;

/**
 * Inject runtime host callbacks from `tiling/tiling.js`.
 * @param {{
 *   getSpaces: () => object | null,
 *   getInGrab: () => object | boolean | null,
 *   getSignals: () => import('../core/utils.js').Signals | null,
 *   scheduleLater: (type: Meta.LaterType, callback: () => void) => number,
 *   isNavigating: () => boolean,
 *   resetMinimaps: () => void,
 * } | null} newHost
 */
export function setHost(newHost) {
    host = newHost;
}

export function isClampedLayoutTarget(metaWindow, monitorIndex, targetW, targetH) {
    const clamped = metaWindow._clampedLayoutSize;
    return Boolean(
        clamped &&
        clamped.monitorIndex === monitorIndex &&
        clamped.width === targetW &&
        clamped.height === targetH
    );
}

/**
 * Reconciles a tiled window's actual height with `_targetHeight` after
 * monitor/workspace transitions. Returns `false` when the window height has
 * settled (or matches a known clamped layout size) so periodic pollers can stop.
 */
export function reconcileWindowTargetHeight(metaWindow, { checkOverviewResizing = false } = {}) {
    const frame = metaWindow.get_frame_rect();
    const targetH = metaWindow._targetHeight;
    if (targetH === frame.height)
        return false;

    if (typeof targetH !== 'number' || targetH <= 0)
        return true;

    if (host.getInGrab() ||
        WindowState.isBusy(metaWindow) ||
        (checkOverviewResizing && OverviewDnd.isWindowResizingInOverview(metaWindow)) ||
        !metaWindow.allows_resize() ||
        metaWindow.fullscreen ||
        isMaximized(metaWindow)) {
        return true;
    }

    const space = host.getSpaces()?.spaceOfWindow(metaWindow);
    if (!space?.monitor)
        return true;

    const targetW = (typeof metaWindow._targetWidth === 'number' && metaWindow._targetWidth > 0)
        ? metaWindow._targetWidth
        : frame.width;
    if (isClampedLayoutTarget(metaWindow, space.monitor.index, targetW, targetH))
        return false;

    const resizePos = computeMonitorSafeResizeOrigin({
        frameX: frame.x,
        frameY: frame.y,
        targetW,
        targetH,
        monitor: space.monitor,
        targetCloneY: metaWindow.clone?.targetY,
    });
    if (metaWindow.get_monitor() !== space.monitor.index)
        metaWindow.move_to_monitor(space.monitor.index);
    metaWindow.move_resize_frame(true, resizePos.x, resizePos.y, targetW, targetH);
    return true;
}

export function addPositionHandler(metaWindow) {
    if (metaWindow._positionHandlerAdded)
        return;

    host.getSignals().connect(metaWindow, 'position-changed', positionChangeHandler);
    metaWindow._positionHandlerAdded = true;
}

export function addResizeHandler(metaWindow) {
    if (metaWindow._resizeHandlerAdded)
        return;

    host.getSignals().connect(metaWindow, 'size-changed', mw => {
        host.scheduleLater(Meta.LaterType.RESIZE, () => {
            resizeHandler(mw);
        });
    });
    metaWindow._resizeHandlerAdded = true;
}

export function positionChangeHandler(metaWindow) {
    // Don't overwrite the saved pre-fullscreen position while fullscreen
    if (metaWindow.fullscreen || metaWindow._fullscreen_lock)
        return;

    saveFullscreenFrame(metaWindow);
}

export function resizeHandler(metaWindow) {
    const spaces = host?.getSpaces();
    if (!spaces)
        return;

    if (host.isNavigating())
        host.resetMinimaps();

    const inGrab = host.getInGrab();
    if (inGrab && inGrab.window === metaWindow)
        return;

    if (WindowState.isTransitioning(metaWindow) ||
        OverviewDnd.isWindowResizingInOverview(metaWindow))
        return;

    // Reached asynchronously (Meta.LaterType.RESIZE); the window may have
    // started unmanaging in the meantime.
    if (WindowState.isUnmanaging(metaWindow) || metaWindow.get_compositor_private() === null)
        return;

    const space = spaces.spaceOfWindow(metaWindow);
    if (!space)
        return;

    const frame = metaWindow.get_frame_rect();
    const targetWidth = metaWindow._targetWidth;
    const targetHeight = metaWindow._targetHeight;
    const lastLayoutFrame = metaWindow._last_layout_frame;
    const matchesClampedLayout = Boolean(
        space.monitor &&
        isClampedLayoutTarget(metaWindow, space.monitor.index, targetWidth, targetHeight)
    );
    const keepClampedTarget = matchesClampedLayout &&
        frame.width === lastLayoutFrame?.width &&
        frame.height === lastLayoutFrame?.height;
    if (keepClampedTarget) {
        metaWindow._targetWidth = targetWidth;
        metaWindow._targetHeight = targetHeight;
    } else {
        delete metaWindow._clampedLayoutSize;
        metaWindow._targetWidth = null;
        metaWindow._targetHeight = null;
    }

    if (space.indexOf(metaWindow) === -1) {
        nonTiledSizeHandler(metaWindow);
        if (Main.overview.visible && !Main.overview.closing)
            OverviewDnd.notifySpaceTopologyChanged(space);
        return;
    }

    const fsf = metaWindow._fullscreen_frame;
    const selected = metaWindow === space.selectedWindow;
    let addCallback = false;
    let needLayout = false;

    if (!keepClampedTarget && (targetWidth !== frame.width || targetHeight !== frame.height))
        needLayout = true;

    if (fsf && (fsf.width !== frame.width || fsf.height !== frame.height))
        needLayout = true;

    const moveTo = (x, animate) => {
        move_to(space, metaWindow, { x, animate });
    };

    // Suppress background container animations when entering fullscreen
    if (metaWindow.fullscreen) {
        metaWindow._fullscreen_lock = true;
        space.hideSelection();
        space.layout(false, { callback: () => moveTo(0, false), centerIfOne: false });
        return;
    }

    space.showSelection();
    if (!space.monitor)
        return;

    let x = (metaWindow._fullscreen_frame?.x ?? frame.x) - space.monitor.x;
    if (!isMaximized(metaWindow) && !isMaximizedHorizontal(metaWindow))
        x = Math.max(x, Settings.prefs.horizontal_margin);

    let exitingFullscreen = false;
    if (metaWindow._fullscreen_lock) {
        exitingFullscreen = true;
        space.enableWindowPositionBar();
        delete metaWindow._fullscreen_lock;
        needLayout = true;
        addCallback = true;
    } else {
        saveFullscreenFrame(metaWindow, true);
    }

    if (needLayout && !space._inLayout) {
        let callback = () => {};
        if (addCallback && !host.isNavigating() && selected) {
            callback = () => {
                moveTo(x, true);
            };
        }

        // Resizing directly inside `size-changed` causes feedback loops (#73); queue instead.
        space.queueLayout(true, { callback, centerIfOne: false, animateResizes: !exitingFullscreen });
    }

    if (space.length === 1)
        centerWindow(metaWindow);

    if (Main.overview.visible && !Main.overview.closing)
        OverviewDnd.notifySpaceTopologyChanged(space);
}

/**
 * Resize handler for non-tiled windows.
 * @param {Meta.Window} metaWindow
 */
export function nonTiledSizeHandler(metaWindow) {
    if (metaWindow.fullscreen) {
        metaWindow._fullscreen_lock = true;
        return;
    }

    if (metaWindow._fullscreen_lock) {
        delete metaWindow._fullscreen_lock;
        const fsf = metaWindow._fullscreen_frame;
        if (fsf) {
            metaWindow.move_resize_frame(true, fsf.x, fsf.y, fsf.width, fsf.height);
            delete metaWindow._fullscreen_frame;
        }
    } else {
        saveFullscreenFrame(metaWindow);
    }
}

/**
 * Saves a metaWindow's frame x, y, width, and height for restoring
 * after exiting fullscreen mode.
 * @param {Meta.Window} metaWindow
 * @param {boolean} [tiled]
 */
export function saveFullscreenFrame(metaWindow, tiled) {
    const frame = metaWindow.get_frame_rect();
    const fsf = metaWindow._fullscreen_frame ?? {};
    metaWindow._fullscreen_frame = fsf;
    fsf.x = frame.x;
    fsf.y = frame.y;
    fsf.width = frame.width;
    fsf.height = frame.height;

    if (tiled)
        fsf.tiledWidth = frame.width;
}
