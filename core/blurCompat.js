/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { createBlurFallbackTracker } from './blur/blurCompatParams.js';
import { BMS_EXTENSION_UUID } from './blur/bmsPipelineDelegate.js';
import { clearSharedGeometry, clearSnippets } from './blur/blurShaders.js';
import {
    disableBmsAdapter,
    enableBmsAdapter,
    restoreAllSuppressedBlurActors,
} from './blur/bmsAdapter.js';
import {
    cancelPendingLevel1Fallbacks,
    destroyAllSpaceCaches,
    destroySpaceCache as destroySpaceCacheEntry,
    disableCacheManager,
    enableCacheManager,
    syncSpaceBackground as syncSpaceBackgroundCache,
    syncSpaceMonitor as syncSpaceMonitorCache,
    teardownAllSpaceDelegatedSlots,
} from './blur/blurCacheManager.js';
import {
    cancelPendingOverviewSync,
    clearOverviewBackground,
    clearOverviewEdgeFades,
    destroyAllOverviewBackdrops,
    destroyAllOverviewCaches,
    disableOverview,
    enableOverview,
    handleOverviewHidden,
    hasAnyOverviewBackdrops,
    scheduleOverviewSync,
    syncOverviewSpaceBackground,
    teardownAllOverviewDelegatedSlots,
    updateOverviewCornerConfigs,
} from './blur/blurOverview.js';
import {
    activateStaticSync,
    clearStaticSyncBackground,
    deactivateStaticSync,
    disableStaticSync,
    enableStaticSync,
    handleBmsExtensionStateChanged,
    scheduleStaticSync,
    syncStaticMonitor,
    syncStaticSpaceBackground,
} from './blur/bmsStaticSync.js';
import {
    destroyAllDesktopBackdrops,
    destroyAllFloatingBackdrops,
    destroyAllRestBackdrops,
    disableDesktop,
    enableDesktop,
    hasAnyDesktopBackdrops,
    hideAllTiledBackdrops,
    redrawBackdropsForSpace,
    resyncDesktopBackdrop,
    syncRestBackdrop,
    updateDesktopCornerConfigs,
} from './blur/blurDesktop.js';

const LEVEL1_NOTIFY_TITLE = 'PapelWM — Blur my Shell Fallback';
const LEVEL1_NOTIFY_BODY =
    'Advanced Blur my Shell pipeline effects could not be applied during animations. ' +
    'Switched to simplified mode (Dual Kawase blur and brightness) to avoid errors.';
const LEVEL2_NOTIFY_TITLE = 'PapelWM — Blur my Shell Disabled';
const LEVEL2_NOTIFY_BODY =
    'Blur my Shell compatibility was automatically disabled due to an error ' +
    'so PapelWM can continue working safely.';

const fallbackTracker = createBlurFallbackTracker();
let host = null;
let gsettings = null;
let gsettingsSignalIds = [];
let uiGroupDestroyId = 0;
let overviewShowingId = 0;
let overviewHiddenId = 0;
let extensionStateChangedId = 0;
let windowEnteredMonitorId = 0;
let pendingTripLaterId = 0;
let pendingDesktopResyncLaterId = 0;
let pendingDesktopResyncWindows = null;
let settingCompatFromTrip = false;

function sendNotification(title, body) {
    Main.notify(title, body);
}

function notifyLevel1Fallback(pipelineId, _reason) {
    if (!gsettings || fallbackTracker.isTripped())
        return;
    if (fallbackTracker.recordLevel1Failure(pipelineId))
        sendNotification(LEVEL1_NOTIFY_TITLE, LEVEL1_NOTIFY_BODY);
}

function cancelPendingDesktopResync() {
    if (pendingDesktopResyncLaterId) {
        global.compositor.get_laters().remove(pendingDesktopResyncLaterId);
        pendingDesktopResyncLaterId = 0;
    }
    pendingDesktopResyncWindows?.clear();
}

function flushPendingDesktopResync() {
    pendingDesktopResyncLaterId = 0;
    const queued = pendingDesktopResyncWindows ? [...pendingDesktopResyncWindows] : [];
    pendingDesktopResyncWindows?.clear();
    if (!isEnabled() || Main.overview.visible)
        return GLib.SOURCE_REMOVE;

    for (const metaWindow of queued) {
        if (!isEnabled())
            break;
        resyncDesktopBackdrop(metaWindow);
    }
    return GLib.SOURCE_REMOVE;
}

