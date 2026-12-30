/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { getMonitorScaleFactor } from '../../shared/lib.js';
import {
    OVERVIEW_MAX_CACHES_PER_MONITOR,
    computeOverviewCacheEvictionForInsert,
    computeOverviewCachePruneList,
} from '../blurOverviewCacheMath.js';
import { OVERVIEW_CACHE_HOLDER_NAME } from './blurShaders.js';
import {
    applyCacheMode,
    destroyAllDelegatedSlots,
    destroyCacheEntry,
    invalidateCacheActors,
    resizeCacheActors,
    updateCacheMonitorScale,
} from './blurCacheManager.js';

/** @type {Map<number, Map<object, object>> | null} */
let overviewCaches = null;

export function enableOverviewCache() {
    overviewCaches = new Map();
}

export function disableOverviewCache() {
    destroyAllOverviewCaches();
    overviewCaches = null;
}

/**
 * Strictly read-only lookup safe for `vfunc_paint_node()` and `_getWindowSlots()`.
 * @param {number} monitorIndex
 * @param {object | null | undefined} sourceMetaBackground
 * @returns {object | null}
 */
export function getOverviewCache(monitorIndex, sourceMetaBackground) {
    if (!overviewCaches || !sourceMetaBackground)
        return null;
    return overviewCaches.get(monitorIndex)?.get(sourceMetaBackground) ?? null;
}

function touchOverviewCache(monitorCaches, sourceMetaBackground, cache) {
    monitorCaches.delete(sourceMetaBackground);
    monitorCaches.set(sourceMetaBackground, cache);
}

export function ensureOverviewCache({
    monitorIndex,
    sourceMetaBackground,
    radius,
    pipelineId = null,
    shouldDelegate = false,
    delegationFailureReason = null,
    referencedBackgrounds = null,
    onRedraw,
}) {
    if (!overviewCaches || !sourceMetaBackground)
        return null;

    const monitor = Main.layoutManager.monitors[monitorIndex];
    if (!monitor)
        return null;

    const w = Math.max(1, monitor.width);
    const h = Math.max(1, monitor.height);
    const monitorScale = getMonitorScaleFactor(monitor, Main.layoutManager.monitors);
    let monitorCaches = overviewCaches.get(monitorIndex);
    let cache = monitorCaches?.get(sourceMetaBackground) ?? null;

    if (!cache) {
        const overviewGroup = Main.layoutManager.overviewGroup;
        if (!overviewGroup)
            return null;

        if (monitorCaches) {
            const toEvict = computeOverviewCacheEvictionForInsert(
                monitorCaches.keys(),
                sourceMetaBackground,
                referencedBackgrounds,
                OVERVIEW_MAX_CACHES_PER_MONITOR
            );
            for (const oldBg of toEvict)
                destroyOverviewCache(monitorIndex, oldBg);
            monitorCaches = overviewCaches.get(monitorIndex);
        }

        if (!monitorCaches) {
            monitorCaches = new Map();
            overviewCaches.set(monitorIndex, monitorCaches);
        }

        const holder = new Clutter.Actor({
            name: OVERVIEW_CACHE_HOLDER_NAME,
            x: monitor.x,
            y: monitor.y,
            width: w,
            height: h,
            reactive: false,
        });
        Shell.util_set_hidden_from_pick(holder, true);

        const sourceBg = new Meta.BackgroundActor({
            monitor: monitorIndex,
            meta_display: global.display,
            opacity: 0,
            reactive: false,
        });
        sourceBg.set_size(w, h);
        sourceBg.content.set({ background: sourceMetaBackground });
        holder.add_child(sourceBg);

        const overviewActor = Main.overview._overview;
        if (overviewActor && overviewActor.get_parent() === overviewGroup)
            overviewGroup.insert_child_below(holder, overviewActor);
        else
            overviewGroup.insert_child_at_index(holder, 0);

        cache = {
            holder,
            sourceBg,
            sourceMetaBackground,
            fallback: null,
            delegatedSlots: new Map(),
            failedPipelineIds: new Map(),
            monitorIndex,
            monitorScale,
            destroyId: 0,
        };
        cache.destroyId = holder.connect('destroy', () => {
            cache.destroyId = 0;
            destroyAllDelegatedSlots(cache);
            cache.fallback?.effect.disposeResources();
            const currentMonitorCaches = overviewCaches?.get(monitorIndex);
            if (currentMonitorCaches?.get(sourceMetaBackground) === cache) {
                currentMonitorCaches.delete(sourceMetaBackground);
                if (currentMonitorCaches.size === 0)
                    overviewCaches.delete(monitorIndex);
            }
        });
        monitorCaches.set(sourceMetaBackground, cache);
    } else {
        touchOverviewCache(monitorCaches, sourceMetaBackground, cache);

        let changed = false;
        if (cache.holder.x !== monitor.x || cache.holder.y !== monitor.y) {
            cache.holder.set_position(monitor.x, monitor.y);
            changed = true;
        }
        if (cache.holder.width !== w || cache.holder.height !== h) {
            resizeCacheActors(cache, w, h);
            cache.sourceBg.set_size(w, h);
            changed = true;
        }
        if (updateCacheMonitorScale(cache, monitorScale))
            changed = true;
        if (cache.sourceBg.content.background !== sourceMetaBackground) {
            cache.sourceBg.content.set({ background: sourceMetaBackground });
            changed = true;
        }
        if (changed)
            invalidateCacheActors(cache);
    }

    const cacheOwner = {
        isCurrent: () => overviewCaches?.get(monitorIndex)?.get(sourceMetaBackground) === cache,
        redraw: () => onRedraw(monitorIndex, sourceMetaBackground),
    };
    return applyCacheMode(cache, cacheOwner, radius, pipelineId, shouldDelegate, delegationFailureReason);
}

