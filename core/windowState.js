/**
 * Pure JS state registry for Meta.Window lifecycle/transition flags and
 * Space overview focus overrides.
 *
 * Uses a Map keyed by `metaWindow.get_id()` instead of a WeakMap because GJS
 * can garbage-collect and recreate JS wrappers for the same native Meta.Window.
 * Zero GI/resource imports so this module stays 100% testable in Node and GJS.
 */

export const MAX_WINDOW_RECORDS = 1024;

/** @type {Map<number|bigint, {stabilizing: boolean, resizing: boolean, unmanaging: boolean, endingGrab: boolean, overviewPending: boolean, onStabilized: Function|null}>} */
const windowRecords = new Map();

/** @type {Map<number|bigint, () => void>} */
const pendingPurges = new Map();

/** @type {Map<object, object>} */
const overviewFocusOverrides = new Map();

/** @type {((callback: () => void) => (() => void)|void)|null} */
let purgeScheduler = null;

function getWindowId(metaWindow) {
    if (!metaWindow || typeof metaWindow.get_id !== 'function')
        return null;
    const id = metaWindow.get_id();
    if ((typeof id === 'number' && Number.isFinite(id)) || typeof id === 'bigint')
        return id;
    return null;
}

function createEmptyRecord() {
    return {
        stabilizing: false,
        resizing: false,
        unmanaging: false,
        endingGrab: false,
        overviewPending: false,
        onStabilized: null,
    };
}

function isRecordEmpty(rec) {
    return !rec.stabilizing &&
        !rec.resizing &&
        !rec.unmanaging &&
        !rec.endingGrab &&
        !rec.overviewPending &&
        rec.onStabilized === null;
}

function cancelPendingPurge(id) {
    const cancel = pendingPurges.get(id);
    if (!cancel)
        return;
    pendingPurges.delete(id);
    try {
        cancel();
    } catch {
        // Ignore scheduler cancellation errors during teardown
    }
}

function evictIfFull() {
    if (windowRecords.size < MAX_WINDOW_RECORDS)
        return;

    let candidateId = null;
    for (const [id, rec] of windowRecords) {
        if (rec.unmanaging) {
            candidateId = id;
            break;
        }
        if (candidateId === null)
            candidateId = id;
    }

    if (candidateId !== null) {
        cancelPendingPurge(candidateId);
        windowRecords.delete(candidateId);
    }
}

function ensureRecord(id) {
    let rec = windowRecords.get(id);
    if (!rec) {
        evictIfFull();
        rec = createEmptyRecord();
        windowRecords.set(id, rec);
    }
    return rec;
}

function pruneRecordIfEmpty(id, rec) {
    if (isRecordEmpty(rec)) {
        cancelPendingPurge(id);
        windowRecords.delete(id);
    }
}

function scheduleDeferredPurge(id) {
    if (!purgeScheduler || pendingPurges.has(id))
        return;

    let settled = false;
    const cancel = purgeScheduler(() => {
        settled = true;
        pendingPurges.delete(id);
        windowRecords.delete(id);
    });

    if (!settled && typeof cancel === 'function')
        pendingPurges.set(id, cancel);
}

function setBooleanFlag(metaWindow, field, value) {
    const id = getWindowId(metaWindow);
    if (id === null)
        return;

    const flag = Boolean(value);
    const existing = windowRecords.get(id);
    if (!existing && !flag)
        return;

    const rec = existing ?? ensureRecord(id);
    rec[field] = flag;
    pruneRecordIfEmpty(id, rec);
}

/**
 * Configure an optional deferred purge scheduler `(callback) => cancelFn`
 * used when `markUnmanaging()` runs.
 * @param {((callback: () => void) => (() => void)|void)|null} schedulerFn
 */
export function setPurgeScheduler(schedulerFn) {
    purgeScheduler = typeof schedulerFn === 'function' ? schedulerFn : null;
}

export function isStabilizing(metaWindow) {
    const id = getWindowId(metaWindow);
    return id !== null ? Boolean(windowRecords.get(id)?.stabilizing) : false;
}

export function setStabilizing(metaWindow, value) {
    setBooleanFlag(metaWindow, 'stabilizing', value);
}

export function isResizing(metaWindow) {
    const id = getWindowId(metaWindow);
    return id !== null ? Boolean(windowRecords.get(id)?.resizing) : false;
}

export function setResizing(metaWindow, value) {
    setBooleanFlag(metaWindow, 'resizing', value);
}

export function isUnmanaging(metaWindow) {
    const id = getWindowId(metaWindow);
    return id !== null ? Boolean(windowRecords.get(id)?.unmanaging) : false;
}

/**
 * Mark a window as unmanaging, clear transient flags immediately, and keep
 * `unmanaging === true` until `forgetWindow()` or the deferred purge executes.
 * @param {object} metaWindow
 */
