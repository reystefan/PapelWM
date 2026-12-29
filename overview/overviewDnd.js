import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as WindowPreview from 'resource:///org/gnome/shell/ui/windowPreview.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';
import * as WorkspaceThumbnail from 'resource:///org/gnome/shell/ui/workspaceThumbnail.js';

import * as Settings from '../shared/settings.js';
import * as BlurCompat from '../core/blurCompat.js';
import * as Utils from '../core/utils.js';
import * as WindowState from '../core/windowState.js';
import { animationsAllowed } from '../niri/driver.js';
import * as OverviewAppDnd from './overviewAppDnd.js';
import * as OverviewResize from './overviewResize.js';
import * as OverviewSlotMotion from './overviewSlotMotion.js';
import {
    filterLiveWindowSlots,
    unlinkRemovedPreviewFromStack,
} from './overviewMotionMath.js';
import {
    COLUMN_PREVIEW_GAP_PX,
    STACK_PREVIEW_GAP_PX,
    isMismatchedMonitorWorkspaceCard,
    isSameWorkspaceDrop,
    resolveDropTarget as resolveDropTargetPure,
} from './dropTarget.js';
import { WorkspaceStripState } from './stripState.js';

export { COLUMN_PREVIEW_GAP_PX, STACK_PREVIEW_GAP_PX };

const PENDING_INTER_DROP_TTL_US = 1_500_000; // 1.5 s lazy expiration via GLib.get_monotonic_time()

let signals = null;
let extSettings = null;
let stSettings = null;
let reducedMotionSignalId = 0;
let enableAnimationsSignalId = 0;
let cursorTracker = null;
let dragMonitor = null;
let activeDrag = null;
let pendingInterDrop = null;

/** @type {Map<Workspace.Workspace, WorkspaceStripState>} */
let workspaceStates = null;

let host = null;

/**
 * Inject runtime host callbacks so `overview/` stays acyclic from `tiling/` and `shell/`.
 * @param {object} callbacks
 */
export function setHost(callbacks) {
    host = callbacks;
}

const OVERRIDE_SCOPE = 'overview-dnd';

const stripHost = {
    invalidateStripSlots: (workspace, rebuildTopology = false) => invalidateStripSlots(workspace, rebuildTopology),
    getSpaceForWorkspace: metaWorkspace => host?.getSpaces()?.spaceOf(metaWorkspace) ?? null,
    laterAdd: (laterType, cb) => Utils.later_add(laterType, cb),
    isPaperStripLayout: layoutManager => isPaperStripLayout(layoutManager),
    isDragActive: () => Boolean(activeDrag || OverviewAppDnd.isAppDragActive()),
    getActiveDrag: () => activeDrag ?? OverviewAppDnd.getActiveAppDrag(),
    getPointerCoordsAndMods: () => getPointerCoordsAndMods(),
    onWorkspaceDestroyed: ws => workspaceStates?.delete(ws),
};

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
        !extSettings?.get_boolean('only-scratch-in-overview') &&
        workspace?.metaWorkspace &&
        host?.getSpaces()?.spaceOf(workspace.metaWorkspace)?.monitor?.index === workspace.monitorIndex
    );
}

function isDraggablePaperWindow(metaWindow) {
    if (!metaWindow)
        return false;
    if (metaWindow.window_type !== Meta.WindowType.NORMAL)
        return false;
    if (metaWindow.is_on_all_workspaces() && !host?.isScratchWindow(metaWindow))
        return false;
    return true;
}

function findAncestorWorkspace(actor) {
    let cur = actor;
    while (cur) {
        if (cur instanceof Workspace.Workspace)
            return cur;
        if (cur._delegate instanceof Workspace.Workspace)
            return cur._delegate;
        cur = cur.get_parent();
    }
    return null;
}

