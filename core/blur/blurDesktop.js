/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { getMonitorScaleFactor } from '../../shared/lib.js';
import { computeBlurBackdropSize, needsRestStaticBackdrop } from './blurCompatParams.js';
import { BACKDROP_NAME } from './blurShaders.js';
import { XrayBackdrop, destroyBackdropActor } from './blurEffects.js';
import {
    getEffectiveCornerConfig,
    hasSuppressedBlurActor,
    inspectWindowBlur,
    isBmsBlurOnOverviewDisabled,
    restoreBmsBlurActor,
    suppressBmsBlurActor,
} from './bmsAdapter.js';
import { ensureSpaceCache, getSpaceCacheSample } from './blurCacheManager.js';
import { ensureStaticBlurActorSynced } from './bmsStaticSync.js';

let tiledBackdrops = null;
let restBackdrops = null;
let floatingBackdrops = null;
let callbacks = null;

export function enableDesktop(newCallbacks) {
    callbacks = newCallbacks;
    tiledBackdrops = new Map();
    restBackdrops = new Map();
    floatingBackdrops = new Set();
}

export function disableDesktop({ restoreBms = true } = {}) {
    destroyAllDesktopBackdrops({ restoreBms });
    tiledBackdrops = null;
    restBackdrops = null;
    floatingBackdrops = null;
    callbacks = null;
}

export function hasAnyDesktopBackdrops() {
    return Boolean(
        (tiledBackdrops && tiledBackdrops.size > 0) ||
        (restBackdrops && restBackdrops.size > 0) ||
        (floatingBackdrops && floatingBackdrops.size > 0)
    );
}

function forEachDesktopEntry(fn) {
    for (const collection of [tiledBackdrops?.values(), restBackdrops?.values(), floatingBackdrops]) {
        if (!collection)
            continue;
        for (const entry of collection)
            fn(entry);
    }
}

export function redrawBackdropsForSpace(space) {
    forEachDesktopEntry(entry => {
        if (entry.space === space && entry.backdrop)
            entry.backdrop.queue_redraw();
    });
}

export function updateDesktopCornerConfigs() {
    forEachDesktopEntry(entry => {
        entry.backdrop.setCorners(getEffectiveCornerConfig(entry.detectedCorners));
    });
}

function applyEntryBlurInfo(entry, space, blurInfo) {
    entry.space = space;
    entry.radius = blurInfo.radius;
    entry.pipelineId = blurInfo.pipelineId;
    entry.shouldDelegate = blurInfo.shouldDelegate;
    entry.detectedCorners = blurInfo.corners;
}

export function hideAllTiledBackdrops() {
    if (!tiledBackdrops)
        return;
    for (const entry of tiledBackdrops.values())
        entry.backdrop.hide();
}

function ensureBackdropOrderInClone(clone, backdrop) {
    if (!clone || !backdrop || backdrop.get_parent() !== clone)
        return;

    const first = clone.first_child;
    if (first && first.name === 'selection') {
        if (first.get_next_sibling() !== backdrop)
            clone.set_child_above_sibling(backdrop, first);
    } else if (clone.cloneActor && clone.cloneActor.get_parent() === clone) {
        if (clone.cloneActor.get_previous_sibling() !== backdrop)
            clone.set_child_below_sibling(backdrop, clone.cloneActor);
    } else if (first !== backdrop) {
        clone.set_child_below_sibling(backdrop, null);
    }
}

function insertBackdropInClone(clone, backdrop) {
    const first = clone.first_child;
    if (first && first.name === 'selection')
        clone.insert_child_above(backdrop, first);
    else if (clone.cloneActor && clone.cloneActor.get_parent() === clone)
        clone.insert_child_below(backdrop, clone.cloneActor);
    else
        clone.insert_child_at_index(backdrop, 0);
}

function destroyFloatingEntry(entry, { restoreBms = true } = {}) {
    if (!entry)
        return;
    floatingBackdrops?.delete(entry);
    if (entry.destroyId && entry.backdrop) {
        entry.backdrop.disconnect(entry.destroyId);
        entry.destroyId = 0;
    }
    if (restoreBms && entry.metaWindow)
        restoreBmsBlurActor(entry.metaWindow);
    const backdrop = entry.backdrop;
    entry.backdrop = null;
    destroyBackdropActor(backdrop);
}

