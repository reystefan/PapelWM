import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as WindowPreview from 'resource:///org/gnome/shell/ui/windowPreview.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';

import { NiriAnimator, OverviewLayout, Patches, Scratch, Settings, Tiling, Utils } from './imports.js';
import * as WindowState from './core/windowState.js';

const { NIRI_PRESETS } = NiriAnimator;

const OVERVIEW_SCROLL_PROP = '_niri_overview_scroll';
const OVERVIEW_ZOOM_PROP = '_niri_overview_zoom';
const OVERVIEW_GAP_PREFIX = '_niri_overview_gap_';
const WHEEL_SCROLL_STEP_PX = 140;
const USER_MIN_ZOOM = 0.35;
const MAX_ZOOM = 1.0;
const ZOOM_SCROLL_STEP = 0.10;

const EDGE_TRIGGER_PX = 36;
const EDGE_DELAY_US = 100_000;      // 100 ms checked inside Clutter.Timeline new-frame tick
const EDGE_MAX_SPEED = 1500;        // px/s in logical strip coordinates

const COL_EDGE_FRACTION = 0.22;
const COL_EDGE_MIN_PX = 48;
const COL_EDGE_MAX_PX = 140;
const ZONE_HYSTERESIS_PX = 12;

export const COLUMN_PREVIEW_GAP_PX = 88;
export const STACK_PREVIEW_GAP_PX = 56;

const PENDING_INTER_DROP_TTL_US = 1_500_000; // 1.5 s lazy expiration via GLib.get_monotonic_time()
const FOLLOW_RESIZE_WINDOW_MS = 500;

let signals = null;
let stSettings = null;
let reducedMotionSignalId = 0;
let enableAnimationsSignalId = 0;
let cursorTracker = null;
let dragMonitor = null;
let activeDrag = null;
let pendingInterDrop = null;

const windowTrackIds = new WeakMap();
let nextWindowTrackId = 1;

/** @type {Map<Workspace.Workspace, WorkspaceStripState>} */
let workspaceStates = null;

/** @type {Array<[object, string]>} */
let installedOverrides = null;

function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
}

function getGapPropName(metaWindow, axis) {
    let id = windowTrackIds.get(metaWindow);
    if (id === undefined) {
        id = nextWindowTrackId++;
        windowTrackIds.set(metaWindow, id);
    }
    return `${OVERVIEW_GAP_PREFIX}${id}_${axis}`;
}

/**
 * Evaluate whether Overview strip animations are permitted under GNOME Shell 51 settings.
 * @returns {boolean}
 */
export function shouldAnimate() {
    return NiriAnimator.animationsAllowed();
}

/**
 * Read pointer coordinates and modifier mask via Meta.CursorTracker (GNOME Shell 51).
 */
function getPointerCoordsAndMods() {
    const tracker = cursorTracker ?? global.backend?.get_cursor_tracker?.();
    if (tracker?.get_pointer) {
        const [point, mods] = tracker.get_pointer();
        if (point)
            return [point.x, point.y, mods ?? 0];
    }
    return global.get_pointer();
}

function isPaperStripLayout(layoutManager) {
    return Boolean(
        layoutManager &&
        layoutManager._layoutStrategy instanceof OverviewLayout.StripLayoutStrategy
    );
}

function isDraggablePaperWindow(metaWindow) {
    if (!metaWindow)
        return false;
    if (metaWindow.window_type !== Meta.WindowType.NORMAL)
        return false;
    if (metaWindow.is_on_all_workspaces() && !Scratch.isScratchWindow(metaWindow))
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
        cur = cur.get_parent?.() ?? null;
    }
    return null;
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

    if ('inDrag' in preview)
        preview.inDrag = false;
    if ('_inDrag' in preview)
        preview._inDrag = false;
}

function clearAllDragStates(immediate = false) {
    const prevSourceWs = activeDrag?.sourceWorkspace ?? null;
    activeDrag = null;
    if (workspaceStates) {
        for (const state of workspaceStates.values()) {
            state._zoomFrozenValue = null;
            state.clearDragFeedback(immediate);
            state._syncMinimapInteractivity();
        }
    }
    if (prevSourceWs)
        invalidateStripSlots(prevSourceWs, true);
}

function computeAdaptiveEdge(columnWidth) {
    return clamp(columnWidth * COL_EDGE_FRACTION, COL_EDGE_MIN_PX, COL_EDGE_MAX_PX);
}

function sameDropTarget(a, b) {
    if (a === b)
        return true;
    if (!a || !b)
        return false;
    return a.kind === b.kind && a.col === b.col && a.row === b.row;
}

/**
 * Per-Workspace Overview strip state managing coordinates, clipping, smooth scrolling,
 * neighbor shifts, drop indicator, and frame-clock-driven edge auto-scroll.
 */