function captureDroppedPreviewRect(container, preview) {
    if (!container || !preview || preview.get_parent() === container)
        return null;
    const [stageX, stageY] = preview.get_transformed_position();
    const [stageW, stageH] = preview.get_transformed_size();
    if (!Number.isFinite(stageX) || !Number.isFinite(stageY) ||
        !Number.isFinite(stageW) || !Number.isFinite(stageH) ||
        stageW <= 0 || stageH <= 0) {
        return null;
    }
    const [ok1, x1, y1] = container.transform_stage_point(stageX, stageY);
    const [ok2, x2, y2] = container.transform_stage_point(stageX + stageW, stageY + stageH);
    if (!ok1 || !ok2)
        return null;
    const width = x2 - x1;
    const height = y2 - y1;
    if (!Number.isFinite(x1) || !Number.isFinite(y1) ||
        !Number.isFinite(width) || !Number.isFinite(height) ||
        width <= 0 || height <= 0) {
        return null;
    }
    return { x: x1, y: y1, width, height, anchorCenter: true };
}

/**
 * Reparents WindowPreview back into workspace._container before returning true from acceptDrop,
 * preventing DND._dragActorDropped (with restoreOnSuccess: true) from snapping it back to its old slot.
 */
function restoreWindowPreviewToContainer(workspace, source, actor) {
    const container = workspace?._container;
    const preview = source instanceof Clutter.Actor ? source : actor;
    if (!container || !preview)
        return;

    const currentParent = preview.get_parent();
    if (currentParent && currentParent !== container) {
        currentParent.remove_child(preview);
        container.add_child(preview);
    } else if (!currentParent) {
        container.add_child(preview);
    }

    preview.remove_all_transitions();
    preview.set_scale(1, 1);
    preview.set_pivot_point(0, 0);
    preview.set_translation(0, 0, 0);
    preview.fixed_position_set = false;
    preview.set_width(-1);
    preview.set_height(-1);
    preview.opacity = 255;
    preview.reactive = true;
    preview.show();
}

function clearAllDragStates(immediate = false) {
    OverviewAppDnd.clearActiveDrag(immediate);
    const prevSourceWs = activeDrag?.sourceWorkspace ?? null;
    let hasStateToClear = Boolean(activeDrag);
    if (!hasStateToClear && workspaceStates) {
        for (const state of workspaceStates.values()) {
            if (state.dropTarget || state.windowOffsets.size > 0 || state._zoomFrozenValue !== null) {
                hasStateToClear = true;
                break;
            }
        }
    }
    if (!hasStateToClear)
        return;

    activeDrag = null;
    if (workspaceStates) {
        for (const state of workspaceStates.values()) {
            state._zoomFrozenValue = null;
            state.clearDragFeedback(immediate);
            state.syncMinimapInteractivity();
        }
    }
    if (prevSourceWs && workspaceStates?.has(prevSourceWs))
        invalidateStripSlots(prevSourceWs, true);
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
    return activeDrag?.metaWindow ?? null;
}

export function getActiveDraggedPreview() {
    return activeDrag?.preview ?? null;
}

/**
 * Lazy-TTL consumption of an inter-workspace drop target recorded by acceptDrop().
 */
export function consumePendingInterDrop(metaWindow, targetSpace) {
    if (!pendingInterDrop)
        return null;
    const nowUs = GLib.get_monotonic_time();
    if (nowUs - pendingInterDrop.createdUs > PENDING_INTER_DROP_TTL_US) {
        pendingInterDrop = null;
        return null;
    }
    if (pendingInterDrop.metaWindow === metaWindow &&
        pendingInterDrop.targetSpace === targetSpace) {
        const dropTarget = pendingInterDrop.dropTarget;
        pendingInterDrop = null;
        return dropTarget;
    }
    return null;
}

export function consumePendingAppDrop(metaWindow, spaces) {
    return OverviewAppDnd.consumePendingAppDrop(metaWindow, spaces);
}

