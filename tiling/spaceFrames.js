import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Utils from '../core/utils.js';
import { Easer } from '../core/easer.js';
import { monitorAtCurrentPoint } from '../core/pointerWarp.js';
import * as WindowState from '../core/windowState.js';
import * as BlurCompat from '../core/blurCompat.js';
import * as OverviewDnd from '../overview/overviewDnd.js';
import {
    stack_margin,
    computeMonitorSafeResizeOrigin,
} from './constants.js';
import { isMaximized } from './windowPredicates.js';
import { ensureViewport } from './viewport.js';
import {
    showWindow,
    animateWindow,
} from './windowLifecycle.js';

let host = null;

/**
 * Inject runtime host callbacks from `tiling/tiling.js`.
 * @param {{
 *   getInGrab: () => object | boolean | null,
 *   getInPreview: () => number,
 *   isNavigating: () => boolean,
 * } | null} newHost
 */
export function setHost(newHost) {
    host = newHost;
}

export function findBestVisibleWindow(space) {
    const workArea = space.workArea();
    const viewMin = workArea.x;
    const viewMax = workArea.x + workArea.width;
    const viewCenter = (viewMin + viewMax) / 2;

    let bestOverlapWin = null;
    let bestOverlap = 0;
    let bestOverlapDist = Infinity;

    let closestWin = null;
    let closestDist = Infinity;

    for (const w of space.getWindows()) {
        if (!w.get_compositor_private() || !w.clone)
            continue;
        const left = space.visibleX(w);
        const right = left + w.clone.width;
        const center = (left + right) / 2;
        const dist = Math.abs(center - viewCenter);
        const overlap = Math.max(0, Math.min(right, viewMax) - Math.max(left, viewMin));

        if (overlap > 0) {
            const betterOverlap = overlap > bestOverlap + 1e-3;
            const tiedOverlapCloser = Math.abs(overlap - bestOverlap) <= 1e-3 &&
                (dist < bestOverlapDist - 1e-3 ||
                 (Math.abs(dist - bestOverlapDist) <= 1e-3 && w === space.selectedWindow));
            if (betterOverlap || tiedOverlapCloser) {
                bestOverlapWin = w;
                bestOverlap = overlap;
                bestOverlapDist = dist;
            }
        }

        if (dist < closestDist - 1e-3 ||
            (Math.abs(dist - closestDist) <= 1e-3 && w === space.selectedWindow)) {
            closestWin = w;
            closestDist = dist;
        }
    }

    return bestOverlapWin ?? closestWin;
}

/**
 * Synchronizes real Mutter MetaWindow frame coordinates with the PaperWM Space strip
 * without toggling actor/clone visibility or chrome tracking (safe inside Overview).
 */
export function syncWindowFrames(space) {
    const monitor = space.monitor;
    if (!monitor)
        return;

    space.getWindows().forEach(w => {
        const actor = w.get_compositor_private();
        if (!actor)
            return;

        if (WindowState.isBusy(w) || OverviewDnd.isWindowResizingInOverview(w))
            return;

        if (!w.clone || w.fullscreen || isMaximized(w))
            return;

        const f = w.get_frame_rect();
        let x = space.visibleX(w);
        const y = space.visibleY(w);
        x = Math.max(stack_margin - f.width, x);
        x = Math.min(space.width - stack_margin, x);
        x += monitor.x;

        const hasPendingResize = w.allows_resize() &&
            w._targetWidth > 0 && w._targetHeight > 0 &&
            (f.width !== w._targetWidth || f.height !== w._targetHeight);

        if (hasPendingResize) {
            const resizePos = computeMonitorSafeResizeOrigin({
                frameX: x,
                frameY: y,
                targetW: w._targetWidth,
                targetH: w._targetHeight,
                monitor,
                targetCloneY: w.clone.targetY,
            });
            if (f.x !== resizePos.x || f.y !== resizePos.y) {
                if (w.get_monitor() !== monitor.index)
                    w.move_to_monitor(monitor.index);
                w.move_resize_frame(
                    true, resizePos.x, resizePos.y, w._targetWidth, w._targetHeight
                );
            }
        } else if (f.x !== x || f.y !== y) {
            w.move_frame(true, x, y);
        }
    });
}

