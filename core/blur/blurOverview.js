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
    resolveOverviewWorkspaceBackground,
    shouldRedrawOverviewBackdrop,
} from '../blurOverviewCacheMath.js';
import { BACKDROP_NAME, getSharedPoint } from './blurShaders.js';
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
import { getCacheSample } from './blurCacheManager.js';
import {
    destroyAllOverviewCaches,
    destroyOverviewCachesForBackground,
    disableOverviewCache,
    enableOverviewCache,
    ensureOverviewCache,
    getOverviewCache,
    invalidateOverviewCachesForBackground,
    pruneAllOverviewCaches,
    pruneOverviewCachesForMonitor,
    teardownAllOverviewDelegatedSlots,
} from './blurOverviewCache.js';

let overviewBackdrops = null;
let overviewEdgeFades = null;
let pendingOverviewSyncLaterId = 0;
let pendingOverviewWorkspaces = null;
let pendingOverviewScanAll = false;
let callbacks = null;

export function enableOverview(newCallbacks) {
    callbacks = newCallbacks;
    overviewBackdrops = new Map();
    overviewEdgeFades = new Map();
    enableOverviewCache();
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
    disableOverviewCache();
    pendingOverviewWorkspaces = null;
    overviewBackdrops = null;
    overviewEdgeFades = null;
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

function getReferencedBackgroundsForMonitor(monitorIndex, excludePreview = null) {
    const referenced = new Set();
    if (!overviewBackdrops)
        return referenced;
    for (const [preview, entry] of overviewBackdrops) {
        if (preview === excludePreview)
            continue;
        if (entry.monitorIndex === monitorIndex && entry.sourceMetaBackground)
            referenced.add(entry.sourceMetaBackground);
    }
    return referenced;
}

function redrawOverviewBackdrops(monitorIndex, sourceMetaBackground = null) {
    if (!overviewBackdrops)
        return;
    for (const entry of overviewBackdrops.values()) {
        if (entry.backdrop && shouldRedrawOverviewBackdrop(
            entry.monitorIndex,
            entry.sourceMetaBackground,
            monitorIndex,
            sourceMetaBackground
        ))
            entry.backdrop.queue_redraw();
    }
}

function redrawOverviewBackdropsForBackground(sourceMetaBackground) {
    if (!overviewBackdrops || !sourceMetaBackground)
        return;
    for (const entry of overviewBackdrops.values()) {
        if (entry.sourceMetaBackground === sourceMetaBackground && entry.backdrop)
            entry.backdrop.queue_redraw();
    }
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

function destroyOverviewBackdrop(preview, { restoreBms = true, pruneCaches = true } = {}) {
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
    entry.sourceMetaBackground = null;
    destroyBackdropActor(backdrop);

    if (restoreBms && entry.metaWindow && !hasOtherOverviewBackdropForWindow(entry.metaWindow, preview))
        restoreBmsBlurActor(entry.metaWindow);

    if (pruneCaches) {
        pruneOverviewCachesForMonitor(
            entry.monitorIndex,
            getReferencedBackgroundsForMonitor(entry.monitorIndex)
        );
    }
}

export function destroyAllOverviewBackdrops({ restoreBms = true } = {}) {
    if (!overviewBackdrops)
        return;
    for (const preview of [...overviewBackdrops.keys()])
        destroyOverviewBackdrop(preview, { restoreBms, pruneCaches: false });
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
    const cardBackground =
        workspace?._background?._bgManager?.backgroundActor?.content?.background ?? null;
    if (cardBackground)
        return resolveOverviewWorkspaceBackground({ cardBackground });

    const spaceBackground = workspace?.metaWorkspace
        ? (callbacks?.getSpaceForWorkspace(workspace.metaWorkspace)?.metaBackground ?? null)
        : null;
    const activeMonitorBackground =
        callbacks?.getActiveSpaceForMonitor(workspace?.monitorIndex)?.metaBackground ?? null;
    return resolveOverviewWorkspaceBackground({
        cardBackground,
        spaceBackground,
        activeMonitorBackground,
    });
}

function clearPreviewBackdrop(preview, metaWindow) {
    destroyOverviewBackdrop(preview, { pruneCaches: false });
    if (hasSuppressedBlurActor(metaWindow) && !hasOtherOverviewBackdropForWindow(metaWindow, preview))
        restoreBmsBlurActor(metaWindow);
}

function syncOverviewPreview(workspace, preview) {
    if (!callbacks?.isEnabled() || !overviewBackdrops || !workspace || !preview)
        return false;

    const windowContainer = preview.window_container;
    const metaWindow = preview.metaWindow;
    if (!windowContainer || !metaWindow) {
        destroyOverviewBackdrop(preview, { pruneCaches: false });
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

    const cache = ensureOverviewCache({
        monitorIndex: workspace.monitorIndex,
        sourceMetaBackground,
        radius: blurInfo.radius,
        pipelineId: blurInfo.pipelineId,
        shouldDelegate: blurInfo.shouldDelegate,
        delegationFailureReason: blurInfo.delegationFailureReason,
        referencedBackgrounds: getReferencedBackgroundsForMonitor(workspace.monitorIndex, preview),
        onRedraw: redrawOverviewBackdrops,
    });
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
            sourceMetaBackground,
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
            getSampleSource: () => getCacheSample(
                getOverviewCache(entry.monitorIndex, entry.sourceMetaBackground),
                entry
            ),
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
        entry.sourceMetaBackground = sourceMetaBackground;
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
            destroyOverviewBackdrop(preview, { pruneCaches: false });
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

    const expectedBg = getWorkspaceMetaBackground(workspace);
    if (!expectedBg) {
        for (const entry of overviewBackdrops.values()) {
            if (entry.workspace === workspace)
                return true;
        }
        return false;
    }

    const cache = getOverviewCache(workspace.monitorIndex, expectedBg);
    const cacheBgMismatch = Boolean(cache && cache.sourceBg.content.background !== expectedBg);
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
            sameSourceBackground: existing?.sourceMetaBackground === expectedBg,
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
        if (callbacks?.isEnabled())
            pruneAllOverviewCaches(getReferencedBackgroundsForMonitor);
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

export function syncOverviewSpaceBackground(space) {
    const metaBackground = space?.metaBackground ?? null;
    if (metaBackground && invalidateOverviewCachesForBackground(metaBackground))
        redrawOverviewBackdropsForBackground(metaBackground);
    if (callbacks?.isEnabled() && Main.overview.visible)
        scheduleOverviewSync(null, true);
}

export function clearOverviewBackground(metaBackground) {
    if (!metaBackground)
        return;
    const destroyedCache = destroyOverviewCachesForBackground(metaBackground);
    let detachedBackdrop = false;
    if (overviewBackdrops) {
        for (const entry of overviewBackdrops.values()) {
            if (entry.sourceMetaBackground === metaBackground) {
                entry.sourceMetaBackground = null;
                entry.backdrop.queue_redraw();
                detachedBackdrop = true;
            }
        }
    }
    if ((destroyedCache || detachedBackdrop) && callbacks?.isEnabled() && Main.overview.visible)
        scheduleOverviewSync(null, true);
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

export { destroyAllOverviewCaches, teardownAllOverviewDelegatedSlots };
