import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Utils from '../../core/utils.js';
import { animationsAllowed } from '../../motion/driver.js';
import {
    canHandleOverviewAppDrop,
    createAppDropQueue,
} from './appDropQueue.js';
import * as OverviewSlotMotion from '../overviewSlotMotion.js';

const SETTING_KEY = 'overview-app-drop-positioning';

let signals = null;
let extSettings = null;
let windowTracker = null;
let queue = null;
let activeAppDrag = null;
let expirationTimerId = 0;
let host = null;

function isFeatureEnabled() {
    return Boolean(host && queue && extSettings && extSettings.get_boolean(SETTING_KEY));
}

function getLaunchableApp(source) {
    const app = source?.app;
    if (!(app instanceof Shell.App) || !app.can_open_new_window())
        return null;
    return app.get_id() ? app : null;
}

function clearWorkspaceFeedback(workspace, immediate) {
    if (!host)
        return;
    const state = host.getWorkspaceStates()?.get(workspace);
    if (!state)
        return;
    state.unfreezeZoom();
    state.clearDragFeedback(immediate);
    state.syncMinimapInteractivity();
}

function clearExpirationTimer() {
    if (expirationTimerId !== 0) {
        GLib.Source.remove(expirationTimerId);
        expirationTimerId = 0;
    }
}

function clearAllPendingHolds(immediate) {
    const workspaceStates = host?.getWorkspaceStates();
    if (!workspaceStates)
        return;
    for (const state of workspaceStates.values())
        state.clearPendingDrop(immediate);
}

function syncPendingHoldForSpace(targetSpace, {
    immediate = false,
    captureSnapshot = false,
    nowUs = GLib.get_monotonic_time(),
} = {}) {
    const workspaceStates = host?.getWorkspaceStates();
    if (!workspaceStates || !targetSpace)
        return;

    const latest = isFeatureEnabled()
        ? queue.peekLatestForSpace(targetSpace, nowUs)
        : null;
    const showPending = Boolean(latest && Main.overview.visible && !Main.overview.closing);

    for (const [ws, state] of workspaceStates) {
        if (state.metaWorkspace !== targetSpace.workspace ||
            state.monitorIndex !== targetSpace.monitor?.index) {
            continue;
        }

        if (captureSnapshot &&
            state.hasPendingDropTarget() &&
            Main.overview.visible &&
            !Main.overview.closing &&
            !Main.overview.animationInProgress &&
            animationsAllowed()) {
            OverviewSlotMotion.captureWorkspaceSnapshot(ws);
        }

        if (showPending) {
            if (captureSnapshot) {
                state.clearPendingDrop(true);
                state.setPendingDropTarget(latest.dropTarget, { deferSync: true });
            } else {
                state.setPendingDropTarget(latest.dropTarget, { immediate });
            }
        } else {
            state.clearPendingDrop(immediate);
        }
    }
}

function syncAllPendingHolds({ immediate = false, nowUs = GLib.get_monotonic_time() } = {}) {
    const workspaceStates = host?.getWorkspaceStates();
    if (!workspaceStates)
        return;

    const spaces = host?.getSpaces();
    const canShow = Boolean(
        isFeatureEnabled() &&
        spaces &&
        Main.overview.visible &&
        !Main.overview.closing
    );

    for (const [ws, state] of workspaceStates) {
        if (!canShow) {
            state.clearPendingDrop(immediate);
            continue;
        }
        const space = state.metaWorkspace ? spaces.spaceOf(state.metaWorkspace) : null;
        const validCard = Boolean(
            space &&
            space.monitor?.index === state.monitorIndex &&
            isTargetSpaceValid({ targetSpace: space }, spaces) &&
            host.isPaperStripWorkspace(ws)
        );
        const latest = validCard ? queue.peekLatestForSpace(space, nowUs) : null;
        if (latest)
            state.setPendingDropTarget(latest.dropTarget, { immediate });
        else
            state.clearPendingDrop(immediate);
    }
}

function syncExpirationTimer(nowUs = GLib.get_monotonic_time()) {
    if (expirationTimerId !== 0) {
        GLib.Source.remove(expirationTimerId);
        expirationTimerId = 0;
    }
    if (!isFeatureEnabled() || !Main.overview.visible || Main.overview.closing)
        return;
    const delayMs = queue.getNextExpirationDelayMs(nowUs);
    if (delayMs === null)
        return;
    expirationTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
        expirationTimerId = 0;
        const currentUs = GLib.get_monotonic_time();
        queue?.pruneExpired(currentUs);
        syncAllPendingHolds({ immediate: false, nowUs: currentUs });
        syncExpirationTimer(currentUs);
        return GLib.SOURCE_REMOVE;
    });
}

function resolveAppDropContext(workspace, source, { clearOnReject = false } = {}) {
    if (!isFeatureEnabled())
        return null;
    const app = getLaunchableApp(source);
    if (!app)
        return null;

    const targetSpace = workspace.metaWorkspace
        ? host.getSpaces()?.spaceOf(workspace.metaWorkspace)
        : null;
    if (!canHandleOverviewAppDrop({
        enabled: true,
        hasTargetSpace: Boolean(targetSpace),
        targetSpaceMonitorIndex: targetSpace?.monitor?.index,
        cardMonitorIndex: workspace.monitorIndex,
        isPaperStripCard: host.isPaperStripWorkspace(workspace),
        onlyScratchInOverview: host.isOnlyScratchInOverview(),
    })) {
        if (clearOnReject && activeAppDrag?.currentWorkspace)
            onDragMotionTargetChanged(null);
        return null;
    }

    const state = host.getOrCreateWorkspaceState(workspace);
    if (!state)
        return null;

    return { app, targetSpace, state };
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
            clearExpirationTimer();
            clearActiveDrag(true);
            clearAllPendingHolds(true);
            queue.clear();
        }
    });

    signals.connect(extSettings, 'changed::only-scratch-in-overview', () => {
        if (extSettings.get_boolean('only-scratch-in-overview')) {
            clearExpirationTimer();
            clearActiveDrag(true);
            clearAllPendingHolds(true);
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
        host.onDragStarted(null);
    });

    signals.connect(Main.overview, 'item-drag-cancelled', () => clearActiveDrag(false));
    signals.connect(Main.overview, 'item-drag-end', () => clearActiveDrag(false));
}

