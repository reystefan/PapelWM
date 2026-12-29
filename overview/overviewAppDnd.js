import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Utils from '../core/utils.js';
import {
    canHandleOverviewAppDrop,
    createAppDropQueue,
} from './appDropQueue.js';

const SETTING_KEY = 'overview-app-drop-positioning';

let signals = null;
let extSettings = null;
let windowTracker = null;
let queue = null;
let activeAppDrag = null;
let host = null;

function isFeatureEnabled() {
    return Boolean(queue && extSettings && extSettings.get_boolean(SETTING_KEY));
}

function getLaunchableApp(source) {
    const app = source?.app;
    if (!(app instanceof Shell.App) || !app.can_open_new_window())
        return null;
    return app.get_id() ? app : null;
}

function clearWorkspaceFeedback(workspace, immediate) {
    const state = host?.getWorkspaceStates()?.get(workspace);
    if (!state)
        return;
    state._zoomFrozenValue = null;
    state.clearDragFeedback(immediate);
    state.syncMinimapInteractivity();
}

function isTargetSpaceValid(entry, spaces) {
    const space = entry.targetSpace;
    return Boolean(
        space?.workspace &&
        spaces.spaceOf(space.workspace) === space &&
        space.monitor &&
        Main.layoutManager.monitors.includes(space.monitor) &&
        space._populated
    );
}

/**
 * Enable positional dock/Dash app drops onto Overview workspace cards.
 * @param {object} extension
 * @param {object} hostCallbacks
 */
export function enable(extension, hostCallbacks) {
    host = hostCallbacks;
    extSettings = extension.getSettings();
    windowTracker = Shell.WindowTracker.get_default();
    queue = createAppDropQueue();
    activeAppDrag = null;
    signals = new Utils.Signals();

    signals.connect(extSettings, `changed::${SETTING_KEY}`, () => {
        if (!extSettings.get_boolean(SETTING_KEY)) {
            clearActiveDrag(true);
            queue.clear();
        }
    });

    signals.connect(Main.overview, 'item-drag-begin', (_overview, source) => {
        if (!isFeatureEnabled())
            return;
        const app = getLaunchableApp(source);
        if (!app)
            return;
        activeAppDrag = {
            app,
            appId: app.get_id(),
            source,
            currentWorkspace: null,
        };
    });

    signals.connect(Main.overview, 'item-drag-cancelled', () => clearActiveDrag(false));
    signals.connect(Main.overview, 'item-drag-end', () => clearActiveDrag(false));
}

/**
 * Synchronously disable app drop positioning and clear queued entries.
 */
export function disable() {
    clearActiveDrag(true);
    if (queue) {
        queue.clear();
        queue = null;
    }
    if (signals) {
        signals.destroy();
        signals = null;
    }
    windowTracker = null;
    extSettings = null;
    activeAppDrag = null;
    host = null;
}

export function isAppDragActive() {
    return Boolean(activeAppDrag);
}

export function getActiveAppDrag() {
    return activeAppDrag;
}

/**
 * Clear only the active drag and its visual feedback, preserving pending queued drops
 * so slow apps still land in their chosen slot after closing Overview.
 * @param {boolean} [immediate]
 */
export function clearActiveDrag(immediate = false) {
    if (!activeAppDrag)
        return;
    const prevWs = activeAppDrag.currentWorkspace;
    activeAppDrag = null;
    if (prevWs)
        clearWorkspaceFeedback(prevWs, immediate);
}

export function onDragMotionTargetChanged(hoveredWorkspace) {
    if (!activeAppDrag)
        return;
    if (activeAppDrag.currentWorkspace && activeAppDrag.currentWorkspace !== hoveredWorkspace) {
        clearWorkspaceFeedback(activeAppDrag.currentWorkspace, false);
        activeAppDrag.currentWorkspace = hoveredWorkspace;
    }
}