export function markUnmanaging(metaWindow) {
    const id = getWindowId(metaWindow);
    if (id === null)
        return;

    const rec = ensureRecord(id);
    rec.unmanaging = true;
    rec.stabilizing = false;
    rec.resizing = false;
    rec.endingGrab = false;
    rec.overviewPending = false;
    rec.onStabilized = null;
    scheduleDeferredPurge(id);
}

export function isEndingGrab(metaWindow) {
    const id = getWindowId(metaWindow);
    return id !== null ? Boolean(windowRecords.get(id)?.endingGrab) : false;
}

export function setEndingGrab(metaWindow, value) {
    setBooleanFlag(metaWindow, 'endingGrab', value);
}

export function isOverviewPending(metaWindow) {
    const id = getWindowId(metaWindow);
    return id !== null ? Boolean(windowRecords.get(id)?.overviewPending) : false;
}

export function setOverviewPending(metaWindow, value) {
    setBooleanFlag(metaWindow, 'overviewPending', value);
}

export function getOnStabilized(metaWindow) {
    const id = getWindowId(metaWindow);
    return id !== null ? (windowRecords.get(id)?.onStabilized ?? null) : null;
}

export function setOnStabilized(metaWindow, callback) {
    const id = getWindowId(metaWindow);
    if (id === null)
        return;

    const fn = typeof callback === 'function' ? callback : null;
    const existing = windowRecords.get(id);
    if (!existing && fn === null)
        return;

    const rec = existing ?? ensureRecord(id);
    rec.onStabilized = fn;
    pruneRecordIfEmpty(id, rec);
}

export function consumeOnStabilized(metaWindow) {
    const id = getWindowId(metaWindow);
    if (id === null)
        return null;

    const rec = windowRecords.get(id);
    if (!rec || rec.onStabilized === null)
        return null;

    const fn = rec.onStabilized;
    rec.onStabilized = null;
    pruneRecordIfEmpty(id, rec);
    return fn;
}

/**
 * Return true when the window is stabilizing, resizing, or ending a grab.
 * @param {object} metaWindow
 * @returns {boolean}
 */
export function isTransitioning(metaWindow) {
    const id = getWindowId(metaWindow);
    if (id === null)
        return false;
    const rec = windowRecords.get(id);
    return Boolean(rec && (rec.stabilizing || rec.resizing || rec.endingGrab));
}

/**
 * Return true when the window is unmanaging, stabilizing, resizing, or ending a grab.
 * @param {object} metaWindow
 * @returns {boolean}
 */
export function isBusy(metaWindow) {
    const id = getWindowId(metaWindow);
    if (id === null)
        return false;
    const rec = windowRecords.get(id);
    return Boolean(rec && (rec.unmanaging || rec.stabilizing || rec.resizing || rec.endingGrab));
}

/**
 * Clear transient flags (`stabilizing`, `resizing`, `endingGrab`, `overviewPending`,
 * `onStabilized`) while preserving `unmanaging`.
 * @param {object} metaWindow
 */
export function clearTransientFlags(metaWindow) {
    const id = getWindowId(metaWindow);
    if (id === null)
        return;

    const rec = windowRecords.get(id);
    if (!rec)
        return;

    rec.stabilizing = false;
    rec.resizing = false;
    rec.endingGrab = false;
    rec.overviewPending = false;
    rec.onStabilized = null;
    pruneRecordIfEmpty(id, rec);
}

export function forgetWindow(metaWindow) {
    const id = getWindowId(metaWindow);
    if (id === null)
        return;
    cancelPendingPurge(id);
    windowRecords.delete(id);
}

export function clearWindow(metaWindow) {
    forgetWindow(metaWindow);
}

export function setOverviewFocusOverride(space, metaWindow) {
    if (!space)
        return;
    if (!metaWindow) {
        overviewFocusOverrides.delete(space);
        return;
    }
    overviewFocusOverrides.set(space, metaWindow);
}

export function getOverviewFocusOverride(space) {
    if (!space)
        return null;
    return overviewFocusOverrides.get(space) ?? null;
}

export function consumeOverviewFocusOverride(space) {
    if (!space)
        return null;
    const metaWindow = overviewFocusOverrides.get(space) ?? null;
    overviewFocusOverrides.delete(space);
    return metaWindow;
}

export function clearOverviewFocusOverride(space) {
    if (!space)
        return;
    overviewFocusOverrides.delete(space);
}

export function clearAll() {
    const cancels = [...pendingPurges.values()];
    pendingPurges.clear();
    for (const cancel of cancels) {
        try {
            cancel();
        } catch {
            // Ignore scheduler cancellation errors during teardown
        }
    }
    windowRecords.clear();
    overviewFocusOverrides.clear();
}

export function enable() {
    clearAll();
}

export function disable() {
    clearAll();
    purgeScheduler = null;
}

export function getTrackedWindowCount() {
    return windowRecords.size;
}

export function getPendingPurgeCount() {
    return pendingPurges.size;
}

export function getOverviewFocusOverrideCount() {
    return overviewFocusOverrides.size;
}
