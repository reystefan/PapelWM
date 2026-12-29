import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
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
import * as OverviewResize from './overviewResize.js';
import * as OverviewSlotMotion from './overviewSlotMotion.js';

import {
    MAX_ZOOM,
    USER_MIN_ZOOM,
    classifyOverviewScrollEvent,
    computeAnchoredZoomScroll,
    computeEmptyStripGeometry,
    computeEnsureWindowScroll,
    computeStripScrollBounds,
    createScrollClassifierState,
    resetScrollClassifierState,
} from './overviewScrollMath.js';

const OVERVIEW_SCROLL_PROP = '_niri_overview_scroll';
const OVERVIEW_ZOOM_PROP = '_niri_overview_zoom';
const FOLLOW_RESIZE_WINDOW_MS = 500;

const SCROLL_DIRECTIONS = {
    [Clutter.ScrollDirection.UP]: 'up',
    [Clutter.ScrollDirection.DOWN]: 'down',
    [Clutter.ScrollDirection.LEFT]: 'left',
    [Clutter.ScrollDirection.RIGHT]: 'right',
    [Clutter.ScrollDirection.SMOOTH]: 'smooth',
};

const SCROLL_SOURCES = {
    [Clutter.ScrollSource.WHEEL]: 'wheel',
    [Clutter.ScrollSource.FINGER]: 'finger',
    [Clutter.ScrollSource.CONTINUOUS]: 'continuous',
};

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

        this._pendingEnsureWindow = null;
        this._followWindow = null;
        this._followUntilUs = 0;
        this._userScrolled = false;

        // Scroll state driven by NiriMotionDriver
        this.scrollX = 0;
        this._scrollTarget = 0;
        this._panStartScrollX = 0;
        this._scrollClassifier = createScrollClassifierState();

        // Clutter 51 input controllers and signal handles
        this._workspaceDestroyed = false;
        this._container = null;
        this._containerDestroyId = 0;
        this._stateAdj = null;
        this._scrollEventId = 0;
        this._panGesture = null;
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

    _attachControllers() {
        const wsActor = this.workspace;
        if (!wsActor)
            return;

        // Attach to Workspace._container (reactive) because Workspace itself has reactive: false.
        const container = this._container;
        if (container) {
            this._scrollEventId = container.connect(
                'scroll-event',
                (_actor, event) => this.handleScrollEvent(event)
            );

            this._panGesture = new Clutter.PanGesture({
                pan_axis: Clutter.PanAxis.X,
                begin_threshold: 4,
                required_button: Clutter.BUTTON_SECONDARY,
            });
            this._panGesture.connect('may-recognize', () => {
                return Boolean(
                    Main.overview.visible &&
                    !Main.overview.closing &&
                    !this._host.isDragActive() &&
                    this.canScroll() &&
                    this._host.isPaperStripLayout(container.layout_manager)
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
            // CAPTURE phase beats WindowPreview's St.DndStartGesture/ClickGesture on secondary button.
            container.add_action_full(
                'papelwm-overview-pan',
                Clutter.EventPhase.CAPTURE,
                this._panGesture
            );
        }

        this._destroyId = wsActor.connect('destroy', () => {
            this._workspaceDestroyed = true;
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
            this._scrollEventId = 0;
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

    resetScrollGestureState() {
        resetScrollClassifierState(this._scrollClassifier);
    }

    resetZoomBounds() {
        this.maxZoom = MAX_ZOOM;
        this.leftChromeInset = 0;
        this.rightChromeInset = 0;
    }

    _applyZoomDelta(zoomDelta) {
        if (Math.abs(zoomDelta) <= 0.0001)
            return;

        const maxZoom = clamp(this.maxZoom ?? MAX_ZOOM, USER_MIN_ZOOM, MAX_ZOOM);
        const baseZoom = clamp(this._zoomTarget ?? this.zoomFactor, USER_MIN_ZOOM, maxZoom);
        const nextZoom = clamp(baseZoom + zoomDelta, USER_MIN_ZOOM, maxZoom);
        if (Math.abs(nextZoom - baseZoom) <= 0.0001 && Math.abs(nextZoom - this.zoomFactor) <= 0.0001)
            return;

        let anchor = null;
        const container = this.workspace?._container;
        if (container && this.area.width > 0) {
            const [stageX, stageY] = this._host.getPointerCoordsAndMods();
            const [ok, xWs] = container.transform_stage_point(stageX, stageY);
            if (ok) {
                const fracX = clamp((xWs - this.area.x) / this.area.width, 0, 1);
                const deskW = this.workAreaWidth || (this.area.width / Math.max(0.1, this.baseScale));
                const { anchorStripX } = computeAnchoredZoomScroll({
                    currentScrollX: this.scrollX,
                    workAreaWidth: deskW,
                    workAreaOffsetX: this.workAreaOffsetX ?? 0,
                    currentZoom: this.zoomFactor,
                    nextZoom,
                    fracX,
                });
                anchor = { stripX: anchorStripX, fracX };
            }
        }
        this._userZoom = nextZoom;
        if (anchor) {
            this.markUserScrolled();
            this.stopScroll();
        }
        this.animateZoomTo(nextZoom, anchor);
    }

    handleScrollEvent(event) {
        if (!Main.overview.visible ||
            Main.overview.closing ||
            this._host.isDragActive() ||
            !this._host.isPaperStripLayout(this.workspace?._container?.layout_manager)) {
            return Clutter.EVENT_PROPAGATE;
        }

        const direction = SCROLL_DIRECTIONS[event.get_scroll_direction()];
        if (!direction)
            return Clutter.EVENT_PROPAGATE;

        const source = SCROLL_SOURCES[event.get_scroll_source()] ?? 'unknown';
        const mods = event.get_state();
        const ctrlHeld = (mods & Clutter.ModifierType.CONTROL_MASK) !== 0;
        const shiftHeld = (mods & Clutter.ModifierType.SHIFT_MASK) !== 0;
        const [dx, dy] = direction === 'smooth' ? event.get_scroll_delta() : [0, 0];
        const pointerEmulated = (event.get_flags() & Clutter.EventFlags.FLAG_POINTER_EMULATED) !== 0;
        const finishFlags = direction === 'smooth' ? event.get_scroll_finish_flags() : 0;

        const result = classifyOverviewScrollEvent(this._scrollClassifier, {
            direction,
            source,
            dx,
            dy,
            ctrlHeld,
            shiftHeld,
            pointerEmulated,
            finishFlags,
            timeMs: event.get_time(),
            canScroll: this.canScroll(),
        });

        switch (result.action) {
        case 'zoom':
            this._applyZoomDelta(result.delta);
            return Clutter.EVENT_STOP;
        case 'scroll':
            this.markUserScrolled();
            this._scrollByStripDelta(result.delta);
            return Clutter.EVENT_STOP;
        case 'stop':
            return Clutter.EVENT_STOP;
        default:
            return Clutter.EVENT_PROPAGATE;
        }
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

    syncZoomFactor(targetAutoZoom, maxZoom = MAX_ZOOM) {
        const effectiveMax = clamp(maxZoom, USER_MIN_ZOOM, MAX_ZOOM);
        this.maxZoom = effectiveMax;
        if (this._host.isDragActive() && this._zoomFrozenValue !== null)
            return this._zoomFrozenValue;

        this._autoZoom = clamp(targetAutoZoom, USER_MIN_ZOOM, effectiveMax);
        if (this._userZoom !== null)
            this._userZoom = clamp(this._userZoom, USER_MIN_ZOOM, effectiveMax);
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

        const maxZoom = clamp(this.maxZoom ?? MAX_ZOOM, USER_MIN_ZOOM, MAX_ZOOM);
        const clamped = clamp(targetZoom, USER_MIN_ZOOM, maxZoom);
        this._zoomTarget = clamped;

        const applyZoomStep = z => {
            if (!this.workspace)
                return;
            const stepMax = clamp(this.maxZoom ?? MAX_ZOOM, USER_MIN_ZOOM, MAX_ZOOM);
            this.zoomFactor = clamp(z, USER_MIN_ZOOM, stepMax);
            if (this.baseScale > 0)
                this.scale = this.baseScale * this.zoomFactor;

            const deskW = this.workAreaWidth || (this.area.width / Math.max(0.1, this.baseScale));
            const offsetX = this.workAreaOffsetX ?? 0;
            const space = this._host.getSpaceForWorkspace(this.metaWorkspace);
            const { minScrollX, maxScrollX } = computeStripScrollBounds({
                totalStripWidth: this.totalStripWidth,
                workAreaWidth: deskW,
                workAreaOffsetX: offsetX,
                zoomFactor: this.zoomFactor,
                currentSpaceScrollX: -(space?.targetX ?? 0),
                userScrolled: this._userScrolled,
                centerFocusMode: this.centerFocusMode,
                firstCol: this.virtualColumns[0] ?? null,
                lastCol: this.virtualColumns[this.virtualColumns.length - 1] ?? null,
                scale: this.scale,
                leftChromeInset: this.leftChromeInset,
                rightChromeInset: this.rightChromeInset,
            });
            this.minScrollX = minScrollX;
            this.maxScrollX = maxScrollX;

            if (anchor) {
                const { scrollX } = computeAnchoredZoomScroll({
                    currentScrollX: this.scrollX,
                    workAreaWidth: deskW,
                    workAreaOffsetX: offsetX,
                    currentZoom: this.zoomFactor,
                    nextZoom: this.zoomFactor,
                    fracX: anchor.fracX,
                    anchorStripX: anchor.stripX,
                });
                this.scrollX = clamp(scrollX, minScrollX, maxScrollX);
                this._scrollTarget = this.scrollX;
            } else {
                this.scrollX = clamp(this.scrollX, minScrollX, maxScrollX);
                this._scrollTarget = clamp(this._scrollTarget, minScrollX, maxScrollX);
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
        this.scrollX = clamp(this.scrollX, this.minScrollX, this.maxScrollX);
        const clampedTarget = clamp(this._scrollTarget, this.minScrollX, this.maxScrollX);
        const targetOutOfBounds = Math.abs(clampedTarget - this._scrollTarget) > 0.5;
        this._scrollTarget = clampedTarget;

        if (!container)
            return;
        if (!this.canScroll()) {
            NiriDriver.cancelProperty(container, OVERVIEW_SCROLL_PROP);
            return;
        }
        if (NiriDriver.isAnimating(container, OVERVIEW_SCROLL_PROP)) {
            const activeTarget = NiriDriver.getTarget(container, OVERVIEW_SCROLL_PROP);
            const activeOutOfBounds = activeTarget !== undefined &&
                (activeTarget < this.minScrollX - 0.5 || activeTarget > this.maxScrollX + 0.5);
            if (targetOutOfBounds || activeOutOfBounds) {
                if (animationsAllowed() && Math.abs(clampedTarget - this.scrollX) > 0.5)
                    this.animateScrollTo(clampedTarget);
                else
                    NiriDriver.cancelProperty(container, OVERVIEW_SCROLL_PROP);
            }
        }
    }

    syncEmptyCardGeometry(space) {
        if (this.virtualColumns.length > 0 || (this.area.width > 0 && this.area.height > 0))
            return;

        const container = this.workspace?._container;
        const box = container?.allocation;
        if (!box)
            return;

        const areaWidth = box.get_width();
        const areaHeight = box.get_height();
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
        const container = this.workspace?._container;
        if (container)
            NiriDriver.cancelProperty(container, OVERVIEW_SCROLL_PROP);
        this.scrollX = initialX;
        this._scrollTarget = initialX;
    }

    ensureWindowVisibleInStrip(metaWindow, animate = true) {
        const span = this._findWindowSpan(metaWindow);
        if (!span)
            return false;

        const container = this.workspace?._container;
        const isAnimating = Boolean(
            container && NiriDriver.isAnimating(container, OVERVIEW_SCROLL_PROP)
        );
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

    syncPreviewSizeListeners(slots = null) {
        if (!this.workspace || this._workspaceDestroyed)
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
        if (!this.workspace || this._workspaceDestroyed || !Main.overview.visible || Main.overview.closing)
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

        if (container) {
            this._container = null;
            if (this._scrollEventId !== 0) {
                const id = this._scrollEventId;
                this._scrollEventId = 0;
                container.disconnect(id);
            }
            if (this._panGesture && this._panGesture.get_actor() === container)
                container.remove_action(this._panGesture);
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
        } else {
            this._scrollEventId = 0;
        }

        if (this.workspace && !this._workspaceDestroyed) {
            if (this._destroyId !== 0) {
                const id = this._destroyId;
                this._destroyId = 0;
                this.workspace.disconnect(id);
            }
        } else {
            this._destroyId = 0;
        }

        return lm;
    }

    destroy(retriggerNativeLayout = false) {
        if (this.workspace) {
            OverviewResize.finishForWorkspace(this.workspace, { fromDisable: true });
            OverviewSlotMotion.finishForWorkspace(this.workspace);
        }
        this.stopScroll();
        this.stopZoom();
        this.dragFeedback.destroy();
        this.edgeEffects.destroy();
        this.minimap.destroy();

        const lm = this._detachSignalsAndActions();

        if (retriggerNativeLayout && !this._workspaceDestroyed && lm && this._host.isPaperStripLayout(lm)) {
            lm._layout = null;
            lm._needsLayout = true;
            lm._lastBox = null;
            lm.layout_changed();
        }

        this._panGesture = null;
        resetScrollClassifierState(this._scrollClassifier);
        this.windowOffsets.clear();
        this.virtualColumns = [];
        this.floatingEntries = [];
        this.clearFollowWindow();
        this._userScrolled = false;
        this.workspace = null;
    }
}