export function destroyOverviewCache(monitorIndex, sourceMetaBackground) {
    const monitorCaches = overviewCaches?.get(monitorIndex);
    const cache = monitorCaches?.get(sourceMetaBackground);
    if (!cache)
        return false;
    monitorCaches.delete(sourceMetaBackground);
    if (monitorCaches.size === 0)
        overviewCaches.delete(monitorIndex);
    destroyCacheEntry(cache);
    return true;
}

export function pruneOverviewCachesForMonitor(
    monitorIndex,
    referencedBackgrounds,
    maxPerMonitor = OVERVIEW_MAX_CACHES_PER_MONITOR
) {
    const monitorCaches = overviewCaches?.get(monitorIndex);
    if (!monitorCaches || monitorCaches.size === 0)
        return 0;
    const toPrune = computeOverviewCachePruneList(
        monitorCaches.keys(),
        referencedBackgrounds,
        maxPerMonitor
    );
    for (const bg of toPrune)
        destroyOverviewCache(monitorIndex, bg);
    return toPrune.length;
}

export function pruneAllOverviewCaches(
    getReferencedBackgroundsForMonitor,
    maxPerMonitor = OVERVIEW_MAX_CACHES_PER_MONITOR
) {
    if (!overviewCaches)
        return 0;
    let pruned = 0;
    for (const monitorIndex of [...overviewCaches.keys()]) {
        pruned += pruneOverviewCachesForMonitor(
            monitorIndex,
            getReferencedBackgroundsForMonitor(monitorIndex),
            maxPerMonitor
        );
    }
    return pruned;
}

export function invalidateOverviewCachesForBackground(metaBackground) {
    if (!overviewCaches || !metaBackground)
        return false;
    let invalidated = false;
    for (const monitorCaches of overviewCaches.values()) {
        const cache = monitorCaches.get(metaBackground);
        if (!cache)
            continue;
        cache.sourceBg.content.set({ background: metaBackground });
        invalidateCacheActors(cache);
        invalidated = true;
    }
    return invalidated;
}

export function destroyOverviewCachesForBackground(metaBackground) {
    if (!overviewCaches || !metaBackground)
        return false;
    let destroyed = false;
    for (const [monitorIndex, monitorCaches] of [...overviewCaches]) {
        if (monitorCaches.has(metaBackground)) {
            destroyOverviewCache(monitorIndex, metaBackground);
            destroyed = true;
        }
    }
    return destroyed;
}

export function teardownAllOverviewDelegatedSlots() {
    if (!overviewCaches)
        return;
    for (const monitorCaches of overviewCaches.values()) {
        for (const cache of monitorCaches.values())
            destroyAllDelegatedSlots(cache);
    }
}

export function destroyAllOverviewCaches() {
    if (!overviewCaches)
        return;
    for (const [monitorIndex, monitorCaches] of [...overviewCaches]) {
        for (const bg of [...monitorCaches.keys()])
            destroyOverviewCache(monitorIndex, bg);
    }
    overviewCaches.clear();
}
