import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import * as Utils from '../core/utils.js';
import { Easer } from '../core/utils.js';
import * as WindowState from '../core/windowState.js';
import { driver as NiriDriver, NIRI_PRESETS } from '../niri/animator.js';
import {
    FocusModes,
    getMonitorScaleFactor,
    snapToPhysicalPixel,
} from './constants.js';
import { hasTransient } from './windowPredicates.js';

let host = null;

/**
 * Inject runtime host callbacks from `tiling/tiling.js`.
 * @param {{
 *   getSpaces: () => object | null,
 *   getInPreview: () => number,
 *   allocateClone: (metaWindow: Meta.Window) => void,
 * } | null} newHost
 */
export function setHost(newHost) {
    host = newHost;
}

/**
 * Return the currently focused monitor (or more specifically, the current
 * active space's monitor).
 */
export function focusMonitor() {
    return host?.getSpaces()?.activeSpace?.monitor;
}

/**
 * Gets the window index to add a new window in the space:
 * { RIGHT: 0, LEFT: 1, START: 2, END: 3 };
 */
export function getOpenWindowPositionIndex(space) {
    let index = -1; // init (-1 -> at beginning)
    if (space?.selectedWindow) {
        index = space.indexOf(space.selectedWindow);
    }

    const pos = Settings.prefs.open_window_position;
    switch (pos) {
    case Settings.OpenWindowPositions.LEFT:
        return index;
    case Settings.OpenWindowPositions.START:
        return 0;
    case Settings.OpenWindowPositions.END:
        // get number of columns in space
        return space.length + 1;
    default:
        return index + 1;
    }
}

export function animateDown(metaWindow) {
    let space = host.getSpaces().spaceOfWindow(metaWindow);
    if (!space?.monitor)
        return;
    let workArea = space.workArea();
    Easer.addEase(metaWindow.clone, {
        y: workArea.y,
        time: Settings.prefs.animation_time,
    });
}

export function ensuredX(meta_window, space) {
    let index = space.indexOf(meta_window);
    let last = space.selectedWindow;
    let lastIndex = space.indexOf(last);
    let neighbour = Math.abs(lastIndex - index) <= 1;

    let monitor = space.monitor;
    if (!monitor)
        return 0;
    let frame = meta_window.get_frame_rect();
    let clone = meta_window.clone;
    const width = (WindowState.isResizing(meta_window) && meta_window._targetWidth > 0)
        ? meta_window._targetWidth
        : frame.width;

    let x;
    if (neighbour || space.isVisible(meta_window) || meta_window.lastFrame === undefined)
        x = Math.round(clone.targetX) + space.targetX;
    else
        x = meta_window.lastFrame.x - monitor.x;
    let workArea = space.workArea();
    let min = workArea.x;
    let max = min + workArea.width;

    if (space.focusMode === FocusModes.CENTER) {
        // window switching should centre focus
        x = workArea.x + Math.round(workArea.width / 2 - width / 2);
    } else if (meta_window.fullscreen) {
        x = 0;
    } else if (space.focusMode === FocusModes.EDGE) {
        // Align to the closest edge, with special cases for
        // only (center), first (left), and last (right) windows
        if (index === 0 && space.length === 1)
            x = min + Math.round((workArea.width - width) / 2);
        else if (index === 0 || (Math.abs(x - min) < Math.abs(x + width - max) &&
            index !== space.length - 1))
            x = min + Settings.prefs.horizontal_margin;
        else
            x = max - Settings.prefs.horizontal_margin - width;
    } else if (width > workArea.width * 0.9 - 2 * (Settings.prefs.horizontal_margin + Settings.prefs.window_gap)) {
        // Consider the window to be wide and center it
        x = min + Math.round((workArea.width - width) / 2);
    } else if (x + Settings.prefs.horizontal_margin + width > max) {
        // Align to the right prefs.horizontal_margin
        x = max - Settings.prefs.horizontal_margin - width;
    } else if (x < min + Settings.prefs.horizontal_margin) {
        // Align to the left prefs.horizontal_margin
        x = min + Settings.prefs.horizontal_margin;
    } else if (x + width === max) {
        // When opening new windows at the end, in the background, we want to
        // show some minimum margin
        x = max - Settings.prefs.minimum_margin - width;
    } else if (x === min) {
        // Same for the start (though the case isn't as common)
        x = min + Settings.prefs.minimum_margin;
    }

    return x;
}

/**
 * Make sure that `meta_window` is in view, scrolling the space if needed.
 * @param meta_window
 * @param {object} space
 * @param {Object} options
 * @param {boolean} options.force
 * @param {boolean} options.moveto if true, executes a move_to animated action
 */
