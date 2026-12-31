import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import * as Utils from '../core/utils.js';
import {
    getModiferState,
    monitorAtCurrentPoint,
    warpPointerToMonitor,
} from '../core/pointerWarp.js';
import * as WindowState from '../core/windowState.js';
import { shouldSkipWorkspaceWindowAdded } from '../core/windowStabilizerGuards.js';
import * as BlurCompat from '../core/blurCompat.js';
import { driver as NiriDriver } from '../niri/animator.js';
import * as OverviewDnd from '../overview/overviewDnd.js';
import { shouldConsumePendingAppDrop } from '../overview/appDropQueue.js';
import { SlurpInsertPosition, computeMonitorSafeResizeOrigin } from './constants.js';
import {
    isTiled,
    isTransient,
    isMaximized,
    isMaximizedHorizontal,
    unmaximize,
    is_override_redirect,
    sortWindows,
} from './windowPredicates.js';
import {
    getOpenWindowPositionIndex,
    ensureViewport,
    move_to,
    setAllWorkspacesInactive,
} from './viewport.js';
import { toggleMaximizeHorizontally } from './resizeCommands.js';
import {
    activateWindowAfterRendered,
    centerWindow,
    slurp,
    barf,
} from './windowCommands.js';

let host = null;

/**
 * Inject runtime host callbacks from `tiling/tiling.js`.
 * @param {{
 *   getSpaces: () => object | null,
 *   getInGrab: () => object | boolean | null,
 *   setInGrab: (value: object | boolean | null) => void,
 *   getSignals: () => Utils.Signals | null,
 *   scheduleLater: (type: Meta.LaterType, callback: () => void) => number,
 *   trackWorkspaceChangeTimeout: (timeout: number) => void,
 *   untrackWorkspaceChangeTimeout: (timeout: number) => void,
 *   setFullscreenStartTimeout: (timeout: number | null) => void,
 *   clearFullscreenStartTimeout: () => void,
 *   setStackSlurpTimeout: (timeout: number | null) => void,
 *   clearStackSlurpTimeout: () => void,
 *   isNavigating: () => boolean,
 *   resetMinimaps: () => void,
 *   isScratchWindow: (metaWindow: Meta.Window) => boolean,
 *   makeScratch: (metaWindow: Meta.Window) => void,
 *   unmakeScratch: (metaWindow: Meta.Window) => void,
 *   createMoveGrab: (metaWindow: Meta.Window, type: Meta.GrabOp) => object,
 *   createResizeGrab: () => object,
 *   fixTopBar: () => void,
 * } | null} newHost
 */
export function setHost(newHost) {
    host = newHost;
}

function isClampedLayoutTarget(metaWindow, monitorIndex, targetW, targetH) {
    const clamped = metaWindow._clampedLayoutSize;
    return Boolean(
        clamped &&
        clamped.monitorIndex === monitorIndex &&
        clamped.width === targetW &&
        clamped.height === targetH
    );
}

