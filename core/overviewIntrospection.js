/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

/**
 * Centralized GNOME Shell 51 Overview tree introspection helpers.
 *
 * GNOME Shell 51 exposes no public API to enumerate active Overview Workspace
 * instances, per-monitor WorkspacesView containers, or Thumbnail boxes. Keeping
 * private `_workspacesViews` traversal in one module simplifies maintenance
 * across GNOME Shell upgrades.
 */

import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

function appendViewWorkspaces(view, workspaces) {
    if (Array.isArray(view._workspaces)) {
        workspaces.push(...view._workspaces);
    } else if (view._workspacesView) {
        if (Array.isArray(view._workspacesView._workspaces))
            workspaces.push(...view._workspacesView._workspaces);
        else if (view._workspacesView._workspace)
            workspaces.push(view._workspacesView._workspace);
    }
}

/**
 * Return the current Overview `_workspacesViews` array (or an empty array when
 * the Overview hierarchy is not initialized).
 *
 * @returns {object[]}
 */
export function getOverviewWorkspacesViews() {
    const views = Main.overview._overview?._controls?._workspacesDisplay?._workspacesViews;
    return Array.isArray(views) ? views : [];
}

/**
 * Collect all active Overview `Workspace` actors across primary and secondary
 * monitors.
 *
 * @returns {object[]}
 */
export function collectOverviewWorkspaces() {
    const workspaces = [];
    for (const view of getOverviewWorkspacesViews()) {
        if (view)
            appendViewWorkspaces(view, workspaces);
    }
    return workspaces;
}

/**
 * Collect all active Overview `Workspace` actors and `WorkspaceThumbnail`
 * instances across primary and secondary monitors.
 *
 * @returns {{ workspaces: object[], thumbnails: object[] }}
 */
export function collectOverviewContainers() {
    const workspaces = [];
    const thumbnails = [];
    const controls = Main.overview._overview?._controls;
    if (!controls)
        return { workspaces, thumbnails };

    if (Array.isArray(controls._thumbnailsBox?._thumbnails))
        thumbnails.push(...controls._thumbnailsBox._thumbnails);

    for (const view of getOverviewWorkspacesViews()) {
        if (!view)
            continue;
        appendViewWorkspaces(view, workspaces);
        if (Array.isArray(view._thumbnails?._thumbnails))
            thumbnails.push(...view._thumbnails._thumbnails);
    }

    return { workspaces, thumbnails };
}

/**
 * Find the active Overview `Workspace` actor for `monitorIndex` and whether
 * adjacent horizontal workspaces exist on its left/right edges.
 *
 * @param {number} monitorIndex
 * @returns {{ workspace: object, hasLeftNeighbor: boolean, hasRightNeighbor: boolean } | null}
 */
export function findActiveOverviewWorkspaceForMonitor(monitorIndex) {
    for (const view of getOverviewWorkspacesViews()) {
        if (!view || view._monitorIndex !== monitorIndex)
            continue;
        const wsView = view._workspacesView ?? view;
        const workspace = wsView.getActiveWorkspace();
        if (!workspace || workspace.monitorIndex !== monitorIndex)
            continue;

        let hasLeftNeighbor = false;
        let hasRightNeighbor = false;
        if (Array.isArray(wsView._workspaces) && wsView._workspaces.length > 1) {
            const vertical = global.workspace_manager.layout_rows === -1;
            if (!vertical) {
                const idx = wsView._workspaces.indexOf(workspace);
                const hasPrev = idx > 0;
                const hasNext = idx >= 0 && idx < wsView._workspaces.length - 1;
                const rtl = wsView.text_direction === Clutter.TextDirection.RTL;
                hasLeftNeighbor = rtl ? hasNext : hasPrev;
                hasRightNeighbor = rtl ? hasPrev : hasNext;
            }
        }

        return { workspace, hasLeftNeighbor, hasRightNeighbor };
    }
    return null;
}