export function ensureViewport(meta_window, space, options = {}) {
    space = space ?? host.getSpaces().spaceOfWindow(meta_window);
    if (!space?.monitor)
        return undefined;
    let force = options?.force ?? false;
    let moveto = options?.moveto ?? true;
    let animate = options?.animate ?? true;
    let ensureAnimation = options.ensureAnimation ?? Settings.EnsureViewportAnimation.TRANSLATE;
    let callback = options.callback ?? function () { };

    let index = space.indexOf(meta_window);
    if (index === -1 || space.length === 0)
        return undefined;

    if (space.selectedWindow.fullscreen &&
        !meta_window.fullscreen) {
        animateDown(space.selectedWindow);
    }
    let x = ensuredX(meta_window, space);

    space.selectedWindow = meta_window;
    let selected = space.selectedWindow;
    if (!host.getInPreview() && selected.fullscreen) {
        let y = 0;
        let currentTargetY = Easer.getTarget(selected.clone, 'y');
        if (!space.isVisible(selected)) {
            NiriDriver.cancelProperty(selected.clone, 'y');
            selected.clone.y = y;
        } else if (currentTargetY !== y && Math.abs(selected.clone.y - y) > 1e-3) {
            Easer.springTo(selected.clone, { y }, NIRI_PRESETS.windowMovement, {
                snapToPixel: true,
                scaleFactor: getMonitorScaleFactor(space.monitor, Main.layoutManager.monitors),
                onComplete: space.moveDone.bind(space),
            });
        }
    }

    if (moveto) {
        move_to(space, meta_window, {
            x,
            force,
            animate,
            ensureAnimation,
            preset: options.preset,
            callback,
        });
    }

    selected.raise();
    Utils.actor_raise(selected.clone);
    updateSelection(space, meta_window);
    space.emit('select');
}

export function updateSelection(space, metaWindow) {
    if (!metaWindow) {
        return;
    }
    let clone = metaWindow.clone;
    let cloneActor = clone.cloneActor;

    // first set all selections inactive
    // this means not active workspaces are shown as inactive
    setAllWorkspacesInactive();

    // if metawindow has transient window(s) and it's NOT focused,
    // don't update visual selection (since transient is actually focused)
    if (hasTransient(metaWindow) && metaWindow !== global.display.focus_window) {
        space.setSelectionInactive();
    }
    else {
        // then set the new selection active
        space.setSelectionActive();
    }

    space.updateWindowPositionBar();

    if (space.selection.get_parent() === clone)
        return;
    Utils.actor_reparent(space.selection, clone);
    clone.set_child_below_sibling(space.selection, null);
    host.allocateClone(metaWindow);
}

/**
 * Move the column containing `metaWindow` to x and propagate the change
 * in `space`. Coordinates are relative to monitor.
 */
export function move_to(space, metaWindow, options = {}) {
    let x = options.x ?? 0;
    let force = options.force ?? false;
    let animate = options.animate ?? true;
    let ensureAnimation = options.ensureAnimation ?? Settings.EnsureViewportAnimation.TRANSLATE;
    let callback = options.callback ?? function () { };
    if (!space?.monitor || space.indexOf(metaWindow) === -1)
        return;

    const scaleFactor = getMonitorScaleFactor(space.monitor, Main.layoutManager.monitors);
    const preset = options.preset || NIRI_PRESETS.horizontalViewMovement;
    const hasInitialVelocity = options.initialVelocity !== undefined &&
        Math.abs(options.initialVelocity) >= 1.0;

    let clone = metaWindow.clone;
    let target = snapToPhysicalPixel(x - clone.targetX, scaleFactor);
    if (Math.abs(target - space.targetX) <= 1e-3 && !force && !hasInitialVelocity) {
        options.onStopped?.(true);
        space.moveDone();
        callback();
        return;
    }

    const done = () => {
        space.moveDone();
        space.fixOverlays(metaWindow);
        callback();
    };

    space.targetX = target;
    if ((Math.abs(space.cloneContainer.x - target) <= 1e-3 && !hasInitialVelocity) ||
        Main.overview.visible) {
        // Do the move immediately, and let the overview take care of animation
        Easer.removeEase(space.cloneContainer);
        space.cloneContainer.x = target;
        if (Main.overview.visible)
            space.syncWindowFrames();
        options.onStopped?.(true);
        done();
        return;
    }

    // if here need to animate
    space.startAnimate();
    if (!animate ||
        ensureAnimation === Settings.EnsureViewportAnimation.NONE) {
        Easer.removeEase(space.cloneContainer);
        space.cloneContainer.x = target;
        Easer.addEase(space.cloneContainer, {
            instant: true,
            onStopped: options.onStopped,
            onComplete: () => done(),
        });
    }
    else if (ensureAnimation === Settings.EnsureViewportAnimation.FADE) {
        Easer.removeEase(space.cloneContainer);
        space.cloneContainer.x = target;
        space.cloneContainer.opacity = 0;
        Easer.addEase(space.cloneContainer, {
            opacity: 255,
            time: Settings.prefs.animation_time,
            onStopped: options.onStopped,
            onComplete: () => done(),
        });
    }
    else {
        Easer.springTo(space.cloneContainer, { x: target }, preset, {
            initialVelocities: options.initialVelocity !== undefined
                ? { x: options.initialVelocity }
                : null,
            snapToPixel: true,
            scaleFactor,
            onStopped: options.onStopped,
            onComplete: () => done(),
        });
    }
}

/**
 * Sets the selected window on other workspaces inactive.
 * Particularly noticeable with multi-monitor setups.
 */
export function setAllWorkspacesInactive() {
    host?.getSpaces()?.forEach(s => s.setSelectionInactive());
}

/**
 * Returns the default focus mode (can be user-defined).
 */
export function getDefaultFocusMode() {
    // find matching focus mode
    const mode = Settings.prefs.default_focus_mode;
    const modes = FocusModes;
    let result = null;
    Object.entries(modes).forEach(([k, v]) => {
        if (v === mode) {
            result = k;
        }
    });

    // if found return, otherwise return default
    if (result) {
        return modes[result];
    } else {
        return modes.DEFAULT;
    }
}