export function registerWindow(metaWindow) {
    if (is_override_redirect(metaWindow)) {
        return false;
    }

    if (metaWindow.clone) {
        // Can now happen when setting session-modes to "unlock-dialog" or
        // resetting gnome-shell in-place (e.g. on X11)
        console.warn("window already registered", metaWindow.title);
        return false;
    }

    const signals = host.getSignals();
    const actor = metaWindow.get_compositor_private();
    if (!actor)
        return false;
    const cloneActor = new Clutter.Clone({ source: actor });
    const clone = new Clutter.Actor();
    clone.add_child(cloneActor);

    // create shade
    const shade = new St.Widget({ style_class: 'papelwm-clone-shade' });
    // default opacity
    clone.add_child(shade);
    Utils.actor_raise(shade);
    shade.opacity = 0;
    shade.hide();

    metaWindow.clone = clone;
    metaWindow.clone.cloneActor = cloneActor;
    metaWindow.clone.shade = shade;

    clone.targetX = 0;
    clone.meta_window = metaWindow;

    signals.connect(metaWindow, "focus", (metaWindow, user_data) => {
        focus_handler(metaWindow, user_data);
    });
    signals.connect(metaWindow, 'size-changed', allocateClone);
    // Note: runs before gnome-shell's minimize handling code
    signals.connect(metaWindow, 'notify::fullscreen', () => {
        // if window is in a column, expel it
        barf(metaWindow, metaWindow);

        /**
         * Set fullscreen windows to "always on top".  This is to ensure
         * that the fullscreened window is "above" modal windows.
         */
        if (metaWindow.fullscreen) {
            metaWindow._fullscreen_lock = true;
            // get current "above" value (for later restoring)
            metaWindow._fullscreen_above = metaWindow.is_above();
            metaWindow.make_above();
        }
        else {
            if (metaWindow._fullscreen_above != null) {
                if (!metaWindow._fullscreen_above) {
                    metaWindow.unmake_above();
                }
                delete metaWindow._fullscreen_above;
            }
            host.scheduleLater(Meta.LaterType.IDLE, () => {
                if (!host?.getSpaces() || WindowState.isUnmanaging(metaWindow) ||
                    !metaWindow.get_compositor_private()) {
                    return;
                }
                if (!metaWindow.fullscreen && metaWindow._fullscreen_lock) {
                    if (WindowState.isTransitioning(metaWindow)) {
                        delete metaWindow._fullscreen_lock;
                        host.getSpaces().spaceOfWindow(metaWindow)?.enableWindowPositionBar();
                    } else {
                        resizeHandler(metaWindow);
                    }
                }
            });
        }

        host.getSpaces().spaceOfWindow(metaWindow)?.setSpaceTopbarElementsVisible(true);
    });
    signals.connect(metaWindow, 'notify::minimized', metaWindow => {
        minimizeHandler(metaWindow);
    });

    signals.connect(metaWindow, 'notify::maximized-horizontally', metaWindow => {
        if (WindowState.isStabilizing(metaWindow)) {
            if (isMaximized(metaWindow))
                unmaximize(metaWindow);
            return;
        }
        if (Settings.prefs.maximize_within_tiling && isMaximized(metaWindow)) {
            const space = host.getSpaces()?.spaceOfWindow(metaWindow);
            if (!space || space.indexOf(metaWindow) === -1) {
                unmaximize(metaWindow);
                return;
            }

            unmaximize(metaWindow);

            // restore last layout frame
            if (metaWindow._last_layout_frame) {
                const lsf = metaWindow._last_layout_frame;
                metaWindow.move_resize_frame(true, lsf.x, lsf.y, lsf.width, lsf.height);
            }

            toggleMaximizeHorizontally(metaWindow);
            // spaces.spaceOfWindow(metaWindow)?.layout();
        }
    });

    signals.connect(actor, 'show', actor => {
        showHandler(actor);
    });

    /**
     * Check when moving window that it's targetHeight is correct.
     */
    signals.connect(actor, 'stage-views-changed', _actor => {
        if (host.getInGrab() || WindowState.isBusy(metaWindow) ||
            !metaWindow.allows_resize() ||
            metaWindow.fullscreen || isMaximized(metaWindow)) {
            return;
        }
        const space = host.getSpaces()?.spaceOfWindow(metaWindow);
        if (!space?.monitor)
            return;
        const f = metaWindow.get_frame_rect();
        const targetH = metaWindow._targetHeight;
        if (typeof targetH === 'number' && targetH > 0 && targetH !== f.height) {
            const targetW = (typeof metaWindow._targetWidth === 'number' && metaWindow._targetWidth > 0)
                ? metaWindow._targetWidth
                : f.width;
            if (isClampedLayoutTarget(metaWindow, space.monitor.index, targetW, targetH))
                return;
            const resizePos = computeMonitorSafeResizeOrigin({
                frameX: f.x,
                frameY: f.y,
                targetW,
                targetH,
                monitor: space.monitor,
                targetCloneY: metaWindow.clone?.targetY,
            });
            if (metaWindow.get_monitor() !== space.monitor.index)
                metaWindow.move_to_monitor(space.monitor.index);
            metaWindow.move_resize_frame(true, resizePos.x, resizePos.y, targetW, targetH);
        }
    });

    /**
     * Not all applications (and application states) work well with `stage-views-change`
     * actor signal (and the resizeHandler).  For example, some apps if too wide
     * (e.g. full width of tiling window) won't get detected with `stage-views-changed`
     * signal when it's workspace has changed (e.g. keybind to move to another monitor).
     * The below works around this issue by continually (up to a number of tries)
     * checking the height and resizing.
     */
    signals.connect(metaWindow, 'workspace-changed', mw => {
        delete mw._clampedLayoutSize;
        if (!isTiled(mw)) {
            return;
        }

        const timeout = Utils.periodic_timeout(
            {
                period_ms: 100,
                count: 10,
                callback: () => {
                    // The window may be unmanaging by the time this timeout
                    // fires (e.g. closed during a workspace switch); calling
                    // into mutter on it can segfault.
                    if (WindowState.isUnmanaging(metaWindow) || metaWindow.get_compositor_private() === null) {
                        return false; // stop the timeout (onComplete runs untrack)
                    }

                    const f = metaWindow.get_frame_rect();
                    const targetH = metaWindow._targetHeight;
                    if (targetH === f.height)
                        return false;

                    if (typeof targetH === 'number' &&
                        targetH > 0 &&
                        !host.getInGrab() &&
                        !WindowState.isBusy(metaWindow) &&
                        !OverviewDnd.isWindowResizingInOverview(metaWindow) &&
                        metaWindow.allows_resize() &&
                        !metaWindow.fullscreen &&
                        !isMaximized(metaWindow)) {
                        const space = host.getSpaces()?.spaceOfWindow(metaWindow);
                        if (!space?.monitor)
                            return;
                        const targetW = (typeof metaWindow._targetWidth === 'number' &&
                            metaWindow._targetWidth > 0)
                            ? metaWindow._targetWidth
                            : f.width;
                        if (isClampedLayoutTarget(metaWindow, space.monitor.index, targetW, targetH))
                            return false;
                        const resizePos = computeMonitorSafeResizeOrigin({
                            frameX: f.x,
                            frameY: f.y,
                            targetW,
                            targetH,
                            monitor: space.monitor,
                            targetCloneY: metaWindow.clone?.targetY,
                        });
                        if (metaWindow.get_monitor() !== space.monitor.index)
                            metaWindow.move_to_monitor(space.monitor.index);
                        metaWindow.move_resize_frame(
                            true,
                            resizePos.x,
                            resizePos.y,
                            targetW,
                            targetH
                        );
                    }
                },
                onComplete: () => {
                    host?.untrackWorkspaceChangeTimeout(timeout);
                },
            }
        );
        host.trackWorkspaceChangeTimeout(timeout);
    });

    // 'unmanaging' is a signal (not a property) in mutter; mark the window
    // so async callbacks can skip it instead of crashing in mutter
    // (meta_window_update_monitor() dereferences torn-down state).
    signals.connect(metaWindow, 'unmanaging', mw => {
        WindowState.markUnmanaging(mw);
    });
    signals.connect(actor, 'destroy', destroyHandler);
    return true;
}

