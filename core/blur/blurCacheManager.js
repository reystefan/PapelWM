/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { getMonitorScaleFactor } from '../../shared/lib.js';
import { BMS_MAX_DELEGATED_SLOTS_PER_SPACE } from '../blurCompatParams.js';
import { BmsPipelineDelegate, inspectBmsPipelineDescriptor } from '../bmsPipelineDelegate.js';
import {
    CACHE_CLONE_NAME,
    CACHE_EFFECT_NAME,
    CACHE_HOLDER_NAME,
    PIPELINE_CAPTURE_ACTOR_NAME,
    PIPELINE_CAPTURE_EFFECT_NAME,
    PIPELINE_CLONE_NAME,
} from './blurShaders.js';
import { PipelineCaptureEffect, XrayCacheEffect } from './blurEffects.js';

let spaceCaches = null;
let pendingLevel1LaterId = 0;
let pendingLevel1Fallbacks = null;
let callbacks = null;

export function enableCacheManager(newCallbacks) {
    callbacks = newCallbacks;
    spaceCaches = new Map();
    pendingLevel1LaterId = 0;
    pendingLevel1Fallbacks = new Map();
}

export function cancelPendingLevel1Fallbacks() {
    if (pendingLevel1LaterId) {
        global.compositor.get_laters().remove(pendingLevel1LaterId);
        pendingLevel1LaterId = 0;
    }
    pendingLevel1Fallbacks?.clear();
}

export function disableCacheManager() {
    cancelPendingLevel1Fallbacks();
    destroyAllSpaceCaches();
    pendingLevel1Fallbacks = null;
    spaceCaches = null;
    callbacks = null;
}

function flushPendingLevel1Fallbacks() {
    pendingLevel1LaterId = 0;
    if (!callbacks?.isActive() || !pendingLevel1Fallbacks) {
        pendingLevel1Fallbacks?.clear();
        return GLib.SOURCE_REMOVE;
    }

    const batches = [...pendingLevel1Fallbacks.values()];
    pendingLevel1Fallbacks.clear();
    for (const byPipeline of batches) {
        for (const { cacheOwner, cache, pipelineId, descriptor, reason } of byPipeline.values()) {
            if (!cacheOwner.isCurrent())
                continue;
            const slot = cache.delegatedSlots.get(pipelineId);
            const fallbackRadius = slot?.fallbackRadius ?? 0;
            cache.failedPipelineIds.set(pipelineId, descriptor ?? null);
            destroyDelegatedSlot(cache, pipelineId);
            ensureFallbackCache(cache, fallbackRadius);
            cacheOwner.redraw();
            callbacks?.onNotifyLevel1(pipelineId, reason);
        }
    }

    return GLib.SOURCE_REMOVE;
}

function scheduleLevel1SlotFallback(cacheOwner, cache, pipelineId, descriptor, reason) {
    if (!callbacks?.isActive() || !pendingLevel1Fallbacks)
        return;

    let byPipeline = pendingLevel1Fallbacks.get(cache);
    if (!byPipeline) {
        byPipeline = new Map();
        pendingLevel1Fallbacks.set(cache, byPipeline);
    }
    byPipeline.set(pipelineId, {
        cacheOwner,
        cache,
        pipelineId,
        descriptor,
        reason,
    });
    if (!pendingLevel1LaterId) {
        pendingLevel1LaterId = global.compositor.get_laters().add(
            Meta.LaterType.IDLE,
            () => flushPendingLevel1Fallbacks()
        );
    }
}

export function updateCacheMonitorScale(cache, monitorScale) {
    if (!cache)
        return false;
    const nextScale = (typeof monitorScale === 'number' &&
        Number.isFinite(monitorScale) &&
        monitorScale >= 1.0)
        ? monitorScale
        : 1.0;
    if (cache.monitorScale === nextScale)
        return false;
    cache.monitorScale = nextScale;
    cache.fallback?.effect.setMonitorScale(nextScale);
    for (const slot of cache.delegatedSlots.values())
        slot.captureEffect.setMonitorScale(nextScale);
    return true;
}

