/**
 * Pure primitive session snapshot helpers for persisting and reconciling
 * PapelWM layout state across disable()/enable() cycles (lock screen, suspend,
 * hibernation, and monitor hotplug).
 *
 * Strictly stores primitive data only (strings, numbers, arrays, plain objects).
 * Zero GI/resource imports so this module stays 100% testable in Node and GJS.
 */

export const SNAPSHOT_VERSION = 1;
export const SESSION_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_SNAPSHOT_BYTES = 65536;

const NUMERIC_ID_RE = /^\d+$/;

/**
 * Normalize a Meta.Window numeric ID (`number`, `bigint`, or decimal string)
 * to a canonical decimal string safe for JSON serialization.
 *
 * @param {unknown} rawId
 * @returns {string | null}
 */
export function normalizeWindowId(rawId) {
    if (typeof rawId === 'number') {
        if (!Number.isSafeInteger(rawId) || rawId < 0)
            return null;
        return String(rawId);
    }
    if (typeof rawId === 'bigint') {
        if (rawId < 0n)
            return null;
        return String(rawId);
    }
    if (typeof rawId === 'string' && NUMERIC_ID_RE.test(rawId))
        return rawId;
    return null;
}

function normalizeMonitorMapping(entry) {
    if (typeof entry === 'number' && Number.isInteger(entry) && entry >= 0)
        return { spaceUuid: null, spaceIndex: entry };
    if (!entry || typeof entry !== 'object')
        return null;

    const spaceUuid = typeof entry.spaceUuid === 'string' && entry.spaceUuid.length > 0
        ? entry.spaceUuid
        : null;
    const spaceIndex = Number.isInteger(entry.spaceIndex) && entry.spaceIndex >= 0
        ? entry.spaceIndex
        : null;

    if (spaceUuid === null && spaceIndex === null)
        return null;
    return { spaceUuid, spaceIndex };
}

function extractWindowId(win) {
    if (win === null || win === undefined)
        return null;
    if (typeof win === 'object' && typeof win.get_id === 'function')
        return normalizeWindowId(win.get_id());
    return normalizeWindowId(win);
}

/**
 * Capture a strictly primitive snapshot of monitors, workspaces, column order,
 * targetX, focusMode, and selected window IDs.
 *
 * @param {object} params
 * @param {Array<object>} params.spaces
 * @param {Array<{ connector: string, spaceUuid?: string | null, spaceIndex?: number | null }>} [params.monitorEntries]
 * @param {Map<string, object | number> | Record<string, object | number>} [params.prevMonitors]
 * @param {number} params.nowMs
 * @param {number} params.monotonicUs
 */
export function captureSessionSnapshot({
    spaces = [],
    monitorEntries = [],
    prevMonitors = null,
    nowMs,
    monotonicUs,
}) {
    const monitors = {};

    for (const entry of monitorEntries) {
        if (!entry || typeof entry.connector !== 'string' || entry.connector.length === 0)
            continue;
        const normalized = normalizeMonitorMapping(entry);
        if (normalized)
            monitors[entry.connector] = normalized;
    }

    // Preserve previous connector mappings when disable() happens during a 0-monitor window.
    if (Object.keys(monitors).length === 0 && prevMonitors) {
        const entries = prevMonitors instanceof Map
            ? prevMonitors.entries()
            : Object.entries(prevMonitors);
        for (const [connector, mapping] of entries) {
            if (typeof connector !== 'string' || connector.length === 0)
                continue;
            const normalized = normalizeMonitorMapping(mapping);
            if (normalized)
                monitors[connector] = normalized;
        }
    }

    const capturedSpaces = [];
    for (const space of spaces) {
        if (!space || typeof space.uuid !== 'string' || space.uuid.length === 0)
            continue;

        const index = Number.isInteger(space.index) && space.index >= 0 ? space.index : 0;
        const targetX = Number.isFinite(space.targetX) ? space.targetX : 0;
        const focusMode = Number.isInteger(space.focusMode) ? space.focusMode : null;
        const selectedWindowId = extractWindowId(space.selectedWindow);

        const seenIds = new Set();
        const columns = [];
        for (const col of (Array.isArray(space.columns) ? space.columns : [])) {
            if (!Array.isArray(col))
                continue;
            const nextCol = [];
            for (const item of col) {
                const id = extractWindowId(item);
                if (id === null || seenIds.has(id))
                    continue;
                seenIds.add(id);
                nextCol.push(id);
            }
            if (nextCol.length > 0)
                columns.push(nextCol);
        }

        capturedSpaces.push({
            uuid: space.uuid,
            index,
            targetX,
            focusMode,
            selectedWindowId,
            columns,
        });
    }

    return {
        version: SNAPSHOT_VERSION,
        savedAtMs: Number.isFinite(nowMs) ? nowMs : 0,
        monotonicUs: Number.isFinite(monotonicUs) ? monotonicUs : 0,
        monitors,
        spaces: capturedSpaces,
    };
}

