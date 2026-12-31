import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';
import * as WorkspaceThumbnail from 'resource:///org/gnome/shell/ui/workspaceThumbnail.js';

import * as Settings from '../shared/settings.js';
import * as BlurCompat from '../core/blurCompat.js';
import * as Utils from '../core/utils.js';
import * as WindowState from '../core/windowState.js';
import { animationsAllowed } from '../niri/driver.js';
import { OverviewEdgeScrollIndicators } from './edgeScrollIndicators.js';
import * as MinimapTheme from './minimapTheme.js';
import * as OverviewAppDnd from './overviewAppDnd.js';
import * as OverviewBackground from './overviewBackground.js';
import * as OverviewResize from './overviewResize.js';
import * as OverviewSlotMotion from './overviewSlotMotion.js';
import * as OverviewWindowDnd from './overviewWindowDnd.js';
import {
    filterLiveWindowSlots,
    unlinkRemovedPreviewFromStack,
} from './overviewMotionMath.js';
import {
    COLUMN_PREVIEW_GAP_PX,
    STACK_PREVIEW_GAP_PX,
    resolveDropTarget as resolveDropTargetPure,
} from './dropTarget.js';
import { WorkspaceStripState } from './stripState.js';

export { COLUMN_PREVIEW_GAP_PX, STACK_PREVIEW_GAP_PX };

const OVERRIDE_SCOPE = 'overview-dnd';

let signals = null;
let extSettings = null;
let stSettings = null;
let reducedMotionSignalId = 0;
let enableAnimationsSignalId = 0;
let cursorTracker = null;

/** @type {Map<Workspace.Workspace, WorkspaceStripState> | null} */
let workspaceStates = null;

/** @type {OverviewEdgeScrollIndicators | null} */
let edgeScrollIndicators = null;

/** @type {Map<object, { windows: Set<Meta.Window>, destroyId: number }> | null} */
let pendingThumbnailAdds = null;
let thumbnailAfterUpdateId = 0;
let thumbnailFlushLaterId = 0;

/** @type {Map<object, { laterId: number, destroyId: number }> | null} */
let pendingThumbnailPositions = null;

let host = null;

/**
 * Inject runtime host callbacks so `overview/` stays acyclic from `tiling/` and `shell/`.
 * @param {object} callbacks
 */
export function setHost(callbacks) {
    host = callbacks;
}

const stripHost = {
    invalidateStripSlots: (workspace, rebuildTopology = false) => invalidateStripSlots(workspace, rebuildTopology),
    getSpaceForWorkspace: metaWorkspace => host?.getSpaces()?.spaceOf(metaWorkspace) ?? null,
    laterAdd: (laterType, cb) => Utils.later_add(laterType, cb),
    isPaperStripLayout: layoutManager => isPaperStripLayout(layoutManager),
    isDragActive: () => Boolean(OverviewWindowDnd.getActiveDrag() || OverviewAppDnd.isAppDragActive()),
    getActiveDrag: () => OverviewWindowDnd.getActiveDrag() ?? OverviewAppDnd.getActiveAppDrag(),
    getPointerCoordsAndMods: () => getPointerCoordsAndMods(),
    getMinimapPalette: () => MinimapTheme.getPalette(),
    onWorkspaceDestroyed: ws => {
        workspaceStates?.delete(ws);
        edgeScrollIndicators?.onWorkspaceDestroyed(ws);
    },
};

function onDragStarted(preferredWorkspace = null) {
    edgeScrollIndicators?.onDragStarted(preferredWorkspace);
}

function onDragEnded(immediate = false) {
    edgeScrollIndicators?.onDragEnded(immediate);
}

function handleDragMotionEdgeScroll(dragEvent) {
    return Boolean(edgeScrollIndicators?.handleDragMotion(dragEvent));
}

function isPointerInActiveEdgeScrollZone() {
    return Boolean(edgeScrollIndicators?.isPointerInActiveZone());
}

function getActiveEdgeScrollWorkspace() {
    return edgeScrollIndicators?.getActiveWorkspace() ?? null;
}

/**
 * Evaluate whether Overview strip animations are permitted under GNOME Shell 51 settings.
 * @returns {boolean}
 */
