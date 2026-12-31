/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    computeStaticBackgroundAction,
    isStaticBlurActorSynced,
    parseSharedBackgroundMonitorIndex,
    resolveStaticTargetBackground,
    shouldDetachStaticRecord,
} from './blurStaticSyncMath.js';

const BMS_OVERVIEW_BACKGROUNDS_NAME = 'bms-overview-backgrounds';
const BMS_PANEL_BACKGROUND_GROUP_NAME = 'bms-panel-backgroundgroup';

let callbacks = null;
/** @type {Map<object, object> | null} */
let trackedRecords = null;
/** @type {Map<object, { childAddedId: number, destroyId: number }> | null} */
let watchedActors = null;
/** @type {Array<{ obj: object, id: number }> | null} */
let shellSignals = null;
/** @type {Map<Gio.Settings, number> | null} */
let bmsSettingsSignals = null;
let pendingSyncLaterId = 0;
let pendingForceInvalidate = false;

function cancelPendingSync() {
    if (pendingSyncLaterId) {
        global.compositor.get_laters().remove(pendingSyncLaterId);
        pendingSyncLaterId = 0;
    }
    pendingForceInvalidate = false;
}

function disconnectMapSignals(signalMap) {
    if (!signalMap)
        return;
    for (const [obj, id] of [...signalMap])
        obj.disconnect(id);
    signalMap.clear();
}

function unwatchAllActors() {
    if (!watchedActors)
        return;
    for (const [actor, ids] of [...watchedActors]) {
        watchedActors.delete(actor);
        if (ids.childAddedId)
            actor.disconnect(ids.childAddedId);
        if (ids.destroyId)
            actor.disconnect(ids.destroyId);
    }
    watchedActors.clear();
}

function watchContainer(actor, predicate = null) {
    if (!watchedActors || !actor || watchedActors.has(actor))
        return;
    const entry = { childAddedId: 0, destroyId: 0 };
    entry.childAddedId = actor.connect('child-added', (_container, child) => {
        if (callbacks?.isEnabled() && (!predicate || predicate(child)))
            scheduleStaticSync();
    });
    entry.destroyId = actor.connect('destroy', () => {
        entry.childAddedId = 0;
        entry.destroyId = 0;
        watchedActors?.delete(actor);
    });
    watchedActors.set(actor, entry);
}

function watchBmsSettings(settingsObj, signalName) {
    if (!bmsSettingsSignals || !(settingsObj instanceof Gio.Settings) || bmsSettingsSignals.has(settingsObj))
        return;
    const id = settingsObj.connect(signalName, () => {
        if (callbacks?.isEnabled())
            scheduleStaticSync();
    });
    bmsSettingsSignals.set(settingsObj, id);
}

function ensureBmsWatchers(bms) {
    if (!bms || !watchedActors)
        return;
    watchContainer(bms._shared_backgrounds?.group ?? null);

    const overviewBlur = bms._overview_blur;
    if (overviewBlur?.enabled) {
        watchContainer(overviewBlur.panel_backdrop_group ?? null);
        watchContainer(overviewBlur.overview_background_group ?? null);
        watchContainer(overviewBlur.animation_background_group ?? null);
    }

    const bmsSettings = bms._settings;
    if (bmsSettings) {
        watchBmsSettings(bmsSettings.settings, 'changed::pipelines');
        watchBmsSettings(bmsSettings.applications?.settings, 'changed');
        watchBmsSettings(bmsSettings.panel?.settings, 'changed');
    }
}

function invalidateBmsPipelineEffects(pipeline) {
    if (Array.isArray(pipeline?.effects)) {
        for (const effect of pipeline.effects) {
            if (!effect)
                continue;
            if ('blurValid' in effect)
                effect.blurValid = false;
            effect.queue_repaint();
        }
    }
    pipeline?.actor?.queue_redraw();
}

function invalidateBmsTarget(record) {
    const bgActor = record.bgManager.backgroundActor;
    if (bgActor) {
        bgActor.queue_redraw();
        bgActor.get_parent()?.queue_redraw();
    }

    const { surfaceKind, sharedEntry, ownEntry, staticActor, panelActors } = record.spec;
    if (surfaceKind === 'shared' && sharedEntry) {
        invalidateBmsPipelineEffects(sharedEntry.pipeline);
        if (sharedEntry.capture) {
            sharedEntry.capture.valid = false;
            sharedEntry.capture.queue_repaint();
            sharedEntry.capture.get_actor()?.queue_redraw();
        }
        if (sharedEntry.views) {
            for (const view of sharedEntry.views)
                view.queue_redraw();
        }
        return;
    }

    if (ownEntry) {
        invalidateBmsPipelineEffects(ownEntry.pipeline);
        ownEntry.actor?.queue_redraw();
        staticActor?.queue_redraw();
        return;
    }

    if (surfaceKind === 'panel-overview') {
        record.ownerActor?.queue_redraw();
        panelActors?.widgets?.background?.queue_redraw();
        const dynamicPipeline = panelActors?.pipeline;
        if (typeof dynamicPipeline?.repaint_effect === 'function')
            dynamicPipeline.repaint_effect();
    }
}

