/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors
 */

import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { NIRI_PRESETS } from '../niri/math.js';
import { driver as NiriDriver, animationsAllowed } from '../niri/driver.js';
import { clamp } from './dropTarget.js';
import {
    MAX_ZOOM,
    USER_MIN_ZOOM,
    classifyOverviewScrollEvent,
    computeAnchoredZoomScroll,
    computeStripScrollBounds,
    createScrollClassifierState,
    resetScrollClassifierState,
} from './overviewScrollMath.js';

const OVERVIEW_SCROLL_PROP = '_niri_overview_scroll';
const OVERVIEW_ZOOM_PROP = '_niri_overview_zoom';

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
 * Manages horizontal scroll and zoom springs, Clutter input handlers
 * (`scroll-event` and secondary-button `Clutter.PanGesture`), and scroll
 * gesture classification for a single Overview Workspace strip card.
 */
export class StripScrollController {
    constructor(stripState, host) {
        this._state = stripState;
        this._host = host;

        this._panStartScrollX = 0;
        this._scrollClassifier = createScrollClassifierState();

        this._scrollEventId = 0;
        this._panGesture = null;
        this._panGestureSignalIds = [];
    }

    attachToContainer(container) {
        if (!container)
            return;

        // Attach to Workspace._container (reactive) because Workspace itself has reactive: false.
        this._scrollEventId = container.connect(
            'scroll-event',
            (_actor, event) => this.handleScrollEvent(event)
        );

        const panGesture = new Clutter.PanGesture({
            pan_axis: Clutter.PanAxis.X,
            begin_threshold: 4,
            required_button: Clutter.BUTTON_SECONDARY,
        });
        this._panGestureSignalIds = [
            panGesture.connect('may-recognize', () => {
                return Boolean(
                    Main.overview.visible &&
                    !Main.overview.closing &&
                    !this._host.isDragActive() &&
                    this._state.canScroll() &&
                    this._host.isPaperStripLayout(container.layout_manager)
                );
            }),
            panGesture.connect('recognize', () => {
                this._state.markUserScrolled();
                this.stopScroll();
                this._panStartScrollX = this._state.scrollX;
            }),
            panGesture.connect('pan-update', gesture => {
                const delta = gesture.get_accumulated_delta();
                if (!delta)
                    return;
                const stripDelta = -delta.get_x() / Math.max(0.1, this._state.scale);
                this.setScrollImmediate(this._panStartScrollX + stripDelta);
            }),
        ];
        // CAPTURE phase beats WindowPreview's St.DndStartGesture/ClickGesture on secondary button.
        container.add_action_full(
            'papelwm-overview-pan',
            Clutter.EventPhase.CAPTURE,
            panGesture
        );
        this._panGesture = panGesture;
    }

    onContainerDestroyed() {
        this._scrollEventId = 0;
        this._panGesture = null;
        this._panGestureSignalIds = [];
    }

    detachFromContainer(container) {
        if (container) {
            if (this._scrollEventId !== 0) {
                const id = this._scrollEventId;
                this._scrollEventId = 0;
                container.disconnect(id);
            }
            if (this._panGesture) {
                const gesture = this._panGesture;
                this._panGesture = null;
                for (const id of this._panGestureSignalIds)
                    gesture.disconnect(id);
                this._panGestureSignalIds = [];
                if (gesture.get_actor() === container)
                    container.remove_action(gesture);
            }
        } else {
            this._scrollEventId = 0;
            this._panGesture = null;
            this._panGestureSignalIds = [];
        }
    }

    resetScrollGestureState() {
        resetScrollClassifierState(this._scrollClassifier);
    }

    isScrollAnimating() {
        const container = this._state.workspace?._container;
        return Boolean(container && NiriDriver.isAnimating(container, OVERVIEW_SCROLL_PROP));
    }

    _scrollByStripDelta(scrollDelta) {
        const baseTarget = this.isScrollAnimating()
            ? this._state._scrollTarget
            : this._state.scrollX;
        const nextTarget = clamp(baseTarget + scrollDelta, this._state.minScrollX, this._state.maxScrollX);
        this.animateScrollTo(nextTarget);
    }

