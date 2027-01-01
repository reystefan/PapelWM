/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Clutter from 'gi://Clutter';
import Graphene from 'gi://Graphene';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { collectOverviewWorkspaces } from '../core/overviewIntrospection.js';
import * as WindowState from '../core/windowState.js';
import { driver as MotionDriver } from '../motion/driver.js';
import { scaleDurationMs } from '../motion/math.js';
import { captureWindowSnapshot } from '../motion/resizeSession.js';
import {
    OVERVIEW_CLOSE_DURATION_MS,
    computeCloseGhostGeometry,
    isSlotVisibleInContainer,
    shouldAnimateOverviewClose,
} from './overviewCloseMath.js';

const CLOSE_LAYER_NAME = 'papelwm-overview-close-layer';

/**
 * @typedef {{
 *   layer: Clutter.Actor,
 *   destroyId: number,
 * }} WorkspaceLayerEntry
 *
 * @typedef {{
 *   workspace: object,
 *   layer: Clutter.Actor,
 *   ghost: Clutter.Actor,
 *   destroyId: number,
 * }} ActiveGhostEntry
 *
 * @typedef {{
 *   workspace: object,
 *   destroyId: number,
 * }} HandledPreviewEntry
 */

/** @type {Map<object, WorkspaceLayerEntry> | null} */
let workspaceLayers = null;
/** @type {Set<ActiveGhostEntry> | null} */
let activeGhosts = null;
/** @type {Map<object, HandledPreviewEntry> | null} */
let handledPreviews = null;

function destroyWorkspaceLayer(workspace) {
    const layerEntry = workspaceLayers?.get(workspace);
    if (!layerEntry)
        return;

    workspaceLayers.delete(workspace);
    if (layerEntry.destroyId !== 0) {
        const destroyId = layerEntry.destroyId;
        layerEntry.destroyId = 0;
        layerEntry.layer.disconnect(destroyId);
    }
    layerEntry.layer.destroy();
}

function destroyGhost(entry) {
    if (!activeGhosts?.has(entry))
        return;

    activeGhosts.delete(entry);
    if (entry.destroyId !== 0) {
        const destroyId = entry.destroyId;
        entry.destroyId = 0;
        entry.ghost.disconnect(destroyId);
    }

    entry.ghost.remove_all_transitions();
    entry.ghost.destroy();

    const layerEntry = workspaceLayers?.get(entry.workspace);
    if (layerEntry?.layer === entry.layer && entry.layer.get_n_children() === 0)
        destroyWorkspaceLayer(entry.workspace);
}

function ensureWorkspaceLayer(workspace) {
    const existing = workspaceLayers.get(workspace);
    if (existing)
        return existing.layer;

    const container = workspace._container;
    if (!container || container.get_parent() !== workspace)
        return null;

    // Insert below workspace._container in BinLayout so surviving neighbors
    // animate above the shrinking ghost while sharing identical 1:1 coordinates.
    const layer = new Clutter.Actor({
        name: CLOSE_LAYER_NAME,
        reactive: false,
        min_width: 0,
        natural_width: 0,
        min_height: 0,
        natural_height: 0,
        x_expand: true,
        y_expand: true,
        clip_to_allocation: true,
    });
    Shell.util_set_hidden_from_pick(layer, true);

    const layerEntry = { layer, destroyId: 0 };
    layerEntry.destroyId = layer.connect('destroy', () => {
        layerEntry.destroyId = 0;
        if (workspaceLayers?.get(workspace) === layerEntry)
            workspaceLayers.delete(workspace);
    });

    workspace.insert_child_below(layer, container);
    workspaceLayers.set(workspace, layerEntry);
    return layer;
}

function markPreviewHandled(workspace, preview) {
    if (!handledPreviews || handledPreviews.has(preview))
        return;

    const entry = { workspace, destroyId: 0 };
    entry.destroyId = preview.connect('destroy', () => {
        entry.destroyId = 0;
        if (handledPreviews?.get(preview) === entry)
            handledPreviews.delete(preview);
    });
    handledPreviews.set(preview, entry);
}

function consumeHandledPreview(preview) {
    const entry = handledPreviews?.get(preview);
    if (!entry)
        return false;

    handledPreviews.delete(preview);
    if (entry.destroyId !== 0) {
        const destroyId = entry.destroyId;
        entry.destroyId = 0;
        preview.disconnect(destroyId);
    }
    return true;
}