export function shouldAnimate() {
    return animationsAllowed();
}

/**
 * Read pointer coordinates and modifier mask via Meta.CursorTracker (GNOME Shell 51).
 */
function getPointerCoordsAndMods() {
    const tracker = cursorTracker ?? global.backend.get_cursor_tracker();
    const [point, mods] = tracker.get_pointer();
    if (point)
        return [point.x, point.y, mods ?? 0];
    return global.get_pointer();
}

function isPaperStripLayout(layoutManager) {
    return Boolean(layoutManager?._layoutStrategy?.isPaperStripLayout);
}

function isPaperStripWorkspace(workspace) {
    const lm = workspace?._container?.layout_manager;
    if (isPaperStripLayout(lm))
        return true;
    if (lm?._layoutStrategy)
        return false;
    return Boolean(
        extSettings &&
        !extSettings.get_boolean('only-scratch-in-overview') &&
        workspace?.metaWorkspace &&
        host?.getSpaces()?.spaceOf(workspace.metaWorkspace)?.monitor?.index === workspace.monitorIndex
    );
}

/**
 * Resolves a pointer position inside workspace._container into an adaptive column-insert
 * or vertical-stack drop target with 12 px spatial hysteresis and anchor window references.
 */
export function resolveDropTarget(state, xWs, yWs) {
    return resolveDropTargetPure(state, xWs, yWs, {
        windowGap: Settings.prefs?.window_gap ?? 16,
        verticalMargin: Settings.prefs?.vertical_margin ?? 0,
    });
}

export function getOrCreateWorkspaceState(workspace) {
    if (!workspaceStates || !workspace)
        return null;
    let state = workspaceStates.get(workspace);
    if (!state) {
        state = new WorkspaceStripState(workspace, stripHost);
        workspaceStates.set(workspace, state);
    }
    return state;
}

export function getStateForLayout(layoutManager) {
    if (!workspaceStates || !layoutManager)
        return null;
    const container = layoutManager._container;
    const ws = container?.get_parent();
    if (ws && ws instanceof Workspace.Workspace)
        return getOrCreateWorkspaceState(ws);

    for (const [workspace, state] of workspaceStates) {
        if (workspace?._container?.layout_manager === layoutManager)
            return state;
    }
    return null;
}

export function getActiveDraggedWindow() {
    return OverviewWindowDnd.getActiveDraggedWindow();
}

export function getActiveDraggedPreview() {
    return OverviewWindowDnd.getActiveDraggedPreview();
}

export function consumePendingInterDrop(metaWindow, targetSpace) {
    return OverviewWindowDnd.consumePendingInterDrop(metaWindow, targetSpace);
}

export function consumePendingAppDrop(metaWindow, spaces) {
    return OverviewAppDnd.consumePendingAppDrop(metaWindow, spaces);
}

export function notifySpaceTopologyChanged(space, metaWindow = null) {
    if (!workspaceStates || !space || Main.overview.closing)
        return;
    const currentDrag = stripHost.getActiveDrag();
    for (const [ws, state] of workspaceStates) {
        if (state.metaWorkspace === space.workspace && state.monitorIndex === space.monitor?.index) {
            if (!currentDrag || currentDrag.currentWorkspace !== ws) {
                if (metaWindow)
                    state.requestEnsureWindow(metaWindow);
                if (!shouldAnimate())
                    state.scrollInitialized = false;
            }
            invalidateStripSlots(ws, true);
        }
    }
}

export function animateOverviewLayoutResize(metaWindow, space, targetW, targetH, options = {}) {
    return OverviewResize.animateOverviewLayoutResize(metaWindow, space, targetW, targetH, options);
}

export function isWindowResizingInOverview(metaWindow) {
    return OverviewResize.isResizingWindow(metaWindow);
}

export function cancelOverviewResize(metaWindow) {
    OverviewResize.finishForWindow(metaWindow, { rebuildTopology: false });
}

export function syncOverviewBackgrounds() {
    OverviewBackground.syncAllCards();
}

export function syncSpaceBackground(space) {
    OverviewBackground.syncSpaceBackground(space);
}

export function clearSpaceBackground(space) {
    OverviewBackground.clearSpaceBackground(space);
}