function cleanupRecord(bgManager, restoreOriginal) {
    const record = trackedRecords?.get(bgManager);
    if (!record)
        return false;

    trackedRecords.delete(bgManager);
    if (record.changedId) {
        bgManager.disconnect(record.changedId);
        record.changedId = 0;
    }
    if (record.ownerDestroyId && record.ownerActor) {
        record.ownerActor.disconnect(record.ownerDestroyId);
        record.ownerDestroyId = 0;
    }

    if (restoreOriginal) {
        // Guard restoration against third-party BMS disposal ordering during teardown.
        try {
            const bgActor = bgManager.backgroundActor;
            if (bgActor && bgActor === record.bgActor && record.originalBg) {
                if (bgActor.content.background !== record.originalBg)
                    bgActor.content.set({ background: record.originalBg });
                invalidateBmsTarget(record);
            }
        } catch (error) {
            if (callbacks?.isEnabled())
                callbacks.onTrip(error);
        }
    }

    record.appliedBg = null;
    record.originalBg = null;
    record.bgActor = null;
    record.ownerActor = null;
    record.spec = null;
    return true;
}

function resolveTargetForSpec(spec) {
    return resolveStaticTargetBackground({
        surfaceKind: spec.surfaceKind,
        monitorIndex: spec.monitorIndex,
        activeMonitorBackground: callbacks?.getActiveSpaceForMonitor(spec.monitorIndex)?.metaBackground ?? null,
        windowSpaceBackground: spec.metaWindow
            ? (callbacks?.getSpaceForWindow(spec.metaWindow)?.metaBackground ?? null)
            : null,
        isOnAllWorkspaces: spec.metaWindow ? spec.metaWindow.is_on_all_workspaces() : false,
    });
}

function applyRecordTarget(record, forceInvalidate = false) {
    const bgActor = record.bgManager.backgroundActor;
    const content = bgActor?.content ?? null;
    if (!bgActor || !content)
        return false;

    if (record.bgActor !== bgActor) {
        record.bgActor = bgActor;
        record.originalBg = content.background;
        record.appliedBg = null;
    }

    const targetBg = resolveTargetForSpec(record.spec);
    const action = computeStaticBackgroundAction({
        currentBg: content.background,
        appliedBg: record.appliedBg,
        targetBg,
        forceInvalidate,
    });

    if (action === 'restore') {
        cleanupRecord(record.bgManager, true);
        return false;
    }
    if (action === 'apply') {
        content.set({ background: targetBg });
        record.appliedBg = targetBg;
        invalidateBmsTarget(record);
        return true;
    }
    if (action === 'invalidate') {
        invalidateBmsTarget(record);
        return true;
    }
    return Boolean(targetBg);
}

function syncTarget(bgManager, ownerActor, spec, forceInvalidate = false) {
    if (!trackedRecords || !bgManager || !ownerActor)
        return false;

    const bgActor = bgManager.backgroundActor;
    const content = bgActor?.content ?? null;
    if (!bgActor || !content)
        return false;

    let record = trackedRecords.get(bgManager);
    if (!record) {
        if (!resolveTargetForSpec(spec))
            return false;

        record = {
            bgManager,
            ownerActor,
            bgActor,
            originalBg: content.background,
            appliedBg: null,
            spec,
            changedId: 0,
            ownerDestroyId: 0,
        };
        record.changedId = bgManager.connect('changed', () => {
            if (!trackedRecords || trackedRecords.get(bgManager) !== record || !callbacks?.isEnabled())
                return;
            // Level 2 circuit breaker boundary guarding third-party BMS background swap callback.
            try {
                const nextActor = bgManager.backgroundActor;
                if (!nextActor?.content)
                    return;
                if (record.bgActor === nextActor && nextActor.content.background === record.appliedBg)
                    return;
                record.bgActor = nextActor;
                record.originalBg = nextActor.content.background;
                record.appliedBg = null;
                applyRecordTarget(record, true);
            } catch (error) {
                callbacks?.onTrip(error);
            }
        });
        record.ownerDestroyId = ownerActor.connect('destroy', () => {
            record.ownerDestroyId = 0;
            cleanupRecord(bgManager, false);
        });
        trackedRecords.set(bgManager, record);
    } else {
        record.spec = spec;
    }

    return applyRecordTarget(record, forceInvalidate);
}

