/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { getMonitorScaleFactor } from '../../shared/lib.js';
import {
    computeOverviewBackdropBox,
    normalizeEdgeFadeParams,
    shouldResyncOverviewEntry,
} from '../blurCompatParams.js';
import {
    BACKDROP_NAME,
    OVERVIEW_CACHE_HOLDER_NAME,
    getSharedPoint,
} from './blurShaders.js';
import { XrayBackdrop, destroyBackdropActor } from './blurEffects.js';
import {
    getEffectiveCornerConfig,
    hasSuppressedBlurActor,
    getSuppressedBlurActor,
    inspectWindowBlur,
    isBmsBlurOnOverviewDisabled,
    restoreAllSuppressedBlurActors,
    restoreBmsBlurActor,
    suppressBmsBlurActor,
} from './bmsAdapter.js';
import {
    applyCacheMode,
    destroyAllDelegatedSlots,
    destroyCacheEntry,
    getCacheSample,
    invalidateCacheActors,
    resizeCacheActors,
    updateCacheMonitorScale,
} from './blurCacheManager.js';

let overviewBackdrops = null;
let overviewEdgeFades = null;
let overviewCaches = null;
let pendingOverviewSyncLaterId = 0;
let pendingOverviewWorkspaces = null;
let pendingOverviewScanAll = false;
let callbacks = null;

export function enableOverview(newCallbacks) {
    callbacks = newCallbacks;
    overviewBackdrops = new Map();
    overviewEdgeFades = new Map();
    overviewCaches = new Map();
    pendingOverviewSyncLaterId = 0;
    pendingOverviewWorkspaces = new Set();
    pendingOverviewScanAll = false;
}

export function cancelPendingOverviewSync() {
    if (pendingOverviewSyncLaterId) {
        global.compositor.get_laters().remove(pendingOverviewSyncLaterId);
        pendingOverviewSyncLaterId = 0;
    }
    pendingOverviewWorkspaces?.clear();
    pendingOverviewScanAll = false;
}

export function disableOverview() {
    cancelPendingOverviewSync();
    destroyAllOverviewBackdrops({ restoreBms: false });
    overviewEdgeFades?.clear();
    destroyAllOverviewCaches();
    pendingOverviewWorkspaces = null;
    overviewBackdrops = null;
    overviewEdgeFades = null;
    overviewCaches = null;
    callbacks = null;
}

export function hasAnyOverviewBackdrops() {
    return Boolean(overviewBackdrops && overviewBackdrops.size > 0);
}

export function clearOverviewEdgeFades() {
    overviewEdgeFades?.clear();
}

export function updateOverviewCornerConfigs() {
    if (!overviewBackdrops)
        return;
    for (const entry of overviewBackdrops.values())
        entry.backdrop.setCorners(getEffectiveCornerConfig(entry.detectedCorners));
}

function redrawOverviewBackdrops(monitorIndex) {
    if (!overviewBackdrops)
        return;
    for (const entry of overviewBackdrops.values()) {
        if (entry.monitorIndex === monitorIndex && entry.backdrop)
            entry.backdrop.queue_redraw();
    }
}

export function teardownAllOverviewDelegatedSlots() {
    if (!overviewCaches)
        return;
    for (const cache of overviewCaches.values())
        destroyAllDelegatedSlots(cache);
}

function ensureOverviewCache(
    monitorIndex,
    sourceMetaBackground,
    radius,
    pipelineId = null,
    shouldDelegate = false,
    delegationFailureReason = null
) {
    if (!overviewCaches || !sourceMetaBackground)
        return null;

    const monitor = Main.layoutManager.monitors[monitorIndex];
    if (!monitor)
        return null;

    const w = Math.max(1, monitor.width);
    const h = Math.max(1, monitor.height);
    const monitorScale = getMonitorScaleFactor(monitor, Main.layoutManager.monitors);
    let cache = overviewCaches.get(monitorIndex);

    if (!cache) {
        const overviewGroup = Main.layoutManager.overviewGroup;
        if (!overviewGroup)
            return null;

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
            if (overviewCaches?.get(monitorIndex) === cache)
                overviewCaches.delete(monitorIndex);
        });
        overviewCaches.set(monitorIndex, cache);
    } else {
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
        isCurrent: () => overviewCaches?.get(monitorIndex) === cache,
        redraw: () => redrawOverviewBackdrops(monitorIndex),
    };
    return applyCacheMode(cache, cacheOwner, radius, pipelineId, shouldDelegate, delegationFailureReason);
}