function collectOverviewContainers() {
    const workspaces = [];
    const thumbnails = [];
    const controls = Main.overview?._overview?._controls;
    if (!controls)
        return { workspaces, thumbnails };

    if (Array.isArray(controls._thumbnailsBox?._thumbnails))
        thumbnails.push(...controls._thumbnailsBox._thumbnails);

    const views = controls._workspacesDisplay?._workspacesViews;
    if (Array.isArray(views)) {
        for (const view of views) {
            if (!view)
                continue;
            if (Array.isArray(view._workspaces))
                workspaces.push(...view._workspaces);
            else if (view._workspacesView) {
                if (Array.isArray(view._workspacesView._workspaces))
                    workspaces.push(...view._workspacesView._workspaces);
                else if (view._workspacesView._workspace)
                    workspaces.push(view._workspacesView._workspace);
            }
            if (Array.isArray(view._thumbnails?._thumbnails))
                thumbnails.push(...view._thumbnails._thumbnails);
        }
    }

    return { workspaces, thumbnails };
}

function clearPendingThumbnailPositions() {
    if (!pendingThumbnailPositions)
        return;
    for (const [clone, rec] of pendingThumbnailPositions) {
        if (rec.laterId)
            Utils.later_remove(rec.laterId);
        if (rec.destroyId)
            clone.disconnect(rec.destroyId);
    }
    pendingThumbnailPositions.clear();
}

function scheduleThumbnailClonePositionSync(clone, orig) {
    let rec = pendingThumbnailPositions.get(clone);
    if (rec) {
        if (rec.laterId) {
            Utils.later_remove(rec.laterId);
            rec.laterId = 0;
        }
    } else {
        rec = { laterId: 0, destroyId: 0 };
        rec.destroyId = clone.connect('destroy', () => {
            if (rec.laterId) {
                Utils.later_remove(rec.laterId);
                rec.laterId = 0;
            }
            rec.destroyId = 0;
            pendingThumbnailPositions.delete(clone);
        });
        pendingThumbnailPositions.set(clone, rec);
    }

    // Hidden MetaWindowActors are allocated lazily by Clutter.Clone inside
    // WorkspaceThumbnail allocation; defer set_position out of allocate().
    rec.laterId = Utils.later_add(Meta.LaterType.BEFORE_REDRAW, () => {
        rec.laterId = 0;
        if (rec.destroyId) {
            clone.disconnect(rec.destroyId);
            rec.destroyId = 0;
        }
        pendingThumbnailPositions.delete(clone);
        if (clone.realWindow && !clone.realWindow.is_destroyed())
            orig.call(clone);
        return GLib.SOURCE_REMOVE;
    });
}

function clearPendingThumbnailAdds() {
    if (thumbnailAfterUpdateId) {
        global.stage.disconnect(thumbnailAfterUpdateId);
        thumbnailAfterUpdateId = 0;
    }
    if (thumbnailFlushLaterId) {
        Utils.later_remove(thumbnailFlushLaterId);
        thumbnailFlushLaterId = 0;
    }
    if (pendingThumbnailAdds) {
        for (const [thumb, entry] of pendingThumbnailAdds) {
            if (entry.destroyId)
                thumb.disconnect(entry.destroyId);
        }
        pendingThumbnailAdds.clear();
    }
}

function clearPendingThumbnailSync() {
    clearPendingThumbnailPositions();
    clearPendingThumbnailAdds();
}

function flushPendingThumbnailAdds() {
    thumbnailFlushLaterId = 0;
    if (!pendingThumbnailAdds || pendingThumbnailAdds.size === 0)
        return;

    if (!Main.overview.visible || Main.overview.closing) {
        clearPendingThumbnailAdds();
        return;
    }

    const entries = [...pendingThumbnailAdds.entries()];
    pendingThumbnailAdds.clear();

    for (const [thumb, entry] of entries) {
        if (entry.destroyId) {
            thumb.disconnect(entry.destroyId);
            entry.destroyId = 0;
        }
        if (thumb._removed)
            continue;
        for (const metaWindow of entry.windows) {
            if (WindowState.isUnmanaging(metaWindow) || !metaWindow.get_compositor_private())
                continue;
            thumb._doAddWindow(metaWindow);
        }
    }
}