export function handleDragOver(workspace, source, _actor, _x, _y, _time) {
    if (!isFeatureEnabled())
        return null;
    const app = getLaunchableApp(source);
    if (!app)
        return null;

    const targetSpace = workspace.metaWorkspace
        ? host?.getSpaces()?.spaceOf(workspace.metaWorkspace)
        : null;
    if (!canHandleOverviewAppDrop({
        enabled: true,
        hasTargetSpace: Boolean(targetSpace),
        targetSpaceMonitorIndex: targetSpace?.monitor?.index,
        cardMonitorIndex: workspace.monitorIndex,
        isPaperStripCard: Boolean(host?.isPaperStripWorkspace(workspace)),
        onlyScratchInOverview: Boolean(host?.isOnlyScratchInOverview()),
    })) {
        if (activeAppDrag?.currentWorkspace)
            onDragMotionTargetChanged(null);
        return null;
    }

    const state = host.getOrCreateWorkspaceState(workspace);
    if (!state)
        return null;

    // Lazy-init supports third-party docks (e.g. Dash to Dock) that skip item-drag-begin.
    if (activeAppDrag?.currentWorkspace && activeAppDrag.currentWorkspace !== workspace)
        clearWorkspaceFeedback(activeAppDrag.currentWorkspace, false);
    if (!activeAppDrag || activeAppDrag.source !== source) {
        activeAppDrag = {
            app,
            appId: app.get_id(),
            source,
            currentWorkspace: workspace,
        };
    } else {
        activeAppDrag.currentWorkspace = workspace;
    }

    if (state._zoomFrozenValue === null)
        state._zoomFrozenValue = state.zoomFactor;
    state.syncMinimapInteractivity();

    const container = workspace._container;
    if (!container)
        return DND.DragMotionResult.NO_DROP;

    state.syncEmptyCardGeometry(targetSpace);
    const [stageX, stageY] = host.getPointerCoordsAndMods();
    const [ok, xWs, yWs] = container.transform_stage_point(stageX, stageY);
    if (!ok)
        return DND.DragMotionResult.NO_DROP;

    state.updateEdgeAutoScroll(xWs, stageX, stageY);
    const dropTarget = host.resolveDropTarget(state, xWs, yWs);
    state.setDropTarget(dropTarget);

    return dropTarget ? DND.DragMotionResult.COPY_DROP : DND.DragMotionResult.NO_DROP;
}

export function acceptDrop(workspace, source, actor, x, y, time, origAcceptDrop) {
    if (!isFeatureEnabled())
        return null;
    const app = getLaunchableApp(source);
    if (!app)
        return null;

    const targetSpace = workspace.metaWorkspace
        ? host?.getSpaces()?.spaceOf(workspace.metaWorkspace)
        : null;
    if (!canHandleOverviewAppDrop({
        enabled: true,
        hasTargetSpace: Boolean(targetSpace),
        targetSpaceMonitorIndex: targetSpace?.monitor?.index,
        cardMonitorIndex: workspace.monitorIndex,
        isPaperStripCard: Boolean(host?.isPaperStripWorkspace(workspace)),
        onlyScratchInOverview: Boolean(host?.isOnlyScratchInOverview()),
    })) {
        return null;
    }

    const state = host.getOrCreateWorkspaceState(workspace);
    if (!state)
        return null;

    state.syncEmptyCardGeometry(targetSpace);
    let resolvedTarget = state.dropTarget;
    if (!resolvedTarget && workspace._container) {
        const [stageX, stageY] = host.getPointerCoordsAndMods();
        const [ok, xWs, yWs] = workspace._container.transform_stage_point(stageX, stageY);
        if (ok)
            resolvedTarget = host.resolveDropTarget(state, xWs, yWs);
    }
    if (!resolvedTarget) {
        clearActiveDrag(false);
        return null;
    }

    const dropTarget = { ...resolvedTarget };
    if (activeAppDrag?.currentWorkspace && activeAppDrag.currentWorkspace !== workspace)
        clearWorkspaceFeedback(activeAppDrag.currentWorkspace, true);
    activeAppDrag = null;
    state._zoomFrozenValue = null;
    state.clearDragFeedback(true);
    state.syncMinimapInteractivity();

    const entry = queue.enqueue({
        appId: app.get_id(),
        targetSpace,
        dropTarget,
        nowUs: GLib.get_monotonic_time(),
    });

    const accepted = origAcceptDrop.call(workspace, source, actor, x, y, time);
    if (!accepted && entry)
        queue.removeEntry(entry);
    return accepted;
}

export function consumePendingAppDrop(metaWindow, spaces) {
    if (!isFeatureEnabled() || queue.size() === 0 || !windowTracker || !metaWindow || !spaces)
        return null;
    const app = windowTracker.get_window_app(metaWindow);
    const appId = app?.get_id();
    if (!appId)
        return null;

    return queue.consumeForApp({
        appId,
        nowUs: GLib.get_monotonic_time(),
        isEntryValid: entry => isTargetSpaceValid(entry, spaces),
    });
}