function ensureFallbackCache(cache, radius) {
    if (!cache || !cache.holder || !cache.sourceBg)
        return null;

    const monitorScale = cache.monitorScale ?? 1.0;
    if (!cache.fallback) {
        const w = Math.max(1, cache.holder.width);
        const h = Math.max(1, cache.holder.height);
        const effect = new XrayCacheEffect({
            isTripped: () => Boolean(!callbacks || callbacks.isTripped()),
            onTrip: (reason, opts) => callbacks?.onTrip(reason, opts),
        });
        effect.setMonitorScale(monitorScale);
        effect.setRadius(radius);

        const clone = new Clutter.Clone({
            name: CACHE_CLONE_NAME,
            source: cache.sourceBg,
            x: 0,
            y: 0,
            width: w,
            height: h,
            reactive: false,
        });
        clone.add_effect_with_name(CACHE_EFFECT_NAME, effect);
        cache.holder.add_child(clone);
        cache.fallback = { clone, effect };
    } else {
        cache.fallback.effect.setMonitorScale(monitorScale);
        cache.fallback.effect.setRadius(radius);
        if (!cache.fallback.effect.getOutputTexture()) {
            cache.fallback.effect.invalidate();
            cache.fallback.clone.queue_redraw();
        }
    }

    return cache.fallback;
}

function destroyDelegatedSlot(cache, pipelineId) {
    const slot = cache?.delegatedSlots?.get(pipelineId);
    if (!slot)
        return;

    cache.delegatedSlots.delete(pipelineId);
    slot.delegate.destroy();
    slot.captureEffect.disposeResources();
    const parent = slot.captureActor.get_parent();
    if (parent)
        parent.remove_child(slot.captureActor);
    slot.captureActor.destroy();
}

export function destroyAllDelegatedSlots(cache) {
    if (!cache?.delegatedSlots)
        return;
    for (const pipelineId of [...cache.delegatedSlots.keys()])
        destroyDelegatedSlot(cache, pipelineId);
    cache.delegatedSlots.clear();
    cache.failedPipelineIds.clear();
}

export function teardownAllSpaceDelegatedSlots() {
    if (!spaceCaches)
        return;
    for (const cache of spaceCaches.values())
        destroyAllDelegatedSlots(cache);
}

function ensureDelegatedSlot(cacheOwner, cache, pipelineId, fallbackRadius) {
    if (!cache || !cache.holder || !cache.sourceBg || !pipelineId)
        return null;

    const existing = cache.delegatedSlots.get(pipelineId);
    if (existing) {
        existing.fallbackRadius = fallbackRadius;
        existing.captureEffect.setMonitorScale(cache.monitorScale ?? 1.0);
        cache.delegatedSlots.delete(pipelineId);
        cache.delegatedSlots.set(pipelineId, existing);
        if (!existing.captureEffect.getOutputTexture()) {
            existing.captureEffect.invalidate();
            existing.captureActor.queue_redraw();
        }
        return existing;
    }

    const inspected = inspectBmsPipelineDescriptor(pipelineId);
    if (!inspected.ok) {
        cache.failedPipelineIds.set(pipelineId, null);
        callbacks?.onNotifyLevel1(pipelineId, inspected.reason);
        return null;
    }
    if (!inspected.classification.shouldDelegate)
        return null;

    if (cache.failedPipelineIds.has(pipelineId)) {
        const failedDesc = cache.failedPipelineIds.get(pipelineId);
        if (failedDesc === inspected.descriptor)
            return null;
        cache.failedPipelineIds.delete(pipelineId);
    }

    if (cache.delegatedSlots.size >= BMS_MAX_DELEGATED_SLOTS_PER_SPACE) {
        const oldestId = cache.delegatedSlots.keys().next().value;
        if (oldestId !== undefined)
            destroyDelegatedSlot(cache, oldestId);
    }

    const w = Math.max(1, cache.holder.width);
    const h = Math.max(1, cache.holder.height);
    const captureActor = new Clutter.Actor({
        name: PIPELINE_CAPTURE_ACTOR_NAME,
        x: 0,
        y: 0,
        width: w,
        height: h,
        reactive: false,
    });
    const pipelineClone = new Clutter.Clone({
        name: PIPELINE_CLONE_NAME,
        source: cache.sourceBg,
        x: 0,
        y: 0,
        width: w,
        height: h,
        reactive: false,
    });
    const captureEffect = new PipelineCaptureEffect({
        isTripped: () => Boolean(!callbacks || callbacks.isTripped()),
    });
    captureEffect.setMonitorScale(cache.monitorScale ?? 1.0);
    captureEffect.setOnFailure(reason => {
        scheduleLevel1SlotFallback(cacheOwner, cache, pipelineId, inspected.descriptor, reason);
    });
    captureActor.add_child(pipelineClone);
    captureActor.add_effect_with_name(PIPELINE_CAPTURE_EFFECT_NAME, captureEffect);
    cache.holder.add_child(captureActor);

    let slot = null;
    const delegate = new BmsPipelineDelegate(
        inspected.pipelineId,
        pipelineClone,
        ({ fallbackToDualKawase, isFailure, reason }) => {
            if (!slot)
                return;
            if (fallbackToDualKawase) {
                if (cache.delegatedSlots.get(pipelineId) === slot) {
                    const radius = slot.fallbackRadius ?? 0;
                    if (isFailure) {
                        const currentInspected = inspectBmsPipelineDescriptor(pipelineId);
                        const currentDesc = currentInspected.ok ? currentInspected.descriptor : null;
                        cache.failedPipelineIds.set(pipelineId, currentDesc);
                    }
                    destroyDelegatedSlot(cache, pipelineId);
                    ensureFallbackCache(cache, radius);
                    cacheOwner.redraw();
                    if (isFailure)
                        callbacks?.onNotifyLevel1(pipelineId, reason);
                }
                return;
            }
            slot.captureEffect.invalidate();
            slot.captureActor.queue_redraw();
        }
    );

    if (!delegate.isActive || delegate.needsFallback) {
        const failureReason = delegate.failureReason;
        delegate.destroy();
        captureEffect.disposeResources();
        cache.holder.remove_child(captureActor);
        captureActor.destroy();
        cache.failedPipelineIds.set(pipelineId, inspected.descriptor);
        if (failureReason)
            callbacks?.onNotifyLevel1(pipelineId, failureReason);
        return null;
    }

    slot = {
        pipelineId,
        fallbackRadius,
        captureActor,
        pipelineClone,
        captureEffect,
        delegate,
    };
    cache.delegatedSlots.set(pipelineId, slot);
    captureEffect.invalidate();
    captureActor.queue_redraw();
    return slot;
}