function matchesMonitor(monitorIndex, filterMonitorIndex) {
    return filterMonitorIndex === null || monitorIndex === filterMonitorIndex;
}

function syncSharedEntry(key, sharedEntry, filterMonitorIndex, forceInvalidate) {
    if (!sharedEntry?.bgManager || !sharedEntry.holder)
        return;
    const monitorIndex = parseSharedBackgroundMonitorIndex(key, sharedEntry.bgManager._monitorIndex ?? null);
    if (monitorIndex === null)
        return;
    if (sharedEntry.views) {
        for (const view of sharedEntry.views)
            watchContainer(view);
    }
    if (matchesMonitor(monitorIndex, filterMonitorIndex)) {
        syncTarget(sharedEntry.bgManager, sharedEntry.holder, {
            surfaceKind: 'shared', monitorIndex, sharedEntry,
        }, forceInvalidate);
    }
}

function syncOwnStaticActor(staticActor, surfaceKind, monitorIndex, metaWindow, forceInvalidate) {
    if (!staticActor)
        return;
    watchContainer(staticActor);
    const ownEntry = staticActor.own ?? null;
    if (ownEntry?.bgManager && ownEntry.actor) {
        syncTarget(ownEntry.bgManager, ownEntry.actor, {
            surfaceKind, monitorIndex, metaWindow, ownEntry, staticActor,
        }, forceInvalidate);
    }
}

function syncMonitorScopedBmsSurfaces(bms, filterMonitorIndex, forceInvalidate) {
    const sharedMap = bms._shared_backgrounds?.backgrounds;
    if (sharedMap instanceof Map) {
        for (const [key, sharedEntry] of sharedMap)
            syncSharedEntry(key, sharedEntry, filterMonitorIndex, forceInvalidate);
    }

    const panelBlur = bms._panel_blur;
    if (panelBlur?.enabled && Array.isArray(panelBlur.actors_list)) {
        for (const actors of panelBlur.actors_list) {
            if (!actors)
                continue;
            const panelBox = actors.widgets?.panel_box ?? null;
            if (panelBox && panelBox !== Main.layoutManager.panelBox)
                watchContainer(panelBox, child => child.name === BMS_PANEL_BACKGROUND_GROUP_NAME);

            if (actors.static_blur) {
                const staticActor = actors.widgets?.background ?? null;
                const monitorIndex = staticActor?.monitorIndex ?? actors.monitor?.index ?? null;
                if (matchesMonitor(monitorIndex, filterMonitorIndex))
                    syncOwnStaticActor(staticActor, 'panel-own', monitorIndex, null, forceInvalidate);
            } else if (actors.overview_background?.manager && actors.overview_background.sharp) {
                const overviewBg = actors.overview_background;
                const monitorIndex = overviewBg.monitor?.index ?? actors.monitor?.index ?? null;
                if (matchesMonitor(monitorIndex, filterMonitorIndex)) {
                    syncTarget(overviewBg.manager, overviewBg.sharp, {
                        surfaceKind: 'panel-overview', monitorIndex, panelActors: actors,
                    }, forceInvalidate);
                }
            }
        }
    }

    const overviewBlur = bms._overview_blur;
    if (overviewBlur?.enabled) {
        for (const group of [overviewBlur.overview_background_group, overviewBlur.animation_background_group]) {
            if (!group)
                continue;
            for (const child of group.get_children()) {
                const monitorIndex = child.monitorIndex ?? null;
                if (matchesMonitor(monitorIndex, filterMonitorIndex))
                    syncOwnStaticActor(child, 'overview-own', monitorIndex, null, forceInvalidate);
            }
        }
    }

    const dashBlur = bms._dash_to_dock_blur;
    if (dashBlur?.enabled && dashBlur.is_static && Array.isArray(dashBlur.dashes)) {
        for (const dash of dashBlur.dashes) {
            const staticActor = dash?.background ?? null;
            const monitorIndex = staticActor?.monitorIndex ?? dash?.current_monitor_index ?? null;
            if (matchesMonitor(monitorIndex, filterMonitorIndex))
                syncOwnStaticActor(staticActor, 'dash-own', monitorIndex, null, forceInvalidate);
        }
    }
}

