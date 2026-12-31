import { isMismatchedMonitorWorkspaceCard } from './dropTarget.js';

export const DEFAULT_APP_DROP_TTL_US = 15_000_000;
export const MAX_PENDING_APP_DROPS = 16;

function cloneDropTarget(dropTarget) {
    return {
        kind: dropTarget.kind,
        col: dropTarget.col,
        row: dropTarget.row ?? 0,
        beforeWindow: dropTarget.beforeWindow ?? null,
        anchorWindow: dropTarget.anchorWindow ?? null,
    };
}

/**
 * Determine whether PaperWM should handle positional app drops on an Overview card.
 */
export function canHandleOverviewAppDrop({
    enabled,
    hasTargetSpace,
    targetSpaceMonitorIndex,
    cardMonitorIndex,
    isPaperStripCard,
    onlyScratchInOverview = false,
}) {
    if (!enabled || !hasTargetSpace || !isPaperStripCard || onlyScratchInOverview)
        return false;
    return !isMismatchedMonitorWorkspaceCard({
        hasTargetSpace,
        targetSpaceMonitorIndex,
        cardMonitorIndex,
        onlyScratchInOverview,
    });
}

/**
 * Determine whether a newly inserted window may consume a pending dock/app drop target.
 */
export function shouldConsumePendingAppDrop({
    existing,
    hasOverviewDropTarget,
    passesAddFilter,
    isSkipTaskbar,
    isScratchWinprop,
}) {
    return Boolean(
        !existing &&
        !hasOverviewDropTarget &&
        passesAddFilter &&
        !isSkipTaskbar &&
        !isScratchWinprop
    );
}

/**
 * Create a pure FIFO queue of pending Overview app drops with lazy TTL expiration.
 * @param {{ ttlUs?: number, maxEntries?: number }} [options]
 */
export function createAppDropQueue({
    ttlUs = DEFAULT_APP_DROP_TTL_US,
    maxEntries = MAX_PENDING_APP_DROPS,
} = {}) {
    const entries = [];

    function pruneExpired(nowUs) {
        if (!Number.isFinite(nowUs))
            return 0;
        let removed = 0;
        for (let i = entries.length - 1; i >= 0; i--) {
            if (nowUs - entries[i].createdUs > ttlUs) {
                entries.splice(i, 1);
                removed++;
            }
        }
        return removed;
    }

    function enqueue({ appId, targetSpace, dropTarget, nowUs }) {
        if (!appId || !targetSpace || !dropTarget || !Number.isFinite(nowUs))
            return null;
        pruneExpired(nowUs);
        while (entries.length >= maxEntries)
            entries.shift();
        const entry = {
            appId,
            targetSpace,
            dropTarget: cloneDropTarget(dropTarget),
            createdUs: nowUs,
        };
        entries.push(entry);
        return entry;
    }

    function removeEntry(entry) {
        const index = entries.indexOf(entry);
        if (index === -1)
            return false;
        entries.splice(index, 1);
        return true;
    }

    function consumeForApp({ appId, nowUs, isEntryValid = () => true }) {
        pruneExpired(nowUs);
        if (!appId)
            return null;

        let i = 0;
        while (i < entries.length) {
            if (entries[i].appId !== appId) {
                i++;
                continue;
            }
            const [entry] = entries.splice(i, 1);
            if (isEntryValid(entry)) {
                return {
                    targetSpace: entry.targetSpace,
                    dropTarget: entry.dropTarget,
                };
            }
        }
        return null;
    }

    function peekLatestForSpace(targetSpace, nowUs) {
        pruneExpired(nowUs);
        if (!targetSpace)
            return null;
        for (let i = entries.length - 1; i >= 0; i--) {
            if (entries[i].targetSpace === targetSpace) {
                const entry = entries[i];
                return {
                    appId: entry.appId,
                    targetSpace: entry.targetSpace,
                    dropTarget: cloneDropTarget(entry.dropTarget),
                    createdUs: entry.createdUs,
                };
            }
        }
        return null;
    }

    function getNextExpirationDelayMs(nowUs) {
        pruneExpired(nowUs);
        if (entries.length === 0 || !Number.isFinite(nowUs))
            return null;
        let earliestExpiresUs = Infinity;
        for (const entry of entries) {
            const expiresUs = entry.createdUs + ttlUs;
            if (expiresUs < earliestExpiresUs)
                earliestExpiresUs = expiresUs;
        }
        const remainingUs = earliestExpiresUs - nowUs + 1;
        return Math.max(1, Math.ceil(remainingUs / 1000));
    }

    function clear() {
        entries.length = 0;
    }

    function size() {
        return entries.length;
    }

    return {
        pruneExpired,
        enqueue,
        removeEntry,
        consumeForApp,
        peekLatestForSpace,
        getNextExpirationDelayMs,
        clear,
        size,
    };
}