    _applyZoomDelta(zoomDelta) {
        if (Math.abs(zoomDelta) <= 0.0001)
            return;

        const maxZoom = clamp(this._state.maxZoom ?? MAX_ZOOM, USER_MIN_ZOOM, MAX_ZOOM);
        const baseZoom = clamp(this._state._zoomTarget ?? this._state.zoomFactor, USER_MIN_ZOOM, maxZoom);
        const nextZoom = clamp(baseZoom + zoomDelta, USER_MIN_ZOOM, maxZoom);
        if (Math.abs(nextZoom - baseZoom) <= 0.0001 &&
            Math.abs(nextZoom - this._state.zoomFactor) <= 0.0001) {
            return;
        }

        let anchor = null;
        const container = this._state.workspace?._container;
        if (container && this._state.area.width > 0) {
            const [stageX, stageY] = this._host.getPointerCoordsAndMods();
            const [ok, xWs] = container.transform_stage_point(stageX, stageY);
            if (ok) {
                const fracX = clamp((xWs - this._state.area.x) / this._state.area.width, 0, 1);
                const deskW = this._state.workAreaWidth ||
                    (this._state.area.width / Math.max(0.1, this._state.baseScale));
                const { anchorStripX } = computeAnchoredZoomScroll({
                    currentScrollX: this._state.scrollX,
                    workAreaWidth: deskW,
                    workAreaOffsetX: this._state.workAreaOffsetX ?? 0,
                    currentZoom: this._state.zoomFactor,
                    nextZoom,
                    fracX,
                });
                anchor = { stripX: anchorStripX, fracX };
            }
        }
        this._state._userZoom = nextZoom;
        if (anchor) {
            this._state.markUserScrolled();
            this.stopScroll();
        }
        this.animateZoomTo(nextZoom, anchor);
    }

