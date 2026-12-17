import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { NIRI_PRESETS } from '../niri/math.js';
import { driver as NiriDriver, animationsAllowed } from '../niri/driver.js';
import {
    clamp,
    workspaceToStrip as stripFromWorkspaceCoords,
    stripToWorkspaceRect as workspaceRectFromStrip,
} from './dropTarget.js';
import { OverviewMinimap } from './overviewMinimap.js';
import { StripEdgeEffects } from './edgeEffects.js';
import { StripDragFeedback } from './dragFeedback.js';

const OVERVIEW_SCROLL_PROP = '_niri_overview_scroll';
const OVERVIEW_ZOOM_PROP = '_niri_overview_zoom';
const WHEEL_SCROLL_STEP_PX = 140;
const USER_MIN_ZOOM = 0.35;
const MAX_ZOOM = 1.0;
const ZOOM_SCROLL_STEP = 0.10;
const FOLLOW_RESIZE_WINDOW_MS = 500;

/**
 * Per-Workspace Overview strip state managing coordinates, scroll/zoom springs,
 * Clutter input controllers, and composition of minimap, edge effects, and DnD feedback.
 */
export class WorkspaceStripState {
    constructor(workspace, host) {
        this.workspace = workspace;
        this._host = host;
        this.metaWorkspace = workspace.metaWorkspace;
        this.monitorIndex = workspace.monitorIndex;

        // Geometry populated by StripLayoutStrategy.computeWindowSlots()
        this.area = { x: 0, y: 0, width: 0, height: 0 };
        this.baseScale = 1.0;
        this.scale = 1.0;
        this.zoomFactor = 1.0;
        this._zoomTarget = 1.0;
        this._autoZoom = 1.0;
        this._userZoom = null;
        this._zoomInitialized = false;
        this._zoomFrozenValue = null;
        this.originX = 0;
        this.originY = 0;
        this.workAreaWidth = 0;
        this.workAreaOffsetX = 0;
        this.stripTopY = 0;
        this.totalStripWidth = 0;
        this.workAreaHeight = 0;
        this.minScrollX = 0;
        this.maxScrollX = 0;
        this.scrollInitialized = false;
        this.virtualColumns = [];
        this.floatingEntries = [];
        this.windowOffsets = new Map();

        this.dragFeedback = new StripDragFeedback(this, host);
        this.edgeEffects = new StripEdgeEffects(this, host);
        this.minimap = new OverviewMinimap(this, host);

        this._pendingEnsureWindow = null;
        this._followWindow = null;
        this._followUntilUs = 0;
        this._userScrolled = false;

        // Scroll state driven by NiriMotionDriver
        this.scrollX = 0;
        this._scrollTarget = 0;
        this._panStartScrollX = 0;

        // Clutter 51 input controllers and signal handles
        this._scrollController = null;
        this._scrollEventId = 0;
        this._panGesture = null;
        this._destroyId = 0;
        this._stateValueId = 0;
        this._allocationId = 0;
        this._hasClipId = 0;

        this._attachControllers();
        this._attachClipSignals();
    }

    get dropTarget() {
        return this.dragFeedback.dropTarget;
    }

    getIndicatorLayer() {
        return this.dragFeedback.getIndicatorLayer();
    }

    _attachControllers() {
        const wsActor = this.workspace;
        if (!wsActor)
            return;

        if (Clutter.ScrollController && Clutter.ScrollControllerFlags) {
            this._scrollController = new Clutter.ScrollController({
                flags: Clutter.ScrollControllerFlags.SCROLL_HORIZONTAL,
            });
            this._scrollController.connect(
                'scroll',
                (_controller, _sprite, _source, dx, dy) => this._onHorizontalScroll(dx, dy)
            );
            wsActor.add_action(this._scrollController);
        }

        this._scrollEventId = wsActor.connect('scroll-event', (_actor, event) => this._onScrollEvent(event));

        if (Clutter.PanGesture) {
            this._panGesture = new Clutter.PanGesture({
                pan_axis: Clutter.PanAxis.X,
                begin_threshold: 4,
                required_button: Clutter.BUTTON_SECONDARY ?? 3,
            });

            this._panGesture.connect('may-recognize', () => {
                return Boolean(
                    Main.overview.visible &&
                    !this._host.isDragActive() &&
                    this.canScroll() &&
                    this._host.isPaperStripLayout(this.workspace?._container?.layout_manager)
                );
            });
            this._panGesture.connect('recognize', () => {
                this.markUserScrolled();
                this.stopScroll();
                this._panStartScrollX = this.scrollX;
            });
            this._panGesture.connect('pan-update', gesture => {
                const delta = gesture.get_accumulated_delta();
                if (!delta)
                    return;
                const stripDelta = -delta.get_x() / Math.max(0.1, this.scale);
                this.setScrollImmediate(this._panStartScrollX + stripDelta);
            });
            wsActor.add_action(this._panGesture);
        }

        this._destroyId = wsActor.connect('destroy', () => {
            this.destroy();
            this._host.onWorkspaceDestroyed(wsActor);
        });
    }