export function moveDoneSpace(space, focusedWindowCallback = _focusedWindow => { }) {
    const inGrab = host.getInGrab();
    if (space._inLayout ||
        Math.abs(space.cloneContainer.x - space.targetX) > 1e-3 ||
        Math.abs(space.actor.y) > 1e-3 ||
        host.isNavigating() || host.getInPreview() ||
        Main.overview.visible ||
        // Block when we're carrying a window in dnd
        (inGrab && inGrab.window)
    ) {
        return;
    }

    const display = global.display;
    space.visible = [];
    const monitor = space.monitor;
    if (!monitor || !Main.layoutManager.monitors.includes(monitor))
        return;
    space.getWindows().forEach(w => {
        let actor = w.get_compositor_private();
        if (!actor)
            return;

        // Guard against races with window teardown: an unmanaging window
        // can crash mutter in meta_window_update_monitor().
        if (WindowState.isBusy(w) || OverviewDnd.isWindowResizingInOverview(w))
            return;

        let placeable = space.isPlaceable(w);
        if (placeable)
            space.visible.push(w);

        // Guard against races between move_to and layout
        // eg. moving can kill ongoing resize on wayland
        if (Easer.isEasing(w.clone))
            return;

        let unMovable = w.fullscreen || isMaximized(w);
        if (unMovable)
            return;

        let f = w.get_frame_rect();
        let x = space.visibleX(w);
        let y = space.visibleY(w);
        x = Math.max(stack_margin - f.width, x);
        x = Math.min(space.width - stack_margin, x);
        x += monitor.x;
        if (f.x !== x || f.y !== y) {
            w.move_frame(true, x, y);
        }
    });

    space.visible.forEach(w => {
        if (WindowState.isTransitioning(w) || Easer.isEasing(w.clone))
            return;
        space.applyClipToClone(w);
        showWindow(w);
    });

    space._floating.forEach(w => {
        if (!WindowState.isTransitioning(w))
            showWindow(w);
    });

    space.fixOverlays();

    const hasPendingTransition = space.getWindows().some(
        w => WindowState.isResizing(w) || WindowState.isEndingGrab(w)
    );
    if (!hasPendingTransition && BlurCompat.hasAnyBackdrops()) {
        const visibleSet = new Set(space.visible);
        space.getWindows().forEach(w => {
            if (!visibleSet.has(w))
                BlurCompat.deactivateBackdrop(w);
        });
    }
    if (!hasPendingTransition) {
        // See startAnimate
        Main.layoutManager.untrackChrome(space.background);
        space._isAnimating = false;
    }

    if (space.selectedWindow && space.selectedWindow === display.focus_window) {
        let index = space.indexOf(space.selectedWindow);
        space[index].forEach(w => {
            w.lastFrame = w.get_frame_rect();
        });

        // callback on display.focusWindow window
        focusedWindowCallback(display.focus_window);
    }

    if (!hasPendingTransition)
        space.emit('move-done');
}

/**
 * Applies clipping to metaWindow's clone.
 * @param {object} space
 * @param {Meta.Window} metaWindow
 */
export function applyClipToClone(space, metaWindow) {
    if (!metaWindow || !space.monitor) {
        return;
    }

    let actor = metaWindow.get_compositor_private();
    if (!actor) {
        return;
    }

    // The actor's width/height is not correct right after resize
    const b = metaWindow.get_buffer_rect();
    const x = space.monitor.x - b.x;
    const y = space.monitor.y - b.y;
    const cw = space.monitor.width;
    const ch = space.monitor.height;
    actor.set_clip(x, y, cw, ch);
}

export function startAnimateSpace(space) {
    if (!space.monitor || !space.background)
        return;
    const inGrab = host.getInGrab();
    if (!space._isAnimating) {
        // Tracking the background fixes issue #80
        // It also let us activate window clones clicked during animation
        // Untracked in moveDone
        Main.layoutManager.trackChrome(space.background);
    }

    space.visible.forEach(w => {
        let actor = w.get_compositor_private();
        if (!actor)
            return;
        actor.remove_clip();
        if (inGrab && inGrab.window === w)
            return;
        animateWindow(w);
    });

    space._floating.forEach(w => {
        if (WindowState.isResizing(w))
            return;
        let f = w.get_frame_rect();
        if (!animateWindow(w))
            return;
        w.clone.x = f.x - space.monitor.x;
        w.clone.y = f.y - space.monitor.y;
    });

    if (BlurCompat.isEnabled()) {
        const visibleSet = new Set(space.visible);
        space.getWindows().forEach(w => {
            if (visibleSet.has(w) || WindowState.isStabilizing(w))
                return;
            if (w.clone?.cloneActor?.visible)
                BlurCompat.activateBackdrop(w);
        });
    }

    space._isAnimating = true;
}