function destroyOverviewCache(monitorIndex) {
    const cache = overviewCaches?.get(monitorIndex);
    if (!cache)
        return;
    overviewCaches.delete(monitorIndex);
    destroyCacheEntry(cache);
}

export function destroyAllOverviewCaches() {
    if (!overviewCaches)
        return;
    for (const monitorIndex of [...overviewCaches.keys()])
        destroyOverviewCache(monitorIndex);
    overviewCaches.clear();
}

function hasOtherOverviewBackdropForWindow(metaWindow, excludePreview) {
    if (!overviewBackdrops)
        return false;
    for (const [preview, entry] of overviewBackdrops) {
        if (preview !== excludePreview && entry.metaWindow === metaWindow)
            return true;
    }
    return false;
}

function destroyOverviewBackdrop(preview, { restoreBms = true } = {}) {
    const entry = overviewBackdrops?.get(preview);
    if (!entry)
        return;
    overviewBackdrops.delete(preview);

    if (entry.previewDestroyId && preview) {
        preview.disconnect(entry.previewDestroyId);
        entry.previewDestroyId = 0;
    }
    entry.scaleXBinding?.unbind();
    entry.scaleXBinding = null;
    entry.scaleYBinding?.unbind();
    entry.scaleYBinding = null;

    const backdrop = entry.backdrop;
    entry.backdrop = null;
    destroyBackdropActor(backdrop);

    if (restoreBms && entry.metaWindow && !hasOtherOverviewBackdropForWindow(entry.metaWindow, preview))
        restoreBmsBlurActor(entry.metaWindow);
}

export function destroyAllOverviewBackdrops({ restoreBms = true } = {}) {
    if (!overviewBackdrops)
        return;
    for (const preview of [...overviewBackdrops.keys()])
        destroyOverviewBackdrop(preview, { restoreBms });
    overviewBackdrops.clear();
}

function destroyOverviewBackdropsForWorkspace(workspace) {
    if (!overviewBackdrops)
        return;
    for (const [preview, entry] of [...overviewBackdrops]) {
        if (entry.workspace === workspace)
            destroyOverviewBackdrop(preview);
    }
}

function computeOverviewSampleRect(entry, backdrop, w, h) {
    const bgActor = entry.workspace?._background?._bgManager?.backgroundActor ?? null;
    if (!bgActor || bgActor.width <= 0 || bgActor.height <= 0)
        return null;

    const frame = entry.metaWindow.get_frame_rect();
    const layoutWins = entry.preview.window_container.layout_manager.get_windows();
    const bbox = layoutWins.length > 1 ? entry.preview.boundingBox : null;
    const box = computeOverviewBackdropBox(frame, bbox, w, h);
    if (!box)
        return null;

    const stagePt1 = backdrop.apply_transform_to_point(getSharedPoint(1, box.drawX, box.drawY));
    const stagePt2 = backdrop.apply_transform_to_point(
        getSharedPoint(2, box.drawX + box.drawW, box.drawY + box.drawH)
    );
    const [ok1, bx1, by1] = bgActor.transform_stage_point(stagePt1.x, stagePt1.y);
    const [ok2, bx2, by2] = bgActor.transform_stage_point(stagePt2.x, stagePt2.y);
    if (!ok1 || !ok2 || bx2 <= bx1 || by2 <= by1)
        return null;

    return {
        drawX: box.drawX,
        drawY: box.drawY,
        drawW: box.drawW,
        drawH: box.drawH,
        winX: bx1,
        winY: by1,
        winW: bx2 - bx1,
        winH: by2 - by1,
        spaceW: bgActor.width,
        spaceH: bgActor.height,
        cornerScale: box.cornerScale,
        monitorScale: getMonitorScaleFactor(entry.monitorIndex, Main.layoutManager.monitors),
    };
}

