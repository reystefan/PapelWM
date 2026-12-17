import * as WindowClose from './windowClose.js';
import * as ManualResize from './manualResize.js';

export {
    captureWindowSnapshot,
    prepareWindowClose,
    hasPendingClose,
    animateWindowClose,
} from './windowClose.js';

export {
    animateManualResize,
    isWindowResizing,
    getResizeTarget,
} from './manualResize.js';

let host = null;

/**
 * Inject runtime host callbacks so `niri/` stays decoupled and acyclic.
 * @param {object} callbacks
 */
export function setHost(callbacks) {
    host = callbacks;
}

/**
 * Enable Niri close and manual resize transitions.
 */
export function enable() {
    WindowClose.enable({
        isWindowResizing: ManualResize.isWindowResizing,
    });
    ManualResize.enable(host);
}

/**
 * Synchronously tear down all pending close snapshots, active resizes, and closing wrappers.
 */
export function disable() {
    WindowClose.disable();
    ManualResize.disable();
    host = null;
}