/**
 * Synchronously disable app drop positioning and clear queued entries.
 */
export function disable() {
    clearExpirationTimer();
    clearActiveDrag(true);
    clearAllPendingHolds(true);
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

export function onOverviewShown() {
    if (!isFeatureEnabled() || queue.size() === 0)
        return;
    const nowUs = GLib.get_monotonic_time();
    syncAllPendingHolds({ immediate: false, nowUs });
    syncExpirationTimer(nowUs);
}

export function onOverviewHiding() {
    clearExpirationTimer();
    const workspaceStates = host?.getWorkspaceStates();
    if (!workspaceStates)
        return;
    for (const state of workspaceStates.values())
        state.pausePendingDropForOverviewClose();
}

export function onOverviewHidden() {
    clearExpirationTimer();
    clearAllPendingHolds(true);
}

export function isAppDragActive() {
    return Boolean(activeAppDrag);
}

export function getActiveAppDrag() {
    return activeAppDrag;
}

export function clearCurrentWorkspace() {
    if (activeAppDrag)
        activeAppDrag.currentWorkspace = null;
}

/**
 * Lazily initialize app drag state from a DND drag source (for docks that skip item-drag-begin).
 * @param {object} source
 * @returns {boolean}
 */
export function ensureAppDragFromSource(source) {
    if (!isFeatureEnabled())
        return false;
    const app = getLaunchableApp(source);
    if (!app)
        return false;
    if (!activeAppDrag || activeAppDrag.source !== source) {
        activeAppDrag = {
            app,
            appId: app.get_id(),
            source,
            currentWorkspace: null,
        };
    }
    return true;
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
    host?.onDragEnded(immediate);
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
    const ctx = resolveAppDropContext(workspace, source, { clearOnReject: true });
    if (!ctx)
        return null;
    const { app, targetSpace, state } = ctx;

    // Lazy-init supports third-party docks (e.g. Dash to Dock) that skip item-drag-begin.
    if (activeAppDrag?.currentWorkspace && activeAppDrag.currentWorkspace !== workspace)
        clearWorkspaceFeedback(activeAppDrag.currentWorkspace, false);
    const isNewDrag = !activeAppDrag || activeAppDrag.source !== source;
    if (isNewDrag) {
        activeAppDrag = {
            app,
            appId: app.get_id(),
            source,
            currentWorkspace: workspace,
        };
        host.onDragStarted(workspace);
    } else {
        activeAppDrag.currentWorkspace = workspace;
    }

    state.freezeZoom();
    state.syncMinimapInteractivity();

    const container = workspace._container;
    if (!container)
        return DND.DragMotionResult.NO_DROP;

    state.syncEmptyCardGeometry(targetSpace);
    const [stageX, stageY] = host.getPointerCoordsAndMods();
    const [ok, xWs, yWs] = container.transform_stage_point(stageX, stageY);
    if (!ok)
        return DND.DragMotionResult.NO_DROP;

    const dropTarget = host.resolveDropTarget(state, xWs, yWs);
    state.setDropTarget(dropTarget);

    return dropTarget ? DND.DragMotionResult.COPY_DROP : DND.DragMotionResult.NO_DROP;
}

export function acceptDrop(workspace, source, actor, x, y, time, origAcceptDrop) {
    const ctx = resolveAppDropContext(workspace, source);
    if (!ctx)
        return null;
    const { app, targetSpace, state } = ctx;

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
        clearWorkspaceFeedback(activeAppDrag.currentWorkspace, false);
    activeAppDrag = null;
    host.onDragEnded(false);
    state.unfreezeZoom();
    state.syncMinimapInteractivity();

    const nowUs = GLib.get_monotonic_time();
    const entry = queue.enqueue({
        appId: app.get_id(),
        targetSpace,
        dropTarget,
        nowUs,
    });

    const accepted = origAcceptDrop.call(workspace, source, actor, x, y, time);
    if (!accepted) {
        if (entry)
            queue.removeEntry(entry);
        state.clearDragFeedback(false);
        syncExpirationTimer(nowUs);
        return false;
    }

    const latest = queue.peekLatestForSpace(targetSpace, nowUs);
    if (latest && Main.overview.visible && !Main.overview.closing)
        state.setPendingDropTarget(latest.dropTarget, { fromDragDrop: true });
    else
        state.clearDragFeedback(false);

    syncExpirationTimer(nowUs);
    return true;
}

export function consumePendingAppDrop(metaWindow, spaces) {
    if (!isFeatureEnabled() || queue.size() === 0 || !windowTracker || !metaWindow || !spaces)
        return null;
    const app = windowTracker.get_window_app(metaWindow);
    const appId = app?.get_id();
    if (!appId)
        return null;

    const nowUs = GLib.get_monotonic_time();
    const result = queue.consumeForApp({
        appId,
        nowUs,
        isEntryValid: entry => isTargetSpaceValid(entry, spaces),
    });
    if (result) {
        syncPendingHoldForSpace(result.targetSpace, {
            immediate: true,
            captureSnapshot: true,
            nowUs,
        });
        syncExpirationTimer(nowUs);
    }
    return result;
}