function getWorkspaceMetaBackground(workspace) {
    return workspace?._background?._bgManager?.backgroundActor?.content?.background ??
        callbacks?.getActiveSpaceForMonitor(workspace?.monitorIndex)?.metaBackground ??
        null;
}

function clearPreviewBackdrop(preview, metaWindow) {
    destroyOverviewBackdrop(preview);
    if (hasSuppressedBlurActor(metaWindow) && !hasOtherOverviewBackdropForWindow(metaWindow, preview))
        restoreBmsBlurActor(metaWindow);
}

function syncOverviewPreview(workspace, preview) {
    if (!callbacks?.isEnabled() || !overviewBackdrops || !workspace || !preview)
        return false;

    const windowContainer = preview.window_container;
    const metaWindow = preview.metaWindow;
    if (!windowContainer || !metaWindow) {
        destroyOverviewBackdrop(preview);
        return false;
    }

    const blurInfo = inspectWindowBlur(metaWindow);
    if (!blurInfo) {
        clearPreviewBackdrop(preview, metaWindow);
        return false;
    }

    const sourceMetaBackground = getWorkspaceMetaBackground(workspace);
    if (!sourceMetaBackground) {
        clearPreviewBackdrop(preview, metaWindow);
        return false;
    }

    const cache = ensureOverviewCache(
        workspace.monitorIndex,
        sourceMetaBackground,
        blurInfo.radius,
        blurInfo.pipelineId,
        blurInfo.shouldDelegate,
        blurInfo.delegationFailureReason
    );
    if (!cache || !callbacks?.isEnabled())
        return false;
    if (!suppressBmsBlurActor(metaWindow, blurInfo.blurActor) || !callbacks?.isEnabled())
        return false;

    const cornerConfig = getEffectiveCornerConfig(blurInfo.corners);
    let entry = overviewBackdrops.get(preview);

    if (!entry) {
        entry = {
            preview,
            metaWindow,
            workspace,
            monitorIndex: workspace.monitorIndex,
            backdrop: null,
            radius: blurInfo.radius,
            pipelineId: blurInfo.pipelineId,
            shouldDelegate: blurInfo.shouldDelegate,
            detectedCorners: blurInfo.corners,
            scaleXBinding: null,
            scaleYBinding: null,
            previewDestroyId: 0,
        };
        const backdrop = new XrayBackdrop({
            name: BACKDROP_NAME,
            x: 0,
            y: 0,
            opacity: 255,
            reactive: false,
            pivot_point: new Graphene.Point({ x: 0.5, y: 0.5 }),
            getSampleSource: () => getCacheSample(overviewCaches?.get(entry.monitorIndex), entry),
            getSampleRect: (bd, w, h) => computeOverviewSampleRect(entry, bd, w, h),
            isTripped: () => Boolean(!callbacks || callbacks.isTripped()),
            onTrip: (reason, opts) => callbacks?.onTrip(reason, opts),
        });
        Shell.util_set_hidden_from_pick(backdrop, true);
        // Bind SIZE to preview (not window_container) to avoid 1-frame lag during OverviewResize.
        backdrop.add_constraint(new Clutter.BindConstraint({
            source: preview,
            coordinate: Clutter.BindCoordinate.SIZE,
        }));
        entry.scaleXBinding = windowContainer.bind_property(
            'scale-x', backdrop, 'scale-x', GObject.BindingFlags.SYNC_CREATE
        );
        entry.scaleYBinding = windowContainer.bind_property(
            'scale-y', backdrop, 'scale-y', GObject.BindingFlags.SYNC_CREATE
        );
        backdrop.setBrightness(blurInfo.brightness);
        backdrop.setCorners(cornerConfig);
        const savedFade = overviewEdgeFades?.get(preview);
        if (savedFade)
            backdrop.setEdgeFade(savedFade);
        preview.insert_child_below(backdrop, windowContainer);

        entry.backdrop = backdrop;
        entry.previewDestroyId = preview.connect('destroy', () => {
            entry.previewDestroyId = 0;
            overviewEdgeFades?.delete(preview);
            destroyOverviewBackdrop(preview);
        });
        overviewBackdrops.set(preview, entry);
    } else {
        entry.metaWindow = metaWindow;
        entry.workspace = workspace;
        entry.monitorIndex = workspace.monitorIndex;
        entry.radius = blurInfo.radius;
        entry.pipelineId = blurInfo.pipelineId;
        entry.shouldDelegate = blurInfo.shouldDelegate;
        entry.detectedCorners = blurInfo.corners;
        entry.backdrop.setBrightness(blurInfo.brightness);
        entry.backdrop.setCorners(cornerConfig);
        if (entry.backdrop.get_parent() !== preview) {
            const oldParent = entry.backdrop.get_parent();
            if (oldParent)
                oldParent.remove_child(entry.backdrop);
            preview.insert_child_below(entry.backdrop, windowContainer);
        } else if (windowContainer.get_previous_sibling() !== entry.backdrop) {
            preview.set_child_below_sibling(entry.backdrop, windowContainer);
        }
        entry.backdrop.show();
        entry.backdrop.queue_redraw();
    }

    return true;
}