export function applyCacheMode(cache, cacheOwner, radius, pipelineId, shouldDelegate, delegationFailureReason) {
    if (delegationFailureReason) {
        callbacks?.onNotifyLevel1(pipelineId, delegationFailureReason);
        ensureFallbackCache(cache, radius);
        return cache;
    }

    if (shouldDelegate && pipelineId) {
        const slot = ensureDelegatedSlot(cacheOwner, cache, pipelineId, radius);
        if (slot)
            return cache;
    }

    ensureFallbackCache(cache, radius);
    return cache;
}

export function ensureSpaceCache(
    space,
    radius,
    pipelineId = null,
    shouldDelegate = false,
    delegationFailureReason = null
) {
    if (!spaceCaches || !space || !space.actor || !space.metaBackground || !space.monitor)
        return null;

    const monitorScale = getMonitorScaleFactor(space.monitor, Main.layoutManager.monitors);
    const w = Math.max(1, space.width || space.monitor.width);
    const h = Math.max(1, space.height || space.monitor.height);
    let cache = spaceCaches.get(space);
    if (!cache) {
        const holder = new Clutter.Actor({
            name: CACHE_HOLDER_NAME,
            x: 0,
            y: 0,
            width: w,
            height: h,
            reactive: false,
        });

        const sourceBg = new Meta.BackgroundActor({
            monitor: space.monitor.index,
            meta_display: global.display,
            opacity: 0,
            reactive: false,
        });
        sourceBg.set_size(holder.width, holder.height);
        sourceBg.content.set({ background: space.metaBackground });
        holder.add_child(sourceBg);

        if (space.background && space.background.get_parent() === space.actor)
            space.actor.insert_child_above(holder, space.background);
        else
            space.actor.insert_child_at_index(holder, 0);

        cache = {
            holder,
            sourceBg,
            fallback: null,
            delegatedSlots: new Map(),
            failedPipelineIds: new Map(),
            monitorIndex: space.monitor.index,
            monitorScale,
            destroyId: 0,
        };
        cache.destroyId = holder.connect('destroy', () => {
            cache.destroyId = 0;
            destroyAllDelegatedSlots(cache);
            cache.fallback?.effect.disposeResources();
            if (spaceCaches?.get(space) === cache)
                spaceCaches.delete(space);
        });
        spaceCaches.set(space, cache);
    } else if (cache.monitorIndex !== space.monitor.index ||
        cache.monitorScale !== monitorScale ||
        cache.holder.width !== w ||
        cache.holder.height !== h) {
        syncSpaceMonitor(space);
    }

    const cacheOwner = {
        isCurrent: () => spaceCaches?.get(space) === cache,
        redraw: () => callbacks?.onRedrawSpace(space),
    };
    return applyCacheMode(cache, cacheOwner, radius, pipelineId, shouldDelegate, delegationFailureReason);
}