export function destroyAllFloatingBackdrops({ restoreBms = true } = {}) {
    if (!floatingBackdrops)
        return;
    for (const entry of [...floatingBackdrops])
        destroyFloatingEntry(entry, { restoreBms });
    floatingBackdrops.clear();
}

function hasFloatingBackdropForWindow(metaWindow) {
    if (!floatingBackdrops)
        return false;
    for (const entry of floatingBackdrops) {
        if (entry.metaWindow === metaWindow)
            return true;
    }
    return false;
}

function updateRestBackdropGeometry(metaWindow, backdrop) {
    const frame = metaWindow.get_frame_rect();
    const buffer = metaWindow.get_buffer_rect();
    const size = computeBlurBackdropSize(frame.width, frame.height);
    if (!size)
        return false;
    backdrop.set_position(frame.x - buffer.x, frame.y - buffer.y);
    backdrop.set_size(size.width, size.height);
    return true;
}

function destroyRestBackdrop(metaWindow, { restoreBms = true } = {}) {
    const entry = restBackdrops?.get(metaWindow);
    if (!entry)
        return;

    restBackdrops.delete(metaWindow);
    if (entry.opacityId && entry.backdrop) {
        entry.backdrop.disconnect(entry.opacityId);
        entry.opacityId = 0;
    }
    if (entry.destroyId && entry.backdrop) {
        entry.backdrop.disconnect(entry.destroyId);
        entry.destroyId = 0;
    }
    const backdrop = entry.backdrop;
    entry.backdrop = null;
    destroyBackdropActor(backdrop);

    if (restoreBms && metaWindow)
        restoreBmsBlurActor(metaWindow);
}

export function destroyAllRestBackdrops({ restoreBms = true } = {}) {
    if (!restBackdrops)
        return;
    for (const metaWindow of [...restBackdrops.keys()])
        destroyRestBackdrop(metaWindow, { restoreBms });
    restBackdrops.clear();
}

export function destroyAllDesktopBackdrops({ restoreBms = true } = {}) {
    if (tiledBackdrops) {
        for (const metaWindow of [...tiledBackdrops.keys()])
            destroyBackdrop(metaWindow, { restoreBms });
        tiledBackdrops.clear();
    }
    destroyAllRestBackdrops({ restoreBms });
    destroyAllFloatingBackdrops({ restoreBms });
}

/**
 * Suppress BMS's blur actor before capturing a manual or Overview resize snapshot
 * so the snapshot does not bake in stale Static Blur or blank Dynamic Blur content.
 * @param {Meta.Window} metaWindow
 * @returns {boolean}
 */
export function prepareResizeSnapshot(metaWindow) {
    if (!callbacks?.isEnabled() || !metaWindow)
        return false;
    if (Main.overview.visible && isBmsBlurOnOverviewDisabled())
        return false;
    const hadRestBackdrop = Boolean(restBackdrops?.has(metaWindow));
    if (hadRestBackdrop)
        destroyRestBackdrop(metaWindow, { restoreBms: false });
    if (hasSuppressedBlurActor(metaWindow))
        return hadRestBackdrop;
    const info = inspectWindowBlur(metaWindow);
    if (!info)
        return false;
    return suppressBmsBlurActor(metaWindow, info.blurActor);
}

/**
 * Restore BMS's blur actor if a resize snapshot capture failed and aborted.
 * @param {Meta.Window} metaWindow
 */
export function restoreResizeSnapshot(metaWindow) {
    restoreBmsBlurActor(metaWindow);
    if (!Main.overview.visible)
        syncRestBackdrop(metaWindow);
}

/**
 * Activate and show a tiled xray backdrop inside @metaWindow.clone while animating.
 * Preserves the clone Z-order invariant: selection (0) -> blurBackdrop -> cloneActor -> overlay.
 * @param {Meta.Window} metaWindow
 * @returns {boolean}
 */