export function notifySpaceTopologyChanged(space, metaWindow = null) {
    if (!workspaceStates || !space || Main.overview.closing)
        return;
    const currentDrag = activeDrag ?? OverviewAppDnd.getActiveAppDrag();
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
                const currentDrag = activeDrag ?? OverviewAppDnd.getActiveAppDrag();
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
        if (thumb.metaWorkspace === metaWorkspace && thumb.monitorIndex === monitorIndex)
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
            if (!activeDrag && !OverviewAppDnd.isAppDragActive() &&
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

function installPrototypeOverride(cls, methodName, fnFactory) {
    const savedOrig = cls?.prototype?.[methodName];
    if (typeof savedOrig !== 'function' || !host)
        return;
    host.registerOverridePrototype(cls, methodName, fnFactory(savedOrig), OVERRIDE_SCOPE);
    host.enableOverride(cls.prototype, methodName);
}

function connectSettingsSignals(_extension) {
    const extSettings = _extension?.getSettings();
    if (extSettings) {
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
    }

    stSettings = St.Settings.get();
    if (stSettings) {
        const onMotionSettingChanged = () => {
            if (!shouldAnimate()) {
                OverviewResize.finishAll({ rebuildTopology: true });
                OverviewSlotMotion.finishAll();
                if (workspaceStates) {
                    for (const st of workspaceStates.values())
                        st.settleMotionNow();
                }
            }
        };
        reducedMotionSignalId = stSettings.connect('notify::reduced-motion', onMotionSettingChanged);
        enableAnimationsSignalId = stSettings.connect('notify::enable-animations', onMotionSettingChanged);
    }
}

function registerDragMonitor() {
    // Global DND monitor: clears local card feedback when pointer leaves the card (e.g. onto ThumbnailsBox)
    dragMonitor = {
        dragMotion: dragEvent => {
            const hoveredWs = findAncestorWorkspace(dragEvent.targetActor);
            if (activeDrag) {
                if (activeDrag.currentWorkspace && activeDrag.currentWorkspace !== hoveredWs) {
                    const prevState = workspaceStates.get(activeDrag.currentWorkspace);
                    prevState?.clearDragFeedback(false);
                    activeDrag.currentWorkspace = hoveredWs;
                }
            } else if (OverviewAppDnd.isAppDragActive()) {
                OverviewAppDnd.onDragMotionTargetChanged(hoveredWs);
            }
            return DND.DragMotionResult.CONTINUE;
        },
    };
    DND.addDragMonitor(dragMonitor);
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
        if (!workspaceStates)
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
            const state = getStateForLayout(this);
            const ws = state?.workspace ?? this._container?.get_parent() ?? null;
            state?.syncOverviewClip(rawBox);
            if (ws)
                BlurCompat.scheduleOverviewSyncForWorkspace(ws, slots);
            state?.syncEdgeFades(slots);
            state?.syncPreviewSizeListeners(slots);
            state?.scheduleMinimapSync();
            state?.flushPendingEnsureWindow();
            return slots;
        }

        const slots = filterLiveWindowSlots(orig.call(this, containerBox), this._windows);
        if (Main.overview.visible) {
            const ws = this._container?.get_parent();
            if (ws instanceof Workspace.Workspace)
                BlurCompat.scheduleOverviewSyncForWorkspace(ws, slots);
        }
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
}

function isMismatchedSameSpaceThumbnailDrop(thumbnail, metaWindow) {
    if (!thumbnail?.metaWorkspace || !metaWindow || host?.isScratchWindow(metaWindow))
        return false;
    const targetSpace = host?.getSpaces()?.spaceOf(thumbnail.metaWorkspace);
    if (!targetSpace || targetSpace.monitor?.index === thumbnail.monitorIndex)
        return false;
    return targetSpace.indexOf(metaWindow) >= 0 || targetSpace.isFloating(metaWindow);
}

function registerDragOverrides() {
    installPrototypeOverride(WindowPreview.WindowPreview, '_onDragBegin', savedOrig => function(...args) {
        const orig = host?.getSavedPrototype(WindowPreview.WindowPreview, '_onDragBegin') ?? savedOrig;
        if (!workspaceStates)
            return orig.apply(this, args);

        const ws = findAncestorWorkspace(this) ?? this._workspace ?? null;
        const metaWindow = this.metaWindow ?? null;
        const space = metaWindow ? host?.getSpaces()?.spaceOfWindow(metaWindow) : null;

        if (ws && isDraggablePaperWindow(metaWindow) && isPaperStripLayout(ws._container?.layout_manager)) {
            OverviewResize.finishForPreview(this, { rebuildTopology: false });
            OverviewSlotMotion.finishForWorkspace(ws);
            activeDrag = {
                metaWindow,
                preview: this,
                sourceWorkspace: ws,
                currentWorkspace: ws,
                sourceSpace: space,
            };
            const state = getOrCreateWorkspaceState(ws);
            if (state) {
                state._zoomFrozenValue = state.zoomFactor;
                state.clearEdgeFadeForPreview(this);
                state.syncMinimapInteractivity();
                state.markUserScrolled();
                if (space)
                    state.syncInitialScrollFromSpace(space);
            }
            invalidateStripSlots(ws, true);
        }

        return orig.apply(this, args);
    });

    installPrototypeOverride(WindowPreview.WindowPreview, '_onDragCancelled', savedOrig => function(...args) {
        const orig = host?.getSavedPrototype(WindowPreview.WindowPreview, '_onDragCancelled') ?? savedOrig;
        if (!workspaceStates)
            return orig.apply(this, args);

        clearAllDragStates(false);
        return orig.apply(this, args);
    });

    installPrototypeOverride(WindowPreview.WindowPreview, '_onDragEnd', savedOrig => function(...args) {
        const orig = host?.getSavedPrototype(WindowPreview.WindowPreview, '_onDragEnd') ?? savedOrig;
        if (!workspaceStates)
            return orig.apply(this, args);

        const result = orig.apply(this, args);
        clearAllDragStates(false);
        return result;
    });

    installPrototypeOverride(Workspace.Workspace, 'handleDragOver', savedOrig => function(source, actor, x, y, time) {
        const orig = host?.getSavedPrototype(Workspace.Workspace, 'handleDragOver') ?? savedOrig;
        if (!workspaceStates)
            return orig.call(this, source, actor, x, y, time);
        if (!source?.metaWindow) {
            const appResult = OverviewAppDnd.handleDragOver(this, source, actor, x, y, time);
            if (appResult !== null)
                return appResult;
            return orig.call(this, source, actor, x, y, time);
        }

        const targetSpace = this.metaWorkspace ? host?.getSpaces()?.spaceOf(this.metaWorkspace) : null;
        if (isMismatchedMonitorWorkspaceCard({
            hasTargetSpace: Boolean(targetSpace),
            targetSpaceMonitorIndex: targetSpace?.monitor?.index,
            cardMonitorIndex: this.monitorIndex,
            onlyScratchInOverview: Boolean(extSettings?.get_boolean('only-scratch-in-overview')),
        })) {
            return DND.DragMotionResult.NO_DROP;
        }

        if (!isPaperStripWorkspace(this) || !targetSpace)
            return orig.call(this, source, actor, x, y, time);

        const metaWindow = source.metaWindow;
        if (!isDraggablePaperWindow(metaWindow))
            return orig.call(this, source, actor, x, y, time);

        const state = getOrCreateWorkspaceState(this);
        if (!state)
            return orig.call(this, source, actor, x, y, time);

        if (activeDrag)
            activeDrag.currentWorkspace = this;

        const [stageX, stageY] = getPointerCoordsAndMods();
        const container = this._container;
        if (!container)
            return DND.DragMotionResult.NO_DROP;

        state.syncEmptyCardGeometry(targetSpace);
        const [ok, xWs, yWs] = container.transform_stage_point(stageX, stageY);
        if (!ok)
            return DND.DragMotionResult.NO_DROP;

        state.updateEdgeAutoScroll(xWs, stageX, stageY);
        const dropTarget = resolveDropTarget(state, xWs, yWs);
        state.setDropTarget(dropTarget);

        return dropTarget ? DND.DragMotionResult.MOVE_DROP : DND.DragMotionResult.NO_DROP;
    });

    installPrototypeOverride(Workspace.Workspace, 'acceptDrop', savedOrig => function(source, actor, x, y, time) {
        const orig = host?.getSavedPrototype(Workspace.Workspace, 'acceptDrop') ?? savedOrig;
        if (!workspaceStates)
            return orig.call(this, source, actor, x, y, time);
        if (!source?.metaWindow) {
            const appAccepted = OverviewAppDnd.acceptDrop(this, source, actor, x, y, time, orig);
            if (appAccepted !== null)
                return appAccepted;
            return orig.call(this, source, actor, x, y, time);
        }

        const targetSpace = this.metaWorkspace ? host?.getSpaces()?.spaceOf(this.metaWorkspace) : null;
        if (isMismatchedMonitorWorkspaceCard({
            hasTargetSpace: Boolean(targetSpace),
            targetSpaceMonitorIndex: targetSpace?.monitor?.index,
            cardMonitorIndex: this.monitorIndex,
            onlyScratchInOverview: Boolean(extSettings?.get_boolean('only-scratch-in-overview')),
        })) {
            return false;
        }

        if (!isPaperStripWorkspace(this) || !targetSpace)
            return orig.call(this, source, actor, x, y, time);

        const metaWindow = source.metaWindow;
        if (!isDraggablePaperWindow(metaWindow))
            return orig.call(this, source, actor, x, y, time);

        const state = getOrCreateWorkspaceState(this);
        if (!state)
            return orig.call(this, source, actor, x, y, time);

        state.syncEmptyCardGeometry(targetSpace);
        let resolvedTarget = state.dropTarget;
        if (!resolvedTarget && this._container) {
            const [stageX, stageY] = getPointerCoordsAndMods();
            const [ok, xWs, yWs] = this._container.transform_stage_point(stageX, stageY);
            if (ok)
                resolvedTarget = resolveDropTarget(state, xWs, yWs);
        }
        if (!resolvedTarget) {
            state.clearDragFeedback(false);
            return orig.call(this, source, actor, x, y, time);
        }

        const dropTarget = { ...resolvedTarget };
        const isScratch = Boolean(host?.isScratchWindow(metaWindow));
        const isSameWorkspace = isSameWorkspaceDrop({
            isScratch,
            sameWorkspace: metaWindow.get_workspace() === this.metaWorkspace,
            inTargetSpace: targetSpace.indexOf(metaWindow) >= 0 || targetSpace.isFloating(metaWindow),
            targetSpaceMonitorMatches: targetSpace.monitor?.index === this.monitorIndex,
            windowMonitorMatches: metaWindow.get_monitor() === this.monitorIndex,
            sameSourceWorkspace: activeDrag?.sourceWorkspace === this,
            isActiveWorkspace: Boolean(host?.getSpaces()?.isActiveWorkspace(this.metaWorkspace)),
        });

        if (isSameWorkspace) {
            const preview = source instanceof Clutter.Actor ? source : actor;
            if (shouldAnimate() && !Main.overview.closing && !Main.overview.animationInProgress) {
                const droppedVisualRect = captureDroppedPreviewRect(this._container, preview);
                OverviewSlotMotion.captureWorkspaceSnapshot(this, {
                    droppedPreview: preview,
                    droppedVisualRect,
                });
            }

            state.clearDragFeedback(true);
            restoreWindowPreviewToContainer(this, source, actor);

            activeDrag = null;
            state._zoomFrozenValue = null;
            state.syncMinimapInteractivity();

            let previewDestroyed = false;
            let previewDestroyId = 0;
            if (preview) {
                previewDestroyId = preview.connect('destroy', () => {
                    previewDestroyed = true;
                    previewDestroyId = 0;
                });
            }

            if (isScratch) {
                host?.unmakeScratch(metaWindow);
                if (targetSpace.workspace && metaWindow.get_workspace() !== targetSpace.workspace)
                    metaWindow.change_workspace(targetSpace.workspace);
                if (targetSpace.monitor && metaWindow.get_monitor() !== targetSpace.monitor.index)
                    metaWindow.move_to_monitor(targetSpace.monitor.index);
            }

            targetSpace.moveWindowInOverview(metaWindow, dropTarget);

            if (previewDestroyId !== 0) {
                preview.disconnect(previewDestroyId);
                previewDestroyId = 0;
            }
            const previewDetached = previewDestroyed || !preview || preview.get_parent() !== this._container;
            if (isScratch && !this.containsMetaWindow(metaWindow))
                this._doAddWindow(metaWindow);
            if (previewDetached)
                Main.overview.endWindowDrag(metaWindow);

            state.requestEnsureWindow(metaWindow);
            if (!shouldAnimate())
                state.scrollInitialized = false;
            invalidateStripSlots(this, true);
            return true;
        }

        state.clearDragFeedback(true);

        const prevSourceWs = activeDrag?.sourceWorkspace ?? null;
        pendingInterDrop = {
            metaWindow,
            targetSpace,
            dropTarget,
            createdUs: GLib.get_monotonic_time(),
        };
        activeDrag = null;
        state._zoomFrozenValue = null;
        state.syncMinimapInteractivity();
        if (prevSourceWs && prevSourceWs !== this) {
            const prevState = workspaceStates.get(prevSourceWs);
            if (prevState) {
                prevState._zoomFrozenValue = null;
                prevState.syncMinimapInteractivity();
            }
        }

        if (isScratch)
            host?.unmakeScratch(metaWindow);

        const accepted = orig.call(this, source, actor, x, y, time);
        if (!accepted) {
            if (pendingInterDrop?.metaWindow === metaWindow)
                pendingInterDrop = null;
            if (prevSourceWs && prevSourceWs !== this && workspaceStates.has(prevSourceWs))
                invalidateStripSlots(prevSourceWs, true);
        }
        return accepted;
    });

    installPrototypeOverride(WorkspaceThumbnail.WorkspaceThumbnail, 'handleDragOverInternal',
        savedOrig => function(source, actor, time) {
            const orig = host?.getSavedPrototype(
                WorkspaceThumbnail.WorkspaceThumbnail, 'handleDragOverInternal'
            ) ?? savedOrig;
            if (workspaceStates &&
                source?.metaWindow &&
                this.state <= WorkspaceThumbnail.ThumbnailState.NORMAL &&
                isMismatchedSameSpaceThumbnailDrop(this, source.metaWindow)) {
                return DND.DragMotionResult.NO_DROP;
            }
            return orig.call(this, source, actor, time);
        });

    installPrototypeOverride(WorkspaceThumbnail.WorkspaceThumbnail, 'acceptDropInternal',
        savedOrig => function(source, actor, time) {
            const orig = host?.getSavedPrototype(
                WorkspaceThumbnail.WorkspaceThumbnail, 'acceptDropInternal'
            ) ?? savedOrig;
            if (workspaceStates &&
                source?.metaWindow &&
                this.state <= WorkspaceThumbnail.ThumbnailState.NORMAL) {
                if (isMismatchedSameSpaceThumbnailDrop(this, source.metaWindow))
                    return false;
                if (host?.isScratchWindow(source.metaWindow)) {
                    const winActor = source.metaWindow.get_compositor_private();
                    if (winActor && !this._isMyWindow(winActor))
                        host.unmakeScratch(source.metaWindow);
                }
            }
            return orig.call(this, source, actor, time);
        });

    installPrototypeOverride(WorkspaceThumbnail.ThumbnailsBox, 'acceptDrop',
        savedOrig => function(source, actor, x, y, time) {
            const orig = host?.getSavedPrototype(
                WorkspaceThumbnail.ThumbnailsBox, 'acceptDrop'
            ) ?? savedOrig;
            if (workspaceStates &&
                this._dropWorkspace === -1 &&
                this._dropPlaceholderPos !== -1 &&
                source?.metaWindow &&
                host?.isScratchWindow(source.metaWindow)) {
                host.unmakeScratch(source.metaWindow);
            }
            return orig.call(this, source, actor, x, y, time);
        });

    installPrototypeOverride(Workspace.Workspace, '_onCloneSelected', savedOrig => function(clone, time) {
        const orig = host?.getSavedPrototype(Workspace.Workspace, '_onCloneSelected') ?? savedOrig;
        if (!workspaceStates)
            return orig.call(this, clone, time);

        const state = workspaceStates.get(this);
        if (state) {
            state.stopScroll();
            state.stopZoom();
            state.clearFollowWindow();
            state._userScrolled = false;
            state.scrollInitialized = true;
        }

        const spaces = host?.getSpaces();
        const cardSpace = this.metaWorkspace ? spaces?.spaceOf(this.metaWorkspace) : null;
        if (cardSpace)
            WindowState.clearOverviewFocusOverride(cardSpace);

        const metaWindow = clone?.metaWindow;
        const space = metaWindow ? spaces?.spaceOfWindow(metaWindow) : null;
        if (space && space !== cardSpace)
            WindowState.clearOverviewFocusOverride(space);

        if (space && !host?.isScratchWindow(metaWindow) && space.indexOf(metaWindow) >= 0) {
            if (state && state.zoomFactor >= 0.999) {
                const desiredTargetX = -Math.round(state.scrollX);
                space.targetX = desiredTargetX;
                space.cloneContainer.x = desiredTargetX;
            }
            space.selectedWindow = metaWindow;
            host?.ensureViewport(metaWindow, space, { force: true, animate: false });
            if (state && state.zoomFactor >= 0.999)
                state.setScrollImmediate(-(space.targetX ?? 0));
            space.syncWindowFrames();
            invalidateStripSlots(this, false);
        }
        return orig.call(this, clone, time);
    });
}

function registerOverviewLifecycleSignals() {
    signals.connect(Main.overview, 'window-drag-end', () => clearAllDragStates(false));
    signals.connect(Main.overview, 'window-drag-cancelled', () => clearAllDragStates(false));

    signals.connect(Main.overview, 'showing', () => {
        if (!workspaceStates)
            return;
        for (const state of workspaceStates.values()) {
            state.scrollInitialized = false;
            state._userScrolled = false;
            state._zoomInitialized = false;
            state._userZoom = null;
            state._zoomFrozenValue = null;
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
    });

    signals.connect(Main.overview, 'hiding', () => {
        OverviewResize.finishAll({ fromHiding: true });
        OverviewSlotMotion.finishAll();
        clearAllDragStates(true);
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
        OverviewResize.finishAll({ fromHiding: true });
        OverviewSlotMotion.finishAll();
        clearAllDragStates(true);
        pendingInterDrop = null;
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
            state._zoomFrozenValue = null;
            state.resetZoomBounds();
            state.clearAllEdgeFades();
            state.clearPreviewSizeListeners();
            state.hideMinimap();
            state.clearOverviewClip();
            state.scrollInitialized = false;
        }
    });
}

export function enable(_extension) {
    signals = new Utils.Signals();
    extSettings = _extension?.getSettings() ?? null;
    workspaceStates = new Map();
    cursorTracker = global.backend.get_cursor_tracker();
    activeDrag = null;
    pendingInterDrop = null;

    OverviewSlotMotion.setHost({ invalidateStripSlots });
    OverviewSlotMotion.enable();
    OverviewResize.setHost({
        getWorkspaceStates: () => workspaceStates,
        invalidateStripSlots,
        isPaperStripLayout,
        getActiveDrag: () => activeDrag,
        saveFullscreenFrame: (mw, tiled) => host?.saveFullscreenFrame(mw, tiled),
        clampTargetRect: (mw, w, h) => host?.clampTargetRect(mw, w, h) ?? [Math.round(w), Math.round(h)],
    });
    OverviewResize.enable();
    OverviewAppDnd.enable(_extension, {
        getSpaces: () => host?.getSpaces() ?? null,
        getOrCreateWorkspaceState,
        getWorkspaceStates: () => workspaceStates,
        isPaperStripWorkspace,
        getPointerCoordsAndMods,
        resolveDropTarget,
        invalidateStripSlots,
        isOnlyScratchInOverview: () => Boolean(extSettings?.get_boolean('only-scratch-in-overview')),
    });

    connectSettingsSignals(_extension);
    registerDragMonitor();
    registerLayoutOverrides();
    registerDragOverrides();
    registerOverviewLifecycleSignals();
}

/**
 * Synchronous disable required by GNOME Shell 51: removes DND monitor, cancels active
 * NiriAnimator tracks and Clutter.Timelines, destroys indicators, and unregisters overrides.
 */
export function disable() {
    OverviewAppDnd.disable();
    OverviewResize.disable();
    OverviewSlotMotion.disable();
    clearAllDragStates(true);
    pendingInterDrop = null;

    if (dragMonitor) {
        DND.removeDragMonitor(dragMonitor);
        dragMonitor = null;
    }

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
