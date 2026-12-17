import { Tiling } from './imports.js';
import { syncCloneCsdOffset, clampTargetRect } from './windowStabilizer.js';
import * as WindowClose from './niri/windowClose.js';
import * as ManualResize from './niri/manualResize.js';

export {
    captureWindowSnapshot,
    prepareWindowClose,
    hasPendingClose,
    animateWindowClose,
} from './niri/windowClose.js';

export {
    animateManualResize,
    isWindowResizing,
    getResizeTarget,
} from './niri/manualResize.js';

/**
 * Enable Niri close and manual resize transitions.
 */
export function enable() {
    WindowClose.enable({
        isWindowResizing: ManualResize.isWindowResizing,
    });
    ManualResize.enable({
        allocateClone: metaWindow => Tiling.allocateClone(metaWindow),
        showWindow: metaWindow => Tiling.showWindow(metaWindow),
        saveFullscreenFrame: (metaWindow, only) => Tiling.saveFullscreenFrame(metaWindow, only),
        animateWindow: metaWindow => Tiling.animateWindow(metaWindow),
        ensuredX: (metaWindow, space) => Tiling.ensuredX(metaWindow, space),
        move_to: (space, metaWindow, options) => Tiling.move_to(space, metaWindow, options),
        syncCloneCsdOffset,
        clampTargetRect,
    });
}

/**
 * Synchronously tear down all pending close snapshots, active resizes, and closing wrappers.
 */
export function disable() {
    WindowClose.disable();
    ManualResize.disable();
}