function scheduleDesktopResync(metaWindow) {
    if (!isEnabled() || !metaWindow || !pendingDesktopResyncWindows)
        return;
    pendingDesktopResyncWindows.add(metaWindow);
    if (!pendingDesktopResyncLaterId) {
        pendingDesktopResyncLaterId = global.compositor.get_laters().add(
            Meta.LaterType.BEFORE_REDRAW,
            () => flushPendingDesktopResync()
        );
    }
}

function handleSuppressedActorDestroyed(metaWindow) {
    if (!isEnabled() || !metaWindow)
        return;
    if (Main.overview.visible)
        scheduleOverviewSync(null, true);
    else
        scheduleDesktopResync(metaWindow);
}

function syncAllVisibleRestBackdrops() {
    if (!isEnabled() || Main.overview.visible || !host)
        return;
    const count = Main.layoutManager.monitors.length;
    for (let i = 0; i < count; i++) {
        const space = host.getActiveSpaceForMonitor(i);
        if (!space)
            continue;
        for (const w of space.getWindows())
            syncRestBackdrop(w);
    }
}

function syncRestBackdropsForSpace(space) {
    if (!isEnabled() || Main.overview.visible || !space)
        return;
    for (const w of space.getWindows())
        syncRestBackdrop(w);
}

function connectRuntimeSignals() {
    if (!extensionStateChangedId) {
        extensionStateChangedId = Main.extensionManager.connect(
            'extension-state-changed',
            (_mgr, ext) => {
                if (ext?.uuid === BMS_EXTENSION_UUID) {
                    teardownAllSpaceDelegatedSlots();
                    teardownAllOverviewDelegatedSlots();
                    fallbackTracker.resetLevel1();
                    handleBmsExtensionStateChanged();
                    if (isEnabled()) {
                        if (Main.overview.visible)
                            scheduleOverviewSync(null, true);
                        else
                            syncAllVisibleRestBackdrops();
                    }
                }
            }
        );
    }
    if (!windowEnteredMonitorId) {
        windowEnteredMonitorId = global.display.connect(
            'window-entered-monitor',
            (_display, _monitorIndex, metaWindow) => {
                if (!isEnabled() || !metaWindow)
                    return;
                if (Main.overview.visible)
                    scheduleOverviewSync(null, true);
                else
                    scheduleDesktopResync(metaWindow);
            }
        );
    }
}

function disconnectRuntimeSignals() {
    if (extensionStateChangedId) {
        Main.extensionManager.disconnect(extensionStateChangedId);
        extensionStateChangedId = 0;
    }
    if (windowEnteredMonitorId) {
        global.display.disconnect(windowEnteredMonitorId);
        windowEnteredMonitorId = 0;
    }
}

function cancelDeferredWork() {
    if (pendingTripLaterId) {
        global.compositor.get_laters().remove(pendingTripLaterId);
        pendingTripLaterId = 0;
    }
    cancelPendingLevel1Fallbacks();
    cancelPendingOverviewSync();
    cancelPendingDesktopResync();
}

function destroyAllBackdrops() {
    destroyAllDesktopBackdrops();
    destroyAllOverviewBackdrops({ restoreBms: false });
    restoreAllSuppressedBlurActors();
}

function updateAllCornerConfigs() {
    updateDesktopCornerConfigs();
    updateOverviewCornerConfigs();
}

function deactivateAllForOverview() {
    cancelPendingDesktopResync();
    hideAllTiledBackdrops();
    destroyAllRestBackdrops({ restoreBms: false });
    destroyAllFloatingBackdrops();
    destroyAllOverviewBackdrops({ restoreBms: false });
    destroyAllOverviewCaches();
    clearOverviewEdgeFades();
    restoreAllSuppressedBlurActors();
    if (isEnabled()) {
        scheduleOverviewSync(null, true);
        scheduleStaticSync();
    }
}

function executeTripTeardown(shouldNotify) {
    if (!gsettings)
        return;

    disconnectRuntimeSignals();
    cancelDeferredWork();
    deactivateStaticSync();
    destroyAllBackdrops();
    clearOverviewEdgeFades();
    destroyAllSpaceCaches();
    destroyAllOverviewCaches();

    settingCompatFromTrip = true;
    try {
        gsettings.set_boolean('blur-my-shell-compat-failed', true);
        if (gsettings.get_boolean('blur-my-shell-compat'))
            gsettings.set_boolean('blur-my-shell-compat', false);
    } finally {
        settingCompatFromTrip = false;
    }

    if (shouldNotify)
        sendNotification(LEVEL2_NOTIFY_TITLE, LEVEL2_NOTIFY_BODY);
}