export function activateBackdrop(metaWindow) {
    if (!callbacks?.isEnabled() || !tiledBackdrops || !metaWindow)
        return false;
    if (Main.overview.visible) {
        deactivateBackdrop(metaWindow);
        return false;
    }

    // Level 2 circuit breaker boundary guarding tiled backdrop activation.
    try {
        const clone = metaWindow.clone;
        if (!clone) {
            destroyRestBackdrop(metaWindow);
            return false;
        }

        const space = callbacks?.getSpaceForWindow(metaWindow) ?? null;
        if (!space) {
            destroyRestBackdrop(metaWindow);
            return false;
        }

        const blurInfo = inspectWindowBlur(metaWindow);
        if (!blurInfo) {
            deactivateBackdrop(metaWindow);
            return false;
        }

        destroyRestBackdrop(metaWindow, { restoreBms: false });
        ensureSpaceCache(
            space,
            blurInfo.radius,
            blurInfo.pipelineId,
            blurInfo.shouldDelegate,
            blurInfo.delegationFailureReason
        );
        if (!callbacks?.isEnabled())
            return false;
        if (!suppressBmsBlurActor(metaWindow, blurInfo.blurActor) || !callbacks?.isEnabled())
            return false;

        const cornerConfig = getEffectiveCornerConfig(blurInfo.corners);
        let entry = tiledBackdrops.get(metaWindow);

        if (!entry) {
            entry = {
                backdrop: null,
                clone,
                space,
                radius: blurInfo.radius,
                pipelineId: blurInfo.pipelineId,
                shouldDelegate: blurInfo.shouldDelegate,
                detectedCorners: blurInfo.corners,
                destroyId: 0,
            };
            const backdrop = new XrayBackdrop({
                name: BACKDROP_NAME,
                x: 0,
                y: 0,
                opacity: 255,
                reactive: false,
                getSampleSource: () => getSpaceCacheSample(entry.space, entry),
                getSampleRect: () => {
                    const sp = entry.space;
                    const cl = entry.clone;
                    if (!sp || !cl)
                        return null;
                    const isTiled = sp.indexOf(metaWindow) !== -1;
                    const winX = isTiled ? sp.cloneContainer.x + cl.x : cl.x;
                    const winY = isTiled ? sp.cloneContainer.y + cl.y : cl.y;
                    return {
                        winX,
                        winY,
                        spaceW: sp.width,
                        spaceH: sp.height,
                        monitorScale: getMonitorScaleFactor(sp.monitor, Main.layoutManager.monitors),
                    };
                },
                isTripped: () => Boolean(!callbacks || callbacks.isTripped()),
                onTrip: (reason, opts) => callbacks?.onTrip(reason, opts),
            });
            backdrop.setBrightness(blurInfo.brightness);
            backdrop.setCorners(cornerConfig);
            insertBackdropInClone(clone, backdrop);

            entry.backdrop = backdrop;
            entry.destroyId = backdrop.connect('destroy', () => {
                entry.destroyId = 0;
                backdrop.disposeResources();
                entry.backdrop = null;
                if (tiledBackdrops?.get(metaWindow) === entry)
                    tiledBackdrops.delete(metaWindow);
            });
            tiledBackdrops.set(metaWindow, entry);
        } else {
            applyEntryBlurInfo(entry, space, blurInfo);
            if (entry.backdrop.get_parent() !== clone) {
                const oldParent = entry.backdrop.get_parent();
                if (oldParent)
                    oldParent.remove_child(entry.backdrop);
                insertBackdropInClone(clone, entry.backdrop);
                entry.clone = clone;
            } else {
                ensureBackdropOrderInClone(clone, entry.backdrop);
            }
            entry.backdrop.setBrightness(blurInfo.brightness);
            entry.backdrop.setCorners(cornerConfig);
        }

        let size = computeBlurBackdropSize(clone.width, clone.height);
        if (!size) {
            const frame = metaWindow.get_frame_rect();
            size = computeBlurBackdropSize(frame.width, frame.height);
        }
        if (size) {
            entry.backdrop.set_position(0, 0);
            entry.backdrop.set_size(size.width, size.height);
        }

        entry.backdrop.show();
        return true;
    } catch (error) {
        callbacks?.onTrip(error);
        return false;
    }
}