function startCloseGhost(workspace, preview) {
    const container = workspace?._container;
    const metaWindow = preview?.metaWindow;
    const windowContainer = preview?.window_container;
    if (!container || !metaWindow || !windowContainer)
        return;

    const stSettings = St.Settings.get();
    const isClosingReason = Boolean(
        preview._closeRequested || WindowState.isUnmanaging(metaWindow)
    );
    if (!shouldAnimateOverviewClose({
        active: Boolean(activeGhosts && workspaceLayers),
        overviewVisible: Main.overview.visible,
        overviewClosing: Main.overview.closing,
        overviewAnimating: Main.overview.animationInProgress,
        enableAnimations: stSettings.enable_animations,
        isClosingReason,
        inDrag: Boolean(preview.inDrag),
        inContainer: preview.get_parent() === container,
    })) {
        return;
    }

    const containerBox = container.allocation;
    const containerWidth = containerBox.x2 - containerBox.x1;
    const containerHeight = containerBox.y2 - containerBox.y1;
    const alloc = preview.allocation;
    if (!isSlotVisibleInContainer(alloc, containerWidth, containerHeight))
        return;

    const actor = metaWindow.get_compositor_private();
    if (!actor || actor.is_destroyed())
        return;

    const frameRect = metaWindow.get_frame_rect();
    const geom = computeCloseGhostGeometry({
        alloc,
        frameRect,
        boundingBox: preview.boundingBox,
        previewScaleX: preview.scale_x,
        previewScaleY: preview.scale_y,
        containerScaleX: windowContainer.scale_x,
        containerScaleY: windowContainer.scale_y,
        previewOpacity: preview.opacity,
        useMotion: stSettings.reducedMotion !== St.ReducedMotion.REDUCE,
    });
    if (!geom)
        return;

    const snapshot = captureWindowSnapshot(actor, null, windowContainer);
    if (!snapshot)
        return;

    const layer = ensureWorkspaceLayer(workspace);
    if (!layer) {
        snapshot.destroy();
        return;
    }

    const ghostWrapper = new Clutter.Actor({
        x: geom.slotX,
        y: geom.slotY,
        width: geom.slotW,
        height: geom.slotH,
        reactive: false,
        clip_to_allocation: false,
        pivot_point: new Graphene.Point({ x: 0.5, y: 0.5 }),
        scale_x: geom.startScaleX,
        scale_y: geom.startScaleY,
        opacity: geom.startOpacity,
    });

    const contentScaleBox = new Clutter.Actor({
        x: geom.frameOffsetX,
        y: geom.frameOffsetY,
        width: frameRect.width,
        height: frameRect.height,
        reactive: false,
        clip_to_allocation: false,
        pivot_point: new Graphene.Point({ x: 0, y: 0 }),
        scale_x: geom.fitScaleX,
        scale_y: geom.fitScaleY,
    });
    contentScaleBox.add_child(snapshot);
    ghostWrapper.add_child(contentScaleBox);
    layer.add_child(ghostWrapper);

    const entry = {
        workspace,
        layer,
        ghost: ghostWrapper,
        destroyId: 0,
    };
    entry.destroyId = ghostWrapper.connect('destroy', () => {
        entry.destroyId = 0;
        activeGhosts?.delete(entry);
    });
    activeGhosts.add(entry);

    const duration = scaleDurationMs(
        OVERVIEW_CLOSE_DURATION_MS,
        MotionDriver.getAnimationSpeed()
    );
    ghostWrapper.ease({
        opacity: 0,
        scale_x: geom.endScaleX,
        scale_y: geom.endScaleY,
        duration,
        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        onStopped: () => destroyGhost(entry),
    });
}

/**
 * Initialize Overview window-close ghost tracking.
 */
export function enable() {
    workspaceLayers = new Map();
    activeGhosts = new Set();
    handledPreviews = new Map();
}

/**
 * Synchronously tear down all active Overview close ghosts, layers, and signal
 * handlers.
 */
export function disable() {
    finishAll();
    workspaceLayers = null;
    activeGhosts = null;
    handledPreviews = null;
}

/**
 * Spawn a native-style close ghost when a WindowPreview is removed from its
 * WorkspaceLayout during a close request (`_deleteAll`) or teardown fallback.
 * @param {object} workspace
 * @param {object} preview
 */
export function animatePreviewClose(workspace, preview) {
    if (!activeGhosts || !workspaceLayers || !workspace || !preview)
        return;

    if (consumeHandledPreview(preview))
        return;

    startCloseGhost(workspace, preview);
}

/**
 * Spawn native-style close ghosts for all live Overview previews matching a
 * window entering `Meta.Window::unmanaging` (external closes and Scratch).
 * @param {Meta.Window} metaWindow
 */
export function animateWindowClose(metaWindow) {
    if (!activeGhosts || !workspaceLayers || !metaWindow)
        return;

    for (const ws of collectOverviewWorkspaces()) {
        const preview = ws._windows?.find(p => p?.metaWindow === metaWindow) ?? null;
        if (!preview || handledPreviews.has(preview))
            continue;

        startCloseGhost(ws, preview);
        markPreviewHandled(ws, preview);
    }
}

/**
 * Synchronously cancel and destroy all close ghosts and layers owned by
 * `workspace`.
 * @param {object} workspace
 */
export function finishForWorkspace(workspace) {
    if (!workspace)
        return;

    if (activeGhosts) {
        for (const entry of [...activeGhosts]) {
            if (entry.workspace === workspace)
                destroyGhost(entry);
        }
    }

    destroyWorkspaceLayer(workspace);

    if (handledPreviews) {
        for (const [preview, entry] of [...handledPreviews.entries()]) {
            if (entry.workspace === workspace)
                consumeHandledPreview(preview);
        }
    }
}

/**
 * Synchronously cancel and destroy all active Overview close ghosts and layers.
 */
export function finishAll() {
    if (activeGhosts) {
        for (const entry of [...activeGhosts])
            destroyGhost(entry);
    }

    if (workspaceLayers) {
        for (const workspace of [...workspaceLayers.keys()])
            destroyWorkspaceLayer(workspace);
    }

    if (handledPreviews) {
        for (const preview of [...handledPreviews.keys()])
            consumeHandledPreview(preview);
    }
}