function collectAndSyncTargets({ filterMonitorIndex = null, filterSpace = null, forceInvalidate = false } = {}) {
    if (!callbacks?.isEnabled() || !trackedRecords)
        return;

    // Level 2 circuit breaker boundary guarding third-party BMS internal graph inspection.
    try {
        const bms = global.blur_my_shell;
        if (!bms)
            return;

        ensureBmsWatchers(bms);
        if (!filterSpace)
            syncMonitorScopedBmsSurfaces(bms, filterMonitorIndex, forceInvalidate);

        const appsBlur = bms._applications_blur;
        if (appsBlur?.enabled && appsBlur.meta_windows) {
            for (const metaWindow of appsBlur.meta_windows) {
                const staticActor = metaWindow?.blur_actor ?? null;
                if (!staticActor)
                    continue;
                if (staticActor.background || staticActor.own)
                    watchContainer(staticActor);
                if (!staticActor.own?.bgManager)
                    continue;

                const monitorIndex = staticActor.monitorIndex ?? metaWindow.get_monitor();
                if (filterSpace) {
                    const matchesSpace = metaWindow.is_on_all_workspaces()
                        ? monitorIndex === filterSpace.monitor?.index
                        : callbacks.getSpaceForWindow(metaWindow) === filterSpace;
                    if (!matchesSpace)
                        continue;
                } else if (!matchesMonitor(monitorIndex, filterMonitorIndex) &&
                    callbacks.getSpaceForWindow(metaWindow)?.monitor?.index !== filterMonitorIndex) {
                    continue;
                }

                syncOwnStaticActor(staticActor, 'app-own', monitorIndex, metaWindow, forceInvalidate);
            }
        }
    } catch (error) {
        callbacks?.onTrip(error);
    }
}

function isBgManagerSyncedTo(bgManager, targetBg) {
    const rec = trackedRecords?.get(bgManager);
    return Boolean(
        rec &&
        rec.appliedBg === targetBg &&
        bgManager.backgroundActor?.content?.background === targetBg
    );
}

export function scheduleStaticSync({ forceInvalidate = false } = {}) {
    if (!callbacks?.isEnabled() || !trackedRecords)
        return;
    if (forceInvalidate)
        pendingForceInvalidate = true;
    if (!pendingSyncLaterId) {
        pendingSyncLaterId = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            pendingSyncLaterId = 0;
            const invalidate = pendingForceInvalidate;
            pendingForceInvalidate = false;
            if (callbacks?.isEnabled() && trackedRecords)
                collectAndSyncTargets({ forceInvalidate: invalidate });
            return GLib.SOURCE_REMOVE;
        });
    }
}

export function activateStaticSync() {
    if (!callbacks?.isEnabled() || trackedRecords)
        return;

    trackedRecords = new Map();
    watchedActors = new Map();
    shellSignals = [];
    bmsSettingsSignals = new Map();
    pendingSyncLaterId = 0;
    pendingForceInvalidate = false;

    const connectShell = (obj, signal, handler) => shellSignals.push({ obj, id: obj.connect(signal, handler) });
    connectShell(Main.layoutManager, 'monitors-changed', () => scheduleStaticSync());
    connectShell(global.display, 'workareas-changed', () => scheduleStaticSync());
    connectShell(global.workspace_manager, 'active-workspace-changed', () => scheduleStaticSync());
    connectShell(Main.layoutManager.panelBox, 'child-added', (_box, child) => {
        if (child.name === BMS_PANEL_BACKGROUND_GROUP_NAME)
            scheduleStaticSync();
    });
    connectShell(Main.layoutManager.overviewGroup, 'child-added', (_group, child) => {
        if (child.name === BMS_OVERVIEW_BACKGROUNDS_NAME)
            scheduleStaticSync();
    });
    connectShell(global.window_group, 'child-added', () => scheduleStaticSync());

    collectAndSyncTargets();
}

export function deactivateStaticSync({ restoreOriginal = true } = {}) {
    cancelPendingSync();
    if (shellSignals) {
        for (const { obj, id } of shellSignals)
            obj.disconnect(id);
        shellSignals = null;
    }
    disconnectMapSignals(bmsSettingsSignals);
    bmsSettingsSignals = null;
    unwatchAllActors();
    watchedActors = null;

    if (trackedRecords) {
        for (const bgManager of [...trackedRecords.keys()])
            cleanupRecord(bgManager, restoreOriginal);
        trackedRecords.clear();
        trackedRecords = null;
    }
}