export function fixOverlays(space, metaWindow) {
    const clickOverlay = space.monitor?.clickOverlay;
    if (!clickOverlay)
        return;
    metaWindow = metaWindow || space.selectedWindow;
    let index = space.indexOf(metaWindow);
    let target = space.targetX;
    clickOverlay.reset();
    for (let overlay = clickOverlay.right,
        n = index + 1; n < space.length; n++) {
        const mw = space[n].find(w => !WindowState.isUnmanaging(w));
        if (!mw)
            continue;
        let clone = mw.clone;
        let x = clone.targetX + target;
        if (!overlay.target && x + clone.width > space.width) {
            overlay.setTarget(space, n);
            break;
        }
    }

    for (let overlay = clickOverlay.left,
        n = index - 1; n >= 0; n--) {
        const mw = space[n].find(w => !WindowState.isUnmanaging(w));
        if (!mw)
            continue;
        let clone = mw.clone;
        let x = clone.targetX + target;
        if (!overlay.target && x < 0) {
            overlay.setTarget(space, n);
            break;
        }
    }
}

/**
 * Keeps tiled frames synchronized when Mutter snaps a window back after move_frame.
 * @param {object} space
 * @param {Meta.Window} metaWindow
 */
export function syncPositionChangedFrame(space, metaWindow) {
    // Skip frame snap-back during Overview so Main.moveWindowToMonitorAndWorkspace
    // can complete move_to_monitor() before changing workspace.
    if (host.getInGrab() || WindowState.isBusy(metaWindow) || Main.overview.visible || !space.monitor)
        return;

    const f = metaWindow.get_frame_rect();
    const clone = metaWindow.clone;
    if (!clone)
        return;
    let x = space.visibleX(metaWindow);
    const y = space.monitor.y + clone.targetY;
    x = Math.min(space.width - stack_margin, Math.max(stack_margin - f.width, x));
    x += space.monitor.x;

    if (f.x === x && f.y === y) {
        delete metaWindow._pos_mismatch_count;
        return;
    }

    // Guard against recursive position-changed loops (PaperWM#769).
    if (metaWindow._pos_mismatch_count && metaWindow._pos_mismatch_count > 1) {
        console.warn(`clone/window position-changed recursive call: ${metaWindow.title}`);
        return;
    }

    metaWindow._pos_mismatch_count = metaWindow._pos_mismatch_count ? metaWindow._pos_mismatch_count + 1 : 0;
    metaWindow.move_frame(true, x, y);
}

/**
 * Reconciles active space focus and viewport after the GNOME Overview finishes hiding.
 * @param {object} space
 * @param {() => object | null} getSpaces
 */
export function handleSpaceOverviewHidden(space, getSpaces) {
    const spaces = getSpaces();
    if (!spaces.isActiveSpace(space)) {
        WindowState.clearOverviewFocusOverride(space);
        return;
    }

    const monitor = monitorAtCurrentPoint();
    const targetSpace = monitor ? spaces.monitors.get(monitor) : null;
    if (targetSpace && space !== targetSpace)
        targetSpace.activateWithFocus(targetSpace.selectedWindow, false, false);

    const focusOverride = targetSpace ? WindowState.consumeOverviewFocusOverride(targetSpace) : null;
    WindowState.clearOverviewFocusOverride(space);

    Utils.later_remove(space._overviewHiddenLaterId);
    space._overviewHiddenLaterId = Utils.later_add(Meta.LaterType.IDLE, () => {
        space._overviewHiddenLaterId = 0;
        const currentSpaces = getSpaces();
        if (!currentSpaces || !space.signals || !targetSpace || !targetSpace.monitor)
            return GLib.SOURCE_REMOVE;
        if (focusOverride && !WindowState.isUnmanaging(focusOverride) &&
            targetSpace.indexOf(focusOverride) >= 0 &&
            currentSpaces.isActiveSpace(targetSpace)) {
            targetSpace.selectedWindow = focusOverride;
            targetSpace.moveDone();
            if (global.display.focus_window !== focusOverride)
                focusOverride.activate(global.get_current_time());
            return GLib.SOURCE_REMOVE;
        }

        targetSpace.moveDone(() => {
            ensureViewport(global.display.focus_window, space, {
                moveto: true,
                force: true,
            });
        });
        return GLib.SOURCE_REMOVE;
    });
}