function queueThumbnailWindowAdd(thumb, metaWindow) {
    if (!pendingThumbnailAdds)
        return;

    let entry = pendingThumbnailAdds.get(thumb);
    if (!entry) {
        entry = { windows: new Set(), destroyId: 0 };
        entry.destroyId = thumb.connect('destroy', () => {
            entry.destroyId = 0;
            pendingThumbnailAdds.delete(thumb);
        });
        pendingThumbnailAdds.set(thumb, entry);
    }
    entry.windows.add(metaWindow);

    // Sibling frame moves invalidate thumbnail allocation; wait for the next
    // stage update + idle so WorkspaceThumbnail._doAddWindow runs after relayout.
    if (thumbnailFlushLaterId) {
        Utils.later_remove(thumbnailFlushLaterId);
        thumbnailFlushLaterId = 0;
    }
    if (thumbnailAfterUpdateId) {
        global.stage.disconnect(thumbnailAfterUpdateId);
        thumbnailAfterUpdateId = 0;
    }
    thumbnailAfterUpdateId = global.stage.connect('after-update', () => {
        global.stage.disconnect(thumbnailAfterUpdateId);
        thumbnailAfterUpdateId = 0;
        if (thumbnailFlushLaterId) {
            Utils.later_remove(thumbnailFlushLaterId);
            thumbnailFlushLaterId = 0;
        }
        thumbnailFlushLaterId = Utils.later_add(Meta.LaterType.IDLE, () => {
            flushPendingThumbnailAdds();
            return GLib.SOURCE_REMOVE;
        });
    });
}

/**
 * Synchronize a newly created or inserted window into active Overview Workspace cards,
 * WorkspaceThumbnails, and PaperWM strip state so it spawns visibly inside Overview
 * and auto-scrolls the strip to reveal it.
 * @param {import('../tiling/tiling.js').Space | null} space
 * @param {Meta.Window} metaWindow
 */
export function syncWindowAddedToOverview(space, metaWindow) {
    if (!Main.overview.visible || Main.overview.closing || !metaWindow || WindowState.isUnmanaging(metaWindow))
        return;

    const metaWorkspace = space?.workspace ?? metaWindow.get_workspace();
    const monitorIndex = space?.monitor?.index ?? metaWindow.get_monitor();
    if (!metaWorkspace)
        return;

    const { workspaces, thumbnails } = collectOverviewContainers();

    for (const ws of workspaces) {
        if (!ws || ws.monitorIndex !== monitorIndex)
            continue;
        if (ws.metaWorkspace !== metaWorkspace && ws.metaWorkspace !== null)
            continue;

        ws._doAddWindow(metaWindow);

        if (space && ws.metaWorkspace === space.workspace && ws.monitorIndex === space.monitor?.index) {
            const lm = ws._container?.layout_manager;
            if (workspaceStates && lm && (isPaperStripLayout(lm) || !lm._layoutStrategy)) {
                const state = getOrCreateWorkspaceState(ws);
                const currentDrag = stripHost.getActiveDrag();
                if (state && (!currentDrag || currentDrag.currentWorkspace !== ws)) {
                    state.requestEnsureWindow(metaWindow);
                    if (!shouldAnimate())
                        state.scrollInitialized = false;
                }
            }
            invalidateStripSlots(ws, true);
        }
    }

    for (const thumb of thumbnails) {
        if (!thumb || thumb._removed)
            continue;
        if (thumb.metaWorkspace !== metaWorkspace || thumb.monitorIndex !== monitorIndex)
            continue;
        if (thumb.mapped && !thumb.has_allocation())
            queueThumbnailWindowAdd(thumb, metaWindow);
        else
            thumb._doAddWindow(metaWindow);
    }

    if (space)
        notifySpaceTopologyChanged(space, metaWindow);
}

/**
 * Slot invalidation: clears _lastBox without touching _needsLayout on scroll/shift frames,
 * and marks _layout = null + _needsLayout = true when topology changed.
 */
