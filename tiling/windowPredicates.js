import Meta from 'gi://Meta';

import * as Settings from '../shared/settings.js';
import { fitProportionally } from './constants.js';

let host = null;

/**
 * Inject runtime host callbacks from `tiling/tiling.js`.
 * @param {{
 *   getSpaces: () => object | null,
 *   isScratchWindow: (metaWindow: Meta.Window) => boolean,
 * } | null} newHost
 */
export function setHost(newHost) {
    host = newHost;
}

/**
 * Return true if a window is tiled (e.g. not floating, not scratch, not transient).
 * @param {Meta.Window} metaWindow
 */
export function isTiled(metaWindow) {
    if (
        !metaWindow ||
        metaWindow.is_on_all_workspaces() ||
        isFloating(metaWindow) ||
        isScratch(metaWindow) ||
        isTransient(metaWindow)
    ) {
        return false;
    }

    return true;
}

/**
 * Transient windows are connected to a parent window and take focus.
 * On Wayland it takes entire focus (can't focus parent window while it's open).
 * @param {Meta.Window} metaWindow
 * @returns {boolean}
 */
export function isTransient(metaWindow) {
    if (!metaWindow) {
        return false;
    }
    if (metaWindow.get_transient_for()) {
        return true;
    }
    else {
        return false;
    }
}

/**
 * Returns true if a metaWindow has at least one transient window.
 * @param {Meta.Window} metaWindow
 * @returns {boolean}
 */
export function hasTransient(metaWindow) {
    if (!metaWindow) {
        return false;
    }
    let found = false;
    metaWindow.foreach_transient(_t => {
        found = true;
    });

    return found;
}

/**
 * Convenience method for checking if a window is floating.
 * Will determine what space this window is on.
 * @param {Meta.Window} metaWindow
 * @returns {boolean}
 */
export function isFloating(metaWindow) {
    if (!metaWindow) {
        return false;
    }
    const space = host?.getSpaces()?.spaceOfWindow(metaWindow);
    return space?.isFloating(metaWindow) ?? false;
}

export function isScratch(metaWindow) {
    if (!metaWindow) {
        return false;
    }
    return Boolean(host?.isScratchWindow(metaWindow));
}

export function isMaximized(metaWindow) {
    return Boolean(metaWindow?.is_maximized());
}

export function isMaximizedHorizontal(metaWindow) {
    return Boolean(metaWindow?.maximized_horizontally);
}

export function unmaximize(metaWindow) {
    if (!metaWindow) {
        return;
    }
    metaWindow.unmaximize();
}

export function is_override_redirect(metaWindow) {
    // Note: is_override_redirect() seems to be false for all wayland windows
    const windowType = metaWindow.windowType;
    return (
        metaWindow.is_override_redirect() ||
        windowType === Meta.WindowType.DROPDOWN_MENU ||
        windowType === Meta.WindowType.TOOLTIP
    );
}

export function allocateDefault(column, availableHeight, selectedWindow) {
    if (column.length === 1) {
        return [availableHeight];
    } else {
        // Distribute available height amongst non-selected windows in proportion to their existing height
        const gap = Settings.prefs.window_gap;
        const minHeight = 50;

        const heightOf = mw => {
            return mw._targetHeight || mw.get_frame_rect().height;
        };

        const k = selectedWindow && column.indexOf(selectedWindow);
        const selectedHeight = selectedWindow && heightOf(selectedWindow);

        let nonSelected = column.slice();
        if (selectedWindow)
            nonSelected.splice(k, 1);

        const nonSelectedHeights = nonSelected.map(heightOf);
        let availableForNonSelected = Math.max(
            0,
            availableHeight -
            (column.length - 1) * gap -
            (selectedWindow ? selectedHeight : 0)
        );

        const deficit = Math.max(
            0, nonSelected.length * minHeight - availableForNonSelected);

        let heights = fitProportionally(
            nonSelectedHeights,
            availableForNonSelected + deficit
        );

        if (selectedWindow)
            heights.splice(k, 0, selectedHeight - deficit);

        return heights;
    }
}

export function allocateEqualHeight(column, available) {
    available -= (column.length - 1) * Settings.prefs.window_gap;
    return column.map(_ => Math.floor(available / column.length));
}

/**
 * Sort the `windows` based on their clone's stacking order
 * in `space.cloneContainer`.
 */
export function sortWindows(space, windows) {
    if (windows.length === 1)
        return windows;
    let clones = windows.map(w => w.clone);
    return space.cloneContainer.get_children()
        .filter(c => clones.includes(c))
        .map(c => c.meta_window);
}