/**
 * Serialize a primitive session snapshot to JSON, enforcing a maximum byte size.
 *
 * @param {object | null} snapshot
 * @returns {string}
 */
export function serializeSessionSnapshot(snapshot) {
    if (!snapshot ||
        snapshot.version !== SNAPSHOT_VERSION ||
        !Number.isFinite(snapshot.savedAtMs) ||
        !Number.isFinite(snapshot.monotonicUs) ||
        !snapshot.monitors || typeof snapshot.monitors !== 'object' ||
        !Array.isArray(snapshot.spaces)) {
        return '';
    }

    const encoded = JSON.stringify(snapshot);
    if (encoded.length > MAX_SNAPSHOT_BYTES)
        return '';
    return encoded;
}

/**
 * Parse, validate (version, reboot, TTL, size), and sanitize a serialized snapshot.
 *
 * @param {string} rawJson
 * @param {object} [options]
 * @param {number} [options.nowMs]
 * @param {number} [options.monotonicUs]
 * @param {number} [options.ttlMs]
 * @returns {object | null}
 */
export function parseSessionSnapshot(
    rawJson,
    { nowMs, monotonicUs, ttlMs = SESSION_SNAPSHOT_TTL_MS } = {}
) {
    if (typeof rawJson !== 'string' || rawJson.length === 0 || rawJson.length > MAX_SNAPSHOT_BYTES)
        return null;

    let parsed;
    // External GSettings string may be corrupted or truncated; reject invalid JSON cleanly.
    try {
        parsed = JSON.parse(rawJson);
    } catch {
        return null;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        return null;
    if (parsed.version !== SNAPSHOT_VERSION)
        return null;
    if (!Number.isFinite(parsed.savedAtMs) || !Number.isFinite(parsed.monotonicUs))
        return null;

    // Monotonic clock moves backwards only after a reboot, where window IDs are meaningless.
    if (Number.isFinite(monotonicUs) && monotonicUs < parsed.monotonicUs)
        return null;

    if (Number.isFinite(nowMs)) {
        const delta = Math.abs(nowMs - parsed.savedAtMs);
        if (delta > ttlMs)
            return null;
    }

    const monitors = {};
    if (parsed.monitors && typeof parsed.monitors === 'object' && !Array.isArray(parsed.monitors)) {
        for (const [connector, mapping] of Object.entries(parsed.monitors)) {
            if (typeof connector !== 'string' || connector.length === 0)
                continue;
            const normalized = normalizeMonitorMapping(mapping);
            if (normalized)
                monitors[connector] = normalized;
        }
    }

    const spaces = [];
    const seenSpaceUuids = new Set();
    if (Array.isArray(parsed.spaces)) {
        for (const rawSpace of parsed.spaces) {
            if (!rawSpace || typeof rawSpace !== 'object' || Array.isArray(rawSpace))
                continue;
            if (typeof rawSpace.uuid !== 'string' || rawSpace.uuid.length === 0)
                continue;
            if (seenSpaceUuids.has(rawSpace.uuid))
                continue;
            seenSpaceUuids.add(rawSpace.uuid);

            const index = Number.isInteger(rawSpace.index) && rawSpace.index >= 0 ? rawSpace.index : 0;
            const targetX = Number.isFinite(rawSpace.targetX) ? rawSpace.targetX : 0;
            const focusMode = Number.isInteger(rawSpace.focusMode) ? rawSpace.focusMode : null;
            const selectedWindowId = normalizeWindowId(rawSpace.selectedWindowId);

            const seenWinIds = new Set();
            const columns = [];
            if (Array.isArray(rawSpace.columns)) {
                for (const rawCol of rawSpace.columns) {
                    if (!Array.isArray(rawCol))
                        continue;
                    const col = [];
                    for (const rawId of rawCol) {
                        const id = normalizeWindowId(rawId);
                        if (id === null || seenWinIds.has(id))
                            continue;
                        seenWinIds.add(id);
                        col.push(id);
                    }
                    if (col.length > 0)
                        columns.push(col);
                }
            }

            spaces.push({
                uuid: rawSpace.uuid,
                index,
                targetX,
                focusMode,
                selectedWindowId,
                columns,
            });
        }
    }

    return {
        version: SNAPSHOT_VERSION,
        savedAtMs: parsed.savedAtMs,
        monotonicUs: parsed.monotonicUs,
        monitors,
        spaces,
    };
}

/**
 * Reconstruct column/stack ordering from saved numeric IDs against currently live windows.
 *
 * @template T
 * @param {Array<Array<string | number | bigint>>} savedColumns
 * @param {Iterable<{ id: string | number | bigint, window: T }>} liveWindows
 * @returns {{ columns: T[][], restoredIds: Set<string> }}
 */
export function reconcileSpaceColumns(savedColumns, liveWindows) {
    const liveById = new Map();
    for (const entry of liveWindows) {
        const id = normalizeWindowId(entry?.id);
        if (id !== null && !liveById.has(id))
            liveById.set(id, entry.window);
    }

    const columns = [];
    const restoredIds = new Set();
    if (!Array.isArray(savedColumns))
        return { columns, restoredIds };

    for (const rawCol of savedColumns) {
        if (!Array.isArray(rawCol))
            continue;
        const col = [];
        for (const rawId of rawCol) {
            const id = normalizeWindowId(rawId);
            if (id === null || restoredIds.has(id) || !liveById.has(id))
                continue;
            restoredIds.add(id);
            col.push(liveById.get(id));
        }
        if (col.length > 0)
            columns.push(col);
    }

    return { columns, restoredIds };
}

/**
 * Match connected monitors (ordered primary-first) to spaces using previous
 * connector mappings (preferring `spaceUuid`, falling back to `spaceIndex`),
 * then filling remaining monitors in MRU order.
 *
 * @template M, S
 * @param {M[]} monitors
 * @param {Map<string, object | number> | null} prevMonitors
 * @param {S[]} availableSpaces
 * @returns {Array<{ monitor: M, space: S }>}
 */
export function resolveMonitorAssignments(monitors, prevMonitors, availableSpaces) {
    const assignments = [];
    const assignedMonitors = new Set();
    const assignedSpaces = new Set();

    if (prevMonitors && prevMonitors.size > 0) {
        for (const monitor of monitors) {
            const connector = monitor?.connector;
            if (typeof connector !== 'string' || connector.length === 0)
                continue;

            const mapping = normalizeMonitorMapping(prevMonitors.get(connector));
            if (!mapping)
                continue;

            let matchedSpace = null;
            if (mapping.spaceUuid !== null) {
                matchedSpace = availableSpaces.find(
                    s => s.uuid === mapping.spaceUuid && !assignedSpaces.has(s)
                ) ?? null;
            }
            if (!matchedSpace && mapping.spaceIndex !== null) {
                matchedSpace = availableSpaces.find(
                    s => s.index === mapping.spaceIndex && !assignedSpaces.has(s)
                ) ?? null;
            }

            if (matchedSpace) {
                assignedMonitors.add(monitor);
                assignedSpaces.add(matchedSpace);
                assignments.push({ monitor, space: matchedSpace });
            }
        }
    }

    const remainingSpaces = availableSpaces.filter(s => !assignedSpaces.has(s));
    let spaceCursor = 0;
    for (const monitor of monitors) {
        if (assignedMonitors.has(monitor))
            continue;
        const space = remainingSpaces[spaceCursor];
        if (!space)
            break;
        spaceCursor += 1;
        assignedMonitors.add(monitor);
        assignedSpaces.add(space);
        assignments.push({ monitor, space });
    }

    return assignments;
}

/**
 * Plan workspace moves and unstick actions to restore windows to their
 * snapshotted spaces (or fall back to their physical monitor for windows
 * opened while PapelWM was disabled) after `workspaces-only-on-primary`
 * toggling.
 *
 * @template W
 * @param {object} params
 * @param {Iterable<{
 *   id: string | number | bigint,
 *   window: W,
 *   workspaceUuid: string | null,
 *   monitorIndex: number | null,
 *   onAllWorkspaces?: boolean,
 * }>} [params.liveWindows]
 * @param {Map<string, object> | Iterable<object> | null} [params.savedSpaces]
 * @param {Array<{ uuid: string, index: number, monitorIndex?: number | null }>} [params.liveSpaces]
 * @param {Map<number, string> | Record<string, string> | null} [params.monitorSpaceUuids]
 * @param {string | null} [params.activeSpaceUuid]
 * @param {boolean} [params.onlyOnPrimary]
 * @param {number | null} [params.primaryMonitorIndex]
 * @param {boolean} [params.wasWorkspacesOnlyOnPrimary]
 * @returns {Array<{ window: W, targetSpaceUuid: string, unstick: boolean, reason: 'snapshot' | 'monitor' }>}
 */
export function resolveWindowWorkspaceTargets({
    liveWindows = [],
    savedSpaces = null,
    liveSpaces = [],
    monitorSpaceUuids = null,
    activeSpaceUuid = null,
    onlyOnPrimary = false,
    primaryMonitorIndex = null,
    wasWorkspacesOnlyOnPrimary = false,
} = {}) {
    const liveByUuid = new Map();
    const liveByIndex = new Map();
    for (const space of liveSpaces) {
        if (!space || typeof space.uuid !== 'string' || space.uuid.length === 0)
            continue;
        liveByUuid.set(space.uuid, space);
        if (Number.isInteger(space.index) && !liveByIndex.has(space.index))
            liveByIndex.set(space.index, space);
    }

    const savedSpaceByWinId = new Map();
    if (savedSpaces) {
        const iter = savedSpaces instanceof Map ? savedSpaces.values() : savedSpaces;
        for (const spaceSnap of iter) {
            if (!spaceSnap || !Array.isArray(spaceSnap.columns))
                continue;
            for (const col of spaceSnap.columns) {
                if (!Array.isArray(col))
                    continue;
                for (const rawId of col) {
                    const id = normalizeWindowId(rawId);
                    if (id !== null && !savedSpaceByWinId.has(id))
                        savedSpaceByWinId.set(id, spaceSnap);
                }
            }
        }
    }

    const monitorToSpaceUuid = new Map();
    if (monitorSpaceUuids) {
        const entries = monitorSpaceUuids instanceof Map
            ? monitorSpaceUuids.entries()
            : Object.entries(monitorSpaceUuids).map(([k, v]) => [Number(k), v]);
        for (const [monitorIndex, spaceUuid] of entries) {
            if (Number.isInteger(monitorIndex) &&
                typeof spaceUuid === 'string' &&
                liveByUuid.has(spaceUuid)) {
                monitorToSpaceUuid.set(monitorIndex, spaceUuid);
            }
        }
    }

    const moves = [];
    for (const entry of liveWindows) {
        if (!entry)
            continue;
        const id = normalizeWindowId(entry.id);

        if (id !== null && savedSpaceByWinId.has(id)) {
            const savedSpace = savedSpaceByWinId.get(id);
            const target = liveByUuid.get(savedSpace.uuid) ??
                (Number.isInteger(savedSpace.index) ? liveByIndex.get(savedSpace.index) : null);
            if (target) {
                const needsUnstick = Boolean(entry.onAllWorkspaces && !onlyOnPrimary);
                const needsMove = target.uuid !== entry.workspaceUuid;
                if (needsMove || needsUnstick) {
                    moves.push({
                        window: entry.window,
                        targetSpaceUuid: target.uuid,
                        unstick: needsUnstick,
                        reason: 'snapshot',
                    });
                }
            }
            // Authoritative: never fall through to monitorIndex for snapshotted windows.
            continue;
        }

        const staleSecondarySticky = Boolean(
            entry.onAllWorkspaces &&
            !onlyOnPrimary &&
            wasWorkspacesOnlyOnPrimary &&
            Number.isInteger(entry.monitorIndex) &&
            Number.isInteger(primaryMonitorIndex) &&
            entry.monitorIndex !== primaryMonitorIndex
        );
        if (entry.onAllWorkspaces && !staleSecondarySticky)
            continue;
        if (!onlyOnPrimary) {
            const monSpaceUuid = Number.isInteger(entry.monitorIndex)
                ? monitorToSpaceUuid.get(entry.monitorIndex)
                : null;
            const onActive = Boolean(activeSpaceUuid && entry.workspaceUuid === activeSpaceUuid);
            const needsMove = Boolean(onActive && monSpaceUuid && monSpaceUuid !== entry.workspaceUuid);
            if (needsMove || staleSecondarySticky) {
                const targetSpaceUuid = monSpaceUuid ?? entry.workspaceUuid;
                if (targetSpaceUuid) {
                    moves.push({
                        window: entry.window,
                        targetSpaceUuid,
                        unstick: staleSecondarySticky,
                        reason: 'monitor',
                    });
                }
            }
        }
    }

    return moves;
}