export function allocateClone(metaWindow) {
    if (!metaWindow?.clone || WindowState.isResizing(metaWindow)) {
        return;
    }

    let frame = metaWindow.get_frame_rect();
    let buffer = metaWindow.get_buffer_rect();
    // Adjust the clone's origin to the north-west, so it will line up
    // with the frame.
    let clone = metaWindow.clone;
    let cloneActor = clone.cloneActor;
    cloneActor.set_position(
        buffer.x - frame.x,
        buffer.y - frame.y);
    cloneActor.set_size(buffer.width, buffer.height);
    clone.set_size(frame.width, frame.height);

    // update shade sizing too, we want it a little bigger
    const [width, height] = clone.get_size();
    metaWindow.clone.shade.set_position(-1, -1);
    metaWindow.clone.shade.set_size(width + 2, height + 2);

    if (metaWindow.clone.first_child.name === 'selection') {
        let selection = metaWindow.clone.first_child;
        let vMax = metaWindow.maximized_vertically;
        let hMax = metaWindow.maximized_horizontally;

        const protrusion = Math.min(
            Settings.prefs.selection_border_size,
            Settings.prefs.vertical_margin,
            Settings.prefs.window_gap
        );

        selection.x = hMax ? 0 : -protrusion;
        selection.y = vMax ? 0 : -protrusion;
        selection.set_size(
            frame.width + (hMax ? 0 : protrusion * 2),
            frame.height + (vMax ? 0 : protrusion * 2));

        const rtop = Settings.prefs.selection_border_radius_top;
        const rbottom = Settings.prefs.selection_border_radius_bottom;
        selection.style = `border-radius: ${rtop}px ${rtop}px ${rbottom}px ${rbottom}px`;
    }

    BlurCompat.syncBackdropSize(metaWindow, frame.width, frame.height);
}

export function destroyHandler(actor) {
    if (actor.meta_window)
        BlurCompat.destroyBackdrop(actor.meta_window);
    host.getSignals().disconnect(actor);
}

/**
 * Removes resize, position, and other flags.  Used during cleanup etc.
 * @param {Meta.Window} w
 */
export function removePaperWMFlags(w) {
    delete w._targetWidth;
    delete w._targetHeight;
    delete w._clampedLayoutSize;
    delete w._resizeHandlerAdded;
    delete w._positionHandlerAdded;
    delete w._pos_mismatch_count;
    delete w._tiled_on_minimize;
    delete w._fullscreen_frame;
    delete w._fullscreen_lock;
    delete w._fullscreen_above;
    delete w._last_layout_frame;
    delete w.preferredWidth;
    delete w.redirected;
    delete w.overwriteSpace;
    delete w.focusOnOpen;
    WindowState.clearTransientFlags(w);
}

export function addPositionHandler(metaWindow) {
    if (metaWindow._positionHandlerAdded) {
        return;
    }
    host.getSignals().connect(metaWindow, 'position-changed', positionChangeHandler);
    metaWindow._positionHandlerAdded = true;
}

export function addResizeHandler(metaWindow) {
    if (metaWindow._resizeHandlerAdded) {
        return;
    }
    host.getSignals().connect(metaWindow, 'size-changed', mw => {
        host.scheduleLater(Meta.LaterType.RESIZE, () => {
            resizeHandler(mw);
        });
    });
    metaWindow._resizeHandlerAdded = true;
}

export function positionChangeHandler(metaWindow) {
    // don't update saved position if fullscreen
    if (metaWindow.fullscreen || metaWindow?._fullscreen_lock) {
        return;
    }

    saveFullscreenFrame(metaWindow);
}