// GNOME Shell 51 exposes no public API to enumerate active Overview Workspace instances.
function collectOverviewWorkspaces() {
    const workspaces = [];
    const views = Main.overview?._overview?._controls?._workspacesDisplay?._workspacesViews;
    if (!Array.isArray(views))
        return workspaces;

    for (const view of views) {
        if (!view)
            continue;
        if (Array.isArray(view._workspaces)) {
            workspaces.push(...view._workspaces);
        } else if (view._workspacesView) {
            if (Array.isArray(view._workspacesView._workspaces))
                workspaces.push(...view._workspacesView._workspaces);
            else if (view._workspacesView._workspace)
                workspaces.push(view._workspacesView._workspace);
        }
    }
    return workspaces;
}

function syncOverviewWorkspace(workspace, slots = null) {
    if (!callbacks?.isEnabled() || !Main.overview.visible || !overviewBackdrops ||
        isBmsBlurOnOverviewDisabled()) {
        destroyOverviewBackdropsForWorkspace(workspace);
        return;
    }

    const livePreviews = new Set();
    if (Array.isArray(slots)) {
        for (const slot of slots) {
            const preview = slot?.[4];
            if (preview)
                livePreviews.add(preview);
        }
    }
    if (Array.isArray(workspace._windows)) {
        for (const preview of workspace._windows) {
            if (preview)
                livePreviews.add(preview);
        }
    }

    for (const preview of livePreviews) {
        if (!callbacks?.isEnabled())
            return;
        syncOverviewPreview(workspace, preview);
    }

    for (const [preview, entry] of [...overviewBackdrops]) {
        if (entry.workspace === workspace && !livePreviews.has(preview) && !preview.inDrag)
            destroyOverviewBackdrop(preview);
    }
}

function needsOverviewSync(workspace, slots) {
    if (!overviewBackdrops)
        return false;

    if (isBmsBlurOnOverviewDisabled()) {
        for (const entry of overviewBackdrops.values()) {
            if (entry.workspace === workspace)
                return true;
        }
        return false;
    }

    const cache = overviewCaches?.get(workspace.monitorIndex) ?? null;
    const expectedBg = getWorkspaceMetaBackground(workspace);
    const cacheBgMismatch = Boolean(cache && expectedBg && cache.sourceBg.content.background !== expectedBg);
    const expectedScale = getMonitorScaleFactor(workspace.monitorIndex, Main.layoutManager.monitors);
    const cacheScaleMismatch = Boolean(cache && cache.monitorScale !== expectedScale);

    const previews = [];
    if (Array.isArray(slots)) {
        for (const slot of slots) {
            if (slot?.[4])
                previews.push(slot[4]);
        }
    } else if (Array.isArray(workspace._windows)) {
        for (const preview of workspace._windows) {
            if (preview)
                previews.push(preview);
        }
    }

    for (const preview of previews) {
        const metaWindow = preview.metaWindow;
        const existing = overviewBackdrops.get(preview) ?? null;
        if (!metaWindow || (!metaWindow.blur_actor && !existing))
            continue;

        const blurInfo = inspectWindowBlur(metaWindow);
        if (!callbacks?.isEnabled())
            return false;
        if (!blurInfo) {
            if (existing)
                return true;
            continue;
        }
        if (shouldResyncOverviewEntry({
            hasExisting: Boolean(existing),
            sameWorkspace: existing?.workspace === workspace,
            sameMonitor: existing?.monitorIndex === workspace.monitorIndex,
            samePipelineId: existing?.pipelineId === blurInfo.pipelineId,
            sameShouldDelegate: existing?.shouldDelegate === blurInfo.shouldDelegate,
            sameRadius: existing?.radius === blurInfo.radius,
            blurActorSuppressed: getSuppressedBlurActor(metaWindow) === blurInfo.blurActor,
            hasCache: Boolean(cache),
            cacheBgMismatch,
            cacheScaleMismatch,
        }))
            return true;
    }

    return false;
}