/**
 * Hide the tiled xray backdrop for @metaWindow and restore BMS's blur actor.
 * @param {Meta.Window} metaWindow
 */
export function deactivateBackdrop(metaWindow) {
    const entry = tiledBackdrops?.get(metaWindow);
    if (entry)
        entry.backdrop.hide();
    destroyRestBackdrop(metaWindow, { restoreBms: false });
    restoreBmsBlurActor(metaWindow);
}

/**
 * Keep tiled and rest xray backdrops aligned with @width x @height and Z-order invariants.
 * @param {Meta.Window} metaWindow
 * @param {number} width
 * @param {number} height
 */
export function syncBackdropSize(metaWindow, width, height) {
    const entry = tiledBackdrops?.get(metaWindow);
    if (entry) {
        const size = computeBlurBackdropSize(width, height);
        if (size) {
            entry.backdrop.set_position(0, 0);
            entry.backdrop.set_size(size.width, size.height);
        }
        ensureBackdropOrderInClone(entry.clone, entry.backdrop);
    }

    const restEntry = restBackdrops?.get(metaWindow);
    if (restEntry?.backdrop) {
        updateRestBackdropGeometry(metaWindow, restEntry.backdrop);
        restEntry.backdrop.queue_redraw();
    }
}

/**
 * Check whether @metaWindow currently has an active visible tiled xray backdrop.
 * @param {Meta.Window} metaWindow
 * @returns {boolean}
 */
export function hasActiveBackdrop(metaWindow) {
    const entry = tiledBackdrops?.get(metaWindow);
    return Boolean(entry && entry.backdrop.visible);
}

/**
 * Destroy and remove the tiled and rest xray backdrop entries for @metaWindow.
 * @param {Meta.Window} metaWindow
 */
export function destroyBackdrop(metaWindow, { restoreBms = true } = {}) {
    const entry = tiledBackdrops?.get(metaWindow);
    if (entry) {
        tiledBackdrops.delete(metaWindow);
        if (entry.destroyId && entry.backdrop) {
            entry.backdrop.disconnect(entry.destroyId);
            entry.destroyId = 0;
        }
        const backdrop = entry.backdrop;
        entry.backdrop = null;
        destroyBackdropActor(backdrop);
    }
    destroyRestBackdrop(metaWindow, { restoreBms: false });
    if (restoreBms)
        restoreBmsBlurActor(metaWindow);
}

/**
 * Keep a Space-backed xray backdrop at index 0 of @metaWindow's real Meta.WindowActor
 * when Static Blur would otherwise bind to a neighbor monitor and clip at rest.
 * @param {Meta.Window} metaWindow
 * @returns {boolean}
 */