export function resizeHandler(metaWindow) {
    const spaces = host?.getSpaces();
    if (!spaces)
        return;

    // if navigator is showing, reset/refresh it after a window has resized
    if (host.isNavigating()) {
        host.resetMinimaps();
    }

    const inGrab = host.getInGrab();
    if (inGrab && inGrab.window === metaWindow)
        return;

    if (WindowState.isTransitioning(metaWindow) ||
        OverviewDnd.isWindowResizingInOverview(metaWindow))
        return;

    // Reached asynchronously (Meta.LaterType.RESIZE); the window may have
    // started unmanaging in the meantime.
    if (WindowState.isUnmanaging(metaWindow) || metaWindow.get_compositor_private() === null) {
        return;
    }

    const space = spaces.spaceOfWindow(metaWindow);
    if (!space) {
        return;
    }

    const f = metaWindow.get_frame_rect();
    const targetWidth = metaWindow._targetWidth;
    const targetHeight = metaWindow._targetHeight;
    const lastLayoutFrame = metaWindow._last_layout_frame;
    const matchesClampedLayout = Boolean(
        space.monitor &&
        isClampedLayoutTarget(metaWindow, space.monitor.index, targetWidth, targetHeight)
    );
    const keepClampedTarget = matchesClampedLayout &&
        f.width === lastLayoutFrame?.width &&
        f.height === lastLayoutFrame?.height;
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

    const fsf = metaWindow?._fullscreen_frame;
    const selected = metaWindow === space.selectedWindow;
    let addCallback = false;
    let x;

    let needLayout = false;
    // if target width differs ==> layout (skip when already known clamped on this monitor)
    if (!keepClampedTarget && (targetWidth !== f.width || targetHeight !== f.height)) {
        needLayout = true;
    }

    // if saved size differs ==> layout
    if (fsf) {
        if (fsf.width !== f.width || fsf.height !== f.height) {
            needLayout = true;
        }
    }

    const moveTo = (x, animate) => {
        move_to(space, metaWindow, {
            x,
            animate,
        });
    };

    // if window is fullscreened, then don't animate background space.container animation etc.
    if (metaWindow.fullscreen) {
        metaWindow._fullscreen_lock = true;
        space.hideSelection();
        space.layout(false, { callback: () => moveTo(0, false), centerIfOne: false });
        return;
    }

    space.showSelection();
    if (!space.monitor)
        return;
    x = metaWindow?._fullscreen_frame?.x ?? f.x;
    x -= space.monitor.x;

    // for non-maximised windows, enforce horizontal margin in restore position
    if (!isMaximized(metaWindow) && !isMaximizedHorizontal(metaWindow)) {
        x = Math.max(x, Settings.prefs.horizontal_margin);
    }

    // if pwm fullscreen previously
    let exitingFullscreen = false;
    if (metaWindow._fullscreen_lock) {
        exitingFullscreen = true;
        space.enableWindowPositionBar();
        delete metaWindow._fullscreen_lock;
        needLayout = true;
        addCallback = true;
    }
    else {
        // save width for later exit-fullscreen restoring
        saveFullscreenFrame(metaWindow, true);
    }

    if (needLayout && !space._inLayout) {
        // Restore window position when eg. exiting fullscreen
        let callback = () => { };
        if (addCallback && !host.isNavigating() && selected) {
            callback = () => {
                moveTo(x, true);
            };
        }

        // Resizing from within a size-changed signal is troube (#73). Queue instead.
        space.queueLayout(true, { callback, centerIfOne: false, animateResizes: !exitingFullscreen });
    }

    if (space.length === 1) {
        centerWindow(metaWindow);
    }

    if (Main.overview.visible && !Main.overview.closing)
        OverviewDnd.notifySpaceTopologyChanged(space);
}

/**
 * ResizeHandler for non-tiled windows
 * @param {*} metaWindow
 */
export function nonTiledSizeHandler(metaWindow) {
    // if window is fullscreen ==> set lock
    if (metaWindow.fullscreen) {
        metaWindow._fullscreen_lock = true;
        return;
    }

    // if here then was previously in fullscreen (and came out of)
    if (metaWindow._fullscreen_lock) {
        delete metaWindow._fullscreen_lock;
        let fsf = metaWindow._fullscreen_frame;
        if (fsf) {
            metaWindow.move_resize_frame(true, fsf.x, fsf.y, fsf.width, fsf.height);
            delete metaWindow._fullscreen_frame;
        }
    }
    else {
        saveFullscreenFrame(metaWindow);
    }
}

/**
 * Saves a metaWindow's frame x, y ,width, and height for restoring
 * after exiting fullscreen mode.
 * @param {Meta.Window} metaWindow
 */
export function saveFullscreenFrame(metaWindow, tiled) {
    const f = metaWindow.get_frame_rect();
    const fsf = metaWindow._fullscreen_frame ?? {};
    metaWindow._fullscreen_frame = fsf;
    // offset by space's monitor.x
    fsf.x = f.x;
    fsf.y = f.y;
    fsf.width = f.width;
    fsf.height = f.height;

    // if from tiled, save tiledWidth for tiling width tracking
    if (tiled) {
        fsf.tiledWidth = f.width;
    }
}

/**
 * Convenience method to run a callback method when an actor is shown the stage.
 * Uses a `connectOneShot` signal.
 * @param actor
 * @param callback
 */
export function callbackOnActorShow(actor, callback) {
    host.getSignals().connectOneShot(actor, 'show', callback);
}

/**
   Types of windows which never should be tiled.
 */
export function add_filter(meta_window) {
    if (isTransient(meta_window)) {
        // Never add transient windows
        return false;
    }
    if (meta_window.window_type !== Meta.WindowType.NORMAL) {
        // And only add Normal windows
        return false;
    }

    if (meta_window.is_on_all_workspaces()) {
        return false;
    }
    if (host.isScratchWindow(meta_window)) {
        return false;
    }

    return true;
}

/**
   Handle windows leaving workspaces.
 */
export function remove_handler(workspace, meta_window) {
    // Note: If `meta_window` was closed and had focus at the time, the next
    // window has already received the `focus` signal at this point.
    // Not sure if we can check directly if _this_ window had focus when closed.

    let space = host.getSpaces().spaceOf(workspace);
    space.removeWindow(meta_window);
    space.enableWindowPositionBar();

    let actor = meta_window.get_compositor_private();
    if (!actor) {
        host.getSignals().disconnect(meta_window);
        if (meta_window.clone && meta_window.clone.mapped) {
            meta_window.clone.destroy();
            meta_window.clone = null;
        }
    }
}

