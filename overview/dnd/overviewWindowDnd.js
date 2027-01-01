/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors
 */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as WindowPreview from 'resource:///org/gnome/shell/ui/windowPreview.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';
import * as WorkspaceThumbnail from 'resource:///org/gnome/shell/ui/workspaceThumbnail.js';

import * as WindowState from '../../core/windowState.js';
import {
    isMismatchedMonitorWorkspaceCard,
    isSameWorkspaceDrop,
} from './dropTarget.js';
import * as OverviewAppDnd from './overviewAppDnd.js';
import * as OverviewResize from '../overviewResize.js';
import * as OverviewSlotMotion from '../overviewSlotMotion.js';

const OVERRIDE_SCOPE = 'overview-window-dnd';
const PENDING_INTER_DROP_TTL_US = 1_500_000; // 1.5 s lazy expiration via GLib.get_monotonic_time()

let dragMonitor = null;
let activeDrag = null;
let cancellingDrag = null;
let pendingInterDrop = null;
let dragOpacityLaterId = 0;
let host = null;

function clearCancellingDrag({ disconnectDestroy = true } = {}) {
    if (!cancellingDrag)
        return;
    const { preview, destroyId } = cancellingDrag;
    cancellingDrag = null;
    if (disconnectDestroy && preview && destroyId !== 0)
        preview.disconnect(destroyId);
}

function isCancellingDragActor(actor, source = null) {
    if (!cancellingDrag)
        return false;
    return actor === cancellingDrag.preview || (source !== null && source === cancellingDrag.preview);
}

function cancelDragStartOpacityFade() {
    if (dragOpacityLaterId !== 0) {
        global.compositor.get_laters().remove(dragOpacityLaterId);
        dragOpacityLaterId = 0;
    }
}

/**
 * Smoothly fade the dragged thumbnail opacity (255 -> dnd.js target) in sync with
 * dnd.js's scale-down ease. Runs on BEFORE_REDRAW so dnd.js has already captured
 * _dragOrigOpacity = 255 before applying its dragActorOpacity.
 */