class WorkspaceStripState {
    constructor(workspace) {
        this.workspace = workspace;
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

        // Edge fade shader effects keyed by WindowPreview
        this._edgeFadeEffects = new Map();

        // Interactive column minimap overlay
        this._minimapLayer = null;
        this._minimapLayerDestroyId = 0;
        this._minimapTrack = null;
        this._minimapTrackDestroyId = 0;
        this._minimapColumnsBox = null;
        this._minimapViewport = null;
        this._minimapPanGesture = null;
        this._minimapDragging = false;
        this._minimapDragOffsetX = 0;
        this._minimapTopologyKey = '';
        this._minimapLaterId = 0;
        this._minimapLayout = {
            trackX: 0,
            trackY: 0,
            trackW: 0,
            trackH: 0,
            padX: 4,
            padY: 3,
            innerW: 0,
            innerH: 0,
            thumbLeft: 0,
            thumbW: 0,
        };

        // DnD target and synthetic neighbor-gap spring tracks
        this.dropTarget = null;
        this._activeGapProps = new Set();
        this._indicatorLayer = null;
        this._indicatorLayerDestroyId = 0;
        this.dropIndicator = null;
        this._indicatorDestroyId = 0;
        this._pendingEnsureWindow = null;
        this._followWindow = null;
        this._followUntilUs = 0;
        this._userScrolled = false;

        // Frame-clock-driven edge auto-scroll (zero GLib.timeout_add)
        this._edgeTimeline = null;
        this._edgeFrameId = 0;
        this._edgeDir = 0;
        this._edgePenetration = 0;
        this._edgeEnterUs = 0;
        this._edgeLastTickUs = 0;
        this._lastStageX = 0;
        this._lastStageY = 0;

        // Scroll state driven by NiriAnimator.driver
        this.scrollX = 0;
        this._scrollTarget = 0;
        this._panStartScrollX = 0;

        // Container clip state
        this._clipApplied = false;
        this._clipDesired = false;
        this._updatingClip = false;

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

    _attachControllers() {
        const host = this.workspace;
        if (!host)
            return;

        if (Clutter.ScrollController && Clutter.ScrollControllerFlags) {
            this._scrollController = new Clutter.ScrollController({
                flags: Clutter.ScrollControllerFlags.SCROLL_HORIZONTAL,
            });
            this._scrollController.connect(
                'scroll',
                (_controller, _sprite, _source, dx, dy) => this._onHorizontalScroll(dx, dy)
            );
            host.add_action(this._scrollController);
        }

        this._scrollEventId = host.connect('scroll-event', (_actor, event) => this._onScrollEvent(event));

        if (Clutter.PanGesture) {
            this._panGesture = new Clutter.PanGesture({
                pan_axis: Clutter.PanAxis.X,
                begin_threshold: 4,
                required_button: Clutter.BUTTON_SECONDARY ?? 3,
            });

            this._panGesture.connect('may-recognize', () => {
                return Boolean(
                    Main.overview.visible &&
                    !activeDrag &&
                    this.canScroll() &&
                    isPaperStripLayout(this.workspace?._container?.layout_manager)
                );
            });
            this._panGesture.connect('recognize', () => {
                this._markUserScrolled();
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
            host.add_action(this._panGesture);
        }

        this._destroyId = host.connect('destroy', () => {
            this.destroy();
            workspaceStates?.delete(host);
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
                if (Main.overview.visible && isPaperStripLayout(lm)) {
                    this._clipDesired = true;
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
            if (this._updatingClip || !this._clipDesired || !this.workspace)
                return;
            if (!container.has_clip &&
                Main.overview.visible &&
                isPaperStripLayout(lm)) {
                this.applyOverviewClip(container.allocation);
            }
        });
    }

    _markUserScrolled() {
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

    _getVisibleStripWidth() {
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
        const baseTarget = NiriAnimator.driver.isAnimating(container, OVERVIEW_SCROLL_PROP)
            ? this._scrollTarget
            : this.scrollX;
        const nextTarget = clamp(baseTarget + scrollDelta, this.minScrollX, this.maxScrollX);
        this.animateScrollTo(nextTarget);
    }

    _onHorizontalScroll(dx, dy) {
        if (!Main.overview.visible ||
            !this.canScroll() ||
            !isPaperStripLayout(this.workspace?._container?.layout_manager))
            return;

        if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 0.001) {
            this._markUserScrolled();
            this._scrollByStripDelta(dx * WHEEL_SCROLL_STEP_PX);
        }
    }

    _onScrollEvent(event) {
        if (!Main.overview.visible ||
            !isPaperStripLayout(this.workspace?._container?.layout_manager))
            return Clutter.EVENT_PROPAGATE;

        const direction = event.get_scroll_direction();
        const mods = event.get_state();
        const ctrlHeld = (mods & Clutter.ModifierType.CONTROL_MASK) !== 0;

        if (ctrlHeld) {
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

            if (Math.abs(zoomDelta) > 0.0001) {
                const baseZoom = this._zoomTarget ?? this.zoomFactor;
                const nextZoom = clamp(baseZoom + zoomDelta, USER_MIN_ZOOM, MAX_ZOOM);
                let anchor = null;
                const container = this.workspace?._container;
                if (container && this.area.width > 0) {
                    const [stageX, stageY] = getPointerCoordsAndMods();
                    const [ok, xWs] = container.transform_stage_point(stageX, stageY);
                    if (ok) {
                        const fracX = clamp((xWs - this.area.x) / this.area.width, 0, 1);
                        const stripX = this.scrollX + (this.workAreaOffsetX ?? 0) + fracX * this._getVisibleStripWidth();
                        anchor = { stripX, fracX };
                    }
                }
                this._userZoom = nextZoom;
                if (anchor) {
                    this._markUserScrolled();
                    this.stopScroll();
                }
                this.animateZoomTo(nextZoom, anchor);
                return Clutter.EVENT_STOP;
            }
        }

        if (!this.canScroll())
            return Clutter.EVENT_PROPAGATE;

        const shiftHeld = (mods & Clutter.ModifierType.SHIFT_MASK) !== 0;

        if (direction === Clutter.ScrollDirection.LEFT) {
            this._markUserScrolled();
            this._scrollByStripDelta(-WHEEL_SCROLL_STEP_PX);
            return Clutter.EVENT_STOP;
        }
        if (direction === Clutter.ScrollDirection.RIGHT) {
            this._markUserScrolled();
            this._scrollByStripDelta(WHEEL_SCROLL_STEP_PX);
            return Clutter.EVENT_STOP;
        }

        if (shiftHeld) {
            if (direction === Clutter.ScrollDirection.UP) {
                this._markUserScrolled();
                this._scrollByStripDelta(-WHEEL_SCROLL_STEP_PX);
                return Clutter.EVENT_STOP;
            }
            if (direction === Clutter.ScrollDirection.DOWN) {
                this._markUserScrolled();
                this._scrollByStripDelta(WHEEL_SCROLL_STEP_PX);
                return Clutter.EVENT_STOP;
            }
            if (direction === Clutter.ScrollDirection.SMOOTH) {
                const [, dy] = event.get_scroll_delta();
                if (Math.abs(dy) > 0.001) {
                    this._markUserScrolled();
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

        NiriAnimator.driver.animateSpring(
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
                    invalidateStripSlots(this.workspace);
                    if (this.dropTarget && activeDrag?.currentWorkspace === this.workspace)
                        this._updateIndicatorGeometry(true);
                },
                onComplete: () => {
                    if (!this.workspace)
                        return;
                    this.scrollX = clamp(this._scrollTarget, this.minScrollX, this.maxScrollX);
                    invalidateStripSlots(this.workspace);
                    if (this.dropTarget && activeDrag?.currentWorkspace === this.workspace)
                        this._updateIndicatorGeometry(true);
                },
            }
        );
    }

    stopScroll() {
        const container = this.workspace?._container;
        if (container)
            NiriAnimator.driver.cancelProperty(container, OVERVIEW_SCROLL_PROP);
        this._scrollTarget = this.scrollX;
    }

    syncZoomFactor(targetAutoZoom) {
        if (activeDrag && this._zoomFrozenValue !== null)
            return this._zoomFrozenValue;

        this._autoZoom = clamp(targetAutoZoom, USER_MIN_ZOOM, MAX_ZOOM);
        const desired = this._userZoom !== null ? this._userZoom : this._autoZoom;
        const container = this.workspace?._container;

        if (!this._zoomInitialized || Main.overview.animationInProgress || !shouldAnimate() || !container) {
            if (container)
                NiriAnimator.driver.cancelProperty(container, OVERVIEW_ZOOM_PROP);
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
            invalidateStripSlots(this.workspace, false);
            if (this.dropTarget && activeDrag?.currentWorkspace === this.workspace)
                this._updateIndicatorGeometry(true);
        };

        NiriAnimator.driver.animateSpring(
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
            NiriAnimator.driver.cancelProperty(container, OVERVIEW_ZOOM_PROP);
        this._zoomTarget = this.zoomFactor;
    }

    setScrollImmediate(x) {
        const clamped = clamp(x, this.minScrollX, this.maxScrollX);
        const container = this.workspace?._container;
        if (container)
            NiriAnimator.driver.cancelProperty(container, OVERVIEW_SCROLL_PROP);
        this.scrollX = clamped;
        this._scrollTarget = clamped;
        if (this.workspace) {
            invalidateStripSlots(this.workspace);
            if (this.dropTarget && activeDrag?.currentWorkspace === this.workspace)
                this._updateIndicatorGeometry(true);
        }
    }

    clampScrollBounds() {
        const container = this.workspace?._container;
        if (container && (!this.canScroll() || this._scrollTarget < this.minScrollX || this._scrollTarget > this.maxScrollX))
            NiriAnimator.driver.cancelProperty(container, OVERVIEW_SCROLL_PROP);
        this.scrollX = clamp(this.scrollX, this.minScrollX, this.maxScrollX);
        this._scrollTarget = clamp(this._scrollTarget, this.minScrollX, this.maxScrollX);
    }

    syncInitialScrollFromSpace(space) {
        if (this.scrollInitialized || this._userScrolled || !space)
            return;
        // Center the active desktop viewport inside the currently zoomed strip viewport
        const visW = this._getVisibleStripWidth();
        const deskW = this.workAreaWidth || visW;
        const desktopCenterX = -(space.targetX ?? 0) + (this.workAreaOffsetX ?? 0) + deskW / 2;
        const desiredX = desktopCenterX - visW / 2 - (this.workAreaOffsetX ?? 0);
        const initialX = clamp(desiredX, this.minScrollX, this.maxScrollX);
        if (!Main.overview.animationInProgress)
            this.scrollInitialized = true;
        const container = this.workspace?._container;
        if (container)
            NiriAnimator.driver.cancelProperty(container, OVERVIEW_SCROLL_PROP);
        this.scrollX = initialX;
        this._scrollTarget = initialX;
    }

    ensureWindowVisibleInStrip(metaWindow, animate = true) {
        const space = Tiling.spaces?.spaceOf(this.metaWorkspace);
        const container = this.workspace?._container;
        const isAnimating = Boolean(
            container && NiriAnimator.driver.isAnimating(container, OVERVIEW_SCROLL_PROP)
        );
        const currentRef = isAnimating ? this._scrollTarget : this.scrollX;

        let targetScroll;
        if (space && space.selectedWindow === metaWindow && space.indexOf(metaWindow) >= 0) {
            targetScroll = clamp(-(space.targetX ?? 0), this.minScrollX, this.maxScrollX);
        } else {
            const span = this._findWindowSpan(metaWindow);
            if (!span)
                return false;

            const visibleStripWidth = this._getVisibleStripWidth();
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
        if (this._userScrolled || activeDrag?.currentWorkspace === this.workspace)
            return;

        const opening = Boolean(Main.overview.animationInProgress);
        if (this._pendingEnsureWindow) {
            const found = this.ensureWindowVisibleInStrip(
                this._pendingEnsureWindow,
                shouldAnimate() && !opening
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
                shouldAnimate() && !opening
            );
        }
    }

    workspaceToStrip(xWs, yWs) {
        const safeScale = Math.max(0.05, this.scale);
        return [
            (xWs - this.originX) / safeScale + this.scrollX,
            (yWs - this.originY) / safeScale,
        ];
    }

    stripToWorkspaceRect(rect) {
        return {
            x: Math.round(this.originX + (rect.x - this.scrollX) * this.scale),
            y: Math.round(this.originY + rect.y * this.scale),
            width: Math.max(6, Math.round(rect.width * this.scale)),
            height: Math.max(6, Math.round(rect.height * this.scale)),
        };
    }

    _animateNeighborAxis(container, win, st, axis, targetVal) {
        const prop = getGapPropName(win, axis);
        const targetKey = axis === 'x' ? 'targetX' : 'targetY';
        const otherProp = getGapPropName(win, axis === 'x' ? 'y' : 'x');

        if (st[targetKey] === targetVal &&
            (NiriAnimator.driver.isAnimating(container, prop) || Math.abs(st[axis] - targetVal) <= 0.1)) {
            if (st.targetX === 0 && st.targetY === 0 &&
                !NiriAnimator.driver.isAnimating(container, prop) &&
                !NiriAnimator.driver.isAnimating(container, otherProp)) {
                this.windowOffsets.delete(win);
            }
            return;
        }

        st[targetKey] = targetVal;

        NiriAnimator.driver.animateSpring(
            container,
            prop,
            targetVal,
            NIRI_PRESETS.windowMovement,
            {
                from: st[axis],
                onUpdate: val => {
                    if (!this.workspace)
                        return;
                    st[axis] = val;
                    invalidateStripSlots(this.workspace);
                },
                onComplete: () => {
                    this._activeGapProps.delete(prop);
                    if (!this.workspace)
                        return;
                    st[axis] = targetVal;
                    if (st.targetX === 0 && st.targetY === 0 &&
                        !NiriAnimator.driver.isAnimating(container, otherProp)) {
                        this.windowOffsets.delete(win);
                    }
                    invalidateStripSlots(this.workspace);
                },
                onStop: () => {
                    this._activeGapProps.delete(prop);
                },
            }
        );

        // Add after animateSpring because retargeting invokes prevTrack.onStop() synchronously
        if (NiriAnimator.driver.isAnimating(container, prop))
            this._activeGapProps.add(prop);
    }

    _cancelNeighborSprings() {
        const container = this.workspace?._container;
        for (const prop of [...this._activeGapProps]) {
            if (container)
                NiriAnimator.driver.cancelProperty(container, prop);
        }
        this._activeGapProps.clear();
    }

    setNeighborShiftTargets(targetMap) {
        const container = this.workspace?._container;
        if (!container)
            return;

        const windows = new Set([...this.windowOffsets.keys(), ...targetMap.keys()]);

        if (!shouldAnimate()) {
            this._cancelNeighborSprings();
            for (const win of windows) {
                const next = targetMap.get(win) ?? { x: 0, y: 0 };
                if (next.x === 0 && next.y === 0) {
                    this.windowOffsets.delete(win);
                } else {
                    this.windowOffsets.set(win, {
                        x: next.x,
                        y: next.y,
                        targetX: next.x,
                        targetY: next.y,
                    });
                }
            }
            if (this.workspace)
                invalidateStripSlots(this.workspace);
            return;
        }

        for (const win of windows) {
            const next = targetMap.get(win) ?? { x: 0, y: 0 };
            let st = this.windowOffsets.get(win);
            if (!st) {
                if (next.x === 0 && next.y === 0)
                    continue;
                st = { x: 0, y: 0, targetX: 0, targetY: 0 };
                this.windowOffsets.set(win, st);
            }
            this._animateNeighborAxis(container, win, st, 'x', next.x);
            this._animateNeighborAxis(container, win, st, 'y', next.y);
        }
    }

    setDropTarget(target) {
        if (sameDropTarget(this.dropTarget, target))
            return;

        this.dropTarget = target;
        if (!target) {
            this.hideDropIndicator();
            this.setNeighborShiftTargets(new Map());
            return;
        }

        this._applyNeighborShiftsForTarget(target);
        this._updateIndicatorGeometry(false);
    }

    _applyNeighborShiftsForTarget(target) {
        const shifts = new Map();
        const halfColShift = COLUMN_PREVIEW_GAP_PX / 2;
        const halfRowShift = STACK_PREVIEW_GAP_PX / 2;

        if (target.kind === 'column') {
            for (let j = 0; j < this.virtualColumns.length; j++) {
                const dir = j < target.col ? -halfColShift : halfColShift;
                for (const item of this.virtualColumns[j].windows)
                    shifts.set(item.metaWindow, { x: dir, y: 0 });
            }
        } else if (target.kind === 'stack') {
            const col = this.virtualColumns[target.col];
            if (col) {
                for (let i = 0; i < col.windows.length; i++) {
                    const dy = i < target.row ? -halfRowShift : halfRowShift;
                    shifts.set(col.windows[i].metaWindow, { x: 0, y: dy });
                }
            }
        }

        this.setNeighborShiftTargets(shifts);
    }

    _ensureDropIndicator() {
        if (this.dropIndicator)
            return this.dropIndicator;

        const ws = this.workspace;
        if (!ws)
            return null;

        // Sibling overlay inside Workspace (BinLayout) because WorkspaceLayout ignores non-slot children in _container
        if (!this._indicatorLayer) {
            this._indicatorLayer = new Clutter.Actor({
                name: 'paperwm-overview-drop-layer',
                reactive: false,
                x_expand: true,
                y_expand: true,
                clip_to_allocation: true,
            });
            this._indicatorLayerDestroyId = this._indicatorLayer.connect('destroy', () => {
                this._indicatorLayer = null;
                this._indicatorLayerDestroyId = 0;
            });
            ws.add_child(this._indicatorLayer);
        }

        this.dropIndicator = new St.Widget({
            name: 'paperwm-overview-drop-indicator',
            style_class: 'paperwm-overview-drop-indicator',
            reactive: false,
            visible: false,
        });
        this._indicatorDestroyId = this.dropIndicator.connect('destroy', () => {
            this.dropIndicator = null;
            this._indicatorDestroyId = 0;
        });
        this._indicatorLayer.add_child(this.dropIndicator);
        return this.dropIndicator;
    }

    _updateIndicatorGeometry(immediate = false) {
        if (!this.dropTarget) {
            this.hideDropIndicator();
            return;
        }
        const indicator = this._ensureDropIndicator();
        if (!indicator)
            return;

        const rect = this.stripToWorkspaceRect(this.dropTarget.indicatorRect);
        const minX = this.area.x + 2;
        const maxX = Math.max(minX, this.area.x + this.area.width - rect.width - 2);
        const minY = this.area.y + 2;
        const maxY = Math.max(minY, this.area.y + this.area.height - rect.height - 2);
        rect.x = clamp(rect.x, minX, maxX);
        rect.y = clamp(rect.y, minY, maxY);

        indicator.set_style_class_name(
            this.dropTarget.kind === 'stack'
                ? 'paperwm-overview-drop-indicator paperwm-overview-drop-stack'
                : 'paperwm-overview-drop-indicator paperwm-overview-drop-column'
        );

        if (this._indicatorLayer && this.workspace)
            this.workspace.set_child_above_sibling(this._indicatorLayer, null);

        if (!indicator.visible || immediate || !shouldAnimate()) {
            indicator.remove_all_transitions();
            indicator.set_position(rect.x, rect.y);
            indicator.set_size(rect.width, rect.height);
            indicator.opacity = 255;
            indicator.show();
        } else {
            indicator.ease({
                x: rect.x,
                y: rect.y,
                width: rect.width,
                height: rect.height,
                opacity: 255,
                duration: 110,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
    }

    hideDropIndicator() {
        if (!this.dropIndicator)
            return;
        this.dropIndicator.remove_all_transitions();
        this.dropIndicator.hide();
    }

    updateEdgeAutoScroll(xWs, stageX, stageY) {
        this._lastStageX = stageX;
        this._lastStageY = stageY;

        if (!this.canScroll() || this.area.width <= EDGE_TRIGGER_PX * 2) {
            this.stopEdgeAutoScroll();
            return;
        }

        const leftBound = this.area.x + EDGE_TRIGGER_PX;
        const rightBound = this.area.x + this.area.width - EDGE_TRIGGER_PX;

        let dir = 0;
        let penetration = 0;

        if (xWs < leftBound && this.scrollX > this.minScrollX) {
            dir = -1;
            penetration = clamp((leftBound - xWs) / EDGE_TRIGGER_PX, 0, 1);
        } else if (xWs > rightBound && this.scrollX < this.maxScrollX) {
            dir = 1;
            penetration = clamp((xWs - rightBound) / EDGE_TRIGGER_PX, 0, 1);
        }

        if (dir === 0 || penetration <= 0) {
            this.stopEdgeAutoScroll();
            return;
        }

        if (this._edgeDir !== dir) {
            this._edgeDir = dir;
            this._edgeEnterUs = GLib.get_monotonic_time();
        }
        this._edgePenetration = penetration;

        if (!this._edgeTimeline) {
            this._edgeLastTickUs = GLib.get_monotonic_time();
            this._edgeTimeline = new Clutter.Timeline({
                actor: global.stage,
                duration: 1000,
                repeat_count: -1,
            });
            this._edgeFrameId = this._edgeTimeline.connect('new-frame', () => this._tickEdgeAutoScroll());
            this._edgeTimeline.start();
        }
    }

    _tickEdgeAutoScroll() {
        if (!activeDrag || !Main.overview.visible || this._edgeDir === 0 || !this.workspace) {
            this.stopEdgeAutoScroll();
            return;
        }

        const nowUs = GLib.get_monotonic_time();
        if (nowUs - this._edgeEnterUs < EDGE_DELAY_US) {
            this._edgeLastTickUs = nowUs;
            return;
        }

        const dt = Math.min(0.05, Math.max(0.001, (nowUs - this._edgeLastTickUs) / 1_000_000));
        this._edgeLastTickUs = nowUs;

        const speed = this._edgeDir * this._edgePenetration * EDGE_MAX_SPEED;
        const nextScroll = clamp(this.scrollX + speed * dt, this.minScrollX, this.maxScrollX);

        if (Math.abs(nextScroll - this.scrollX) < 0.05) {
            this.stopEdgeAutoScroll();
            return;
        }

        this.setScrollImmediate(nextScroll);

        // Re-evaluate drop target even while pointer stays still at the card edge
        const container = this.workspace?._container;
        if (container) {
            const [ok, xWs, yWs] = container.transform_stage_point(
                this._lastStageX,
                this._lastStageY
            );
            if (ok) {
                const target = resolveDropTarget(this, xWs, yWs);
                this.setDropTarget(target);
            }
        }
    }

    stopEdgeAutoScroll() {
        if (this._edgeTimeline) {
            if (this._edgeFrameId !== 0) {
                try {
                    this._edgeTimeline.disconnect(this._edgeFrameId);
                } catch (e) {
                    // Timeline may already be disposed
                }
                this._edgeFrameId = 0;
            }
            try {
                this._edgeTimeline.stop();
            } catch (e) {
                // Timeline may already be disposed
            }
            this._edgeTimeline = null;
        }
        this._edgeDir = 0;
        this._edgePenetration = 0;
        this._edgeEnterUs = 0;
        this._edgeLastTickUs = 0;
    }

    clearDragFeedback(immediate = false) {
        this.stopEdgeAutoScroll();
        this.dropTarget = null;
        this.hideDropIndicator();
        if (immediate) {
            this._cancelNeighborSprings();
            this.windowOffsets.clear();
            if (this.workspace)
                invalidateStripSlots(this.workspace);
        } else {
            this.setNeighborShiftTargets(new Map());
        }
    }

    applyOverviewClip(box) {
        const container = this.workspace?._container;
        if (!container || !box)
            return;
        const w = Math.max(0, (box.x2 ?? 0) - (box.x1 ?? 0));
        const h = Math.max(0, (box.y2 ?? 0) - (box.y1 ?? 0));
        if (w <= 0 || h <= 0)
            return;

        const lm = container.layout_manager;
        const [topOversize, bottomOversize] = lm?._sortedWindows?.[0]?.chromeHeights?.() ?? [0, 0];

        this._clipDesired = true;
        this._updatingClip = true;
        try {
            container.set_clip(0, -topOversize, w, h + topOversize + bottomOversize);
            this._clipApplied = true;
        } finally {
            this._updatingClip = false;
        }
    }

    clearOverviewClip() {
        this._clipDesired = false;
        const container = this.workspace?._container;
        if (this._clipApplied && container) {
            this._updatingClip = true;
            try {
                container.remove_clip();
            } catch (e) {
                // Container may already be disposed
            } finally {
                this._clipApplied = false;
                this._updatingClip = false;
            }
        }
    }

    syncOverviewClip(fallbackBox = null) {
        const container = this.workspace?._container;
        const lm = container?.layout_manager;
        if (!container || !lm)
            return;

        if (isPaperStripLayout(lm) && Main.overview.visible) {
            const alloc = container.allocation;
            const allocW = (alloc?.x2 ?? 0) - (alloc?.x1 ?? 0);
            const allocH = (alloc?.y2 ?? 0) - (alloc?.y1 ?? 0);
            const box = allocW > 0 && allocH > 0 ? alloc : fallbackBox;
            if (box)
                this.applyOverviewClip(box);
        } else {
            this.clearOverviewClip();
        }
    }

    settleMotionNow() {
        this.stopZoom();
        this.setScrollImmediate(this._scrollTarget);
        this._cancelNeighborSprings();
        for (const [win, st] of this.windowOffsets) {
            st.x = st.targetX;
            st.y = st.targetY;
            if (st.targetX === 0 && st.targetY === 0)
                this.windowOffsets.delete(win);
        }
        if (this.workspace)
            invalidateStripSlots(this.workspace);
        if (this.dropTarget)
            this._updateIndicatorGeometry(true);
        else if (this.dropIndicator)
            this.dropIndicator.remove_all_transitions();
        this.syncEdgeFades();
        this.syncMinimap();
    }

    clearEdgeFadeForPreview(preview) {
        const rec = this._edgeFadeEffects.get(preview);
        if (!rec)
            return;
        this._edgeFadeEffects.delete(preview);

        if (rec.destroyId !== 0 && rec.target) {
            try {
                rec.target.disconnect(rec.destroyId);
            } catch (e) {
                // Target may already be disposed
            }
        }
        if (rec.target && rec.effect) {
            try {
                if (rec.effect.get_actor?.() === rec.target)
                    rec.target.remove_effect(rec.effect);
            } catch (e) {
                // Target or effect may already be disposed
            }
        }
    }

    clearAllEdgeFades() {
        for (const preview of [...this._edgeFadeEffects.keys()])
            this.clearEdgeFadeForPreview(preview);
    }

    syncEdgeFades(slots = null) {
        const lm = this.workspace?._container?.layout_manager;
        if (Settings.prefs?.overview_edge_fade === false ||
            !Main.overview.visible ||
            !isPaperStripLayout(lm) ||
            this.virtualColumns.length === 0 ||
            this.area.width <= 1) {
            this.clearAllEdgeFades();
            return;
        }

        const stateAdjValue = lm?._stateAdjustment?.value ?? 1.0;
        const fadeStrength = clamp((stateAdjValue - 0.15) / 0.85, 0, 1);
        if (fadeStrength <= 0.01) {
            this.clearAllEdgeFades();
            return;
        }

        const firstCol = this.virtualColumns[0];
        const lastCol = this.virtualColumns[this.virtualColumns.length - 1];
        let firstX = firstCol.x;
        let lastRight = lastCol.x + lastCol.width;
        for (const item of firstCol.windows) {
            const ox = this.windowOffsets.get(item.metaWindow)?.x ?? 0;
            firstX = Math.min(firstX, item.x + ox);
        }
        for (const item of lastCol.windows) {
            const ox = this.windowOffsets.get(item.metaWindow)?.x ?? 0;
            lastRight = Math.max(lastRight, item.x + ox + item.width);
        }

        const cardLeft = this.area.x;
        const cardRight = this.area.x + this.area.width;
        const stripScreenLeft = this.originX + (firstX - this.scrollX) * this.scale;
        const stripScreenRight = this.originX + (lastRight - this.scrollX) * this.scale;
        const hasLeftOverflow = stripScreenLeft < cardLeft - 1.5;
        const hasRightOverflow = stripScreenRight > cardRight + 1.5;

        if (!hasLeftOverflow && !hasRightOverflow) {
            this.clearAllEdgeFades();
            return;
        }

        const activeSlots = slots ?? lm._windowSlots;
        if (!Array.isArray(activeSlots) || activeSlots.length === 0) {
            this.clearAllEdgeFades();
            return;
        }

        const slotByPreview = new Map();
        for (const slot of activeSlots) {
            const [sx, , sw, , preview] = slot;
            if (preview)
                slotByPreview.set(preview, { x: sx, w: sw });
        }

        const scaleFactor = St.ThemeContext.get_for_stage(global.stage)?.scale_factor || 1;
        const fadePx = clamp(this.area.width * 0.08, 40 * scaleFactor, 110 * scaleFactor);
        const activePreviews = new Set();

        for (const col of this.virtualColumns) {
            for (const entry of col.windows) {
                const preview = entry.preview;
                if (!preview || activeDrag?.preview === preview)
                    continue;
                const slot = slotByPreview.get(preview);
                if (!slot || slot.w <= 1)
                    continue;

                const slotLeft = slot.x;
                const slotRight = slot.x + slot.w;
                const intersectsCard = slotRight > cardLeft + 0.5 && slotLeft < cardRight - 0.5;
                if (!intersectsCard)
                    continue;

                const inLeftFade = hasLeftOverflow && slotLeft < cardLeft + fadePx;
                const inRightFade = hasRightOverflow && slotRight > cardRight - fadePx;
                if (!inLeftFade && !inRightFade)
                    continue;

                const target = preview.window_container ?? preview;
                if (!target)
                    continue;

                let rec = this._edgeFadeEffects.get(preview);
                if (rec && rec.target !== target) {
                    this.clearEdgeFadeForPreview(preview);
                    rec = null;
                }
                if (!rec) {
                    const effect = new NiriAnimator.NiriOverviewEdgeFadeEffect();
                    target.add_effect(effect);
                    const destroyId = target.connect('destroy', () => {
                        const current = this._edgeFadeEffects.get(preview);
                        if (current && current.target === target) {
                            current.destroyId = 0;
                            this._edgeFadeEffects.delete(preview);
                        }
                    });
                    rec = { target, effect, destroyId };
                    this._edgeFadeEffects.set(preview, rec);
                }

                rec.effect.setFade({
                    leftStart: (cardLeft - slotLeft) / slot.w,
                    leftEnd: (cardLeft + fadePx - slotLeft) / slot.w,
                    rightStart: (cardRight - fadePx - slotLeft) / slot.w,
                    rightEnd: (cardRight - slotLeft) / slot.w,
                    leftActive: inLeftFade,
                    rightActive: inRightFade,
                    strength: fadeStrength,
                });
                activePreviews.add(preview);
            }
        }

        for (const preview of [...this._edgeFadeEffects.keys()]) {
            if (!activePreviews.has(preview))
                this.clearEdgeFadeForPreview(preview);
        }
    }

    _syncMinimapInteractivity() {
        if (!this._minimapTrack)
            return;
        this._minimapTrack.reactive = Boolean(!activeDrag && this._minimapTrack.visible);
    }

    _applyMinimapPointerX(localX, animate = false) {
        if (!this.canScroll())
            return;
        const { padX, innerW, thumbW } = this._minimapLayout;
        const travelW = Math.max(1, innerW - thumbW);
        const desiredThumbLeft = clamp(localX - this._minimapDragOffsetX, padX, padX + travelW);
        const frac = clamp((desiredThumbLeft - padX) / travelW, 0, 1);
        const targetScroll = this.minScrollX + frac * (this.maxScrollX - this.minScrollX);
        if (animate)
            this.animateScrollTo(targetScroll);
        else
            this.setScrollImmediate(targetScroll);
    }

    _ensureMinimap() {
        if (this._minimapTrack)
            return this._minimapTrack;

        const ws = this.workspace;
        if (!ws)
            return null;

        if (!this._minimapLayer) {
            this._minimapLayer = new Clutter.Actor({
                name: 'paperwm-overview-minimap-layer',
                reactive: false,
                x_expand: true,
                y_expand: true,
                clip_to_allocation: true,
            });
            this._minimapLayerDestroyId = this._minimapLayer.connect('destroy', () => {
                this._minimapLayer = null;
                this._minimapLayerDestroyId = 0;
            });
            ws.add_child(this._minimapLayer);
        }

        const track = new St.Widget({
            name: 'paperwm-overview-minimap',
            style_class: 'paperwm-overview-minimap',
            reactive: true,
            track_hover: true,
            visible: false,
        });
        this._minimapTrackDestroyId = track.connect('destroy', () => {
            this._minimapTrack = null;
            this._minimapColumnsBox = null;
            this._minimapViewport = null;
            this._minimapPanGesture = null;
            this._minimapTrackDestroyId = 0;
            this._minimapTopologyKey = '';
        });

        this._minimapColumnsBox = new Clutter.Actor({
            reactive: false,
        });
        track.add_child(this._minimapColumnsBox);

        this._minimapViewport = new St.Widget({
            style_class: 'paperwm-overview-minimap-viewport',
            reactive: false,
        });
        track.add_child(this._minimapViewport);

        if (Clutter.PanGesture) {
            const gesture = new Clutter.PanGesture({
                pan_axis: Clutter.PanAxis.X,
                begin_threshold: 0,
                required_button: Clutter.BUTTON_PRIMARY ?? 1,
            });
            gesture.connect('may-recognize', () => {
                return Boolean(
                    Main.overview.visible &&
                    !activeDrag &&
                    this.canScroll() &&
                    this._minimapTrack?.visible &&
                    isPaperStripLayout(this.workspace?._container?.layout_manager)
                );
            });
            gesture.connect('recognize', () => {
                this._markUserScrolled();
                this._minimapDragging = true;
                this._minimapTrack?.add_style_pseudo_class('active');
                const coords = gesture.get_centroid();
                const x = coords?.x ?? 0;
                const { thumbLeft, thumbW } = this._minimapLayout;
                if (x >= thumbLeft - 4 && x <= thumbLeft + thumbW + 4) {
                    this.stopScroll();
                    this._minimapDragOffsetX = clamp(x - thumbLeft, 0, thumbW);
                } else {
                    this._minimapDragOffsetX = thumbW / 2;
                    this._applyMinimapPointerX(x, true);
                }
            });
            gesture.connect('pan-update', () => {
                if (!this._minimapDragging)
                    return;
                const coords = gesture.get_centroid();
                if (coords)
                    this._applyMinimapPointerX(coords.x, false);
            });
            const endPan = () => {
                this._minimapDragging = false;
                this._minimapTrack?.remove_style_pseudo_class('active');
            };
            gesture.connect('end', endPan);
            gesture.connect('cancel', endPan);
            track.add_action(gesture);
            this._minimapPanGesture = gesture;
        }

        this._minimapLayer.add_child(track);
        this._minimapTrack = track;
        return track;
    }

    _cancelMinimapLater() {
        if (this._minimapLaterId !== 0) {
            try {
                global.compositor.get_laters().remove(this._minimapLaterId);
            } catch (e) {
                // Later may already be removed
            }
            this._minimapLaterId = 0;
        }
    }

    scheduleMinimapSync() {
        if (!this.workspace || this._minimapLaterId !== 0)
            return;
        this._minimapLaterId = Utils.later_add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._minimapLaterId = 0;
            if (this.workspace)
                this.syncMinimap();
            return GLib.SOURCE_REMOVE;
        });
    }

    hideMinimap() {
        this._cancelMinimapLater();
        this._minimapDragging = false;
        if (this._minimapTrack) {
            this._minimapTrack.remove_style_pseudo_class('active');
            this._minimapTrack.reactive = false;
            this._minimapTrack.hide();
        }
    }

    syncMinimap() {
        const lm = this.workspace?._container?.layout_manager;
        if (Settings.prefs?.overview_show_minimap === false ||
            !Main.overview.visible ||
            !isPaperStripLayout(lm) ||
            !this.canScroll() ||
            this.virtualColumns.length === 0 ||
            this.area.width <= 80) {
            this.hideMinimap();
            return;
        }

        const stateAdjValue = lm?._stateAdjustment?.value ?? 1.0;
        const opacity = Math.round(clamp((stateAdjValue - 0.35) / 0.65, 0, 1) * 255);
        if (opacity <= 0) {
            this.hideMinimap();
            return;
        }

        const track = this._ensureMinimap();
        if (!track || !this._minimapColumnsBox || !this._minimapViewport)
            return;

        if (this._minimapLayer && this.workspace) {
            if (this._indicatorLayer)
                this.workspace.set_child_below_sibling(this._minimapLayer, this._indicatorLayer);
            else
                this.workspace.set_child_above_sibling(this._minimapLayer, null);
        }

        const scaleFactor = St.ThemeContext.get_for_stage(global.stage)?.scale_factor || 1;
        const trackH = Math.round(clamp(this.area.height * 0.085, 16 * scaleFactor, 24 * scaleFactor));
        const maxTrackW = Math.max(40, this.area.width - 16 * scaleFactor);
        const trackW = Math.round(clamp(
            this.area.width * 0.42,
            Math.min(maxTrackW, 140 * scaleFactor),
            Math.min(maxTrackW, 420 * scaleFactor)
        ));
        const bottomMargin = Math.round(6 * scaleFactor);
        const trackX = Math.round(this.area.x + (this.area.width - trackW) / 2);
        const trackY = Math.round(this.area.y + this.area.height - trackH - bottomMargin);

        const padX = Math.round(4 * scaleFactor);
        const padY = Math.round(3 * scaleFactor);
        const innerW = Math.max(8, trackW - 2 * padX);
        const innerH = Math.max(6, trackH - 2 * padY);

        if (this._minimapLayout.trackX !== trackX || this._minimapLayout.trackY !== trackY)
            track.set_position(trackX, trackY);
        if (this._minimapLayout.trackW !== trackW || this._minimapLayout.trackH !== trackH) {
            track.set_size(trackW, trackH);
            this._minimapColumnsBox.set_position(0, 0);
            this._minimapColumnsBox.set_size(trackW, trackH);
        }

        const visW = this._getVisibleStripWidth();
        const offsetX = this.workAreaOffsetX ?? 0;
        const spanMin = Math.min(0, this.virtualColumns[0]?.x ?? 0, this.minScrollX + offsetX);
        const spanMax = Math.max(this.totalStripWidth, this.maxScrollX + offsetX + visW);
        const totalSpan = Math.max(1, spanMax - spanMin);

        const space = Tiling.spaces?.spaceOf(this.metaWorkspace);
        const selectedWin = space?.selectedWindow ?? null;
        const stripTop = this.stripTopY ?? 0;
        const workH = Math.max(1, this.workAreaHeight || 600);

        const topoKey = `${innerW}:${innerH}:${Math.round(spanMin)}:${Math.round(totalSpan)}:` +
            this.virtualColumns.map(c =>
                `${c.spaceColIndex}:${Math.round(c.x)}:${Math.round(c.width)}:${c.windows.map(w =>
                    `${w.metaWindow === selectedWin ? 1 : 0},${Math.round(w.y)},${Math.round(w.height)}`
                ).join(';')}`
            ).join('|');

        if (topoKey !== this._minimapTopologyKey) {
            this._minimapColumnsBox.destroy_all_children();
            for (const col of this.virtualColumns) {
                const colLeft = Math.round(padX + ((col.x - spanMin) / totalSpan) * innerW);
                const colW = Math.max(3, Math.round((col.width / totalSpan) * innerW));
                const colActor = new Clutter.Actor({
                    reactive: false,
                    x: colLeft,
                    y: padY,
                    width: colW,
                    height: innerH,
                });
                // Metadata preserved for optional per-column app icons in future iterations
                colActor._spaceColIndex = col.spaceColIndex;
                colActor._metaWindows = col.windows.map(w => w.metaWindow);

                for (const winEntry of col.windows) {
                    const relY = clamp((winEntry.y - stripTop) / workH, 0, 1);
                    const winTop = Math.round(relY * innerH);
                    const winH = Math.max(2, Math.round((winEntry.height / workH) * innerH));
                    const isSelected = winEntry.metaWindow === selectedWin;
                    const winWidget = new St.Widget({
                        style_class: isSelected
                            ? 'paperwm-overview-minimap-window paperwm-overview-minimap-window-selected'
                            : 'paperwm-overview-minimap-window',
                        reactive: false,
                        x: 0,
                        y: Math.min(Math.max(0, innerH - 2), winTop),
                        width: colW,
                        height: Math.min(innerH - Math.min(Math.max(0, innerH - 2), winTop), winH),
                    });
                    colActor.add_child(winWidget);
                }

                this._minimapColumnsBox.add_child(colActor);
            }
            this._minimapTopologyKey = topoKey;
        }

        const thumbW = clamp((visW / totalSpan) * innerW, 12, innerW);
        const scrollFrac = clamp(
            (this.scrollX - this.minScrollX) / Math.max(0.001, this.maxScrollX - this.minScrollX),
            0,
            1
        );
        const thumbLeft = padX + scrollFrac * Math.max(0, innerW - thumbW);

        this._minimapViewport.set_position(Math.round(thumbLeft), Math.max(1, padY - 1));
        this._minimapViewport.set_size(Math.max(8, Math.round(thumbW)), innerH + 2);

        this._minimapLayout = {
            trackX,
            trackY,
            trackW,
            trackH,
            padX,
            padY,
            innerW,
            innerH,
            thumbLeft,
            thumbW,
        };

        track.opacity = opacity;
        track.show();
        this._syncMinimapInteractivity();
    }

    _destroyMinimap() {
        this._cancelMinimapLater();
        this._minimapDragging = false;
        this._minimapTopologyKey = '';
        if (this._minimapTrack) {
            if (this._minimapPanGesture) {
                try {
                    if (this._minimapPanGesture.get_actor?.() === this._minimapTrack)
                        this._minimapTrack.remove_action(this._minimapPanGesture);
                } catch (e) {
                    // Track or gesture may already be disposed
                }
                this._minimapPanGesture = null;
            }
            if (this._minimapTrackDestroyId !== 0) {
                try {
                    this._minimapTrack.disconnect(this._minimapTrackDestroyId);
                } catch (e) {
                    // Track may already be disposed
                }
                this._minimapTrackDestroyId = 0;
            }
            try {
                this._minimapTrack.destroy();
            } catch (e) {
                // Track may already be disposed
            }
            this._minimapTrack = null;
            this._minimapColumnsBox = null;
            this._minimapViewport = null;
        }
        if (this._minimapLayer) {
            if (this._minimapLayerDestroyId !== 0) {
                try {
                    this._minimapLayer.disconnect(this._minimapLayerDestroyId);
                } catch (e) {
                    // Layer may already be disposed
                }
                this._minimapLayerDestroyId = 0;
            }
            try {
                this._minimapLayer.destroy();
            } catch (e) {
                // Layer may already be disposed
            }
            this._minimapLayer = null;
        }
    }

    _findCenterColumnWindow(space) {
        if (!this.virtualColumns.length)
            return space?.findBestVisibleWindow?.() ?? null;

        const visW = this._getVisibleStripWidth();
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

    destroy(retriggerNativeLayout = false) {
        this.stopEdgeAutoScroll();
        this.stopScroll();
        this.stopZoom();
        this._cancelNeighborSprings();
        this.clearAllEdgeFades();
        this.clearOverviewClip();
        this._destroyMinimap();

        if (this.dropIndicator) {
            if (this._indicatorDestroyId !== 0) {
                try {
                    this.dropIndicator.disconnect(this._indicatorDestroyId);
                } catch (e) {
                    // Indicator may already be disposed
                }
                this._indicatorDestroyId = 0;
            }
            try {
                this.dropIndicator.remove_all_transitions();
                this.dropIndicator.destroy();
            } catch (e) {
                // Indicator may already be disposed
            }
            this.dropIndicator = null;
        }
        if (this._indicatorLayer) {
            if (this._indicatorLayerDestroyId !== 0) {
                try {
                    this._indicatorLayer.disconnect(this._indicatorLayerDestroyId);
                } catch (e) {
                    // Layer may already be disposed
                }
                this._indicatorLayerDestroyId = 0;
            }
            try {
                this._indicatorLayer.destroy();
            } catch (e) {
                // Layer may already be disposed
            }
            this._indicatorLayer = null;
        }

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

        if (retriggerNativeLayout && isPaperStripLayout(lm)) {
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
        this._activeGapProps.clear();
        this.windowOffsets.clear();
        this.virtualColumns = [];
        this.floatingEntries = [];
        this.dropTarget = null;
        this.clearFollowWindow();
        this._userScrolled = false;
        this.workspace = null;
    }
}

/**
 * Resolves a pointer position inside workspace._container into an adaptive column-insert
 * or vertical-stack drop target with 12 px spatial hysteresis and anchor window references.
 */
export function resolveDropTarget(state, xWs, yWs) {
    const [sx, sy] = state.workspaceToStrip(xWs, yWs);
    const cols = state.virtualColumns;
    const gap = Settings.prefs?.window_gap ?? 16;
    const stripHeight = Math.max(120, state.workAreaHeight || 600);
    const stripTop = state.stripTopY ?? (Settings.prefs?.vertical_margin ?? 0);

    // Case 1: Empty Space (or only contained the dragged window)
    if (!cols || cols.length === 0) {
        const slotW = Math.min(360, Math.max(180, (state.area.width / Math.max(0.2, state.scale)) * 0.4));
        return {
            kind: 'column',
            col: 0,
            row: 0,
            beforeWindow: null,
            anchorWindow: null,
            indicatorRect: { x: 0, y: stripTop, width: slotW, height: stripHeight },
        };
    }

    // Case 2: Left edge before the core of the first column
    const first = cols[0];
    const firstEdge = computeAdaptiveEdge(first.width);
    const prev = state.dropTarget;
    const firstThreshold = first.x + firstEdge +
        (prev?.kind === 'column' && prev.col === 0 ? ZONE_HYSTERESIS_PX : 0);

    if (sx <= firstThreshold) {
        const barW = Math.max(14, gap + 12);
        return {
            kind: 'column',
            col: 0,
            row: 0,
            beforeWindow: first.windows[0]?.metaWindow ?? null,
            anchorWindow: null,
            indicatorRect: {
                x: first.x - barW - gap / 2,
                y: stripTop,
                width: barW,
                height: stripHeight,
            },
        };
    }

    // Case 3: Right edge after the core of the last column
    const last = cols[cols.length - 1];
    const lastEdge = computeAdaptiveEdge(last.width);
    const lastThreshold = last.x + last.width - lastEdge -
        (prev?.kind === 'column' && prev.col === cols.length ? ZONE_HYSTERESIS_PX : 0);

    if (sx >= lastThreshold) {
        const barW = Math.max(14, gap + 12);
        return {
            kind: 'column',
            col: cols.length,
            row: 0,
            beforeWindow: null,
            anchorWindow: null,
            indicatorRect: {
                x: last.x + last.width + gap / 2,
                y: stripTop,
                width: barW,
                height: stripHeight,
            },
        };
    }

    // Case 4: Gaps between columns and vertical cores within each column
    for (let j = 0; j < cols.length; j++) {
        const col = cols[j];
        const edge = computeAdaptiveEdge(col.width);
        const colLeft = col.x;
        const colRight = col.x + col.width;

        if (j > 0) {
            const prevCol = cols[j - 1];
            const prevRight = prevCol.x + prevCol.width;
            const prevEdge = computeAdaptiveEdge(prevCol.width);
            const hyst = prev?.kind === 'column' && prev.col === j ? ZONE_HYSTERESIS_PX : 0;
            if (sx >= prevRight - prevEdge - hyst && sx <= colLeft + edge + hyst) {
                const center = (prevRight + colLeft) / 2;
                const barW = Math.max(14, gap + 12);
                return {
                    kind: 'column',
                    col: j,
                    row: 0,
                    beforeWindow: col.windows[0]?.metaWindow ?? null,
                    anchorWindow: null,
                    indicatorRect: {
                        x: center - barW / 2,
                        y: stripTop,
                        width: barW,
                        height: stripHeight,
                    },
                };
            }
        }

        // Interior core of column j -> vertical stack
        if (sx >= colLeft + edge && sx <= colRight - edge) {
            const wins = col.windows;
            let insertRow = wins.length;
            let indY = stripTop + stripHeight - 16;

            for (let i = 0; i < wins.length; i++) {
                const wRect = wins[i];
                const midY = wRect.y + wRect.height / 2;
                const hyst = prev?.kind === 'stack' && prev.col === j && prev.row === i
                    ? ZONE_HYSTERESIS_PX
                    : 0;
                if (sy < midY + hyst) {
                    insertRow = i;
                    indY = i === 0
                        ? Math.max(stripTop, wRect.y - 6)
                        : (wins[i - 1].y + wins[i - 1].height + wRect.y) / 2 - 7;
                    break;
                }
            }

            if (insertRow === wins.length && wins.length > 0) {
                const bottomWin = wins[wins.length - 1];
                indY = bottomWin.y + bottomWin.height - 8;
            }

            return {
                kind: 'stack',
                col: j,
                row: insertRow,
                beforeWindow: null,
                anchorWindow: wins[0]?.metaWindow ?? null,
                indicatorRect: {
                    x: colLeft + 4,
                    y: indY,
                    width: Math.max(24, col.width - 8),
                    height: 14,
                },
            };
        }
    }

    return null;
}

export function getOrCreateWorkspaceState(workspace) {
    if (!workspaceStates || !workspace)
        return null;
    let state = workspaceStates.get(workspace);
    if (!state) {
        state = new WorkspaceStripState(workspace);
        workspaceStates.set(workspace, state);
    }
    return state;
}

export function getStateForLayout(layoutManager) {
    if (!workspaceStates || !layoutManager)
        return null;
    const container = layoutManager._container;
    const ws = container?.get_parent?.();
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

export function notifySpaceTopologyChanged(space, metaWindow = null) {
    if (!workspaceStates || !space)
        return;
    for (const [ws, state] of workspaceStates) {
        if (state.metaWorkspace === space.workspace && state.monitorIndex === space.monitor?.index) {
            if (!activeDrag || activeDrag.currentWorkspace !== ws) {
                if (metaWindow)
                    state.requestEnsureWindow(metaWindow);
                if (!shouldAnimate())
                    state.scrollInitialized = false;
            }
            invalidateStripSlots(ws, true);
        }
    }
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
 * @param {import('./tiling.js').Space | null} space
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

        ws._doAddWindow?.(metaWindow);

        if (space && ws.metaWorkspace === space.workspace && ws.monitorIndex === space.monitor?.index) {
            const lm = ws._container?.layout_manager;
            if (workspaceStates && lm && (isPaperStripLayout(lm) || !lm._layoutStrategy)) {
                const state = getOrCreateWorkspaceState(ws);
                if (state && (!activeDrag || activeDrag.currentWorkspace !== ws)) {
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
            thumb._doAddWindow?.(metaWindow);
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
    if (!lm || !lm._layoutStrategy)
        return;
    if (rebuildTopology) {
        lm._layout = null;
        lm._needsLayout = true;
    } else if (!lm._layout) {
        return;
    }
    lm._lastBox = null;
    lm.layout_changed();
}

function installPrototypeOverride(cls, methodName, fnFactory) {
    const savedOrig = cls?.prototype?.[methodName];
    if (typeof savedOrig !== 'function')
        return;
    Patches.registerOverridePrototype(cls, methodName, fnFactory(savedOrig));
    Patches.enableOverride(cls.prototype, methodName);
    installedOverrides.push([cls.prototype, methodName]);
}

export function enable(_extension) {
    signals = new Utils.Signals();
    workspaceStates = new Map();
    installedOverrides = [];
    cursorTracker = global.backend?.get_cursor_tracker?.() ?? null;
    activeDrag = null;
    pendingInterDrop = null;

    const extSettings = _extension?.getSettings?.();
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
            if (!shouldAnimate() && workspaceStates) {
                for (const st of workspaceStates.values())
                    st.settleMotionNow();
            }
        };
        reducedMotionSignalId = stSettings.connect('notify::reduced-motion', onMotionSettingChanged);
        enableAnimationsSignalId = stSettings.connect('notify::enable-animations', onMotionSettingChanged);
    }

    // 1. Global DND monitor: clears local card feedback when pointer leaves the card (e.g. onto ThumbnailsBox)
    dragMonitor = {
        dragMotion: dragEvent => {
            if (!activeDrag)
                return DND.DragMotionResult.CONTINUE;

            const hoveredWs = findAncestorWorkspace(dragEvent.targetActor);
            if (activeDrag.currentWorkspace && activeDrag.currentWorkspace !== hoveredWs) {
                const prevState = workspaceStates.get(activeDrag.currentWorkspace);
                prevState?.clearDragFeedback(false);
                activeDrag.currentWorkspace = hoveredWs;
            }
            return DND.DragMotionResult.CONTINUE;
        },
    };
    DND.addDragMonitor(dragMonitor);

    // 2. Intercept _getWindowSlots (GJS ignores post-registerClass vfunc_allocate overrides)
    installPrototypeOverride(Workspace.WorkspaceLayout, '_getWindowSlots', savedOrig => function(containerBox) {
        const orig = Patches.getSavedPrototype(Workspace.WorkspaceLayout, '_getWindowSlots') ?? savedOrig;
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
            const slots = this._layoutStrategy.computeWindowSlots(this._layout, availArea);
            const state = getStateForLayout(this);
            state?.syncOverviewClip(rawBox);
            state?.syncEdgeFades(slots);
            state?.scheduleMinimapSync();
            state?.flushPendingEnsureWindow();
            return slots;
        }

        return orig.call(this, containerBox);
    });

    // 3. Track WindowPreview drag lifecycle
    installPrototypeOverride(WindowPreview.WindowPreview, '_onDragBegin', savedOrig => function(...args) {
        const orig = Patches.getSavedPrototype(WindowPreview.WindowPreview, '_onDragBegin') ?? savedOrig;
        if (!workspaceStates)
            return orig.apply(this, args);

        const ws = findAncestorWorkspace(this) ?? this._workspace ?? null;
        const metaWindow = this.metaWindow ?? null;
        const space = metaWindow ? Tiling.spaces?.spaceOfWindow(metaWindow) : null;

        if (ws && isDraggablePaperWindow(metaWindow) && isPaperStripLayout(ws._container?.layout_manager)) {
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
                state._syncMinimapInteractivity();
                state._markUserScrolled();
                if (space)
                    state.syncInitialScrollFromSpace(space);
            }
            invalidateStripSlots(ws, true);
        }

        return orig.apply(this, args);
    });

    installPrototypeOverride(WindowPreview.WindowPreview, '_onDragCancelled', savedOrig => function(...args) {
        const orig = Patches.getSavedPrototype(WindowPreview.WindowPreview, '_onDragCancelled') ?? savedOrig;
        if (!workspaceStates)
            return orig.apply(this, args);

        clearAllDragStates(false);
        return orig.apply(this, args);
    });

    installPrototypeOverride(WindowPreview.WindowPreview, '_onDragEnd', savedOrig => function(...args) {
        const orig = Patches.getSavedPrototype(WindowPreview.WindowPreview, '_onDragEnd') ?? savedOrig;
        if (!workspaceStates)
            return orig.apply(this, args);

        const result = orig.apply(this, args);
        clearAllDragStates(false);
        return result;
    });

    // 4. Workspace.handleDragOver: resolve adaptive target + neighbor shifts + edge auto-scroll
    installPrototypeOverride(Workspace.Workspace, 'handleDragOver', savedOrig => function(source, actor, x, y, time) {
        const orig = Patches.getSavedPrototype(Workspace.Workspace, 'handleDragOver') ?? savedOrig;
        if (!workspaceStates)
            return orig.call(this, source, actor, x, y, time);

        if (!source?.metaWindow || !isPaperStripLayout(this._container?.layout_manager))
            return orig.call(this, source, actor, x, y, time);

        const targetSpace = Tiling.spaces?.spaceOf(this.metaWorkspace);
        if (!targetSpace || targetSpace.monitor?.index !== this.monitorIndex)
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

        const [ok, xWs, yWs] = container.transform_stage_point(stageX, stageY);
        if (!ok)
            return DND.DragMotionResult.NO_DROP;

        state.updateEdgeAutoScroll(xWs, stageX, stageY);
        const dropTarget = resolveDropTarget(state, xWs, yWs);
        state.setDropTarget(dropTarget);

        return dropTarget ? DND.DragMotionResult.MOVE_DROP : DND.DragMotionResult.NO_DROP;
    });

    // 5. Workspace.acceptDrop: atomic intra-workspace commit + inter-workspace slot handoff
    installPrototypeOverride(Workspace.Workspace, 'acceptDrop', savedOrig => function(source, actor, x, y, time) {
        const orig = Patches.getSavedPrototype(Workspace.Workspace, 'acceptDrop') ?? savedOrig;
        if (!workspaceStates)
            return orig.call(this, source, actor, x, y, time);

        if (!source?.metaWindow || !isPaperStripLayout(this._container?.layout_manager))
            return orig.call(this, source, actor, x, y, time);

        const targetSpace = Tiling.spaces?.spaceOf(this.metaWorkspace);
        if (!targetSpace || targetSpace.monitor?.index !== this.monitorIndex)
            return orig.call(this, source, actor, x, y, time);

        const metaWindow = source.metaWindow;
        if (!isDraggablePaperWindow(metaWindow))
            return orig.call(this, source, actor, x, y, time);

        const state = workspaceStates.get(this);
        if (!state || !state.dropTarget) {
            state?.clearDragFeedback(false);
            return orig.call(this, source, actor, x, y, time);
        }

        const dropTarget = { ...state.dropTarget };
        const isScratch = Scratch.isScratchWindow(metaWindow);
        const sameMonitor = metaWindow.get_monitor() === this.monitorIndex;
        const sameWs = metaWindow.get_workspace() === this.metaWorkspace;
        const isSameWorkspace = sameMonitor && (
            (!isScratch && sameWs && (targetSpace.indexOf(metaWindow) >= 0 || targetSpace.isFloating(metaWindow))) ||
            (isScratch && this.metaWorkspace === global.workspace_manager.get_active_workspace())
        );

        state.clearDragFeedback(true);

        if (isSameWorkspace) {
            restoreWindowPreviewToContainer(this, source, actor);

            if (isScratch)
                Scratch.unmakeScratch(metaWindow);

            targetSpace.moveWindowInOverview(metaWindow, dropTarget);

            activeDrag = null;
            state._zoomFrozenValue = null;
            state._syncMinimapInteractivity();
            state.requestEnsureWindow(metaWindow);
            if (!shouldAnimate())
                state.scrollInitialized = false;
            invalidateStripSlots(this, true);
            return true;
        }

        const prevSourceWs = activeDrag?.sourceWorkspace ?? null;
        pendingInterDrop = {
            metaWindow,
            targetSpace,
            dropTarget,
            createdUs: GLib.get_monotonic_time(),
        };
        activeDrag = null;
        state._zoomFrozenValue = null;
        state._syncMinimapInteractivity();
        if (prevSourceWs && prevSourceWs !== this) {
            const prevState = workspaceStates.get(prevSourceWs);
            if (prevState) {
                prevState._zoomFrozenValue = null;
                prevState._syncMinimapInteractivity();
            }
            invalidateStripSlots(prevSourceWs, true);
        }

        if (isScratch)
            Scratch.unmakeScratch(metaWindow);

        return orig.call(this, source, actor, x, y, time);
    });

    // 6. Workspace._onCloneSelected: sync Space viewport when picking a window from Overview
    installPrototypeOverride(Workspace.Workspace, '_onCloneSelected', savedOrig => function(clone, time) {
        const orig = Patches.getSavedPrototype(Workspace.Workspace, '_onCloneSelected') ?? savedOrig;
        if (!workspaceStates)
            return orig.call(this, clone, time);

        const metaWindow = clone?.metaWindow;
        const space = metaWindow ? Tiling.spaces?.spaceOfWindow(metaWindow) : null;
        if (space && !Scratch.isScratchWindow(metaWindow) && space.indexOf(metaWindow) >= 0) {
            WindowState.clearOverviewFocusOverride(space);
            const state = workspaceStates.get(this);
            state?.stopZoom();
            if (state && state.zoomFactor >= 0.999) {
                const desiredTargetX = -Math.round(state.scrollX);
                space.targetX = desiredTargetX;
                space.cloneContainer.x = desiredTargetX;
            }
            space.selectedWindow = metaWindow;
            Tiling.ensureViewport(metaWindow, space, { force: true, animate: false });
            if (state && state.zoomFactor >= 0.999)
                state.setScrollImmediate(-(space.targetX ?? 0));
            space.syncWindowFrames();
            invalidateStripSlots(this, false);
        }
        return orig.call(this, clone, time);
    });

    signals.connect(Main.overview, 'showing', () => {
        if (!workspaceStates)
            return;
        for (const state of workspaceStates.values()) {
            state.scrollInitialized = false;
            state._userScrolled = false;
            state._zoomInitialized = false;
            state._userZoom = null;
            state._zoomFrozenValue = null;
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
        clearAllDragStates(true);
        if (!workspaceStates)
            return;
        for (const state of workspaceStates.values()) {
            state.stopScroll();
            state.stopZoom();
            state.clearFollowWindow();
            const space = Tiling.spaces?.spaceOf(state.metaWorkspace);
            if (space && space.monitor?.index === state.monitorIndex) {
                if (state._userScrolled) {
                    if (state.zoomFactor >= 0.999) {
                        const desiredTargetX = -Math.round(state.scrollX);
                        space.targetX = desiredTargetX;
                        space.cloneContainer.x = desiredTargetX;
                        if (!space.selectedWindow || !space.isFullyVisible(space.selectedWindow)) {
                            const best = space.findBestVisibleWindow?.();
                            if (best)
                                space.selectedWindow = best;
                        }
                        if (space.selectedWindow)
                            WindowState.setOverviewFocusOverride(space, space.selectedWindow);
                    } else {
                        const best = state._findCenterColumnWindow(space);
                        if (best) {
                            space.selectedWindow = best;
                            WindowState.setOverviewFocusOverride(space, best);
                            Tiling.ensureViewport(best, space, { force: true, animate: false });
                        }
                    }
                }
                space.syncWindowFrames();
            }
            state._userScrolled = false;
        }
    });

    signals.connect(Main.overview, 'hidden', () => {
        clearAllDragStates(true);
        pendingInterDrop = null;
        if (!workspaceStates)
            return;
        for (const state of workspaceStates.values()) {
            state.stopScroll();
            state.stopZoom();
            state.clearFollowWindow();
            state._userScrolled = false;
            state._userZoom = null;
            state._zoomInitialized = false;
            state._zoomFrozenValue = null;
            state.clearAllEdgeFades();
            state.hideMinimap();
            state.clearOverviewClip();
            state.scrollInitialized = false;
        }
    });
}

/**
 * Synchronous disable required by GNOME Shell 51: removes DND monitor, cancels active
 * NiriAnimator tracks and Clutter.Timelines, destroys indicators, and unregisters overrides.
 */
export function disable() {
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

    if (installedOverrides) {
        for (const [proto, methodName] of [...installedOverrides].reverse())
            Patches.unregisterOverride(proto, methodName);
        installedOverrides = null;
    }

    cursorTracker = null;
}