export function enableStaticSync(newCallbacks) {
    callbacks = newCallbacks;
    if (callbacks.isEnabled())
        activateStaticSync();
}

export function disableStaticSync({ restoreOriginal = true } = {}) {
    deactivateStaticSync({ restoreOriginal });
    callbacks = null;
}

export function handleBmsExtensionStateChanged() {
    if (!trackedRecords)
        return;

    cancelPendingSync();
    disconnectMapSignals(bmsSettingsSignals);
    unwatchAllActors();

    const sharedMap = global.blur_my_shell?._shared_backgrounds?.backgrounds ?? null;
    for (const [bgManager, record] of [...trackedRecords]) {
        if (!bgManager.backgroundActor)
            cleanupRecord(bgManager, false);
        else if (!global.blur_my_shell)
            cleanupRecord(bgManager, true);
        else if (record.spec.sharedEntry && !sharedMap?.has(record.spec.sharedEntry.key))
            cleanupRecord(bgManager, false);
    }

    if (callbacks?.isEnabled() && global.blur_my_shell) {
        collectAndSyncTargets();
        scheduleStaticSync();
    }
}

export function syncStaticMonitor(monitorIndex) {
    if (!callbacks?.isEnabled() || !trackedRecords)
        return;
    if (typeof monitorIndex !== 'number' || !Number.isInteger(monitorIndex) || monitorIndex < 0)
        return;
    collectAndSyncTargets({ filterMonitorIndex: monitorIndex });
}

export function syncStaticSpaceBackground(space) {
    if (!callbacks?.isEnabled() || !trackedRecords || !space)
        return;

    const monitorIndex = space.monitor?.index ?? null;
    const isActiveOnMonitor = monitorIndex !== null &&
        callbacks.getActiveSpaceForMonitor(monitorIndex) === space;

    if (isActiveOnMonitor)
        collectAndSyncTargets({ filterMonitorIndex: monitorIndex, forceInvalidate: true });
    else
        collectAndSyncTargets({ filterSpace: space, forceInvalidate: true });
}

export function clearStaticSyncBackground(metaBackground) {
    if (!trackedRecords || !metaBackground)
        return;

    let detachedAny = false;
    for (const [bgManager, record] of [...trackedRecords]) {
        const currentBg = bgManager.backgroundActor?.content?.background ?? null;
        if (shouldDetachStaticRecord({
            recordAppliedBg: record.appliedBg,
            recordCurrentBg: currentBg,
            targetBackground: metaBackground,
        })) {
            cleanupRecord(bgManager, true);
            detachedAny = true;
        }
    }

    if (detachedAny && callbacks?.isEnabled())
        scheduleStaticSync();
}

/**
 * Synchronously ensure a window's BMS `StaticBlur` actor is backed by `space.metaBackground`
 * and report whether native BMS rendering already covers it at rest.
 * @param {object} blurActor
 * @param {Meta.Window} metaWindow
 * @param {object} space
 * @returns {boolean}
 */
export function ensureStaticBlurActorSynced(blurActor, metaWindow, space) {
    if (!callbacks?.isEnabled() || !trackedRecords || !blurActor || !space?.metaBackground)
        return false;

    // Level 2 circuit breaker boundary guarding third-party BMS StaticBlur sync.
    try {
        const targetBg = space.metaBackground;
        watchContainer(blurActor);

        let hasSharedBg = false;
        let sharedBgSynced = false;
        let hasOwnBg = false;
        let ownBgSynced = false;

        const sharedEntry = blurActor.background ?? null;
        if (sharedEntry?.bgManager && sharedEntry.holder) {
            hasSharedBg = true;
            syncSharedEntry(sharedEntry.key, sharedEntry, null, false);
            sharedBgSynced = isBgManagerSyncedTo(sharedEntry.bgManager, targetBg);
        }

        const ownEntry = blurActor.own ?? null;
        if (ownEntry?.bgManager && ownEntry.actor) {
            hasOwnBg = true;
            syncOwnStaticActor(
                blurActor, 'app-own', blurActor.monitorIndex ?? metaWindow.get_monitor(), metaWindow, false
            );
            ownBgSynced = isBgManagerSyncedTo(ownEntry.bgManager, targetBg);
        }

        return isStaticBlurActorSynced({ hasSharedBg, sharedBgSynced, hasOwnBg, ownBgSynced });
    } catch (error) {
        callbacks?.onTrip(error);
        return false;
    }
}