/**
   Handle windows entering workspaces.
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
    // Set position and hookup signals, with `existing` set to true
    insertWindow(metaWindow, {
        existing: !metaWindow.redirected,
        overviewDropTarget,
    });
    delete metaWindow.redirected;
}

function insertPendingAppDropWindow(
    spaces, space, metaWindow, actor, clone, dropTarget, connectSizeChanged
) {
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
        connectSizeChanged(true);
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

    NiriDriver.cancelProperty(clone, 'x');
    NiriDriver.cancelProperty(clone, 'y');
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
            NiriDriver.cancelProperty(space.cloneContainer, 'x');
            space.cloneContainer.x = space.targetX;
        }
        connectSizeChanged(true);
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

    connectSizeChanged(true);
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

/**
   Insert the window into its space if appropriate. Requires MetaWindowActor

   This gets called from `Workspace::window-added` if the window already exists,
   and `Display::window-created` through `WindowActor::show` if window is newly
   created to ensure that the WindowActor exists.
*/
export function insertWindow(metaWindow, options = {}) {
    const spaces = host?.getSpaces();
    if (!spaces || !spaces.isInitialized)
        return;

    const actor = metaWindow.get_compositor_private();
    if (!actor)
        return;

    const display = global.display;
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

    // Add newly created windows to the space being previewed
    if (!existing &&
        !pendingAppDrop &&
        !Main.overview.visible &&
        !metaWindow.is_on_all_workspaces() &&
        spaces.selectedSpace?.workspace &&
        metaWindow.get_workspace() !== spaces.selectedSpace.workspace) {
        if (WindowState.isStabilizing(metaWindow)) {
            // add_handler() skips stabilizing windows, so redirect and continue
            // inserting directly into spaces.selectedSpace.
            metaWindow.change_workspace(spaces.selectedSpace.workspace);
        } else {
            metaWindow.redirected = true;
            metaWindow.change_workspace(spaces.selectedSpace.workspace);
            return;
        }
    }

    const connectSizeChanged = tiled => {
        if (tiled) {
            animateWindow(metaWindow);
        }
        addResizeHandler(metaWindow);
        addPositionHandler(metaWindow);

        delete metaWindow.unmapped;
    };

    let overwriteSpace;
    let focusOnOpen = false;
    if (!existing) {
        /**
         * Note: Can't trust global.display.focus_window to determine currently focused window.
         * The mru is more flexible. (global.display.focus_window does not always agree with mru[0]).
         */
        let mru = display.get_tab_list(Meta.TabList.NORMAL_ALL, null);
        let focusWindow = mru[0];

        if (focusWindow === metaWindow) {
            focusWindow = mru[1];
        }

        let addToScratch = false;

        let winprop = Settings.find_winprop(metaWindow);
        if (winprop) {
            if (winprop.oneshot) {
                Settings.winprops.splice(Settings.winprops.indexOf(winprop), 1);
            }
            if (winprop.scratch_layer) {
                console.debug("#winprops", `Move ${metaWindow?.title} to scratch`);
                addToScratch = true;
            } else {
                if (pendingAppDrop?.dropTarget?.kind !== 'stack')
                    metaWindow.preferredWidth = winprop.preferredWidth;

                if (!pendingAppDrop) {
                    overwriteSpace = winprop.spaceIndex;
                    if (overwriteSpace !== undefined) {
                        if (typeof overwriteSpace !== "number") {
                            console.error("#winprops", `${overwriteSpace} is not a valid index. Ignoring.`);
                            overwriteSpace = undefined;
                        } else if (winprop.focus) {
                            console.debug("#winprops", `setting ${metaWindow?.title} to focusOnOpen`);
                            focusOnOpen = true;
                        }
                    }
                }
            }
        }

        if (addToScratch) {
            connectSizeChanged();
            host.makeScratch(metaWindow);
            if (Main.overview.visible)
                OverviewDnd.syncWindowAddedToOverview(spaces.spaceOfWindow(metaWindow), metaWindow);
            else
                activateWindowAfterRendered(actor, metaWindow);
            delete metaWindow.preferredWidth;
            return;
        }

        /**
         * Address inserting windows that are already fullscreen: windows will be inserted
         * as normal (non-fullscreen) and will be fullscreened after a timeout on actor show.
         * see https://github.com/paperwm/PaperWM/issues/638
         */
        if (metaWindow.fullscreen) {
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
    }

    if (metaWindow.is_on_all_workspaces()) {
        // Only connect the necessary signals and show windows on shared
        // secondary monitors.
        connectSizeChanged();
        showWindow(metaWindow);
        delete metaWindow.preferredWidth;
        return;
    } else if (host.isScratchWindow(metaWindow)) {
        // And make sure scratch windows are stuck
        host.makeScratch(metaWindow);
        delete metaWindow.preferredWidth;
        return;
    }

    if (pendingAppDrop) {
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

    const space = spaces.spaceOfWindow(metaWindow);
    if (!space || !space._populated)
        return;

    if (overwriteSpace !== undefined) {
        const newspace = spaces.spaceOfIndex(overwriteSpace);
        if (!newspace) {
            Main.notify(
                `PapelWM [winprop]: cannot open window on workspace ${overwriteSpace} (index)`,
                `"${metaWindow?.title}" cannot be opened on workspace with index ${overwriteSpace} 
(workspace not found). Opening on current workspace instead.`
            );
            console.warn("#winprops", `overwriteSpace with index ${overwriteSpace} does not exist. \
Opening "${metaWindow?.title}" on current space.`);
        }
        else {
            console.debug("#winprops", `inserting window into space ${newspace.name}`);
            metaWindow.overwriteSpace = overwriteSpace;
            if (focusOnOpen)
                metaWindow.focusOnOpen = true;
            metaWindow.change_workspace(newspace.workspace);
            metaWindow.foreach_transient(t => {
                space.addFloating(t);
            });
            connectSizeChanged(true);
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
            return;
        }
    }
    const active = space.selectedWindow;

    if (!metaWindow.clone) {
        if (!registerWindow(metaWindow))
            return;
        allocateClone(metaWindow);
    }

    if (!add_filter(metaWindow)) {
        connectSizeChanged();
        space.addFloating(metaWindow);
        // Make sure the window is on the correct monitor
        if (space.monitor)
            metaWindow.move_to_monitor(space.monitor.index);
        showWindow(metaWindow);
        // Make sure the window isn't hidden behind the space (eg. dialogs)
        !existing && metaWindow.make_above();
        delete metaWindow.preferredWidth;
        return;
    }

    if (space.indexOf(metaWindow) !== -1) {
        return;
    }

    let clone = metaWindow.clone;
    let ok, x, y;
    // Figure out the matching coordinates before the clone is reparented.
    if (isWindowAnimating(metaWindow)) {
        let point = clone.apply_transform_to_point(new Graphene.Point3D({ x: 0, y: 0 }));
        [ok, x, y] = space.cloneContainer.transform_stage_point(point.x, point.y);
    } else {
        let frame = metaWindow.get_frame_rect();
        [ok, x, y] = space.cloneContainer.transform_stage_point(frame.x, frame.y);
    }
    ok && clone.set_position(x, y);

    if (options?.overviewDropTarget && Main.overview.visible) {
        metaWindow.unmake_above();
        if (isMaximized(metaWindow))
            unmaximize(metaWindow);
        space.moveWindowInOverview(metaWindow, options.overviewDropTarget);
        animateWindow(metaWindow);
        if (metaWindow === display.focus_window)
            focus_handler(metaWindow);
        OverviewDnd.syncWindowAddedToOverview(space, metaWindow);
        return;
    }

    if (pendingAppDrop) {
        insertPendingAppDropWindow(
            spaces, space, metaWindow, actor, clone, pendingAppDrop.dropTarget, connectSizeChanged
        );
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

    // run a simple layout in pre-prepare layout
    space.layout(false, { consumePreferredWidth: false, clampTargetX: false });

    const slurpCheck = timeout => {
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

        // has slurpPosition but no timeout
        if (!timeout) {
            slurp(active, slurpPosition);
            dropCallback(metaWindow);
            return;
        }

        // if need to slurp (i.e. vertical stack)
        host.clearStackSlurpTimeout();
        host.setStackSlurpTimeout(GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            100,
            () => {
                host?.setStackSlurpTimeout(null);
                slurp(active, slurpPosition);
                dropCallback(metaWindow);
                return GLib.SOURCE_REMOVE;
            }));
    };

    /**
     * If window is new, then setup and ensure is in view
     * after actor is shown on stage.
     */
    if (!existing) {
        NiriDriver.cancelProperty(clone, 'x');
        NiriDriver.cancelProperty(clone, 'y');
        clone.x = clone.targetX;
        clone.y = clone.targetY;
        const isStabilizingSingle = WindowState.isStabilizing(metaWindow) && space.length === 1;
        space.layout(!Main.overview.visible && !isStabilizingSingle);

        if (WindowState.isStabilizing(metaWindow)) {
            if (space.length === 1) {
                NiriDriver.cancelProperty(space.cloneContainer, 'x');
                space.cloneContainer.x = space.targetX;
            }
            connectSizeChanged(true);
            WindowState.setOnStabilized(metaWindow, () => {
                delete metaWindow.preferredWidth;
                focus_handler(metaWindow);
                Main.activateWindow(metaWindow);
                ensureViewport(space.selectedWindow, space);
                space.setSpaceTopbarElementsVisible(true);
                slurpCheck(true);
            });
            return;
        }

        if (Main.overview.visible) {
            focus_handler(metaWindow);
            connectSizeChanged(true);
            delete metaWindow.preferredWidth;
            WindowState.setOverviewFocusOverride(space, metaWindow);
            space.setSpaceTopbarElementsVisible(true);
            slurpCheck(false);
            ensureViewport(metaWindow, space, { force: true, animate: false });
            OverviewDnd.syncWindowAddedToOverview(space, metaWindow);
            return;
        }

        // run focus and resize to ensure new window is correctly shown
        focus_handler(metaWindow);
        resizeHandler(metaWindow);
        connectSizeChanged(true);

        // remove winprop props after window shown
        const onActorShown = () => {
            delete metaWindow.preferredWidth;

            Main.activateWindow(metaWindow);
            ensureViewport(space.selectedWindow, space);
            space.setSpaceTopbarElementsVisible(true);

            slurpCheck(true);
        };
        if (!actor || actor.visible)
            onActorShown();
        else
            callbackOnActorShow(actor, onActorShown);

        return;
    }

    space.layout(!Main.overview.visible);
    animateWindow(metaWindow);
    if (metaWindow.overwriteSpace !== undefined) {
        delete metaWindow.overwriteSpace;
        if (!metaWindow.focusOnOpen || Main.overview.visible) {
            delete metaWindow.focusOnOpen;
            if (!Main.overview.visible)
                return;
        }
        else {
            delete metaWindow.focusOnOpen;
            console.debug("#winprops", "focusing space of inserted window");
            host.scheduleLater(Meta.LaterType.IDLE, () => {
                const currentSpaces = host?.getSpaces();
                if (!currentSpaces || WindowState.isUnmanaging(metaWindow))
                    return;
                currentSpaces.spaceOfWindow(metaWindow)?.activateWithFocus(metaWindow, false, true);
            });
        }
    }

    if (metaWindow === display.focus_window) {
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

    if (dropping) {
        slurpCheck(false);
    }
}

export function grabBegin(metaWindow, type) {
    switch (type) {
    case Meta.GrabOp.COMPOSITOR:
    case Meta.GrabOp.FRAME_BUTTON:
        // Don't handle pushModal grabs and SCD button (close/minimize/etc.) grabs
        break;
    case Meta.GrabOp.KEYBOARD_MOVING:
        host.setInGrab(host.createMoveGrab(metaWindow, type));
        if (!isTiled(metaWindow)) {
            return;
        }

        // NOTE: Keyboard grab moves the cursor, but it happens after grab
        // signals have run. Simply delay the dnd so it will get the correct
        // pointer coordinates.
        host.scheduleLater(Meta.LaterType.IDLE, () => {
            const currentGrab = host?.getInGrab();
            if (!host?.getSpaces() || !currentGrab)
                return;
            currentGrab.begin();
            currentGrab.beginDnD();
        });
        break;
    case Meta.GrabOp.MOVING:
    case Meta.GrabOp.MOVING_UNCONSTRAINED: { // introduced in Gnome 44
        if (!isTiled(metaWindow)) {
            return;
        }

        const grab = host.createMoveGrab(metaWindow, type);
        host.setInGrab(grab);

        if (getModiferState() & Clutter.ModifierType.CONTROL_MASK) {
            grab.begin();
            grab.beginDnD();
        } else if (grab.initialSpace && grab.initialSpace.indexOf(metaWindow) > -1) {
            grab.begin();
        }

        break;
    }
    case Meta.GrabOp.RESIZING_NW:
    case Meta.GrabOp.RESIZING_N:
    case Meta.GrabOp.RESIZING_NE:
    case Meta.GrabOp.RESIZING_E:
    case Meta.GrabOp.RESIZING_SW:
    case Meta.GrabOp.RESIZING_S:
    case Meta.GrabOp.RESIZING_SE:
    case Meta.GrabOp.RESIZING_W:
    case Meta.GrabOp.KEYBOARD_RESIZING_UNKNOWN:
    case Meta.GrabOp.KEYBOARD_RESIZING_NW:
    case Meta.GrabOp.KEYBOARD_RESIZING_N:
    case Meta.GrabOp.KEYBOARD_RESIZING_NE:
    case Meta.GrabOp.KEYBOARD_RESIZING_E:
    case Meta.GrabOp.KEYBOARD_RESIZING_SW:
    case Meta.GrabOp.KEYBOARD_RESIZING_S:
    case Meta.GrabOp.KEYBOARD_RESIZING_SE:
    case Meta.GrabOp.KEYBOARD_RESIZING_W:
        host.setInGrab(host.createResizeGrab());
        break;
    }
}

export function grabEnd(_metaWindow, _type) {
    const inGrab = host?.getInGrab();
    if (!inGrab || inGrab.dnd || inGrab.grabbed)
        return;

    inGrab.end();
    host.setInGrab(false);
}

// `MetaWindow::focus` handling
export function focus_handler(metaWindow) {
    if (host.isScratchWindow(metaWindow)) {
        setAllWorkspacesInactive();
        host.makeScratch(metaWindow);
        host.fixTopBar();
        return;
    }

    // If metaWindow is a transient window, return (after deselecting tiled focus indicators)
    if (isTransient(metaWindow)) {
        setAllWorkspacesInactive();
        return;
    }

    let space = host.getSpaces().spaceOfWindow(metaWindow);
    if (!space?.monitor)
        return;

    // if window is on another monitor then warp pointer there
    if (!Main.overview.visible &&
        monitorAtCurrentPoint() !== space.monitor) {
        warpPointerToMonitor(space.monitor);
    }

    if (metaWindow.fullscreen) {
        space.enableWindowPositionBar(false);
        space.setSpaceTopbarElementsVisible(false);
        space.hideSelection();
        if (!metaWindow.is_above()) {
            metaWindow.make_above();
        }
    }
    else {
        space.getWindows().filter(w => w.fullscreen).forEach(w => {
            if (
                w._fullscreen_above !== null &&
                !w._fullscreen_above
            ) {
                w.unmake_above();
            }
        });

        let needLayout = false;
        /**
         * If has fullscreen window - when selected non-fullscreen window, do layout:
         * For non-topbar spaces, Bring down fullscreen windows to mimic gnome behaviour with a topbar,
         * Also ensures if columns group, then it's windows are correctly proportioned.
         */
        if (space.hasFullScreenWindow()) {
            needLayout = true;
        }

        /**
         * if there then clone.y shouldn't be 0.  This can happen though if a window
         * is fullscreened when `layout` is called.  In this case, when we focuse on a
         * window that isn't fullscreen but has clone.y 0 ==> need a layout call.
         */
        if (
            metaWindow.clone.y === 0 &&
            Settings.prefs.vertical_margin !== 0 &&
            Settings.prefs.window_gap !== 0
        ) {
            needLayout = true;
        }

        if (needLayout) {
            space.layout(false);
        }

        space.setSpaceTopbarElementsVisible(true);
        space.enableWindowPositionBar(true);
        space.showSelection();
    }
    space.monitor.clickOverlay?.show();

    /**
       Find the closest neighbours. Remove any dead windows in the process to
       work around the fact that `focus` runs before `window-removed` (and there
       doesn't seem to be a better signal to use)
     */
    let windows = space.getWindows();
    let around = windows.indexOf(metaWindow);
    if (around === -1)
        return;

    let neighbours = [];
    for (let i = around - 1; i >= 0; i--) {
        let w = windows[i];
        if (w.get_compositor_private()) {
            neighbours.push(windows[i]);
            break;
        }
        space.removeWindow(w);
    }
    for (let i = around + 1; i < windows.length; i++) {
        let w = windows[i];
        if (w.get_compositor_private()) {
            neighbours.push(windows[i]);
            break;
        }
        space.removeWindow(w);
    }

    /**
       We need to stack windows in mru order, since mutter picks from the
       stack, not the mru, when auto choosing focus after closing a window.
    */
    let stack = sortWindows(space, neighbours);
    stack.forEach(w => w.raise());
    metaWindow.raise();

    /**
     * Call to move viewport to metaWindow, except if in overview - if in
     * overview, we'll ensure viewport on focused window AFTER overview is
     * hidden.
     */
    ensureViewport(metaWindow, space, { moveto: !Main.overview.visible });

    host.fixTopBar();
}

/**
   Push all minimized windows to the scratch layer
 */
export function minimizeHandler(metaWindow) {
    if (metaWindow.minimized) {
        // check if was tiled
        if (isTiled(metaWindow)) {
            metaWindow._tiled_on_minimize = true;
        }
        host.makeScratch(metaWindow);
    }
    else {
        if (metaWindow._tiled_on_minimize) {
            delete metaWindow._tiled_on_minimize;
            host.scheduleLater(Meta.LaterType.IDLE, () => {
                if (!host?.getSpaces() || WindowState.isUnmanaging(metaWindow))
                    return;
                host.unmakeScratch(metaWindow);
            });
        }
    }
}

/**
  `WindowActor::show` handling

  Kill any falsely shown WindowActor.
*/
export function showHandler(actor) {
    let metaWindow = actor.meta_window;
    if (!metaWindow)
        return;

    if (WindowState.isStabilizing(metaWindow)) {
        actor.opacity = 0;
        if (metaWindow.clone)
            metaWindow.clone.opacity = 0;
        return;
    }
    if (WindowState.isResizing(metaWindow)) {
        actor.hide();
        return;
    }
    const inGrab = host?.getInGrab();
    const inActiveMoveGrab = Boolean(
        inGrab && inGrab.window === metaWindow && inGrab.dispatcher
    );
    if (inActiveMoveGrab || WindowState.isEndingGrab(metaWindow)) {
        if (metaWindow.clone?.cloneActor &&
            (metaWindow.clone.get_parent() || metaWindow.clone.cloneActor.visible)) {
            animateWindow(metaWindow);
        } else {
            actor.hide();
        }
        return;
    }

    const spaces = host.getSpaces();
    const onActive = Boolean(spaces?.isActiveWorkspace(metaWindow.get_workspace()));

    if (!metaWindow.clone.get_parent() && !metaWindow.unmapped)
        return;

    if (metaWindow.unmapped) {
        return;
    }

    if (!onActive ||
        isWindowAnimating(metaWindow) ||
        // The built-in workspace-change animation is running: suppress it
        actor.get_parent() !== global.window_group
    ) {
        animateWindow(metaWindow);
    }
}

export function showWindow(metaWindow) {
    let actor = metaWindow.get_compositor_private();
    if (!actor)
        return false;
    BlurCompat.deactivateBackdrop(metaWindow);
    if (metaWindow.clone?.cloneActor) {
        metaWindow.clone.cloneActor.hide();
        metaWindow.clone.cloneActor.source = null;
    }
    actor.show();
    BlurCompat.syncRestBackdrop(metaWindow);
    return true;
}

export function animateWindow(metaWindow) {
    let actor = metaWindow.get_compositor_private();
    if (!actor)
        return false;
    if (WindowState.isStabilizing(metaWindow)) {
        actor.opacity = 0;
        if (metaWindow.clone)
            metaWindow.clone.opacity = 0;
        return true;
    }
    if (metaWindow.clone?.cloneActor) {
        metaWindow.clone.cloneActor.show();
        metaWindow.clone.cloneActor.source = actor;
        BlurCompat.activateBackdrop(metaWindow);
    }
    actor.hide();
    return true;
}

export function isWindowAnimating(metaWindow) {
    let clone = metaWindow.clone;
    return Boolean(clone && clone.get_parent() && clone.cloneActor.visible);
}