    _attachClipSignals() {
        const container = this.workspace?._container;
        const lm = container?.layout_manager;
        const stateAdj = lm?._stateAdjustment;
        if (!container || !lm)
            return;

        if (stateAdj) {
            this._stateValueId = stateAdj.connect('notify::value', () => {
                if (!this.workspace)
                    return;
                if (Main.overview.visible && this._host.isPaperStripLayout(lm)) {
                    this.edgeEffects.setClipDesired(true);
                    this.applyOverviewClip(container.allocation);
                    if (!lm._layoutFrozen && lm._layout)
                        lm._lastBox = null;
                    this.syncEdgeFades();
                    this.scheduleMinimapSync();
                } else {
                    this.clearOverviewClip();
                    this.clearAllEdgeFades();
                    this.hideMinimap();
                }
            });
        }

        this._allocationId = container.connect('notify::allocation', () => {
            if (!this.workspace)
                return;
            this.syncOverviewClip();
        });

        this._hasClipId = container.connect('notify::has-clip', () => {
            this.edgeEffects.handleHasClipChanged();
        });
    }

    markUserScrolled() {
        this._userScrolled = true;
        this.clearFollowWindow();
    }

    clearFollowWindow() {
        this._pendingEnsureWindow = null;
        this._followWindow = null;
        this._followUntilUs = 0;
    }

    requestEnsureWindow(metaWindow, followResizeMs = FOLLOW_RESIZE_WINDOW_MS) {
        if (!metaWindow)
            return;
        this._pendingEnsureWindow = metaWindow;
        this._followWindow = metaWindow;
        this._followUntilUs = followResizeMs > 0
            ? GLib.get_monotonic_time() + followResizeMs * 1000
            : 0;
        this._userScrolled = false;
    }

    canScroll() {
        return (this.maxScrollX - this.minScrollX) > 0.5;
    }

    getVisibleStripWidth() {
        return Math.max(1, this.area.width / Math.max(0.1, this.scale));
    }

    _findWindowSpan(metaWindow) {
        if (!metaWindow)
            return null;
        for (const col of this.virtualColumns) {
            if (col.windows.some(w => w.metaWindow === metaWindow))
                return { x: col.x, width: col.width };
        }
        return null;
    }

    _scrollByStripDelta(scrollDelta) {
        const container = this.workspace?._container;
        const baseTarget = NiriDriver.isAnimating(container, OVERVIEW_SCROLL_PROP)
            ? this._scrollTarget
            : this.scrollX;
        const nextTarget = clamp(baseTarget + scrollDelta, this.minScrollX, this.maxScrollX);
        this.animateScrollTo(nextTarget);
    }