function tripBlurCompat(reason, { deferred = false } = {}) {
    if (!gsettings)
        return;

    const trip = fallbackTracker.tripLevel2(reason);
    if (!trip.newlyTripped)
        return;

    console.warn(`PapelWM: disabling Blur my Shell compatibility after error: ${trip.reason}`);
    if (deferred) {
        if (!pendingTripLaterId) {
            pendingTripLaterId = global.compositor.get_laters().add(
                Meta.LaterType.IDLE,
                () => {
                    pendingTripLaterId = 0;
                    executeTripTeardown(trip.shouldNotify);
                    return GLib.SOURCE_REMOVE;
                }
            );
        }
        return;
    }

    executeTripTeardown(trip.shouldNotify);
}

/**
 * Inject runtime host lookups from `extension.js` to keep `core/` acyclic.
 * @param {{
 *   getSpaceForWindow: (metaWindow: Meta.Window) => object | null,
 *   getSpaceForWorkspace: (metaWorkspace: Meta.Workspace) => object | null,
 *   getActiveSpaceForMonitor: (monitorIndex: number) => object | null,
 * } | null} newHost
 */
export function setHost(newHost) {
    host = newHost;
}

/**
 * Initialize xray blur compatibility tracking and live GSettings listeners.
 * @param {object} extension
 */
export function enable(extension) {
    gsettings = extension.getSettings();
    fallbackTracker.resetAll();
    settingCompatFromTrip = false;
    pendingTripLaterId = 0;
    pendingDesktopResyncLaterId = 0;
    pendingDesktopResyncWindows = new Set();

    const isTripped = () => fallbackTracker.isTripped();
    const onTrip = (reason, opts) => tripBlurCompat(reason, opts);

    enableBmsAdapter({
        isEnabled,
        isTripped,
        onTrip,
        onSuppressedActorDestroyed: handleSuppressedActorDestroyed,
        getAutoCornerRadius: () => gsettings?.get_boolean('blur-my-shell-auto-corner-radius') ?? true,
        getManualCornerRadius: () => gsettings?.get_int('blur-my-shell-corner-radius') ?? 0,
    });
    enableCacheManager({
        isActive: isEnabled,
        isTripped,
        onTrip,
        onNotifyLevel1: notifyLevel1Fallback,
        onRedrawSpace: redrawBackdropsForSpace,
    });
    enableOverview({
        isEnabled,
        isTripped,
        onTrip,
        getSpaceForWorkspace: metaWorkspace => host?.getSpaceForWorkspace(metaWorkspace) ?? null,
        getActiveSpaceForMonitor: monitorIndex => host?.getActiveSpaceForMonitor(monitorIndex) ?? null,
    });
    enableDesktop({
        isEnabled,
        isTripped,
        onTrip,
        getSpaceForWindow: metaWindow => host?.getSpaceForWindow(metaWindow) ?? null,
        getActiveSpaceForMonitor: monitorIndex => host?.getActiveSpaceForMonitor(monitorIndex) ?? null,
    });
    enableStaticSync({
        isEnabled,
        isTripped,
        onTrip,
        getSpaceForWindow: metaWindow => host?.getSpaceForWindow(metaWindow) ?? null,
        getActiveSpaceForMonitor: monitorIndex => host?.getActiveSpaceForMonitor(monitorIndex) ?? null,
    });

    // Tear down backdrops and caches before GC sweep during GNOME Shell shutdown.
    uiGroupDestroyId = Main.layoutManager.uiGroup.connect('destroy', () => {
        uiGroupDestroyId = 0;
        teardownAll({ restoreBms: false, restoreOriginal: false });
    });
    overviewShowingId = Main.overview.connect('showing', () => deactivateAllForOverview());
    overviewHiddenId = Main.overview.connect('hidden', () => {
        handleOverviewHidden();
        if (isEnabled()) {
            scheduleStaticSync();
            syncAllVisibleRestBackdrops();
        }
    });
    if (isEnabled())
        connectRuntimeSignals();

    gsettingsSignalIds = [
        gsettings.connect('changed::blur-my-shell-compat', () => {
            if (settingCompatFromTrip)
                return;
            if (!gsettings.get_boolean('blur-my-shell-compat')) {
                disconnectRuntimeSignals();
                cancelDeferredWork();
                deactivateStaticSync();
                fallbackTracker.resetLevel1();
                destroyAllBackdrops();
                clearOverviewEdgeFades();
                destroyAllSpaceCaches();
                destroyAllOverviewCaches();
            } else {
                fallbackTracker.resetForReenable();
                if (gsettings.get_boolean('blur-my-shell-compat-failed'))
                    gsettings.set_boolean('blur-my-shell-compat-failed', false);
                connectRuntimeSignals();
                activateStaticSync();
                if (Main.overview.visible)
                    scheduleOverviewSync(null, true);
                else
                    syncAllVisibleRestBackdrops();
            }
        }),
        gsettings.connect('changed::blur-my-shell-auto-corner-radius', () => {
            updateAllCornerConfigs();
        }),
        gsettings.connect('changed::blur-my-shell-corner-radius', () => {
            updateAllCornerConfigs();
        }),
    ];
}

