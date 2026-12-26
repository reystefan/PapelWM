/**
 * Pure controller for debouncing, generation-tracking, and canceling
 * asynchronous DisplayConfig D-Bus refreshes.
 *
 * Zero GI/resource imports so this module stays 100% testable in Node and GJS.
 */

export const DEFAULT_DISPLAY_CONFIG_DEBOUNCE_MS = 50;

/**
 * Create a DisplayConfig request controller.
 *
 * @param {object} options
 * @param {(delayMs: number, callback: () => void) => number} options.scheduleTimer
 * @param {(timerId: number) => void} options.clearTimer
 * @param {(token: number, done: (result: { ok: boolean, cancelled: boolean, error: unknown }) => void) => (() => void) | null | undefined} options.dispatchRequest
 * @param {(error: unknown) => void} [options.onError]
 * @param {number} [options.debounceMs]
 */
export function createDisplayConfigController({
    scheduleTimer,
    clearTimer,
    dispatchRequest,
    onError = () => {},
    debounceMs = DEFAULT_DISPLAY_CONFIG_DEBOUNCE_MS,
}) {
    let generation = 0;
    let debounceTimerId = null;
    let activeCancel = null;
    let activeGeneration = 0;

    function cancelActiveRequest() {
        if (!activeCancel)
            return;
        const cancel = activeCancel;
        activeCancel = null;
        activeGeneration = 0;
        cancel();
    }

    function clearPendingDebounce() {
        if (debounceTimerId === null)
            return;
        const id = debounceTimerId;
        debounceTimerId = null;
        clearTimer(id);
    }

    function request(callback = () => {}, { immediate = false } = {}) {
        clearPendingDebounce();
        cancelActiveRequest();

        generation += 1;
        const token = generation;

        const runDispatch = () => {
            if (token !== generation)
                return;

            activeGeneration = token;
            const cancelHandle = dispatchRequest(token, ({ ok, cancelled, error }) => {
                if (activeGeneration === token) {
                    activeCancel = null;
                    activeGeneration = 0;
                }
                if (cancelled || token !== generation)
                    return;
                if (!ok && error)
                    onError(error);
                callback();
            });

            if (activeGeneration === token && cancelHandle)
                activeCancel = cancelHandle;
        };

        if (immediate || debounceMs <= 0) {
            runDispatch();
        } else {
            debounceTimerId = scheduleTimer(debounceMs, () => {
                debounceTimerId = null;
                runDispatch();
            });
        }

        return token;
    }

    function cancelAll() {
        // Advance generation first so even synchronous callbacks fired by cancel() are ignored.
        generation += 1;
        clearPendingDebounce();
        cancelActiveRequest();
    }

    function getGeneration() {
        return generation;
    }

    return {
        request,
        cancelAll,
        getGeneration,
    };
}