export function syncRestBackdrop(metaWindow) {
    if (!metaWindow)
        return false;
    if (!callbacks?.isEnabled() || !restBackdrops || Main.overview.visible) {
        destroyRestBackdrop(metaWindow);
        return false;
    }
    if (hasActiveBackdrop(metaWindow) || hasFloatingBackdropForWindow(metaWindow)) {
        destroyRestBackdrop(metaWindow, { restoreBms: false });
        return false;
    }

    // Level 2 circuit breaker boundary guarding rest-mode backdrop sync on Meta.WindowActor.
    try {
        const actor = metaWindow.get_compositor_private();
        if (!actor || actor.is_destroyed() || !actor.visible || metaWindow.clone?.cloneActor?.visible) {
            destroyRestBackdrop(metaWindow);
            return false;
        }

        const space = callbacks?.getSpaceForWindow(metaWindow) ?? null;
        if (!space || !space.monitor || !space.clip?.visible || space.indexOf(metaWindow) === -1) {
            destroyRestBackdrop(metaWindow);
            return false;
        }

        const frame = metaWindow.get_frame_rect();
        if (!computeBlurBackdropSize(frame.width, frame.height)) {
            destroyRestBackdrop(metaWindow);
            return false;
        }

        const blurInfo = inspectWindowBlur(metaWindow);
        const winMon = metaWindow.get_monitor();
        const bmsStaticSynced = Boolean(
            blurInfo && !blurInfo.isDynamic && winMon === space.monitor.index &&
            (blurInfo.blurActorMonitorIndex === null || blurInfo.blurActorMonitorIndex === space.monitor.index) &&
            ensureStaticBlurActorSynced(blurInfo.blurActor, metaWindow, space)
        );
        if (!blurInfo || !needsRestStaticBackdrop({
            isDynamic: blurInfo.isDynamic,
            windowMonitorIndex: winMon,
            blurActorMonitorIndex: blurInfo.blurActorMonitorIndex,
            spaceMonitorIndex: space.monitor.index,
            spaceUsesCustomBackground: Boolean(space.usesCustomBackground),
            bmsStaticSynced,
        })) {
            destroyRestBackdrop(metaWindow);
            return false;
        }

        ensureSpaceCache(
            space,
            blurInfo.radius,
            blurInfo.pipelineId,
            blurInfo.shouldDelegate,
            blurInfo.delegationFailureReason
        );
        if (!callbacks?.isEnabled())
            return false;
        // Arm notify::visible suppression before inserting into actor triggers BMS child-added.
        if (!suppressBmsBlurActor(metaWindow, blurInfo.blurActor) || !callbacks?.isEnabled())
            return false;

        const cornerConfig = getEffectiveCornerConfig(blurInfo.corners);
        let entry = restBackdrops.get(metaWindow);

        if (!entry) {
            entry = { backdrop: null, opacityId: 0, destroyId: 0 };
            applyEntryBlurInfo(entry, space, blurInfo);
            const backdrop = new XrayBackdrop({
                name: BACKDROP_NAME,
                x: 0,
                y: 0,
                opacity: 255,
                reactive: false,
                getSampleSource: () => getSpaceCacheSample(entry.space, entry),
                getSampleRect: () => {
                    const sp = entry.space;
                    if (!sp || !sp.monitor)
                        return null;
                    const rect = metaWindow.get_frame_rect();
                    return {
                        winX: rect.x - sp.monitor.x,
                        winY: rect.y - sp.monitor.y,
                        winW: rect.width,
                        winH: rect.height,
                        spaceW: sp.width,
                        spaceH: sp.height,
                        monitorScale: getMonitorScaleFactor(sp.monitor, Main.layoutManager.monitors),
                    };
                },
                isTripped: () => Boolean(!callbacks || callbacks.isTripped()),
                onTrip: (reason, opts) => callbacks?.onTrip(reason, opts),
            });
            Shell.util_set_hidden_from_pick(backdrop, true);
            backdrop.setBrightness(blurInfo.brightness);
            backdrop.setCorners(cornerConfig);
            updateRestBackdropGeometry(metaWindow, backdrop);

            // Prevent BMS WindowOpacity.set() from dimming our blurred wallpaper quad.
            entry.opacityId = backdrop.connect('notify::opacity', () => {
                if (backdrop.opacity !== 255)
                    backdrop.opacity = 255;
            });
            entry.destroyId = backdrop.connect('destroy', () => {
                entry.opacityId = 0;
                entry.destroyId = 0;
                backdrop.disposeResources();
                entry.backdrop = null;
                if (restBackdrops?.get(metaWindow) === entry)
                    restBackdrops.delete(metaWindow);
            });
            entry.backdrop = backdrop;
            actor.insert_child_at_index(backdrop, 0);
            restBackdrops.set(metaWindow, entry);
        } else {
            applyEntryBlurInfo(entry, space, blurInfo);
            if (entry.backdrop.get_parent() !== actor) {
                const oldParent = entry.backdrop.get_parent();
                if (oldParent)
                    oldParent.remove_child(entry.backdrop);
                actor.insert_child_at_index(entry.backdrop, 0);
            } else if (actor.first_child !== entry.backdrop) {
                actor.set_child_below_sibling(entry.backdrop, null);
            }
            entry.backdrop.setBrightness(blurInfo.brightness);
            entry.backdrop.setCorners(cornerConfig);
            updateRestBackdropGeometry(metaWindow, entry.backdrop);
            entry.backdrop.show();
            entry.backdrop.queue_redraw();
        }

        return true;
    } catch (error) {
        callbacks?.onTrip(error);
        return false;
    }
}