export function getCacheSample(cache, entry) {
    if (!cache || !entry)
        return null;

    if (entry.shouldDelegate && entry.pipelineId) {
        const slot = cache.delegatedSlots.get(entry.pipelineId);
        if (slot && slot.delegate.isActive && !slot.captureEffect.hasFailed()) {
            const tex = slot.captureEffect.getOutputTexture();
            return tex ? { texture: tex, delegated: true } : null;
        }
    }

    const tex = cache.fallback ? cache.fallback.effect.getOutputTexture() : null;
    return tex ? { texture: tex, delegated: false } : null;
}

export function getSpaceCacheSample(space, entry) {
    if (!space || !entry)
        return null;
    return getCacheSample(spaceCaches?.get(space), entry);
}

export function invalidateCacheActors(cache) {
    if (cache.fallback) {
        cache.fallback.effect.invalidate();
        cache.fallback.clone.queue_redraw();
    }
    for (const slot of cache.delegatedSlots.values()) {
        slot.captureEffect.invalidate();
        slot.captureActor.queue_redraw();
    }
}

export function resizeCacheActors(cache, width, height) {
    cache.holder.set_size(width, height);
    if (cache.fallback)
        cache.fallback.clone.set_size(width, height);
    for (const slot of cache.delegatedSlots.values()) {
        slot.captureActor.set_size(width, height);
        slot.pipelineClone.set_size(width, height);
    }
}

export function destroyCacheEntry(cache) {
    if (cache.destroyId) {
        cache.holder.disconnect(cache.destroyId);
        cache.destroyId = 0;
    }
    destroyAllDelegatedSlots(cache);
    cache.fallback?.effect.disposeResources();
    const parent = cache.holder.get_parent();
    if (parent)
        parent.remove_child(cache.holder);
    cache.holder.destroy();
}

/**
 * Update the cached wallpaper texture when a Space switches or finishes loading a background.
 * @param {object} space
 */
export function syncSpaceBackground(space) {
    const cache = spaceCaches?.get(space);
    if (!cache || !space?.metaBackground)
        return;
    cache.sourceBg.content.set({ background: space.metaBackground });
    invalidateCacheActors(cache);
}

/**
 * Update or recreate the auxiliary BackgroundActor when a Space moves to another monitor.
 * @param {object} space
 */
export function syncSpaceMonitor(space) {
    const cache = spaceCaches?.get(space);
    if (!cache || !space?.monitor)
        return;

    const w = Math.max(1, space.width || space.monitor.width);
    const h = Math.max(1, space.height || space.monitor.height);
    const monitorScale = getMonitorScaleFactor(space.monitor, Main.layoutManager.monitors);
    resizeCacheActors(cache, w, h);
    updateCacheMonitorScale(cache, monitorScale);

    if (cache.monitorIndex !== space.monitor.index) {
        const oldSource = cache.sourceBg;
        const newSource = new Meta.BackgroundActor({
            monitor: space.monitor.index,
            meta_display: global.display,
            opacity: 0,
            reactive: false,
        });
        newSource.set_size(w, h);
        if (space.metaBackground)
            newSource.content.set({ background: space.metaBackground });
        cache.holder.insert_child_at_index(newSource, 0);
        if (cache.fallback)
            cache.fallback.clone.source = newSource;
        for (const slot of cache.delegatedSlots.values())
            slot.pipelineClone.source = newSource;
        oldSource.destroy();
        cache.sourceBg = newSource;
        cache.monitorIndex = space.monitor.index;
    } else {
        cache.sourceBg.set_size(w, h);
    }

    invalidateCacheActors(cache);
}

/**
 * Release offscreen blur/pipeline textures while a Space is hidden without destroying its actors.
 * @param {object} space
 */
export function releaseSpaceCache(space) {
    const cache = spaceCaches?.get(space);
    if (!cache)
        return;
    cache.fallback?.effect.releaseTargets();
    for (const slot of cache.delegatedSlots.values()) {
        slot.captureEffect.releaseTargets();
        slot.delegate.releaseTargets();
    }
}

/**
 * Destroy a Space's xray cache actors, delegated BMS pipelines, and GPU resources.
 * @param {object} space
 */
export function destroySpaceCache(space) {
    const cache = spaceCaches?.get(space);
    if (!cache)
        return;
    spaceCaches.delete(space);
    destroyCacheEntry(cache);
}

export function destroyAllSpaceCaches() {
    if (!spaceCaches)
        return;
    for (const space of [...spaceCaches.keys()])
        destroySpaceCache(space);
    spaceCaches.clear();
}