export function invalidateStripSlots(workspace, rebuildTopology = false) {
    const lm = workspace?._container?.layout_manager;
    if (!lm)
        return;
    if (rebuildTopology) {
        if (lm.layout_frozen &&
            (isPaperStripLayout(lm) || !lm._layoutStrategy) &&
            !Main.overview.closing &&
            !Main.overview.animationInProgress) {
            lm.layout_frozen = false;
        }
        if (isPaperStripLayout(lm) && lm._workarea) {
            if (!stripHost.isDragActive() &&
                Main.overview.visible && !Main.overview.closing &&
                !Main.overview.animationInProgress && shouldAnimate()) {
                OverviewSlotMotion.captureWorkspaceSnapshot(workspace);
            }
            if (OverviewResize.hasResizingPreviewInWorkspace(workspace) ||
                OverviewSlotMotion.hasActiveOrPendingForWorkspace(workspace)) {
                lm._layout = lm._createBestLayout(lm._workarea);
                lm._needsLayout = false;
            } else {
                lm._layout = null;
                lm._needsLayout = true;
            }
        } else {
            lm._layout = null;
            lm._needsLayout = true;
        }
        lm._lastBox = null;
        lm.layout_changed();
        return;
    } else if (!lm._layoutStrategy || !lm._layout) {
        return;
    }
    lm._lastBox = null;
    lm.layout_changed();
}

function installPrototypeOverride(cls, methodName, fnFactory, scope = OVERRIDE_SCOPE) {
    if (!host)
        return;
    const savedOrig = cls.prototype[methodName];
    host.registerOverridePrototype(cls, methodName, fnFactory(savedOrig), scope);
    host.enableOverride(cls.prototype, methodName);
}

function connectSettingsSignals() {
    for (const key of [
        'overview-adaptive-zoom',
        'overview-min-zoom',
        'overview-edge-fade',
        'overview-show-minimap',
    ]) {
        signals.connect(extSettings, `changed::${key}`, () => {
            if (!Main.overview.visible || !workspaceStates)
                return;
            for (const [ws, st] of workspaceStates) {
                if (key === 'overview-adaptive-zoom' || key === 'overview-min-zoom')
                    st._userZoom = null;
                invalidateStripSlots(ws, false);
            }
        });
    }

    stSettings = St.Settings.get();
    const onMotionSettingChanged = () => {
        if (!shouldAnimate()) {
            OverviewResize.finishAll({ rebuildTopology: true });
            OverviewSlotMotion.finishAll();
            edgeScrollIndicators?.settleMotionNow();
            if (workspaceStates) {
                for (const st of workspaceStates.values())
                    st.settleMotionNow();
            }
        }
    };
    reducedMotionSignalId = stSettings.connect('notify::reduced-motion', onMotionSettingChanged);
    enableAnimationsSignalId = stSettings.connect('notify::enable-animations', onMotionSettingChanged);
}

function consumeNeedsLayoutIfAnimated(layoutManager) {
    if (!workspaceStates || !layoutManager || !layoutManager._needsLayout ||
        !layoutManager._workarea || !isPaperStripLayout(layoutManager)) {
        return;
    }
    const container = layoutManager._container;
    if (!container)
        return;
    // Look up without getStateForLayout() so teardown removeWindow() calls never resurrect dead workspaces.
    let ws = null;
    for (const [candidate] of workspaceStates) {
        if (candidate?._container === container) {
            ws = candidate;
            break;
        }
    }
    if (!ws || (!OverviewResize.hasResizingPreviewInWorkspace(ws) &&
        !OverviewSlotMotion.hasActiveOrPendingForWorkspace(ws))) {
        return;
    }
    layoutManager._layout = layoutManager._createBestLayout(layoutManager._workarea);
    layoutManager._needsLayout = false;
    layoutManager._lastBox = null;
    layoutManager.layout_changed();
}

