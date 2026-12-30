/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';

import {
    matchesOverviewCardSpace,
    selectOverviewCardBackground,
} from './overviewBackgroundMath.js';

const OVERRIDE_SCOPE = 'overview-background';

let host = null;
let overviewShowingId = 0;

/**
 * @typedef {{
 *   workspace: Workspace.Workspace,
 *   wsBackground: Workspace.WorkspaceBackground,
 *   bgManager: object,
 *   bgActor: object,
 *   originalBg: object,
 *   appliedBg: object | null,
 *   changedId: number,
 *   destroyId: number,
 * }} TrackedCardBackground
 */

/** @type {Map<object, TrackedCardBackground> | null} */
let trackedBackgrounds = null;

function collectOverviewWorkspaces() {
    const workspaces = [];
    const views = Main.overview._overview?._controls?._workspacesDisplay?._workspacesViews;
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

function cleanupRecord(wsBackground, restoreOriginal) {
    const record = trackedBackgrounds?.get(wsBackground);
    if (!record)
        return false;

    trackedBackgrounds.delete(wsBackground);

    if (record.changedId) {
        record.bgManager.disconnect(record.changedId);
        record.changedId = 0;
    }
    if (restoreOriginal && record.destroyId) {
        wsBackground.disconnect(record.destroyId);
        record.destroyId = 0;
    } else {
        record.destroyId = 0;
    }

    if (restoreOriginal) {
        const bgActor = record.bgManager.backgroundActor;
        if (bgActor && bgActor === record.bgActor && record.originalBg) {
            bgActor.content.set({ background: record.originalBg });
            bgActor.queue_redraw();
        }
    }
    return true;
}

function syncWorkspaceCard(workspace, { excludeSpace = null, overrideSpace = null } = {}) {
    if (!trackedBackgrounds || !workspace)
        return false;

    const wsBackground = workspace._background;
    const bgManager = wsBackground?._bgManager;
    const bgActor = bgManager?.backgroundActor;
    if (!wsBackground || !bgManager || !bgActor)
        return false;

    const metaWorkspace = workspace.metaWorkspace ?? null;
    const wsSpace = metaWorkspace
        ? (overrideSpace && overrideSpace.workspace === metaWorkspace
            ? overrideSpace
            : (host?.getSpaceForWorkspace(metaWorkspace) ?? null))
        : null;
    const monitorSpace = host?.getActiveSpaceForMonitor(workspace.monitorIndex) ?? null;

    const targetBg = selectOverviewCardBackground({
        metaWorkspace,
        workspaceSpaceBg: wsSpace && wsSpace !== excludeSpace ? wsSpace.metaBackground : null,
        monitorActiveSpaceBg: monitorSpace && monitorSpace !== excludeSpace ? monitorSpace.metaBackground : null,
    });

    if (!targetBg)
        return cleanupRecord(wsBackground, true);

    let record = trackedBackgrounds.get(wsBackground);
    if (!record) {
        record = {
            workspace,
            wsBackground,
            bgManager,
            bgActor,
            originalBg: bgActor.content.background,
            appliedBg: null,
            changedId: 0,
            destroyId: 0,
        };
        record.changedId = bgManager.connect('changed', () => {
            if (!trackedBackgrounds || trackedBackgrounds.get(wsBackground) !== record)
                return;
            const nextActor = bgManager.backgroundActor;
            if (!nextActor)
                return;
            record.bgActor = nextActor;
            record.originalBg = nextActor.content.background;
            record.appliedBg = null;
            syncWorkspaceCard(workspace);
        });
        record.destroyId = wsBackground.connect('destroy', () => {
            cleanupRecord(wsBackground, false);
        });
        trackedBackgrounds.set(wsBackground, record);
    } else if (record.bgActor !== bgActor) {
        record.bgActor = bgActor;
        record.originalBg = bgActor.content.background;
        record.appliedBg = null;
    }

    if (record.appliedBg === targetBg && bgActor.content.background === targetBg) {
        bgActor.queue_redraw();
        return false;
    }

    bgActor.content.set({ background: targetBg });
    record.appliedBg = targetBg;
    bgActor.queue_redraw();
    return true;
}

/**
 * Synchronize every live Overview Workspace card against PapelWM Spaces.
 */
export function syncAllCards() {
    if (!trackedBackgrounds)
        return;
    for (const workspace of collectOverviewWorkspaces())
        syncWorkspaceCard(workspace);
}

/**
 * Synchronize Overview cards whose workspace or monitor matches `space`.
 * @param {object} space
 */
export function syncSpaceBackground(space) {
    if (!trackedBackgrounds || !space)
        return;

    const spaceDesc = {
        workspace: space.workspace ?? null,
        monitorIndex: space.monitor?.index ?? null,
    };
    for (const workspace of collectOverviewWorkspaces()) {
        if (matchesOverviewCardSpace(workspace, spaceDesc))
            syncWorkspaceCard(workspace, { overrideSpace: space });
    }
}

/**
 * Detach any Overview card currently referencing `space.metaBackground` before
 * `space.destroy()` disposes that background.
 * @param {object} space
 */
export function clearSpaceBackground(space) {
    if (!trackedBackgrounds || !space)
        return;

    const spaceBg = space.metaBackground ?? null;
    const spaceDesc = {
        workspace: space.workspace ?? null,
        monitorIndex: space.monitor?.index ?? null,
    };
    for (const record of [...trackedBackgrounds.values()]) {
        if ((spaceBg && record.appliedBg === spaceBg) ||
            matchesOverviewCardSpace(record.workspace, spaceDesc)) {
            syncWorkspaceCard(record.workspace, { excludeSpace: space });
        }
    }
}

/**
 * Enable reversible per-workspace background synchronization on Overview cards.
 * @param {{
 *   getSpaceForWorkspace: (metaWorkspace: object) => object | null,
 *   getActiveSpaceForMonitor: (monitorIndex: number) => object | null,
 *   registerOverridePrototype: Function,
 *   enableOverride: Function,
 *   getSavedPrototype: Function,
 *   unregisterScope: Function,
 * }} callbacks
 */
export function enable(callbacks) {
    host = callbacks;
    trackedBackgrounds = new Map();

    const savedInit = Workspace.Workspace.prototype._init;
    host.registerOverridePrototype(
        Workspace.Workspace,
        '_init',
        function(metaWorkspace, monitorIndex, overviewAdjustment) {
            const orig = host?.getSavedPrototype(Workspace.Workspace, '_init') ?? savedInit;
            orig.call(this, metaWorkspace, monitorIndex, overviewAdjustment);
            if (trackedBackgrounds)
                syncWorkspaceCard(this);
        },
        OVERRIDE_SCOPE
    );
    host.enableOverride(Workspace.Workspace.prototype, '_init');

    overviewShowingId = Main.overview.connect('showing', () => syncAllCards());
    syncAllCards();
}

/**
 * Synchronously restore native GNOME backgrounds on all live Overview cards
 * and unregister prototype overrides.
 */
export function disable() {
    if (overviewShowingId) {
        Main.overview.disconnect(overviewShowingId);
        overviewShowingId = 0;
    }

    if (trackedBackgrounds) {
        for (const wsBackground of [...trackedBackgrounds.keys()])
            cleanupRecord(wsBackground, true);
        trackedBackgrounds.clear();
        trackedBackgrounds = null;
    }

    host?.unregisterScope(OVERRIDE_SCOPE);
    host = null;
}