    handleScrollEvent(event, { treatWheelVerticalAsHorizontal = false } = {}) {
        if (!Main.overview.visible ||
            Main.overview.closing ||
            this._host.isDragActive() ||
            !this._host.isPaperStripLayout(this._state.workspace?._container?.layout_manager)) {
            return Clutter.EVENT_PROPAGATE;
        }

        const direction = SCROLL_DIRECTIONS[event.get_scroll_direction()];
        if (!direction)
            return Clutter.EVENT_PROPAGATE;

        const source = SCROLL_SOURCES[event.get_scroll_source()] ?? 'unknown';
        const mods = event.get_state();
        const ctrlHeld = (mods & Clutter.ModifierType.CONTROL_MASK) !== 0;
        const shiftHeld = (mods & Clutter.ModifierType.SHIFT_MASK) !== 0 ||
            (treatWheelVerticalAsHorizontal && !ctrlHeld && source === 'wheel');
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
            canScroll: this._state.canScroll(),
        });

        switch (result.action) {
        case 'zoom':
            this._applyZoomDelta(result.delta);
            return Clutter.EVENT_STOP;
        case 'scroll':
            this._state.markUserScrolled();
            this._scrollByStripDelta(result.delta);
            return Clutter.EVENT_STOP;
        case 'stop':
            return Clutter.EVENT_STOP;
        default:
            return Clutter.EVENT_PROPAGATE;
        }
    }

    animateScrollTo(target, { initialVelocity } = {}) {
        const container = this._state.workspace?._container;
        if (!container)
            return;

        const clamped = clamp(target, this._state.minScrollX, this._state.maxScrollX);
        this._state._scrollTarget = clamped;

        NiriDriver.animateSpring(
            container,
            OVERVIEW_SCROLL_PROP,
            clamped,
            NIRI_PRESETS.horizontalViewMovement,
            {
                from: this._state.scrollX,
                initialVelocity,
                onUpdate: val => {
                    if (!this._state.workspace)
                        return;
                    this._state.scrollX = clamp(val, this._state.minScrollX, this._state.maxScrollX);
                    this._host.invalidateStripSlots(this._state.workspace);
                    if (this._state.dropTarget &&
                        this._host.getActiveDrag()?.currentWorkspace === this._state.workspace) {
                        this._state.dragFeedback.updateIndicatorGeometry(true);
                    }
                },
                onComplete: () => {
                    if (!this._state.workspace)
                        return;
                    this._state.scrollX = clamp(
                        this._state._scrollTarget,
                        this._state.minScrollX,
                        this._state.maxScrollX
                    );
                    this._host.invalidateStripSlots(this._state.workspace);
                    if (this._state.dropTarget &&
                        this._host.getActiveDrag()?.currentWorkspace === this._state.workspace) {
                        this._state.dragFeedback.updateIndicatorGeometry(true);
                    }
                },
            }
        );
    }

    stopScroll() {
        const container = this._state.workspace?._container;
        if (container)
            NiriDriver.cancelProperty(container, OVERVIEW_SCROLL_PROP);
        this._state._scrollTarget = this._state.scrollX;
    }

    syncZoomFactor(targetAutoZoom, maxZoom = MAX_ZOOM) {
        const effectiveMax = clamp(maxZoom, USER_MIN_ZOOM, MAX_ZOOM);
        this._state.maxZoom = effectiveMax;
        if (this._host.isDragActive() && this._state._zoomFrozenValue !== null)
            return this._state._zoomFrozenValue;

        this._state._autoZoom = clamp(targetAutoZoom, USER_MIN_ZOOM, effectiveMax);
        if (this._state._userZoom !== null)
            this._state._userZoom = clamp(this._state._userZoom, USER_MIN_ZOOM, effectiveMax);
        const desired = this._state._userZoom !== null ? this._state._userZoom : this._state._autoZoom;
        const container = this._state.workspace?._container;

        if (!this._state._zoomInitialized ||
            Main.overview.animationInProgress ||
            !animationsAllowed() ||
            !container) {
            if (container)
                NiriDriver.cancelProperty(container, OVERVIEW_ZOOM_PROP);
            this._state.zoomFactor = desired;
            this._state._zoomTarget = desired;
            if (!Main.overview.animationInProgress)
                this._state._zoomInitialized = true;
            return this._state.zoomFactor;
        }

        if (Math.abs(desired - this._state._zoomTarget) > 0.002)
            this.animateZoomTo(desired);

        return this._state.zoomFactor;
    }

    animateZoomTo(targetZoom, anchor = null) {
        const container = this._state.workspace?._container;
        if (!container)
            return;

        const maxZoom = clamp(this._state.maxZoom ?? MAX_ZOOM, USER_MIN_ZOOM, MAX_ZOOM);
        const clamped = clamp(targetZoom, USER_MIN_ZOOM, maxZoom);
        this._state._zoomTarget = clamped;

        const applyZoomStep = z => {
            if (!this._state.workspace)
                return;
            const stepMax = clamp(this._state.maxZoom ?? MAX_ZOOM, USER_MIN_ZOOM, MAX_ZOOM);
            this._state.zoomFactor = clamp(z, USER_MIN_ZOOM, stepMax);
            if (this._state.baseScale > 0)
                this._state.scale = this._state.baseScale * this._state.zoomFactor;

            const deskW = this._state.workAreaWidth ||
                (this._state.area.width / Math.max(0.1, this._state.baseScale));
            const offsetX = this._state.workAreaOffsetX ?? 0;
            const space = this._host.getSpaceForWorkspace(this._state.metaWorkspace);
            const { minScrollX, maxScrollX } = computeStripScrollBounds({
                totalStripWidth: this._state.totalStripWidth,
                workAreaWidth: deskW,
                workAreaOffsetX: offsetX,
                zoomFactor: this._state.zoomFactor,
                currentSpaceScrollX: -(space?.targetX ?? 0),
                userScrolled: this._state._userScrolled,
                centerFocusMode: this._state.centerFocusMode,
                firstCol: this._state.virtualColumns[0] ?? null,
                lastCol: this._state.virtualColumns[this._state.virtualColumns.length - 1] ?? null,
                scale: this._state.scale,
                leftChromeInset: this._state.leftChromeInset,
                rightChromeInset: this._state.rightChromeInset,
            });
            this._state.minScrollX = minScrollX;
            this._state.maxScrollX = maxScrollX;

            if (anchor) {
                const { scrollX } = computeAnchoredZoomScroll({
                    currentScrollX: this._state.scrollX,
                    workAreaWidth: deskW,
                    workAreaOffsetX: offsetX,
                    currentZoom: this._state.zoomFactor,
                    nextZoom: this._state.zoomFactor,
                    fracX: anchor.fracX,
                    anchorStripX: anchor.stripX,
                });
                this._state.scrollX = clamp(scrollX, minScrollX, maxScrollX);
                this._state._scrollTarget = this._state.scrollX;
            } else {
                this._state.scrollX = clamp(this._state.scrollX, minScrollX, maxScrollX);
                this._state._scrollTarget = clamp(this._state._scrollTarget, minScrollX, maxScrollX);
            }
            this._host.invalidateStripSlots(this._state.workspace, false);
            if (this._state.dropTarget &&
                this._host.getActiveDrag()?.currentWorkspace === this._state.workspace) {
                this._state.dragFeedback.updateIndicatorGeometry(true);
            }
        };

        NiriDriver.animateSpring(
            container,
            OVERVIEW_ZOOM_PROP,
            clamped,
            NIRI_PRESETS.overviewOpenClose,
            {
                from: this._state.zoomFactor,
                onUpdate: val => applyZoomStep(val),
                onComplete: () => applyZoomStep(this._state._zoomTarget),
            }
        );
    }

    stopZoom() {
        const container = this._state.workspace?._container;
        if (container)
            NiriDriver.cancelProperty(container, OVERVIEW_ZOOM_PROP);
        this._state._zoomTarget = this._state.zoomFactor;
    }

    setScrollImmediate(x) {
        const clamped = clamp(x, this._state.minScrollX, this._state.maxScrollX);
        const container = this._state.workspace?._container;
        if (container)
            NiriDriver.cancelProperty(container, OVERVIEW_SCROLL_PROP);
        this._state.scrollX = clamped;
        this._state._scrollTarget = clamped;
        if (this._state.workspace) {
            this._host.invalidateStripSlots(this._state.workspace);
            if (this._state.dropTarget &&
                this._host.getActiveDrag()?.currentWorkspace === this._state.workspace) {
                this._state.dragFeedback.updateIndicatorGeometry(true);
            }
        }
    }

    clampScrollBounds() {
        const container = this._state.workspace?._container;
        this._state.scrollX = clamp(this._state.scrollX, this._state.minScrollX, this._state.maxScrollX);
        const clampedTarget = clamp(this._state._scrollTarget, this._state.minScrollX, this._state.maxScrollX);
        const targetOutOfBounds = Math.abs(clampedTarget - this._state._scrollTarget) > 0.5;
        this._state._scrollTarget = clampedTarget;

        if (!container)
            return;
        if (!this._state.canScroll()) {
            NiriDriver.cancelProperty(container, OVERVIEW_SCROLL_PROP);
            return;
        }
        if (NiriDriver.isAnimating(container, OVERVIEW_SCROLL_PROP)) {
            const activeTarget = NiriDriver.getTarget(container, OVERVIEW_SCROLL_PROP);
            const activeOutOfBounds = activeTarget !== undefined &&
                (activeTarget < this._state.minScrollX - 0.5 ||
                 activeTarget > this._state.maxScrollX + 0.5);
            if (targetOutOfBounds || activeOutOfBounds) {
                if (animationsAllowed() && Math.abs(clampedTarget - this._state.scrollX) > 0.5)
                    this.animateScrollTo(clampedTarget);
                else
                    NiriDriver.cancelProperty(container, OVERVIEW_SCROLL_PROP);
            }
        }
    }

    destroy() {
        this.stopScroll();
        this.stopZoom();
        this.resetScrollGestureState();
    }
}