function registerLayoutOverrides() {
    // Intercept _getWindowSlots (GJS ignores post-registerClass vfunc_allocate overrides)
    installPrototypeOverride(Workspace.WorkspaceLayout, '_getWindowSlots', savedOrig => function(containerBox) {
        const orig = host?.getSavedPrototype(Workspace.WorkspaceLayout, '_getWindowSlots') ?? savedOrig;
        const ws = this._container?.get_parent();
        // Leave non-Workspace subclasses (e.g. ScreenshotUI's UIWindowSelectorLayout, which never populates _windows) untouched
        if (!workspaceStates || !(ws instanceof Workspace.Workspace))
            return orig.call(this, containerBox);

        if (isPaperStripLayout(this) && this._layout && containerBox) {
            const rawBox = {
                x1: containerBox.x1,
                y1: containerBox.y1,
                x2: containerBox.x2,
                y2: containerBox.y2,
            };
            const availArea = {
                x: containerBox.x1,
                y: containerBox.y1,
                width: containerBox.get_width(),
                height: containerBox.get_height(),
            };
            const slots = filterLiveWindowSlots(
                this._layoutStrategy.computeWindowSlots(this._layout, availArea),
                this._windows
            );
            for (const slot of slots) {
                const preview = slot[4];
                if ((OverviewResize.isResizingPreview(preview) || OverviewSlotMotion.isAnimatingPreview(preview)) &&
                    this._windows.get(preview).currentTransition) {
                    preview.remove_transition('allocation');
                }
            }
            const state = getOrCreateWorkspaceState(ws);
            state.syncOverviewClip(rawBox);
            BlurCompat.scheduleOverviewSyncForWorkspace(ws, slots);
            state.syncEdgeFades(slots);
            state.syncPreviewSizeListeners(slots);
            state.scheduleMinimapSync();
            if (stripHost.isDragActive())
                edgeScrollIndicators?.scheduleSync(ws);
            if (state.hasPendingDropTarget())
                state.schedulePendingDropSync();
            state.flushPendingEnsureWindow();
            return slots;
        }

        const slots = filterLiveWindowSlots(orig.call(this, containerBox), this._windows);
        if (Main.overview.visible)
            BlurCompat.scheduleOverviewSyncForWorkspace(ws, slots);
        return slots;
    });

    // syncStacking() and removeWindow() set _needsLayout = true after our rebuild, which
    // would otherwise trigger a competing native 200 ms animateAllocation transition on Frame 0.
    for (const methodName of ['syncStacking', 'removeWindow']) {
        installPrototypeOverride(Workspace.WorkspaceLayout, methodName, savedOrig => function(...args) {
            const orig = host?.getSavedPrototype(Workspace.WorkspaceLayout, methodName) ?? savedOrig;
            if (methodName === 'removeWindow' && workspaceStates && args[0]) {
                OverviewResize.finishForPreview(args[0], { rebuildTopology: false });
                OverviewSlotMotion.finishForPreview(args[0]);
                unlinkRemovedPreviewFromStack(this._windows, args[0]);
            }
            const result = orig.apply(this, args);
            if (workspaceStates && Main.overview.visible && !Main.overview.closing)
                consumeNeedsLayoutIfAnimated(this);
            return result;
        });
    }

    installPrototypeOverride(WorkspaceThumbnail.WindowClone, '_onPositionChanged', savedOrig => function() {
        const orig = host?.getSavedPrototype(WorkspaceThumbnail.WindowClone, '_onPositionChanged') ?? savedOrig;
        if (!pendingThumbnailPositions || !this.mapped || !this.get_parent()) {
            orig.call(this);
            return;
        }
        if (this.x === this.realWindow.x && this.y === this.realWindow.y)
            return;
        scheduleThumbnailClonePositionSync(this, orig);
    });
}

