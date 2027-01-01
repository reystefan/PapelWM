import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../../shared/settings.js';
import { animationsAllowed } from '../../motion/driver.js';
import {
    clamp,
    workspaceToStrip as stripFromWorkspaceCoords,
    stripToWorkspaceRect as workspaceRectFromStrip,
} from '../dnd/dropTarget.js';
import { OverviewMinimap } from '../minimap/overviewMinimap.js';
import { StripEdgeEffects } from './edgeEffects.js';
import { StripDragFeedback } from '../dnd/dragFeedback.js';
import { StripScrollController } from './stripScrollController.js';
import * as OverviewResize from '../overviewResize.js';
import * as OverviewSlotMotion from '../overviewSlotMotion.js';

import {
    MAX_ZOOM,
    computeEmptyStripGeometry,
    computeEnsureWindowScroll,
    isEmptyStripAreaCurrent,
} from './overviewScrollMath.js';

const FOLLOW_RESIZE_WINDOW_MS = 500;

/**
 * Per-Workspace Overview strip state managing geometry, coordinates, window-visibility
 * tracking, and composition of scroll/zoom input, minimap, edge effects, and DnD feedback.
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
        this.maxZoom = MAX_ZOOM;
        this.leftChromeInset = 0;
        this.rightChromeInset = 0;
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
        this.centerFocusMode = false;
        this.minScrollX = 0;
        this.maxScrollX = 0;
        this.scrollInitialized = false;
        this.virtualColumns = [];
        this.floatingEntries = [];
        this.windowOffsets = new Map();

        this.dragFeedback = new StripDragFeedback(this, host);
        this.edgeEffects = new StripEdgeEffects(this, host);
        this.minimap = new OverviewMinimap(this, host);
        this.scrollController = new StripScrollController(this, host);

        this._pendingEnsureWindow = null;
        this._followWindow = null;
        this._followUntilUs = 0;
        this._userScrolled = false;

        // Scroll state driven by StripScrollController
        this.scrollX = 0;
        this._scrollTarget = 0;

        // Signal handles owned by WorkspaceStripState
        this._container = null;
        this._containerDestroyId = 0;
        this._stateAdj = null;
        this._destroyId = 0;
        this._stateValueId = 0;
        this._allocationId = 0;
        this._hasClipId = 0;
        this._previewSignals = new Map();

        this._attachClipSignals();
        this._attachControllers();
    }

    getLiveContainer() {
        return this._container;
    }

    get dropTarget() {
        return this.dragFeedback.dropTarget;
    }

    getIndicatorLayer() {
        return this.dragFeedback.getIndicatorLayer();
    }

    freezeZoom() {
        this.stopZoom();
        if (this._zoomFrozenValue === null)
            this._zoomFrozenValue = this.zoomFactor;
    }

    unfreezeZoom() {
        this._zoomFrozenValue = null;
    }

    isZoomFrozen() {
        return this._zoomFrozenValue !== null;
    }

    _attachControllers() {
        const wsActor = this.workspace;
        if (!wsActor)
            return;

        this.scrollController.attachToContainer(this._container);

        this._destroyId = wsActor.connect('destroy', () => {
            this._destroyId = 0;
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

        this._container = container;
        this._containerDestroyId = container.connect('destroy', () => {
            this._container = null;
            this._containerDestroyId = 0;
            this._allocationId = 0;
            this._hasClipId = 0;
            this.scrollController.onContainerDestroyed();
        });

        if (stateAdj) {
            this._stateAdj = stateAdj;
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
            if (this.hasPendingDropTarget())
                this.schedulePendingDropSync();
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

    resetScrollGestureState() {
        this.scrollController.resetScrollGestureState();
    }

    resetZoomBounds() {
        this.maxZoom = MAX_ZOOM;
        this.leftChromeInset = 0;
        this.rightChromeInset = 0;
    }

    handleScrollEvent(event, options) {
        return this.scrollController.handleScrollEvent(event, options);
    }

    animateScrollTo(target, options) {
        this.scrollController.animateScrollTo(target, options);
    }

    stopScroll() {
        this.scrollController.stopScroll();
    }

    syncZoomFactor(targetAutoZoom, maxZoom = MAX_ZOOM) {
        return this.scrollController.syncZoomFactor(targetAutoZoom, maxZoom);
    }

    animateZoomTo(targetZoom, anchor = null) {
        this.scrollController.animateZoomTo(targetZoom, anchor);
    }

    stopZoom() {
        this.scrollController.stopZoom();
    }

    setScrollImmediate(x) {
        this.scrollController.setScrollImmediate(x);
    }

    clampScrollBounds() {
        this.scrollController.clampScrollBounds();
    }

    syncEmptyCardGeometry(space) {
        if (this.virtualColumns.length > 0)
            return;

        const container = this.workspace?._container;
        const box = container?.allocation;
        if (!box)
            return;

        const areaWidth = box.get_width();
        const areaHeight = box.get_height();
        if (isEmptyStripAreaCurrent(this.area, box.x1, box.y1, areaWidth, areaHeight))
            return;
        const monitor = Main.layoutManager.monitors[this.monitorIndex] ?? space?.monitor;
        if (!monitor || !Main.layoutManager.monitors.includes(monitor))
            return;
        const workArea = Main.layoutManager.getWorkAreaForMonitor(monitor.index);
        if (!workArea)
            return;

        const scaleFactor = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const geom = computeEmptyStripGeometry({
            areaX: box.x1,
            areaY: box.y1,
            areaWidth,
            areaHeight,
            monitorX: monitor.x,
            workAreaX: workArea.x,
            workAreaWidth: workArea.width,
            workAreaHeight: workArea.height,
            verticalMargin: Settings.prefs?.vertical_margin ?? 0,
            verticalMarginBottom: Settings.prefs?.vertical_margin_bottom ?? 0,
            scaleFactor,
            showMinimap: Settings.prefs?.overview_show_minimap !== false,
        });
        if (!geom)
            return;

        this.area = geom.area;
        this.baseScale = geom.baseScale;
        this.scale = geom.scale;
        this.zoomFactor = geom.zoomFactor;
        this.maxZoom = geom.zoomFactor;
        this.leftChromeInset = 0;
        this.rightChromeInset = 0;
        this.originX = geom.originX;
        this.originY = geom.originY;
        this.workAreaWidth = geom.workAreaWidth;
        this.workAreaOffsetX = geom.workAreaOffsetX;
        this.stripTopY = geom.stripTopY;
        this.workAreaHeight = geom.workAreaHeight;
        this.minScrollX = 0;
        this.maxScrollX = 0;
        this.scrollX = 0;
        this._scrollTarget = 0;
        this.virtualColumns = [];
        this.floatingEntries = [];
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
        this.stopScroll();
        this.scrollX = initialX;
        this._scrollTarget = initialX;
    }

    ensureWindowVisibleInStrip(metaWindow, animate = true) {
        const span = this._findWindowSpan(metaWindow);
        if (!span)
            return false;

        const isAnimating = this.scrollController.isScrollAnimating();
        const currentRef = isAnimating ? this._scrollTarget : this.scrollX;

        const leftChromeStrip = this.scale > 0 ? this.leftChromeInset / this.scale : 0;
        const rightChromeStrip = this.scale > 0 ? this.rightChromeInset / this.scale : 0;
        const targetScroll = computeEnsureWindowScroll({
            span,
            gap: Settings.prefs?.window_gap ?? 16,
            currentScrollX: currentRef,
            visibleStripWidth: this.getVisibleStripWidth(),
            workAreaOffsetX: this.workAreaOffsetX ?? 0,
            minScrollX: this.minScrollX,
            maxScrollX: this.maxScrollX,
            leftChromeStrip,
            rightChromeStrip,
        });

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

    hasPendingDropTarget() {
        return this.dragFeedback.hasPendingDropTarget();
    }

    setPendingDropTarget(target, options) {
        this.dragFeedback.setPendingDropTarget(target, options);
    }

    clearPendingDrop(immediate = false) {
        this.dragFeedback.clearPendingDrop(immediate);
    }

    pausePendingDropForOverviewClose() {
        this.dragFeedback.pausePendingForOverviewClose();
    }

    schedulePendingDropSync() {
        this.dragFeedback.schedulePendingDropSync();
    }

    clearDropTargetForEdgeScroll() {
        this.dragFeedback.clearDropTargetForEdgeScroll();
    }

    updateExternalEdgeAutoScroll(params) {
        this.dragFeedback.updateExternalEdgeAutoScroll(params);
    }

    stopEdgeAutoScroll() {
        this.dragFeedback.stopEdgeAutoScroll();
    }

    getWallpaperStageRect() {
        const bg = this.workspace?._background;
        if (!bg || !bg.visible || !bg.mapped)
            return null;
        const [x, y] = bg.get_transformed_position();
        const [width, height] = bg.get_transformed_size();
        if (!Number.isFinite(x) || !Number.isFinite(y) ||
            !Number.isFinite(width) || !Number.isFinite(height) ||
            width <= 80 || height <= 80) {
            return null;
        }
        return { x, y, width, height };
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
        this.minimap.settleMotionNow();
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

    syncPreviewSizeListeners(slots = null) {
        if (!this.workspace)
            return;

        const activePreviews = new Set();
        if (Array.isArray(slots) && slots.length > 0) {
            for (const slot of slots) {
                const preview = slot?.[4];
                if (preview)
                    activePreviews.add(preview);
            }
        } else {
            const windows = this.workspace?._container?.layout_manager?._windows;
            if (windows) {
                for (const preview of windows.keys()) {
                    if (preview)
                        activePreviews.add(preview);
                }
            }
        }

        for (const [preview, rec] of [...this._previewSignals.entries()]) {
            if (activePreviews.has(preview))
                continue;
            this._previewSignals.delete(preview);
            this._disconnectPreviewSignalRecord(preview, rec);
        }

        for (const preview of activePreviews) {
            if (this._previewSignals.has(preview))
                continue;
            const rec = { sizeChangedId: 0, destroyId: 0 };
            rec.sizeChangedId = preview.connect(
                'size-changed',
                () => this._onPreviewSizeChanged(preview)
            );
            rec.destroyId = preview.connect('destroy', () => {
                const current = this._previewSignals.get(preview);
                if (current) {
                    current.sizeChangedId = 0;
                    current.destroyId = 0;
                    this._previewSignals.delete(preview);
                }
            });
            this._previewSignals.set(preview, rec);
        }
    }

    _disconnectPreviewSignalRecord(preview, rec) {
        if (rec.sizeChangedId !== 0) {
            const id = rec.sizeChangedId;
            rec.sizeChangedId = 0;
            preview.disconnect(id);
        }
        if (rec.destroyId !== 0) {
            const id = rec.destroyId;
            rec.destroyId = 0;
            preview.disconnect(id);
        }
    }

    clearPreviewSizeListeners() {
        for (const [preview, rec] of [...this._previewSignals.entries()]) {
            this._previewSignals.delete(preview);
            this._disconnectPreviewSignalRecord(preview, rec);
        }
    }

    _onPreviewSizeChanged(preview) {
        if (!this.workspace || !Main.overview.visible || Main.overview.closing)
            return;
        if (this._host.getActiveDrag()?.preview === preview)
            return;
        if (OverviewResize.isResizingPreview(preview))
            return;
        if (!this._host.isPaperStripLayout(this.workspace._container?.layout_manager))
            return;
        this._host.invalidateStripSlots(this.workspace, true);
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

    applyMinimapTheme() {
        this.minimap.applyTheme();
    }

    findCenterColumnWindow(space) {
        if (!this.virtualColumns.length)
            return space?.findBestVisibleWindow() ?? null;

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
            return space?.findBestVisibleWindow() ?? null;

        if (space?.selectedWindow && bestCol.windows.some(w => w.metaWindow === space.selectedWindow))
            return space.selectedWindow;
        return bestCol.windows[0].metaWindow;
    }

    _detachSignalsAndActions() {
        this.clearPreviewSizeListeners();
        const container = this._container;
        const lm = container?.layout_manager;

        if (this._stateAdj && this._stateValueId !== 0) {
            const id = this._stateValueId;
            this._stateValueId = 0;
            this._stateAdj.disconnect(id);
        }
        this._stateAdj = null;

        this.scrollController.detachFromContainer(container);

        if (container) {
            this._container = null;
            if (this._containerDestroyId !== 0) {
                const id = this._containerDestroyId;
                this._containerDestroyId = 0;
                container.disconnect(id);
            }
            if (this._allocationId !== 0) {
                const id = this._allocationId;
                this._allocationId = 0;
                container.disconnect(id);
            }
            if (this._hasClipId !== 0) {
                const id = this._hasClipId;
                this._hasClipId = 0;
                container.disconnect(id);
            }
        }

        if (this.workspace && this._destroyId !== 0) {
            const id = this._destroyId;
            this._destroyId = 0;
            this.workspace.disconnect(id);
        }

        return lm;
    }

    destroy(retriggerNativeLayout = false) {
        if (this.workspace) {
            OverviewResize.finishForWorkspace(this.workspace, { fromDisable: true });
            OverviewSlotMotion.finishForWorkspace(this.workspace);
        }
        this.scrollController.destroy();
        this.dragFeedback.destroy();
        this.edgeEffects.destroy();
        this.minimap.destroy();

        const lm = this._detachSignalsAndActions();

        if (retriggerNativeLayout && lm && this._host.isPaperStripLayout(lm)) {
            lm._layout = null;
            lm._needsLayout = true;
            lm._lastBox = null;
            lm.layout_changed();
        }

        this.windowOffsets.clear();
        this.virtualColumns = [];
        this.floatingEntries = [];
        this.clearFollowWindow();
        this._userScrolled = false;
        this.workspace = null;
    }
}
