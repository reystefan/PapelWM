/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2017-2026 PaperWM contributors (https://github.com/paperwm/PaperWM)
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Clutter from 'gi://Clutter';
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
import * as BlurCompat from '../core/blurCompat.js';
import * as OverviewDnd from '../overview/overviewDnd.js';
import {
    isTiled,
    isTransient,
    isMaximized,
    unmaximize,
    is_override_redirect,
    sortWindows,
} from './windowPredicates.js';
import {
    ensureViewport,
    setAllWorkspacesInactive,
} from './viewport.js';
import { toggleMaximizeHorizontally } from './resizeCommands.js';
import { barf } from './windowCommands.js';
import {
    reconcileWindowTargetHeight,
    resizeHandler,
} from './windowGeometry.js';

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

function createWindowClone(metaWindow, actor) {
    const cloneActor = new Clutter.Clone({ source: actor });
    const clone = new Clutter.Actor();
    clone.add_child(cloneActor);

    const shade = new St.Widget({ style_class: 'papelwm-clone-shade' });
    clone.add_child(shade);
    Utils.actor_raise(shade);
    shade.opacity = 0;
    shade.hide();

    metaWindow.clone = clone;
    metaWindow.clone.cloneActor = cloneActor;
    metaWindow.clone.shade = shade;

    clone.targetX = 0;
    clone.meta_window = metaWindow;
}

function handleFullscreenNotify(metaWindow) {
    // Expel from any stacked column before entering or leaving fullscreen
    barf(metaWindow, metaWindow);

    // Keep fullscreen windows above modal dialogs, restoring prior `above` state on exit
    if (metaWindow.fullscreen) {
        metaWindow._fullscreen_lock = true;
        metaWindow._fullscreen_above = metaWindow.is_above();
        metaWindow.make_above();
    } else {
        if (metaWindow._fullscreen_above != null) {
            if (!metaWindow._fullscreen_above)
                metaWindow.unmake_above();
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
}

function handleMaximizedHorizontallyNotify(metaWindow) {
    if (WindowState.isStabilizing(metaWindow)) {
        if (isMaximized(metaWindow))
            unmaximize(metaWindow);
        return;
    }

    if (!Settings.prefs.maximize_within_tiling || !isMaximized(metaWindow))
        return;

    const space = host.getSpaces()?.spaceOfWindow(metaWindow);
    if (!space || space.indexOf(metaWindow) === -1) {
        unmaximize(metaWindow);
        return;
    }

    unmaximize(metaWindow);

    if (metaWindow._last_layout_frame) {
        const lsf = metaWindow._last_layout_frame;
        metaWindow.move_resize_frame(true, lsf.x, lsf.y, lsf.width, lsf.height);
    }

    toggleMaximizeHorizontally(metaWindow);
}

/**
 * Some clients do not emit `stage-views-changed` reliably after workspace or
 * monitor transfers (e.g. full-width tiled windows). Poll briefly to reconcile
 * `_targetHeight` until settled or clamped.
 */
function handleWorkspaceChanged(metaWindow) {
    delete metaWindow._clampedLayoutSize;
    if (!isTiled(metaWindow))
        return;

    const timeout = Utils.periodic_timeout({
        period_ms: 100,
        count: 10,
        callback: () => {
            // Stop before calling Mutter on a window being torn down
            if (WindowState.isUnmanaging(metaWindow) || metaWindow.get_compositor_private() === null)
                return false;

            return reconcileWindowTargetHeight(metaWindow, { checkOverviewResizing: true });
        },
        onComplete: () => {
            host?.untrackWorkspaceChangeTimeout(timeout);
        },
    });
    host.trackWorkspaceChangeTimeout(timeout);
}

export function registerWindow(metaWindow) {
    if (is_override_redirect(metaWindow))
        return false;

    if (metaWindow.clone) {
        console.warn('window already registered', metaWindow.title);
        return false;
    }

    const signals = host.getSignals();
    const actor = metaWindow.get_compositor_private();
    if (!actor)
        return false;

    createWindowClone(metaWindow, actor);

    signals.connect(metaWindow, 'focus', (mw, user_data) => {
        focus_handler(mw, user_data);
    });
    signals.connect(metaWindow, 'size-changed', allocateClone);
    // Runs before gnome-shell's minimize handling code
    signals.connect(metaWindow, 'notify::fullscreen', () => {
        handleFullscreenNotify(metaWindow);
    });
    signals.connect(metaWindow, 'notify::minimized', mw => {
        minimizeHandler(mw);
    });
    signals.connect(metaWindow, 'notify::maximized-horizontally', mw => {
        handleMaximizedHorizontallyNotify(mw);
    });
    signals.connect(actor, 'show', shownActor => {
        showHandler(shownActor);
    });
    signals.connect(actor, 'stage-views-changed', () => {
        reconcileWindowTargetHeight(metaWindow);
    });
    signals.connect(metaWindow, 'workspace-changed', mw => {
        handleWorkspaceChanged(mw);
    });
    // Mark unmanaging so deferred callbacks skip torn-down Mutter state
    signals.connect(metaWindow, 'unmanaging', mw => {
        WindowState.markUnmanaging(mw);
        if (Main.overview.visible && !Main.overview.closing)
            OverviewDnd.notifyWindowUnmanaging(mw);
    });
    signals.connect(actor, 'destroy', destroyHandler);
    return true;
}

export function allocateClone(metaWindow) {
    if (!metaWindow?.clone || WindowState.isResizing(metaWindow))
        return;

    const frame = metaWindow.get_frame_rect();
    const buffer = metaWindow.get_buffer_rect();
    // Align buffer origin relative to the north-west corner of the frame
    const clone = metaWindow.clone;
    const cloneActor = clone.cloneActor;
    cloneActor.set_position(buffer.x - frame.x, buffer.y - frame.y);
    cloneActor.set_size(buffer.width, buffer.height);
    clone.set_size(frame.width, frame.height);

    const [width, height] = clone.get_size();
    clone.shade.set_position(-1, -1);
    clone.shade.set_size(width + 2, height + 2);

    if (clone.first_child.name === 'selection') {
        const selection = clone.first_child;
        const vMax = metaWindow.maximized_vertically;
        const hMax = metaWindow.maximized_horizontally;

        const protrusion = Math.min(
            Settings.prefs.selection_border_size,
            Settings.prefs.vertical_margin,
            Settings.prefs.window_gap
        );

        selection.x = hMax ? 0 : -protrusion;
        selection.y = vMax ? 0 : -protrusion;
        selection.set_size(
            frame.width + (hMax ? 0 : protrusion * 2),
            frame.height + (vMax ? 0 : protrusion * 2)
        );

        const rtop = Settings.prefs.selection_border_radius_top;
        const rbottom = Settings.prefs.selection_border_radius_bottom;
        selection.style = `border-radius: ${rtop}px ${rtop}px ${rbottom}px ${rbottom}px`;
    }

    BlurCompat.syncBackdropSize(metaWindow, frame.width, frame.height);
}

export function destroyHandler(actor) {
    if (actor.meta_window)
        BlurCompat.destroyBackdrop(actor.meta_window);
    host?.getSignals()?.disconnect(actor);
}

/**
 * Removes resize, position, and other PapelWM flags during cleanup.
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

/**
 * Runs a callback once when an actor is shown on the stage.
 */
export function callbackOnActorShow(actor, callback) {
    host.getSignals().connectOneShot(actor, 'show', callback);
}

export function grabBegin(metaWindow, type) {
    switch (type) {
    case Meta.GrabOp.COMPOSITOR:
    case Meta.GrabOp.FRAME_BUTTON:
        // Don't handle pushModal grabs and CSD button (close/minimize/etc.) grabs
        break;
    case Meta.GrabOp.KEYBOARD_MOVING:
        host.setInGrab(host.createMoveGrab(metaWindow, type));
        if (!isTiled(metaWindow))
            return;

        // Keyboard grab warps the pointer after grab signals run; defer DnD start
        // so it reads the updated pointer coordinates.
        host.scheduleLater(Meta.LaterType.IDLE, () => {
            const currentGrab = host?.getInGrab();
            if (!host?.getSpaces() || !currentGrab)
                return;
            currentGrab.begin();
            currentGrab.beginDnD();
        });
        break;
    case Meta.GrabOp.MOVING:
    case Meta.GrabOp.MOVING_UNCONSTRAINED: {
        if (!isTiled(metaWindow))
            return;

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

    if (isTransient(metaWindow)) {
        setAllWorkspacesInactive();
        return;
    }

    const space = host.getSpaces().spaceOfWindow(metaWindow);
    if (!space?.monitor)
        return;

    if (!Main.overview.visible && monitorAtCurrentPoint() !== space.monitor)
        warpPointerToMonitor(space.monitor);

    if (metaWindow.fullscreen) {
        space.enableWindowPositionBar(false);
        space.setSpaceTopbarElementsVisible(false);
        space.hideSelection();
        if (!metaWindow.is_above())
            metaWindow.make_above();
    } else {
        space.getWindows().filter(w => w.fullscreen).forEach(w => {
            if (w._fullscreen_above !== null && !w._fullscreen_above)
                w.unmake_above();
        });

        let needLayout = false;
        // Re-layout when switching away from a fullscreen window or if a
        // non-fullscreen clone was left at y=0 during a prior fullscreen layout.
        if (space.hasFullScreenWindow())
            needLayout = true;

        if (metaWindow.clone.y === 0 &&
            Settings.prefs.vertical_margin !== 0 &&
            Settings.prefs.window_gap !== 0) {
            needLayout = true;
        }

        if (needLayout)
            space.layout(false);

        space.setSpaceTopbarElementsVisible(true);
        space.enableWindowPositionBar(true);
        space.showSelection();
    }
    space.monitor.clickOverlay?.show();

    // Find closest live neighbours and prune dead windows because `focus`
    // fires before `window-removed`.
    const windows = space.getWindows();
    const around = windows.indexOf(metaWindow);
    if (around === -1)
        return;

    const neighbours = [];
    for (let i = around - 1; i >= 0; i--) {
        const w = windows[i];
        if (w.get_compositor_private()) {
            neighbours.push(w);
            break;
        }
        space.removeWindow(w);
    }
    for (let i = around + 1; i < windows.length; i++) {
        const w = windows[i];
        if (w.get_compositor_private()) {
            neighbours.push(w);
            break;
        }
        space.removeWindow(w);
    }

    // Stack windows in MRU order because Mutter picks focus from the stack
    // rather than MRU after a window closes.
    const stack = sortWindows(space, neighbours);
    stack.forEach(w => w.raise());
    metaWindow.raise();

    // Defer viewport scrolling until Overview closes when currently in Overview
    ensureViewport(metaWindow, space, { moveto: !Main.overview.visible });

    host.fixTopBar();
}

/**
 * Push all minimized windows to the scratch layer.
 */
export function minimizeHandler(metaWindow) {
    if (metaWindow.minimized) {
        if (isTiled(metaWindow))
            metaWindow._tiled_on_minimize = true;
        host.makeScratch(metaWindow);
    } else if (metaWindow._tiled_on_minimize) {
        delete metaWindow._tiled_on_minimize;
        host.scheduleLater(Meta.LaterType.IDLE, () => {
            if (!host?.getSpaces() || WindowState.isUnmanaging(metaWindow))
                return;
            host.unmakeScratch(metaWindow);
        });
    }
}

/**
 * `WindowActor::show` handling: suppress falsely shown WindowActors while
 * animations, stabilization, resizing, or inactive workspaces own the clone.
 */
export function showHandler(actor) {
    const metaWindow = actor.meta_window;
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

    if (metaWindow.unmapped)
        return;

    if (!onActive ||
        isWindowAnimating(metaWindow) ||
        // Built-in workspace-change animation reparents the actor out of window_group
        actor.get_parent() !== global.window_group) {
        animateWindow(metaWindow);
    }
}

export function showWindow(metaWindow) {
    const actor = metaWindow.get_compositor_private();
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
    const actor = metaWindow.get_compositor_private();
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
    const clone = metaWindow.clone;
    return Boolean(clone && clone.get_parent() && clone.cloneActor.visible);
}