function registerOverviewLifecycleSignals() {
    signals.connect(Main.overview, 'window-drag-end', () => OverviewWindowDnd.clearAllDragStates(false));
    signals.connect(Main.overview, 'window-drag-cancelled', () => OverviewWindowDnd.clearAllDragStates(false));

    signals.connect(Main.overview, 'showing', () => {
        if (!workspaceStates)
            return;
        for (const state of workspaceStates.values()) {
            state.scrollInitialized = false;
            state._userScrolled = false;
            state._zoomInitialized = false;
            state._userZoom = null;
            state.unfreezeZoom();
            state.resetZoomBounds();
            state.resetScrollGestureState();
        }
    });

    signals.connect(Main.overview, 'shown', () => {
        if (!workspaceStates)
            return;
        for (const [ws, state] of workspaceStates) {
            if (!state._userScrolled &&
                (!state.scrollInitialized || !state._zoomInitialized ||
                 state._pendingEnsureWindow || state._followWindow)) {
                invalidateStripSlots(ws, false);
            }
        }
        OverviewAppDnd.onOverviewShown();
    });

    signals.connect(Main.overview, 'hiding', () => {
        clearPendingThumbnailSync();
        onDragEnded(true);
        OverviewResize.finishAll({ fromHiding: true });
        OverviewSlotMotion.finishAll();
        OverviewWindowDnd.clearAllDragStates(true);
        OverviewAppDnd.onOverviewHiding();
        if (!workspaceStates)
            return;
        for (const state of workspaceStates.values()) {
            state.stopScroll();
            state.stopZoom();
            state.clearFollowWindow();
            state.resetScrollGestureState();
            const space = host?.getSpaces()?.spaceOf(state.metaWorkspace);
            if (space && space.monitor?.index === state.monitorIndex) {
                if (state._userScrolled) {
                    if (state.zoomFactor >= 0.999) {
                        const desiredTargetX = -Math.round(state.scrollX);
                        space.targetX = desiredTargetX;
                        space.cloneContainer.x = desiredTargetX;
                        if (!space.selectedWindow || !space.isFullyVisible(space.selectedWindow)) {
                            const best = space.findBestVisibleWindow();
                            if (best)
                                space.selectedWindow = best;
                        }
                        if (space.selectedWindow)
                            WindowState.setOverviewFocusOverride(space, space.selectedWindow);
                    } else {
                        const best = state.findCenterColumnWindow(space);
                        if (best) {
                            space.selectedWindow = best;
                            WindowState.setOverviewFocusOverride(space, best);
                            host?.ensureViewport(best, space, { force: true, animate: false });
                        }
                    }
                }
                space.syncWindowFrames();
            }
            state._userScrolled = false;
        }
    });

    signals.connect(Main.overview, 'hidden', () => {
        clearPendingThumbnailSync();
        onDragEnded(true);
        OverviewResize.finishAll({ fromHiding: true });
        OverviewSlotMotion.finishAll();
        OverviewWindowDnd.clearAllDragStates(true);
        OverviewAppDnd.onOverviewHidden();
        OverviewWindowDnd.clearPendingInterDrop();
        if (!workspaceStates)
            return;
        for (const state of workspaceStates.values()) {
            state.stopScroll();
            state.stopZoom();
            state.clearFollowWindow();
            state.resetScrollGestureState();
            state._userScrolled = false;
            state._userZoom = null;
            state._zoomInitialized = false;
            state.unfreezeZoom();
            state.resetZoomBounds();
            state.clearAllEdgeFades();
            state.clearPreviewSizeListeners();
            state.hideMinimap();
            state.clearOverviewClip();
            state.scrollInitialized = false;
        }
    });
}