function scheduleDragStartOpacityFade(preview) {
    if (dragOpacityLaterId !== 0) {
        global.compositor.get_laters().remove(dragOpacityLaterId);
        dragOpacityLaterId = 0;
    }
    if (!preview || !host?.shouldAnimate())
        return;

    dragOpacityLaterId = global.compositor.get_laters().add(
        Meta.LaterType.BEFORE_REDRAW,
        () => {
            dragOpacityLaterId = 0;
            if (!host?.getWorkspaceStates() ||
                activeDrag?.preview !== preview ||
                !preview.inDrag ||
                preview.get_parent() !== Main.uiGroup ||
                !host.shouldAnimate()) {
                return GLib.SOURCE_REMOVE;
            }
            const targetOpacity = preview.opacity;
            if (targetOpacity >= 255)
                return GLib.SOURCE_REMOVE;
            preview.opacity = 255;
            preview.ease({
                opacity: targetOpacity,
                duration: DND.SCALE_ANIMATION_TIME,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
            return GLib.SOURCE_REMOVE;
        }
    );
}

function isDraggablePaperWindow(metaWindow) {
    if (!metaWindow)
        return false;
    if (metaWindow.window_type !== Meta.WindowType.NORMAL)
        return false;
    if (metaWindow.is_on_all_workspaces() && !host.isScratchWindow(metaWindow))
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
    return {
        x: x1,
        y: y1,
        width,
        height,
        anchorCenter: true,
        startOpacity: preview.opacity,
    };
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

function isMismatchedWorkspaceCard(workspace, targetSpace) {
    return isMismatchedMonitorWorkspaceCard({
        hasTargetSpace: Boolean(targetSpace),
        targetSpaceMonitorIndex: targetSpace?.monitor?.index,
        cardMonitorIndex: workspace.monitorIndex,
        onlyScratchInOverview: host.isOnlyScratchInOverview(),
    });
}

function isMismatchedSameSpaceThumbnailDrop(thumbnail, metaWindow) {
    if (!thumbnail?.metaWorkspace || !metaWindow || host.isScratchWindow(metaWindow))
        return false;
    const targetSpace = host.getSpaces()?.spaceOf(thumbnail.metaWorkspace);
    if (!targetSpace || targetSpace.monitor?.index === thumbnail.monitorIndex)
        return false;
    return targetSpace.indexOf(metaWindow) >= 0 || targetSpace.isFloating(metaWindow);
}

export function getActiveDrag() {
    return activeDrag;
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

export function clearPendingInterDrop() {
    pendingInterDrop = null;
}

export function clearAllDragStates(immediate = false) {
    if (immediate)
        clearCancellingDrag();
    cancelDragStartOpacityFade();
    OverviewAppDnd.clearActiveDrag(immediate);
    const workspaceStates = host?.getWorkspaceStates() ?? null;
    const prevSourceWs = activeDrag?.sourceWorkspace ?? null;
    let hasStateToClear = Boolean(activeDrag);
    if (!hasStateToClear && workspaceStates) {
        for (const state of workspaceStates.values()) {
            if (state.dropTarget ||
                state.isZoomFrozen() ||
                (!state.hasPendingDropTarget() && state.windowOffsets.size > 0)) {
                hasStateToClear = true;
                break;
            }
        }
    }
    if (!hasStateToClear) {
        host?.onDragEnded(immediate);
        return;
    }

    activeDrag = null;
    host?.onDragEnded(immediate);
    if (workspaceStates) {
        for (const state of workspaceStates.values()) {
            state.unfreezeZoom();
            state.clearDragFeedback(immediate);
            state.syncMinimapInteractivity();
        }
    }
    if (prevSourceWs && workspaceStates?.has(prevSourceWs))
        host.invalidateStripSlots(prevSourceWs, true);
}

function registerDragMonitor() {
    // Global DND monitor: blocks post-cancel snap-back events, drives external edge
    // auto-scroll, and clears local card feedback on exit
    dragMonitor = {
        dragMotion: dragEvent => {
            const workspaceStates = host?.getWorkspaceStates();
            if (!workspaceStates)
                return DND.DragMotionResult.CONTINUE;
            if (isCancellingDragActor(dragEvent.dragActor, dragEvent.source))
                return DND.DragMotionResult.NO_DROP;

            const isPaperDrag = Boolean(
                activeDrag ||
                OverviewAppDnd.isAppDragActive() ||
                OverviewAppDnd.ensureAppDragFromSource(dragEvent.source)
            );

            if (isPaperDrag) {
                const handled = host.handleDragMotionEdgeScroll(dragEvent);
                if (handled) {
                    const edgeWs = host.getActiveEdgeScrollWorkspace();
                    if (activeDrag?.currentWorkspace) {
                        if (activeDrag.currentWorkspace !== edgeWs) {
                            const prevState = workspaceStates.get(activeDrag.currentWorkspace);
                            prevState?.clearDragFeedback(false);
                        }
                        activeDrag.currentWorkspace = null;
                    } else if (OverviewAppDnd.isAppDragActive()) {
                        const appWs = OverviewAppDnd.getActiveAppDrag()?.currentWorkspace ?? null;
                        if (appWs && appWs !== edgeWs)
                            OverviewAppDnd.onDragMotionTargetChanged(null);
                        else if (appWs === edgeWs)
                            OverviewAppDnd.clearCurrentWorkspace();
                    }
                    return DND.DragMotionResult.NO_DROP;
                }
            }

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
        dragDrop: dropEvent => {
            if (!host?.getWorkspaceStates())
                return DND.DragDropResult.CONTINUE;
            if (isCancellingDragActor(dropEvent.dropActor))
                return DND.DragDropResult.FAILURE;
            return DND.DragDropResult.CONTINUE;
        },
    };
    DND.addDragMonitor(dragMonitor);
}

function registerDragOverrides() {
    const install = (cls, methodName, fnFactory) =>
        host.installPrototypeOverride(cls, methodName, fnFactory, OVERRIDE_SCOPE);

    install(WindowPreview.WindowPreview, '_onDragBegin', savedOrig => function(...args) {
        const orig = host?.getSavedPrototype(WindowPreview.WindowPreview, '_onDragBegin') ?? savedOrig;
        const workspaceStates = host?.getWorkspaceStates();
        if (!workspaceStates)
            return orig.apply(this, args);

        clearCancellingDrag();

        const ws = findAncestorWorkspace(this) ?? this._workspace ?? null;
        const metaWindow = this.metaWindow ?? null;
        const space = metaWindow ? host.getSpaces()?.spaceOfWindow(metaWindow) : null;

        if (ws && isDraggablePaperWindow(metaWindow) && host.isPaperStripLayout(ws._container?.layout_manager)) {
            OverviewResize.finishForPreview(this, { rebuildTopology: false });
            OverviewSlotMotion.finishForPreview(this);
            activeDrag = {
                metaWindow,
                preview: this,
                sourceWorkspace: ws,
                currentWorkspace: ws,
                sourceSpace: space,
                startScrollX: null,
            };
            const state = host.getOrCreateWorkspaceState(ws);
            if (state) {
                state.stopScroll();
                state.freezeZoom();
                state.clearEdgeFadeForPreview(this);
                state.syncMinimapInteractivity();
                state.markUserScrolled();
                if (space)
                    state.syncInitialScrollFromSpace(space);
                activeDrag.startScrollX = state.scrollX;
            }
            host.invalidateStripSlots(ws, true);
            host.onDragStarted(ws);
            scheduleDragStartOpacityFade(this);
        }

        return orig.apply(this, args);
    });

    install(WindowPreview.WindowPreview, '_onDragCancelled', savedOrig => function(...args) {
        const orig = host?.getSavedPrototype(WindowPreview.WindowPreview, '_onDragCancelled') ?? savedOrig;
        const workspaceStates = host?.getWorkspaceStates();
        if (!workspaceStates)
            return orig.apply(this, args);

        const matchesActive = activeDrag?.preview === this;
        const sourceWorkspace = matchesActive
            ? activeDrag.sourceWorkspace
            : (findAncestorWorkspace(this) ?? this._workspace ?? null);
        const startScrollX = matchesActive ? activeDrag.startScrollX : null;

        if (cancellingDrag?.preview !== this && (matchesActive || this.inDrag)) {
            clearCancellingDrag();
            const preview = this;
            const destroyId = preview.connect('destroy', () => {
                if (cancellingDrag?.preview === preview)
                    clearCancellingDrag({ disconnectDestroy: false });
            });
            cancellingDrag = {
                preview,
                sourceWorkspace,
                startScrollX,
                destroyId,
            };
        }

        clearAllDragStates(false);

        if (sourceWorkspace && startScrollX !== null) {
            const state = workspaceStates.get(sourceWorkspace);
            if (state && Math.abs(state.scrollX - startScrollX) > 0.5) {
                state.stopScroll();
                // Pre-seed scrollX before computeWindowSlots() recomputes maxScrollX with the
                // cancelled window back in the strip; OverviewSlotMotion already snapshotted neighbors.
                state.scrollX = startScrollX;
                state._scrollTarget = startScrollX;
                host.invalidateStripSlots(sourceWorkspace, false);
            }
        }

        return orig.apply(this, args);
    });

    install(WindowPreview.WindowPreview, '_onDragEnd', savedOrig => function(...args) {
        const orig = host?.getSavedPrototype(WindowPreview.WindowPreview, '_onDragEnd') ?? savedOrig;
        const workspaceStates = host?.getWorkspaceStates();
        if (!workspaceStates)
            return orig.apply(this, args);

        const cancelWs = cancellingDrag?.preview === this ? cancellingDrag.sourceWorkspace : null;
        if (cancellingDrag?.preview === this)
            clearCancellingDrag();

        const result = orig.apply(this, args);
        clearAllDragStates(false);

        const ws = cancelWs ?? findAncestorWorkspace(this) ?? this._workspace ?? null;
        if (ws && this.get_parent() === ws._container &&
            !OverviewSlotMotion.isAnimatingPreview(this)) {
            this.opacity = 255;
            this.set_scale(1, 1);
            this.set_pivot_point(0, 0);
            host.invalidateStripSlots(ws, false);
        }
        return result;
    });

    install(Workspace.Workspace, 'handleDragOver', savedOrig => function(source, actor, x, y, time) {
        const orig = host?.getSavedPrototype(Workspace.Workspace, 'handleDragOver') ?? savedOrig;
        if (!host?.getWorkspaceStates())
            return orig.call(this, source, actor, x, y, time);
        if (isCancellingDragActor(actor, source))
            return DND.DragMotionResult.NO_DROP;
        if (!source?.metaWindow) {
            const appResult = OverviewAppDnd.handleDragOver(this, source, actor, x, y, time);
            if (appResult !== null)
                return appResult;
            return orig.call(this, source, actor, x, y, time);
        }

        const targetSpace = this.metaWorkspace ? host.getSpaces()?.spaceOf(this.metaWorkspace) : null;
        if (isMismatchedWorkspaceCard(this, targetSpace))
            return DND.DragMotionResult.NO_DROP;

        if (!host.isPaperStripWorkspace(this) || !targetSpace)
            return orig.call(this, source, actor, x, y, time);

        const metaWindow = source.metaWindow;
        if (!isDraggablePaperWindow(metaWindow))
            return orig.call(this, source, actor, x, y, time);

        const state = host.getOrCreateWorkspaceState(this);
        if (!state)
            return orig.call(this, source, actor, x, y, time);

        if (activeDrag)
            activeDrag.currentWorkspace = this;

        const [stageX, stageY] = host.getPointerCoordsAndMods();
        const container = this._container;
        if (!container)
            return DND.DragMotionResult.NO_DROP;

        state.syncEmptyCardGeometry(targetSpace);
        const [ok, xWs, yWs] = container.transform_stage_point(stageX, stageY);
        if (!ok)
            return DND.DragMotionResult.NO_DROP;

        const dropTarget = host.resolveDropTarget(state, xWs, yWs);
        state.setDropTarget(dropTarget);

        return dropTarget ? DND.DragMotionResult.MOVE_DROP : DND.DragMotionResult.NO_DROP;
    });

    install(Workspace.Workspace, 'acceptDrop', savedOrig => function(source, actor, x, y, time) {
        const orig = host?.getSavedPrototype(Workspace.Workspace, 'acceptDrop') ?? savedOrig;
        const workspaceStates = host?.getWorkspaceStates();
        if (!workspaceStates)
            return orig.call(this, source, actor, x, y, time);
        if (isCancellingDragActor(actor, source))
            return false;
        if (host.isPointerInActiveEdgeScrollZone())
            return false;
        if (!source?.metaWindow) {
            const appAccepted = OverviewAppDnd.acceptDrop(this, source, actor, x, y, time, orig);
            if (appAccepted !== null)
                return appAccepted;
            return orig.call(this, source, actor, x, y, time);
        }

        const targetSpace = this.metaWorkspace ? host.getSpaces()?.spaceOf(this.metaWorkspace) : null;
        if (isMismatchedWorkspaceCard(this, targetSpace))
            return false;

        if (!host.isPaperStripWorkspace(this) || !targetSpace)
            return orig.call(this, source, actor, x, y, time);

        const metaWindow = source.metaWindow;
        if (!isDraggablePaperWindow(metaWindow))
            return orig.call(this, source, actor, x, y, time);

        const state = host.getOrCreateWorkspaceState(this);
        if (!state)
            return orig.call(this, source, actor, x, y, time);

        state.syncEmptyCardGeometry(targetSpace);
        let resolvedTarget = state.dropTarget;
        if (!resolvedTarget && this._container) {
            const [stageX, stageY] = host.getPointerCoordsAndMods();
            const [ok, xWs, yWs] = this._container.transform_stage_point(stageX, stageY);
            if (ok)
                resolvedTarget = host.resolveDropTarget(state, xWs, yWs);
        }
        if (!resolvedTarget) {
            state.clearDragFeedback(false);
            return orig.call(this, source, actor, x, y, time);
        }

        const dropTarget = { ...resolvedTarget };
        const isScratch = host.isScratchWindow(metaWindow);
        const isSameWorkspace = isSameWorkspaceDrop({
            isScratch,
            sameWorkspace: metaWindow.get_workspace() === this.metaWorkspace,
            inTargetSpace: targetSpace.indexOf(metaWindow) >= 0 || targetSpace.isFloating(metaWindow),
            targetSpaceMonitorMatches: targetSpace.monitor?.index === this.monitorIndex,
            windowMonitorMatches: metaWindow.get_monitor() === this.monitorIndex,
            sameSourceWorkspace: activeDrag?.sourceWorkspace === this,
            isActiveWorkspace: Boolean(host.getSpaces()?.isActiveWorkspace(this.metaWorkspace)),
        });

        if (isSameWorkspace) {
            cancelDragStartOpacityFade();
            const preview = source instanceof Clutter.Actor ? source : actor;
            if (host.shouldAnimate() && !Main.overview.closing && !Main.overview.animationInProgress) {
                const droppedVisualRect = captureDroppedPreviewRect(this._container, preview);
                OverviewSlotMotion.captureWorkspaceSnapshot(this, {
                    droppedPreview: preview,
                    droppedVisualRect,
                });
            }

            state.clearDragFeedback(true);
            restoreWindowPreviewToContainer(this, source, actor);

            activeDrag = null;
            host.onDragEnded(false);
            state.unfreezeZoom();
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
                host.unmakeScratch(metaWindow);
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
            if (!host.shouldAnimate())
                state.scrollInitialized = false;
            host.invalidateStripSlots(this, true);
            return true;
        }

        cancelDragStartOpacityFade();
        state.clearDragFeedback(true);

        const prevSourceWs = activeDrag?.sourceWorkspace ?? null;
        pendingInterDrop = {
            metaWindow,
            targetSpace,
            dropTarget,
            createdUs: GLib.get_monotonic_time(),
        };
        activeDrag = null;
        host.onDragEnded(false);
        state.unfreezeZoom();
        state.syncMinimapInteractivity();
        if (prevSourceWs && prevSourceWs !== this) {
            const prevState = workspaceStates.get(prevSourceWs);
            if (prevState) {
                prevState.unfreezeZoom();
                prevState.syncMinimapInteractivity();
            }
        }

        if (isScratch)
            host.unmakeScratch(metaWindow);

        const accepted = orig.call(this, source, actor, x, y, time);
        if (!accepted) {
            if (pendingInterDrop?.metaWindow === metaWindow)
                pendingInterDrop = null;
            if (prevSourceWs && prevSourceWs !== this && workspaceStates.has(prevSourceWs))
                host.invalidateStripSlots(prevSourceWs, true);
        }
        return accepted;
    });

    install(WorkspaceThumbnail.WorkspaceThumbnail, 'handleDragOverInternal',
        savedOrig => function(source, actor, time) {
            const orig = host?.getSavedPrototype(
                WorkspaceThumbnail.WorkspaceThumbnail, 'handleDragOverInternal'
            ) ?? savedOrig;
            if (host?.getWorkspaceStates() &&
                source?.metaWindow &&
                this.state <= WorkspaceThumbnail.ThumbnailState.NORMAL &&
                isMismatchedSameSpaceThumbnailDrop(this, source.metaWindow)) {
                return DND.DragMotionResult.NO_DROP;
            }
            return orig.call(this, source, actor, time);
        });

    install(WorkspaceThumbnail.WorkspaceThumbnail, 'acceptDropInternal',
        savedOrig => function(source, actor, time) {
            const orig = host?.getSavedPrototype(
                WorkspaceThumbnail.WorkspaceThumbnail, 'acceptDropInternal'
            ) ?? savedOrig;
            if (host?.getWorkspaceStates() &&
                source?.metaWindow &&
                this.state <= WorkspaceThumbnail.ThumbnailState.NORMAL) {
                if (isMismatchedSameSpaceThumbnailDrop(this, source.metaWindow))
                    return false;
                if (host.isScratchWindow(source.metaWindow)) {
                    const winActor = source.metaWindow.get_compositor_private();
                    if (winActor && !this._isMyWindow(winActor))
                        host.unmakeScratch(source.metaWindow);
                }
            }
            return orig.call(this, source, actor, time);
        });

    install(WorkspaceThumbnail.ThumbnailsBox, 'acceptDrop',
        savedOrig => function(source, actor, x, y, time) {
            const orig = host?.getSavedPrototype(
                WorkspaceThumbnail.ThumbnailsBox, 'acceptDrop'
            ) ?? savedOrig;
            if (host?.getWorkspaceStates() &&
                this._dropWorkspace === -1 &&
                this._dropPlaceholderPos !== -1 &&
                source?.metaWindow &&
                host.isScratchWindow(source.metaWindow)) {
                host.unmakeScratch(source.metaWindow);
            }
            return orig.call(this, source, actor, x, y, time);
        });

    install(Workspace.Workspace, '_onCloneSelected', savedOrig => function(clone, time) {
        const orig = host?.getSavedPrototype(Workspace.Workspace, '_onCloneSelected') ?? savedOrig;
        const workspaceStates = host?.getWorkspaceStates();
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

        const spaces = host.getSpaces();
        const cardSpace = this.metaWorkspace ? spaces?.spaceOf(this.metaWorkspace) : null;
        if (cardSpace)
            WindowState.clearOverviewFocusOverride(cardSpace);

        const metaWindow = clone?.metaWindow;
        const space = metaWindow ? spaces?.spaceOfWindow(metaWindow) : null;
        if (space && space !== cardSpace)
            WindowState.clearOverviewFocusOverride(space);

        if (space && !host.isScratchWindow(metaWindow) && space.indexOf(metaWindow) >= 0) {
            if (state && state.zoomFactor >= 0.999) {
                const desiredTargetX = -Math.round(state.scrollX);
                space.targetX = desiredTargetX;
                space.cloneContainer.x = desiredTargetX;
            }
            space.selectedWindow = metaWindow;
            host.ensureViewport(metaWindow, space, { force: true, animate: false });
            if (state && state.zoomFactor >= 0.999)
                state.setScrollImmediate(-(space.targetX ?? 0));
            space.syncWindowFrames();
            host.invalidateStripSlots(this, false);
        }
        return orig.call(this, clone, time);
    });
}

/**
 * Enable Overview window DnD protocol, drag monitor, and Workspace/Thumbnail overrides.
 * @param {object} hostCallbacks
 */
export function enable(hostCallbacks) {
    host = hostCallbacks;
    activeDrag = null;
    cancellingDrag = null;
    pendingInterDrop = null;
    dragOpacityLaterId = 0;
    registerDragMonitor();
    registerDragOverrides();
}

/**
 * Synchronously disable window DnD, clear active drag feedback, and restore overrides.
 */
export function disable() {
    clearAllDragStates(true);
    pendingInterDrop = null;

    if (dragMonitor) {
        DND.removeDragMonitor(dragMonitor);
        dragMonitor = null;
    }

    host?.unregisterScope(OVERRIDE_SCOPE);
    activeDrag = null;
    cancellingDrag = null;
    host = null;
}
