import * as ManualResize from './manualResize.js';

export {
    captureWindowSnapshot,
    animateManualResize,
    animateLayoutResize,
    cancelWindowResize,
    isWindowResizing,
    getResizeTarget,
    getAvailableBackends,
    getActiveBackendId,
    setResizeBackend,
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
 * Enable Niri manual resize transitions.
 */
export function enable() {
    ManualResize.enable(host);
}

/**
 * Synchronously tear down all active manual resize transitions.
 */
export function disable() {
    ManualResize.disable();
    host = null;
}