export function enable(extension) {
    signals = new Utils.Signals();
    extSettings = extension.getSettings();
    workspaceStates = new Map();
    pendingThumbnailAdds = new Map();
    pendingThumbnailPositions = new Map();
    cursorTracker = global.backend.get_cursor_tracker();

    MinimapTheme.enable(palette => {
        edgeScrollIndicators?.applyTheme(palette);
        if (!workspaceStates)
            return;
        for (const state of workspaceStates.values())
            state.applyMinimapTheme();
    }, extension.dir.get_child('stylesheet.css'));
    edgeScrollIndicators = new OverviewEdgeScrollIndicators({
        getWorkspaceStates: () => workspaceStates,
        getSpaceForWorkspace: metaWorkspace => host?.getSpaces()?.spaceOf(metaWorkspace) ?? null,
        isPaperStripWorkspace,
        isDragActive: () => stripHost.isDragActive(),
        getPointerCoordsAndMods,
        getMinimapPalette: () => MinimapTheme.getPalette(),
        laterAdd: (laterType, cb) => Utils.later_add(laterType, cb),
    });
    OverviewBackground.enable({
        getSpaceForWorkspace: metaWorkspace => host?.getSpaces()?.spaceOf(metaWorkspace) ?? null,
        getActiveSpaceForMonitor: monitorIndex =>
            host?.getSpaces()?.getVisibleSpaceForMonitorIndex(monitorIndex) ?? null,
        registerOverridePrototype: (cls, name, override, scope) =>
            host?.registerOverridePrototype(cls, name, override, scope),
        enableOverride: (proto, name) => host?.enableOverride(proto, name),
        getSavedPrototype: (cls, name) => host?.getSavedPrototype(cls, name),
        unregisterScope: scope => host?.unregisterScope(scope),
    });
    OverviewSlotMotion.setHost({ invalidateStripSlots });
    OverviewSlotMotion.enable();
    OverviewResize.setHost({
        getWorkspaceStates: () => workspaceStates,
        invalidateStripSlots,
        isPaperStripLayout,
        getActiveDrag: () => OverviewWindowDnd.getActiveDrag(),
        saveFullscreenFrame: (mw, tiled) => host?.saveFullscreenFrame(mw, tiled),
        clampTargetRect: (mw, w, h) => host?.clampTargetRect(mw, w, h) ?? [Math.round(w), Math.round(h)],
    });
    OverviewResize.enable();
    OverviewAppDnd.enable(extension, {
        getSpaces: () => host?.getSpaces() ?? null,
        getOrCreateWorkspaceState,
        getWorkspaceStates: () => workspaceStates,
        isPaperStripWorkspace,
        getPointerCoordsAndMods,
        resolveDropTarget,
        isOnlyScratchInOverview: () => extSettings.get_boolean('only-scratch-in-overview'),
        onDragStarted,
        onDragEnded,
    });
    OverviewWindowDnd.enable({
        getSpaces: () => host?.getSpaces() ?? null,
        ensureViewport: (mw, space, options) => host?.ensureViewport(mw, space, options),
        isScratchWindow: mw => Boolean(host?.isScratchWindow(mw)),
        unmakeScratch: mw => host?.unmakeScratch(mw),
        getWorkspaceStates: () => workspaceStates,
        getOrCreateWorkspaceState,
        isPaperStripLayout,
        isPaperStripWorkspace,
        isOnlyScratchInOverview: () => extSettings.get_boolean('only-scratch-in-overview'),
        shouldAnimate,
        getPointerCoordsAndMods,
        resolveDropTarget,
        invalidateStripSlots,
        installPrototypeOverride,
        getSavedPrototype: (cls, name) => host?.getSavedPrototype(cls, name),
        unregisterScope: scope => host?.unregisterScope(scope),
        onDragStarted,
        onDragEnded,
        handleDragMotionEdgeScroll,
        isPointerInActiveEdgeScrollZone,
        getActiveEdgeScrollWorkspace,
    });

    connectSettingsSignals();
    registerLayoutOverrides();
    registerOverviewLifecycleSignals();
}

/**
 * Synchronous disable required by GNOME Shell 51: removes DND monitor, cancels active
 * NiriAnimator tracks and Clutter.Timelines, destroys indicators, and unregisters overrides.
 */
export function disable() {
    clearPendingThumbnailSync();
    pendingThumbnailAdds = null;
    pendingThumbnailPositions = null;
    OverviewWindowDnd.disable();
    OverviewAppDnd.disable();
    OverviewResize.disable();
    OverviewSlotMotion.disable();
    OverviewBackground.disable();
    if (edgeScrollIndicators) {
        edgeScrollIndicators.destroy();
        edgeScrollIndicators = null;
    }
    MinimapTheme.disable();

    if (stSettings) {
        if (reducedMotionSignalId !== 0) {
            stSettings.disconnect(reducedMotionSignalId);
            reducedMotionSignalId = 0;
        }
        if (enableAnimationsSignalId !== 0) {
            stSettings.disconnect(enableAnimationsSignalId);
            enableAnimationsSignalId = 0;
        }
        stSettings = null;
    }

    if (signals) {
        signals.destroy();
        signals = null;
    }

    if (workspaceStates) {
        for (const state of workspaceStates.values())
            state.destroy(true);
        workspaceStates.clear();
        workspaceStates = null;
    }

    host?.unregisterScope(OVERRIDE_SCOPE);

    host = null;
    extSettings = null;
    cursorTracker = null;
}
