/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

/**
 * Pure multi-background cache pruning, LRU eviction, and source resolution
 * helpers for Overview Blur my Shell compatibility (zero GI or Shell imports).
 */

export const OVERVIEW_MAX_CACHES_PER_MONITOR = 8;

function normalizeMaxPerMonitor(maxPerMonitor) {
    if (typeof maxPerMonitor !== 'number' || !Number.isFinite(maxPerMonitor) || maxPerMonitor < 0)
        return OVERVIEW_MAX_CACHES_PER_MONITOR;
    return Math.floor(maxPerMonitor);
}

/**
 * Resolve the effective Meta.Background for an Overview workspace card,
 * prioritizing the card's own synced BackgroundActor, then its PapelWM Space,
 * and finally the active Space on the card's monitor.
 * @param {{
 *   cardBackground?: object | null,
 *   spaceBackground?: object | null,
 *   activeMonitorBackground?: object | null,
 * }} [sources]
 * @returns {object | null}
 */
export function resolveOverviewWorkspaceBackground({
    cardBackground = null,
    spaceBackground = null,
    activeMonitorBackground = null,
} = {}) {
    return cardBackground ?? spaceBackground ?? activeMonitorBackground ?? null;
}

/**
 * Compute which Overview cache keys on a monitor should be pruned.
 * Unreferenced (orphan) keys are always pruned first; if referenced keys still
 * exceed `maxPerMonitor`, the oldest LRU keys (front of `cacheKeys`) are evicted.
 * @param {Iterable<unknown> | null | undefined} cacheKeys
 * @param {Iterable<unknown> | Set<unknown> | null | undefined} referencedKeys
 * @param {number} [maxPerMonitor=OVERVIEW_MAX_CACHES_PER_MONITOR]
 * @returns {Array<unknown>}
 */
export function computeOverviewCachePruneList(
    cacheKeys,
    referencedKeys,
    maxPerMonitor = OVERVIEW_MAX_CACHES_PER_MONITOR
) {
    if (!cacheKeys)
        return [];

    const limit = normalizeMaxPerMonitor(maxPerMonitor);
    const refSet = referencedKeys instanceof Set
        ? referencedKeys
        : new Set(referencedKeys ?? []);

    const seen = new Set();
    const orphans = [];
    const referenced = [];

    for (const key of cacheKeys) {
        if (seen.has(key))
            continue;
        seen.add(key);
        if (refSet.has(key))
            referenced.push(key);
        else
            orphans.push(key);
    }

    if (limit === 0)
        return [...orphans, ...referenced];

    if (referenced.length <= limit)
        return orphans;

    const overflowCount = referenced.length - limit;
    return [...orphans, ...referenced.slice(0, overflowCount)];
}

/**
 * Compute which existing keys on a monitor must be evicted before inserting
 * `incomingKey` so the monitor stays within `maxPerMonitor` caches.
 * Prefers pruning unreferenced keys before evicting the oldest referenced LRU key.
 * @param {Iterable<unknown> | null | undefined} cacheKeys
 * @param {unknown} incomingKey
 * @param {Iterable<unknown> | Set<unknown> | null | undefined} referencedKeys
 * @param {number} [maxPerMonitor=OVERVIEW_MAX_CACHES_PER_MONITOR]
 * @returns {Array<unknown>}
 */
export function computeOverviewCacheEvictionForInsert(
    cacheKeys,
    incomingKey,
    referencedKeys,
    maxPerMonitor = OVERVIEW_MAX_CACHES_PER_MONITOR
) {
    if (!cacheKeys)
        return [];

    const limit = normalizeMaxPerMonitor(maxPerMonitor);
    const keys = [];
    const seen = new Set();
    for (const key of cacheKeys) {
        if (seen.has(key))
            continue;
        seen.add(key);
        keys.push(key);
    }

    if (seen.has(incomingKey))
        return [];

    if (limit === 0)
        return keys;

    if (keys.length < limit)
        return [];

    return computeOverviewCachePruneList(keys, referencedKeys, limit - 1);
}

/**
 * Decide whether an Overview backdrop entry should be redrawn when a cache on
 * `(targetMonitorIndex, targetSourceBg)` updates or falls back.
 * @param {number} entryMonitorIndex
 * @param {object | null | undefined} entrySourceBg
 * @param {number} targetMonitorIndex
 * @param {object | null | undefined} [targetSourceBg=null]
 * @returns {boolean}
 */
export function shouldRedrawOverviewBackdrop(
    entryMonitorIndex,
    entrySourceBg,
    targetMonitorIndex,
    targetSourceBg = null
) {
    if (entryMonitorIndex !== targetMonitorIndex)
        return false;
    if (targetSourceBg !== null && targetSourceBg !== undefined)
        return entrySourceBg === targetSourceBg;
    return true;
}