function flushPendingOverviewSync() {
    pendingOverviewSyncLaterId = 0;
    const scanAll = pendingOverviewScanAll;
    const queued = pendingOverviewWorkspaces ? [...pendingOverviewWorkspaces] : [];
    pendingOverviewScanAll = false;
    pendingOverviewWorkspaces?.clear();

    if (!callbacks?.isEnabled() || !Main.overview.visible || !overviewBackdrops)
        return GLib.SOURCE_REMOVE;

    // Level 2 circuit breaker boundary guarding deferred Overview sync.
    try {
        if (isBmsBlurOnOverviewDisabled()) {
            destroyAllOverviewBackdrops();
            destroyAllOverviewCaches();
            return GLib.SOURCE_REMOVE;
        }

        const targets = scanAll ? collectOverviewWorkspaces() : queued;
        for (const ws of targets) {
            if (!callbacks?.isEnabled())
                break;
            syncOverviewWorkspace(ws);
        }
    } catch (error) {
        callbacks?.onTrip(error);
    }

    return GLib.SOURCE_REMOVE;
}

export function scheduleOverviewSync(workspace = null, scanAll = false) {
    if (!callbacks?.isEnabled() || !Main.overview.visible || !pendingOverviewWorkspaces)
        return;

    if (scanAll)
        pendingOverviewScanAll = true;
    else if (workspace)
        pendingOverviewWorkspaces.add(workspace);

    if (!pendingOverviewSyncLaterId) {
        pendingOverviewSyncLaterId = global.compositor.get_laters().add(
            Meta.LaterType.BEFORE_REDRAW,
            () => flushPendingOverviewSync()
        );
    }
}

export function handleOverviewHidden() {
    cancelPendingOverviewSync();
    destroyAllOverviewBackdrops({ restoreBms: false });
    overviewEdgeFades?.clear();
    restoreAllSuppressedBlurActors();
    destroyAllOverviewCaches();
}

/**
 * Schedule deferred Overview blur synchronization (Static and Dynamic) if any
 * preview on @workspace requires creating, updating, or removing a backdrop.
 * Safe to call from layout allocation (`_getWindowSlots`) — strictly read-only.
 * @param {object} workspace
 * @param {Array|null} [slots=null]
 */
export function scheduleOverviewSyncForWorkspace(workspace, slots = null) {
    if (!callbacks?.isEnabled() || !Main.overview.visible || !workspace)
        return;

    // Level 2 circuit breaker boundary guarding Overview slot inspection.
    try {
        if (needsOverviewSync(workspace, slots))
            scheduleOverviewSync(workspace, false);
    } catch (error) {
        callbacks?.onTrip(error);
    }
}

/**
 * Update horizontal edge-fade uniforms on an Overview blur backdrop.
 * Safe to call inside `_getWindowSlots` (updates uniforms only, no tree mutation).
 * @param {object} preview
 * @param {object|null} fadeParams
 */
export function setOverviewBackdropEdgeFade(preview, fadeParams) {
    const normalized = normalizeEdgeFadeParams(fadeParams);
    if (normalized.strength > 0)
        overviewEdgeFades?.set(preview, normalized);
    else
        overviewEdgeFades?.delete(preview);
    const entry = overviewBackdrops?.get(preview);
    entry?.backdrop.setEdgeFade(normalized);
}
