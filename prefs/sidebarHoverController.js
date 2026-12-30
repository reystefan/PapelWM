/**
 * Pure state machine for hover-activated collapsible sidebar behavior.
 *
 * Manages open/close debounce timers, multiple hover triggers (edge strip and
 * header toggle button), keyboard focus locking, manual toggles, item
 * activation, and breakpoint collapse transitions.
 *
 * Zero GI/resource imports so this module stays 100% testable in Node and GJS.
 */

export const DEFAULT_SIDEBAR_OPEN_DELAY_MS = 60;
export const DEFAULT_SIDEBAR_CLOSE_DELAY_MS = 180;

/**
 * Create a collapsible sidebar hover controller.
 *
 * @param {object} options
 * @param {(delayMs: number, callback: () => void) => number} options.scheduleTimer
 * @param {(timerId: number) => void} options.clearTimer
 * @param {(show: boolean) => void} options.setShowSidebar
 * @param {(state: ReturnType<ReturnType<typeof createSidebarHoverController>['getState']>) => void} [options.onStateChange]
 * @param {boolean} [options.initialCollapsed]
 * @param {boolean} [options.initialShowSidebar]
 * @param {number} [options.openDelayMs]
 * @param {number} [options.closeDelayMs]
 */
export function createSidebarHoverController({
    scheduleTimer,
    clearTimer,
    setShowSidebar,
    onStateChange = () => {},
    initialCollapsed = false,
    initialShowSidebar = !initialCollapsed,
    openDelayMs = DEFAULT_SIDEBAR_OPEN_DELAY_MS,
    closeDelayMs = DEFAULT_SIDEBAR_CLOSE_DELAY_MS,
}) {
    let collapsed = Boolean(initialCollapsed);
    let showSidebar = Boolean(initialShowSidebar);
    const activeTriggers = new Set();
    let pointerInSidebar = false;
    let focusLocked = false;
    let openTimerId = null;
    let closeTimerId = null;

    function clearOpenTimer() {
        if (openTimerId === null)
            return;
        const id = openTimerId;
        openTimerId = null;
        clearTimer(id);
    }

    function clearCloseTimer() {
        if (closeTimerId === null)
            return;
        const id = closeTimerId;
        closeTimerId = null;
        clearTimer(id);
    }

    function clearTimers() {
        clearOpenTimer();
        clearCloseTimer();
    }

    function getState() {
        return {
            collapsed,
            showSidebar,
            pointerInTrigger: activeTriggers.size > 0,
            pointerInSidebar,
            focusLocked,
            hasPendingOpen: openTimerId !== null,
            hasPendingClose: closeTimerId !== null,
            edgeTriggerVisible: collapsed && !showSidebar,
        };
    }

    function notifyState() {
        onStateChange(getState());
    }

    function applyShowSidebar(nextShow, emitToHost = true) {
        const value = Boolean(nextShow);
        if (showSidebar === value)
            return false;
        showSidebar = value;
        if (emitToHost)
            setShowSidebar(value);
        notifyState();
        return true;
    }

    function scheduleOpen() {
        if (!collapsed || showSidebar)
            return;
        clearCloseTimer();
        if (openTimerId !== null)
            return;

        if (openDelayMs <= 0) {
            applyShowSidebar(true, true);
            return;
        }

        openTimerId = scheduleTimer(openDelayMs, () => {
            openTimerId = null;
            if (collapsed && !showSidebar && activeTriggers.size > 0)
                applyShowSidebar(true, true);
        });
    }

    function scheduleClose() {
        if (!collapsed || !showSidebar || pointerInSidebar || activeTriggers.size > 0 || focusLocked)
            return;
        clearOpenTimer();
        if (closeTimerId !== null)
            return;

        if (closeDelayMs <= 0) {
            applyShowSidebar(false, true);
            return;
        }

        closeTimerId = scheduleTimer(closeDelayMs, () => {
            closeTimerId = null;
            if (collapsed && showSidebar && !pointerInSidebar && activeTriggers.size === 0 && !focusLocked)
                applyShowSidebar(false, true);
        });
    }

    function onTriggerEnter(source = 'default') {
        activeTriggers.add(source);
        if (!collapsed)
            return;
        clearCloseTimer();
        if (!showSidebar)
            scheduleOpen();
    }

    function onTriggerLeave(source = 'default') {
        activeTriggers.delete(source);
        if (activeTriggers.size > 0)
            return;
        clearOpenTimer();
        if (collapsed && showSidebar && !pointerInSidebar && !focusLocked)
            scheduleClose();
    }

    function onSidebarEnter() {
        pointerInSidebar = true;
        clearCloseTimer();
        clearOpenTimer();
    }

    function onSidebarLeave() {
        pointerInSidebar = false;
        if (collapsed && showSidebar && activeTriggers.size === 0 && !focusLocked)
            scheduleClose();
    }

    function setFocusLocked(locked) {
        const next = Boolean(locked);
        if (focusLocked === next)
            return;
        focusLocked = next;
        if (focusLocked) {
            clearCloseTimer();
        } else if (collapsed && showSidebar && !pointerInSidebar && activeTriggers.size === 0) {
            scheduleClose();
        }
        notifyState();
    }

    function onManualToggle(nextShow) {
        clearTimers();
        applyShowSidebar(Boolean(nextShow), true);
    }

    function syncShowSidebar(nextShow) {
        const value = Boolean(nextShow);
        if (showSidebar === value)
            return;
        clearTimers();
        applyShowSidebar(value, false);
    }

    function onItemActivated() {
        if (!collapsed)
            return;
        clearTimers();
        applyShowSidebar(false, true);
    }

    function setCollapsed(nextCollapsed) {
        const next = Boolean(nextCollapsed);
        if (collapsed === next)
            return;
        clearTimers();
        collapsed = next;
        activeTriggers.clear();
        pointerInSidebar = false;
        const changed = applyShowSidebar(!collapsed, true);
        if (!changed)
            notifyState();
    }

    function destroy() {
        clearTimers();
        activeTriggers.clear();
        pointerInSidebar = false;
        focusLocked = false;
    }

    return {
        onTriggerEnter,
        onTriggerLeave,
        onSidebarEnter,
        onSidebarLeave,
        setFocusLocked,
        onManualToggle,
        syncShowSidebar,
        onItemActivated,
        setCollapsed,
        destroy,
        getState,
    };
}