function teardownAll({ restoreBms = true, restoreOriginal = true } = {}) {
    if (gsettings) {
        for (const id of gsettingsSignalIds)
            gsettings.disconnect(id);
    }
    gsettingsSignalIds = [];
    gsettings = null;

    cancelDeferredWork();
    if (uiGroupDestroyId) {
        Main.layoutManager.uiGroup.disconnect(uiGroupDestroyId);
        uiGroupDestroyId = 0;
    }
    if (overviewShowingId) {
        Main.overview.disconnect(overviewShowingId);
        overviewShowingId = 0;
    }
    if (overviewHiddenId) {
        Main.overview.disconnect(overviewHiddenId);
        overviewHiddenId = 0;
    }
    disconnectRuntimeSignals();

    disableStaticSync({ restoreOriginal });
    disableOverview();
    disableDesktop({ restoreBms });
    disableCacheManager();
    disableBmsAdapter({ restoreBms });
    pendingDesktopResyncWindows = null;
    clearSnippets();
    clearSharedGeometry();
    fallbackTracker.resetAll();
    settingCompatFromTrip = false;
    host = null;
}

/**
 * Synchronously disconnect listeners, restore suppressed BMS actors, and free GPU resources.
 */
export function disable() {
    teardownAll();
}

/**
 * Return whether Blur my Shell compatibility is currently active.
 * @returns {boolean}
 */
export function isEnabled() {
    return gsettings !== null &&
        !fallbackTracker.isTripped() &&
        gsettings.get_boolean('blur-my-shell-compat');
}

/**
 * Return whether any tiled, floating, or Overview xray blur backdrops are currently tracked.
 * @returns {boolean}
 */
export function hasAnyBackdrops() {
    return hasAnyDesktopBackdrops() || hasAnyOverviewBackdrops();
}

/**
 * Update desktop, Overview, and BMS static blur caches when a Space switches
 * or finishes loading a background.
 * @param {object} space
 */
export function syncSpaceBackground(space) {
    syncSpaceBackgroundCache(space);
    redrawBackdropsForSpace(space);
    syncOverviewSpaceBackground(space);
    syncStaticSpaceBackground(space);
    syncRestBackdropsForSpace(space);
}

/**
 * Synchronize BMS Static Blur surfaces for `monitorIndex` when its active Space changes.
 * @param {number} monitorIndex
 */
export function syncActiveSpaceForMonitor(monitorIndex) {
    if (!isEnabled())
        return;
    syncStaticMonitor(monitorIndex);
    const activeSpace = host?.getActiveSpaceForMonitor(monitorIndex) ?? null;
    if (activeSpace)
        syncRestBackdropsForSpace(activeSpace);
}

/**
 * Update desktop, Overview, and BMS static blur caches when a Space moves to another monitor.
 * @param {object} space
 */
export function syncSpaceMonitor(space) {
    syncSpaceMonitorCache(space);
    if (space?.monitor)
        syncStaticMonitor(space.monitor.index);
    if (Main.overview.visible && isEnabled())
        scheduleOverviewSync(null, true);
}

/**
 * Destroy desktop, Overview, and BMS static sync references holding a Space's
 * Meta.Background before disposal.
 * @param {object} space
 */
export function destroySpaceCache(space) {
    destroySpaceCacheEntry(space);
    clearOverviewBackground(space?.metaBackground ?? null);
    clearStaticSyncBackground(space?.metaBackground ?? null);
}

export { hasLiveDynamicBlur } from './blur/bmsAdapter.js';
export { releaseSpaceCache } from './blur/blurCacheManager.js';
export {
    scheduleOverviewSyncForWorkspace,
    setOverviewBackdropEdgeFade,
} from './blur/blurOverview.js';
export {
    activateBackdrop,
    createOverlayBackdrop,
    deactivateBackdrop,
    destroyBackdrop,
    hasActiveBackdrop,
    prepareResizeSnapshot,
    restoreResizeSnapshot,
    syncBackdropSize,
    syncOverlayBackdropSize,
    syncRestBackdrop,
} from './blur/blurDesktop.js';