    _onHorizontalScroll(dx, dy) {
        if (!Main.overview.visible ||
            !this.canScroll() ||
            !this._host.isPaperStripLayout(this.workspace?._container?.layout_manager))
            return;

        if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 0.001) {
            this.markUserScrolled();
            this._scrollByStripDelta(dx * WHEEL_SCROLL_STEP_PX);
        }
    }

    _handleZoomScroll(event, direction) {
        let zoomDelta = 0;
        if (direction === Clutter.ScrollDirection.UP) {
            zoomDelta = ZOOM_SCROLL_STEP;
        } else if (direction === Clutter.ScrollDirection.DOWN) {
            zoomDelta = -ZOOM_SCROLL_STEP;
        } else if (direction === Clutter.ScrollDirection.SMOOTH) {
            const [, dy] = event.get_scroll_delta();
            if (Math.abs(dy) > 0.001) {
                if (event.get_scroll_source?.() !== Clutter.ScrollSource.WHEEL)
                    zoomDelta = -dy * ZOOM_SCROLL_STEP;
                else
                    return Clutter.EVENT_STOP;
            }
        }

        if (Math.abs(zoomDelta) <= 0.0001)
            return null;

        const baseZoom = this._zoomTarget ?? this.zoomFactor;
        const nextZoom = clamp(baseZoom + zoomDelta, USER_MIN_ZOOM, MAX_ZOOM);
        let anchor = null;
        const container = this.workspace?._container;
        if (container && this.area.width > 0) {
            const [stageX, stageY] = this._host.getPointerCoordsAndMods();
            const [ok, xWs] = container.transform_stage_point(stageX, stageY);
            if (ok) {
                const fracX = clamp((xWs - this.area.x) / this.area.width, 0, 1);
                const stripX = this.scrollX + (this.workAreaOffsetX ?? 0) + fracX * this.getVisibleStripWidth();
                anchor = { stripX, fracX };
            }
        }
        this._userZoom = nextZoom;
        if (anchor) {
            this.markUserScrolled();
            this.stopScroll();
        }
        this.animateZoomTo(nextZoom, anchor);
        return Clutter.EVENT_STOP;
    }

    _onScrollEvent(event) {
        if (!Main.overview.visible ||
            !this._host.isPaperStripLayout(this.workspace?._container?.layout_manager))
            return Clutter.EVENT_PROPAGATE;

        const direction = event.get_scroll_direction();
        const mods = event.get_state();
        const ctrlHeld = (mods & Clutter.ModifierType.CONTROL_MASK) !== 0;

        if (ctrlHeld) {
            const handled = this._handleZoomScroll(event, direction);
            if (handled !== null)
                return handled;
        }

        if (!this.canScroll())
            return Clutter.EVENT_PROPAGATE;

        const shiftHeld = (mods & Clutter.ModifierType.SHIFT_MASK) !== 0;

        if (direction === Clutter.ScrollDirection.LEFT) {
            this.markUserScrolled();
            this._scrollByStripDelta(-WHEEL_SCROLL_STEP_PX);
            return Clutter.EVENT_STOP;
        }
        if (direction === Clutter.ScrollDirection.RIGHT) {
            this.markUserScrolled();
            this._scrollByStripDelta(WHEEL_SCROLL_STEP_PX);
            return Clutter.EVENT_STOP;
        }

        if (shiftHeld) {
            if (direction === Clutter.ScrollDirection.UP) {
                this.markUserScrolled();
                this._scrollByStripDelta(-WHEEL_SCROLL_STEP_PX);
                return Clutter.EVENT_STOP;
            }
            if (direction === Clutter.ScrollDirection.DOWN) {
                this.markUserScrolled();
                this._scrollByStripDelta(WHEEL_SCROLL_STEP_PX);
                return Clutter.EVENT_STOP;
            }
            if (direction === Clutter.ScrollDirection.SMOOTH) {
                const [, dy] = event.get_scroll_delta();
                if (Math.abs(dy) > 0.001) {
                    this.markUserScrolled();
                    if (event.get_scroll_source?.() !== Clutter.ScrollSource.WHEEL)
                        this._scrollByStripDelta(dy * WHEEL_SCROLL_STEP_PX);
                    return Clutter.EVENT_STOP;
                }
            }
        }

        // Propagate plain vertical wheel so native Overview workspace switching works
        return Clutter.EVENT_PROPAGATE;
    }

    animateScrollTo(target, { initialVelocity } = {}) {
        const container = this.workspace?._container;
        if (!container)
            return;

        const clamped = clamp(target, this.minScrollX, this.maxScrollX);
        this._scrollTarget = clamped;

        NiriDriver.animateSpring(
            container,
            OVERVIEW_SCROLL_PROP,
            clamped,
            NIRI_PRESETS.horizontalViewMovement,
            {
                from: this.scrollX,
                initialVelocity,
                onUpdate: val => {
                    if (!this.workspace)
                        return;
                    this.scrollX = clamp(val, this.minScrollX, this.maxScrollX);
                    this._host.invalidateStripSlots(this.workspace);
                    if (this.dropTarget && this._host.getActiveDrag()?.currentWorkspace === this.workspace)
                        this.dragFeedback.updateIndicatorGeometry(true);
                },
                onComplete: () => {
                    if (!this.workspace)
                        return;
                    this.scrollX = clamp(this._scrollTarget, this.minScrollX, this.maxScrollX);
                    this._host.invalidateStripSlots(this.workspace);
                    if (this.dropTarget && this._host.getActiveDrag()?.currentWorkspace === this.workspace)
                        this.dragFeedback.updateIndicatorGeometry(true);
                },
            }
        );
    }

    stopScroll() {
        const container = this.workspace?._container;
        if (container)
            NiriDriver.cancelProperty(container, OVERVIEW_SCROLL_PROP);
        this._scrollTarget = this.scrollX;
    }

    syncZoomFactor(targetAutoZoom) {
        if (this._host.isDragActive() && this._zoomFrozenValue !== null)
            return this._zoomFrozenValue;

        this._autoZoom = clamp(targetAutoZoom, USER_MIN_ZOOM, MAX_ZOOM);
        const desired = this._userZoom !== null ? this._userZoom : this._autoZoom;
        const container = this.workspace?._container;

        if (!this._zoomInitialized || Main.overview.animationInProgress || !animationsAllowed() || !container) {
            if (container)
                NiriDriver.cancelProperty(container, OVERVIEW_ZOOM_PROP);
            this.zoomFactor = desired;
            this._zoomTarget = desired;
            if (!Main.overview.animationInProgress)
                this._zoomInitialized = true;
            return this.zoomFactor;
        }

        if (Math.abs(desired - this._zoomTarget) > 0.002)
            this.animateZoomTo(desired);

        return this.zoomFactor;
    }

    animateZoomTo(targetZoom, anchor = null) {
        const container = this.workspace?._container;
        if (!container)
            return;

        const clamped = clamp(targetZoom, USER_MIN_ZOOM, MAX_ZOOM);
        this._zoomTarget = clamped;

        const applyZoomStep = z => {
            if (!this.workspace)
                return;
            this.zoomFactor = clamp(z, USER_MIN_ZOOM, MAX_ZOOM);
            if (anchor) {
                const deskW = this.workAreaWidth || (this.area.width / Math.max(0.1, this.baseScale));
                const visW = deskW / Math.max(0.1, this.zoomFactor);
                this.scrollX = anchor.stripX - anchor.fracX * visW - (this.workAreaOffsetX ?? 0);
                this._scrollTarget = this.scrollX;
            }
            this._host.invalidateStripSlots(this.workspace, false);
            if (this.dropTarget && this._host.getActiveDrag()?.currentWorkspace === this.workspace)
                this.dragFeedback.updateIndicatorGeometry(true);
        };

        NiriDriver.animateSpring(
            container,
            OVERVIEW_ZOOM_PROP,
            clamped,
            NIRI_PRESETS.overviewOpenClose,
            {
                from: this.zoomFactor,
                onUpdate: val => applyZoomStep(val),
                onComplete: () => applyZoomStep(this._zoomTarget),
            }
        );
    }

    stopZoom() {
        const container = this.workspace?._container;
        if (container)
            NiriDriver.cancelProperty(container, OVERVIEW_ZOOM_PROP);
        this._zoomTarget = this.zoomFactor;
    }

    setScrollImmediate(x) {
        const clamped = clamp(x, this.minScrollX, this.maxScrollX);
        const container = this.workspace?._container;
        if (container)
            NiriDriver.cancelProperty(container, OVERVIEW_SCROLL_PROP);
        this.scrollX = clamped;
        this._scrollTarget = clamped;
        if (this.workspace) {
            this._host.invalidateStripSlots(this.workspace);
            if (this.dropTarget && this._host.getActiveDrag()?.currentWorkspace === this.workspace)
                this.dragFeedback.updateIndicatorGeometry(true);
        }
    }

    clampScrollBounds() {
        const container = this.workspace?._container;
        if (container && (!this.canScroll() || this._scrollTarget < this.minScrollX || this._scrollTarget > this.maxScrollX))
            NiriDriver.cancelProperty(container, OVERVIEW_SCROLL_PROP);
        this.scrollX = clamp(this.scrollX, this.minScrollX, this.maxScrollX);
        this._scrollTarget = clamp(this._scrollTarget, this.minScrollX, this.maxScrollX);
    }

    syncInitialScrollFromSpace(space) {
        if (this.scrollInitialized || this._userScrolled || !space)
            return;
        // Center the active desktop viewport inside the currently zoomed strip viewport
        const visW = this.getVisibleStripWidth();
        const deskW = this.workAreaWidth || visW;
        const desktopCenterX = -(space.targetX ?? 0) + (this.workAreaOffsetX ?? 0) + deskW / 2;
        const desiredX = desktopCenterX - visW / 2 - (this.workAreaOffsetX ?? 0);
        const initialX = clamp(desiredX, this.minScrollX, this.maxScrollX);
        if (!Main.overview.animationInProgress)
            this.scrollInitialized = true;
        const container = this.workspace?._container;
        if (container)
            NiriDriver.cancelProperty(container, OVERVIEW_SCROLL_PROP);
        this.scrollX = initialX;
        this._scrollTarget = initialX;
    }

    ensureWindowVisibleInStrip(metaWindow, animate = true) {
        const space = this._host.getSpaceForWorkspace(this.metaWorkspace);
        const container = this.workspace?._container;
        const isAnimating = Boolean(
            container && NiriDriver.isAnimating(container, OVERVIEW_SCROLL_PROP)
        );
        const currentRef = isAnimating ? this._scrollTarget : this.scrollX;

        let targetScroll;
        if (space && space.selectedWindow === metaWindow && space.indexOf(metaWindow) >= 0) {
            targetScroll = clamp(-(space.targetX ?? 0), this.minScrollX, this.maxScrollX);
        } else {
            const span = this._findWindowSpan(metaWindow);
            if (!span)
                return false;

            const visibleStripWidth = this.getVisibleStripWidth();
            const offsetX = this.workAreaOffsetX ?? 0;
            const visibleMin = currentRef + offsetX;
            const visibleMax = visibleMin + visibleStripWidth;

            targetScroll = currentRef;
            if (span.width >= visibleStripWidth || span.x < visibleMin)
                targetScroll = span.x - offsetX;
            else if (span.x + span.width > visibleMax)
                targetScroll = span.x + span.width - visibleStripWidth - offsetX;

            targetScroll = clamp(targetScroll, this.minScrollX, this.maxScrollX);
        }

        if (Math.abs(targetScroll - currentRef) > 0.5 ||
            (!isAnimating && Math.abs(targetScroll - this.scrollX) > 0.5)) {
            if (animate)
                this.animateScrollTo(targetScroll);
            else
                this.setScrollImmediate(targetScroll);
        }
        return true;
    }

    flushPendingEnsureWindow() {
        if (this._userScrolled || this._host.getActiveDrag()?.currentWorkspace === this.workspace)
            return;

        const opening = Boolean(Main.overview.animationInProgress);
        if (this._pendingEnsureWindow) {
            const found = this.ensureWindowVisibleInStrip(
                this._pendingEnsureWindow,
                animationsAllowed() && !opening
            );
            if (found && !opening)
                this._pendingEnsureWindow = null;
            return;
        }

        if (this._followWindow) {
            if (GLib.get_monotonic_time() > this._followUntilUs) {
                this._followWindow = null;
                this._followUntilUs = 0;
                return;
            }
            this.ensureWindowVisibleInStrip(
                this._followWindow,
                animationsAllowed() && !opening
            );
        }
    }

    workspaceToStrip(xWs, yWs) {
        return stripFromWorkspaceCoords(this, xWs, yWs);
    }

    stripToWorkspaceRect(rect) {
        return workspaceRectFromStrip(this, rect);
    }

    setDropTarget(target) {
        this.dragFeedback.setDropTarget(target);
    }

    updateEdgeAutoScroll(xWs, stageX, stageY) {
        this.dragFeedback.updateEdgeAutoScroll(xWs, stageX, stageY);
    }

    clearDragFeedback(immediate = false) {
        this.dragFeedback.clearDragFeedback(immediate);
    }

    applyOverviewClip(box) {
        this.edgeEffects.applyOverviewClip(box);
    }

    clearOverviewClip() {
        this.edgeEffects.clearOverviewClip();
    }

    syncOverviewClip(fallbackBox = null) {
        this.edgeEffects.syncOverviewClip(fallbackBox);
    }

    settleMotionNow() {
        this.stopZoom();
        this.setScrollImmediate(this._scrollTarget);
        this.dragFeedback.settleMotionNow();
        this.syncEdgeFades();
        this.syncMinimap();
    }

    clearEdgeFadeForPreview(preview) {
        this.edgeEffects.clearEdgeFadeForPreview(preview);
    }

    clearAllEdgeFades() {
        this.edgeEffects.clearAllEdgeFades();
    }

    syncEdgeFades(slots = null) {
        this.edgeEffects.syncEdgeFades(slots);
    }

    syncMinimapInteractivity() {
        this.minimap.syncInteractivity();
    }

    scheduleMinimapSync() {
        this.minimap.scheduleSync();
    }

    hideMinimap() {
        this.minimap.hide();
    }

    syncMinimap() {
        this.minimap.sync();
    }

    findCenterColumnWindow(space) {
        if (!this.virtualColumns.length)
            return space?.findBestVisibleWindow?.() ?? null;

        const visW = this.getVisibleStripWidth();
        const viewCenterX = this.scrollX + (this.workAreaOffsetX ?? 0) + visW / 2;

        let bestCol = null;
        let bestDist = Infinity;
        for (const col of this.virtualColumns) {
            const colCenter = col.x + col.width / 2;
            const dist = Math.abs(colCenter - viewCenterX);
            if (dist < bestDist) {
                bestDist = dist;
                bestCol = col;
            }
        }
        if (!bestCol || bestCol.windows.length === 0)
            return space?.findBestVisibleWindow?.() ?? null;

        if (space?.selectedWindow && bestCol.windows.some(w => w.metaWindow === space.selectedWindow))
            return space.selectedWindow;
        return bestCol.windows[0].metaWindow;
    }

    _detachSignalsAndActions() {
        const container = this.workspace?._container;
        const lm = container?.layout_manager;
        const stateAdj = lm?._stateAdjustment;

        if (stateAdj && this._stateValueId !== 0) {
            try {
                stateAdj.disconnect(this._stateValueId);
            } catch (e) {
                // Adjustment may already be disposed
            }
            this._stateValueId = 0;
        }

        if (container) {
            if (this._allocationId !== 0) {
                try {
                    container.disconnect(this._allocationId);
                } catch (e) {
                    // Container may already be disposed
                }
                this._allocationId = 0;
            }
            if (this._hasClipId !== 0) {
                try {
                    container.disconnect(this._hasClipId);
                } catch (e) {
                    // Container may already be disposed
                }
                this._hasClipId = 0;
            }
        }

        if (this.workspace) {
            if (this._scrollEventId !== 0) {
                try {
                    this.workspace.disconnect(this._scrollEventId);
                } catch (e) {
                    // Workspace may already be disposed
                }
                this._scrollEventId = 0;
            }
            if (this._scrollController) {
                try {
                    if (this._scrollController.get_actor?.() === this.workspace)
                        this.workspace.remove_action(this._scrollController);
                } catch (e) {
                    // Workspace or action may already be disposed
                }
            }
            if (this._panGesture) {
                try {
                    if (this._panGesture.get_actor?.() === this.workspace)
                        this.workspace.remove_action(this._panGesture);
                } catch (e) {
                    // Workspace or action may already be disposed
                }
            }
            if (this._destroyId !== 0) {
                try {
                    this.workspace.disconnect(this._destroyId);
                } catch (e) {
                    // Workspace may already be disposed
                }
                this._destroyId = 0;
            }
        }

        return lm;
    }

    destroy(retriggerNativeLayout = false) {
        this.stopScroll();
        this.stopZoom();
        this.dragFeedback.destroy();
        this.edgeEffects.destroy();
        this.minimap.destroy();

        const lm = this._detachSignalsAndActions();

        if (retriggerNativeLayout && this._host.isPaperStripLayout(lm)) {
            try {
                lm._layout = null;
                lm._needsLayout = true;
                lm._lastBox = null;
                lm.layout_changed();
            } catch (e) {
                // LayoutManager may already be disposed
            }
        }

        this._scrollController = null;
        this._panGesture = null;
        this.windowOffsets.clear();
        this.virtualColumns = [];
        this.floatingEntries = [];
        this.clearFollowWindow();
        this._userScrolled = false;
        this.workspace = null;
    }
}