export function resyncDesktopBackdrop(metaWindow) {
    if (!callbacks?.isEnabled() || !metaWindow || Main.overview.visible)
        return;

    if (hasActiveBackdrop(metaWindow) || hasFloatingBackdropForWindow(metaWindow)) {
        const blurInfo = inspectWindowBlur(metaWindow);
        if (blurInfo)
            suppressBmsBlurActor(metaWindow, blurInfo.blurActor);
        else if (hasActiveBackdrop(metaWindow))
            deactivateBackdrop(metaWindow);
        return;
    }

    syncRestBackdrop(metaWindow);
}

/**
 * Create an xray backdrop at index 0 of a floating/Scratch resize overlay.
 * Lifecycle is tied to @overlay destruction (and disable()).
 * @param {Meta.Window} metaWindow
 * @param {Clutter.Actor} overlay
 * @param {number} width
 * @param {number} height
 * @returns {Clutter.Actor | null}
 */
export function createOverlayBackdrop(metaWindow, overlay, width, height) {
    if (!callbacks?.isEnabled() || !floatingBackdrops || !metaWindow || !overlay || Main.overview.visible)
        return null;

    // Level 2 circuit breaker boundary guarding floating/Scratch overlay backdrop creation.
    try {
        const blurInfo = inspectWindowBlur(metaWindow);
        if (!blurInfo)
            return null;

        const space = callbacks?.getActiveSpaceForMonitor(metaWindow.get_monitor()) ?? null;
        if (!space)
            return null;

        ensureSpaceCache(
            space,
            blurInfo.radius,
            blurInfo.pipelineId,
            blurInfo.shouldDelegate,
            blurInfo.delegationFailureReason
        );
        if (!callbacks?.isEnabled())
            return null;
        if (!suppressBmsBlurActor(metaWindow, blurInfo.blurActor) || !callbacks?.isEnabled())
            return null;

        const size = computeBlurBackdropSize(width, height) ?? { width: 1, height: 1 };
        const entry = { metaWindow, backdrop: null, destroyId: 0 };
        applyEntryBlurInfo(entry, space, blurInfo);
        const backdrop = new XrayBackdrop({
            name: BACKDROP_NAME,
            x: 0,
            y: 0,
            width: size.width,
            height: size.height,
            opacity: 255,
            reactive: false,
            getSampleSource: () => {
                const activeSpace = callbacks?.getActiveSpaceForMonitor(metaWindow.get_monitor()) ??
                    entry.space;
                entry.space = activeSpace;
                return getSpaceCacheSample(activeSpace, entry);
            },
            getSampleRect: () => {
                const sp = entry.space;
                if (!sp || !sp.monitor)
                    return null;
                return {
                    winX: overlay.x - sp.monitor.x,
                    winY: overlay.y - sp.monitor.y,
                    spaceW: sp.width,
                    spaceH: sp.height,
                    monitorScale: getMonitorScaleFactor(sp.monitor, Main.layoutManager.monitors),
                };
            },
            isTripped: () => Boolean(!callbacks || callbacks.isTripped()),
            onTrip: (reason, opts) => callbacks?.onTrip(reason, opts),
        });
        backdrop.setBrightness(blurInfo.brightness);
        backdrop.setCorners(getEffectiveCornerConfig(blurInfo.corners));
        overlay.insert_child_at_index(backdrop, 0);

        entry.backdrop = backdrop;
        entry.destroyId = backdrop.connect('destroy', () => {
            entry.destroyId = 0;
            backdrop.disposeResources();
            entry.backdrop = null;
            floatingBackdrops?.delete(entry);
            restoreBmsBlurActor(metaWindow);
        });
        floatingBackdrops.add(entry);

        return backdrop;
    } catch (error) {
        callbacks?.onTrip(error);
        return null;
    }
}

/**
 * Keep a floating/Scratch resize overlay backdrop aligned with @width x @height.
 * @param {Clutter.Actor | null} backdrop
 * @param {number} width
 * @param {number} height
 */
export function syncOverlayBackdropSize(backdrop, width, height) {
    if (!backdrop)
        return;

    const size = computeBlurBackdropSize(width, height);
    if (!size)
        return;

    backdrop.set_position(0, 0);
    backdrop.set_size(size.width, size.height);
}
