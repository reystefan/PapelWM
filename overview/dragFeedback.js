import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import { NIRI_PRESETS, scaleDurationMs } from '../niri/math.js';
import { driver as NiriDriver, animationsAllowed, getSlowDownFactor } from '../niri/driver.js';
import {
    PENDING_INDICATOR_MAX_OPACITY,
    PENDING_INDICATOR_STATIC_OPACITY,
    clamp,
    sameDropTarget,
    resolveDropTarget,
    resolvePendingDropTarget,
    computeNeighborShifts,
    resolveDropIndicatorPresentation,
    computePendingIndicatorPulseOpacity,
} from './dropTarget.js';

const OVERVIEW_GAP_PREFIX = '_niri_overview_gap_';
const EDGE_TRIGGER_PX = 36;
const EDGE_DELAY_US = 100_000;      // 100 ms checked inside Clutter.Timeline new-frame tick
const EDGE_MAX_SPEED = 1500;        // px/s in logical strip coordinates
const DROP_INDICATOR_DURATION_MS = 110;

const windowTrackIds = new WeakMap();
let nextWindowTrackId = 1;

function getGapPropName(metaWindow, axis) {
    let id = windowTrackIds.get(metaWindow);
    if (id === undefined) {
        id = nextWindowTrackId++;
        windowTrackIds.set(metaWindow, id);
    }
    return `${OVERVIEW_GAP_PREFIX}${id}_${axis}`;
}

/**
 * Manages Overview DnD visual feedback: neighbor separation springs, the sibling
 * drop-target indicator overlay, and frame-clock-driven edge auto-scroll.
 */
export class StripDragFeedback {
    constructor(stripState, host) {
        this._state = stripState;
        this._host = host;

        this.dropTarget = null;
        this._pendingDropTarget = null;
        this._resolvedPendingTarget = null;
        this._activeGapProps = new Set();
        this._indicatorLayer = null;
        this._indicatorLayerDestroyId = 0;
        this.dropIndicator = null;
        this._indicatorCore = null;
        this._indicatorDestroyId = 0;
        this._lastIndicatorKind = null;
        this._accentColorId = 0;

        this._pendingPulseTimeline = null;
        this._pendingPulseFrameId = 0;
        this._pendingPulseElapsedSec = 0;
        this._pendingPulseLastUs = 0;
        this._pendingSyncLaterId = 0;

        this._edgeTimeline = null;
        this._edgeFrameId = 0;
        this._edgeDir = 0;
        this._edgePenetration = 0;
        this._edgeEnterUs = 0;
        this._edgeLastTickUs = 0;
        this._lastStageX = 0;
        this._lastStageY = 0;
    }

    getIndicatorLayer() {
        return this._indicatorLayer;
    }

    hasPendingDropTarget() {
        return Boolean(this._pendingDropTarget);
    }

    hasVisibleIndicatorTarget() {
        return Boolean(this.dropTarget || (this._resolvedPendingTarget && !Main.overview.closing));
    }

    _cancelPendingSyncLater() {
        if (this._pendingSyncLaterId !== 0) {
            const id = this._pendingSyncLaterId;
            this._pendingSyncLaterId = 0;
            global.compositor.get_laters().remove(id);
        }
    }

    _stopPendingPulse() {
        const timeline = this._pendingPulseTimeline;
        if (timeline) {
            this._pendingPulseTimeline = null;
            if (this._pendingPulseFrameId !== 0) {
                const frameId = this._pendingPulseFrameId;
                this._pendingPulseFrameId = 0;
                timeline.disconnect(frameId);
            }
            timeline.stop();
        }
        this._pendingPulseElapsedSec = 0;
        this._pendingPulseLastUs = 0;
    }

    _startPendingPulse() {
        if (!this.dropIndicator || !this._resolvedPendingTarget || this.dropTarget || Main.overview.closing) {
            this._stopPendingPulse();
            return;
        }
        if (!animationsAllowed()) {
            this._stopPendingPulse();
            this.dropIndicator.opacity = PENDING_INDICATOR_STATIC_OPACITY;
            return;
        }
        if (this._pendingPulseTimeline)
            return;

        this._pendingPulseElapsedSec = 0;
        this._pendingPulseLastUs = GLib.get_monotonic_time();
        this.dropIndicator.opacity = PENDING_INDICATOR_MAX_OPACITY;
        this._pendingPulseTimeline = new Clutter.Timeline({
            actor: global.stage,
            duration: 1000,
            repeat_count: -1,
        });
        this._pendingPulseFrameId = this._pendingPulseTimeline.connect(
            'new-frame',
            () => this._tickPendingPulse()
        );
        this._pendingPulseTimeline.start();
    }

    _tickPendingPulse() {
        if (!this.dropIndicator || !this.dropIndicator.visible ||
            !this._resolvedPendingTarget || this.dropTarget ||
            !Main.overview.visible || Main.overview.closing ||
            !animationsAllowed()) {
            this._stopPendingPulse();
            if (this.dropIndicator && this.dropIndicator.visible &&
                this._resolvedPendingTarget && !this.dropTarget && !Main.overview.closing) {
                this.dropIndicator.opacity = PENDING_INDICATOR_STATIC_OPACITY;
            }
            return;
        }

        const nowUs = GLib.get_monotonic_time();
        const dtSec = Math.min(0.05, Math.max(0.001, (nowUs - this._pendingPulseLastUs) / 1_000_000));
        this._pendingPulseLastUs = nowUs;
        this._pendingPulseElapsedSec += dtSec / getSlowDownFactor();
        this.dropIndicator.opacity = computePendingIndicatorPulseOpacity(this._pendingPulseElapsedSec);
    }

    _applyPendingTarget({ immediate = false } = {}) {
        if (!this._pendingDropTarget || this.dropTarget || !this._state.workspace || Main.overview.closing)
            return;

        if (this._state.virtualColumns.length === 0) {
            const space = this._host.getSpaceForWorkspace(this._state.metaWorkspace);
            if (space)
                this._state.syncEmptyCardGeometry(space);
        }

        const resolved = resolvePendingDropTarget(this._state, this._pendingDropTarget, {
            windowGap: Settings.prefs?.window_gap ?? 16,
            verticalMargin: Settings.prefs?.vertical_margin ?? 0,
        });
        this._resolvedPendingTarget = resolved;
        if (!resolved) {
            this._stopPendingPulse();
            this.hideDropIndicator();
            this.setNeighborShiftTargets(new Map());
            return;
        }

        this._applyNeighborShiftsForTarget(resolved);
        this.updateIndicatorGeometry(immediate);
    }

    setPendingDropTarget(target, { fromDragDrop = false, immediate = false, deferSync = false } = {}) {
        if (fromDragDrop) {
            this.stopEdgeAutoScroll();
            this.dropTarget = null;
        }

        if (!target) {
            this.clearPendingDrop(immediate);
            return;
        }

        this._pendingDropTarget = {
            kind: target.kind,
            col: target.col,
            row: target.row ?? 0,
            beforeWindow: target.beforeWindow ?? null,
            anchorWindow: target.anchorWindow ?? null,
        };

        if (deferSync) {
            this._resolvedPendingTarget = null;
            this._stopPendingPulse();
            if (!this.dropTarget)
                this.hideDropIndicator();
            this.schedulePendingDropSync();
            return;
        }

        if (!this.dropTarget && !Main.overview.closing)
            this._applyPendingTarget({ immediate: immediate || fromDragDrop });
    }

    clearPendingDrop(immediate = false) {
        this._cancelPendingSyncLater();
        this._stopPendingPulse();
        const hadPending = Boolean(this._pendingDropTarget || this._resolvedPendingTarget);
        this._pendingDropTarget = null;
        this._resolvedPendingTarget = null;

        if (!hadPending || this.dropTarget)
            return;

        this.hideDropIndicator();
        if (immediate) {
            this.cancelNeighborSprings();
            this._state.windowOffsets.clear();
            if (this._state.workspace)
                this._host.invalidateStripSlots(this._state.workspace);
        } else {
            this.setNeighborShiftTargets(new Map());
        }
    }

    pausePendingForOverviewClose() {
        this._cancelPendingSyncLater();
        this._stopPendingPulse();
        this.cancelNeighborSprings();
        if (!this.dropTarget)
            this.hideDropIndicator();
    }

    schedulePendingDropSync() {
        if (!this._pendingDropTarget || this.dropTarget ||
            Main.overview.closing || !this._state.workspace ||
            this._pendingSyncLaterId !== 0) {
            return;
        }
        this._pendingSyncLaterId = this._host.laterAdd(Meta.LaterType.BEFORE_REDRAW, () => {
            this._pendingSyncLaterId = 0;
            this.syncPendingDrop();
            return GLib.SOURCE_REMOVE;
        });
    }

    syncPendingDrop() {
        if (!this._pendingDropTarget || this.dropTarget ||
            !this._state.workspace || !Main.overview.visible || Main.overview.closing) {
            return;
        }
        this._applyPendingTarget({ immediate: true });
    }

    _animateNeighborAxis(container, win, st, axis, targetVal) {
        const prop = getGapPropName(win, axis);
        const targetKey = axis === 'x' ? 'targetX' : 'targetY';
        const otherProp = getGapPropName(win, axis === 'x' ? 'y' : 'x');

        if (st[targetKey] === targetVal &&
            (NiriDriver.isAnimating(container, prop) || Math.abs(st[axis] - targetVal) <= 0.1)) {
            if (st.targetX === 0 && st.targetY === 0 &&
                !NiriDriver.isAnimating(container, prop) &&
                !NiriDriver.isAnimating(container, otherProp)) {
                this._state.windowOffsets.delete(win);
            }
            return;
        }

        st[targetKey] = targetVal;

        NiriDriver.animateSpring(
            container,
            prop,
            targetVal,
            NIRI_PRESETS.windowMovement,
            {
                from: st[axis],
                onUpdate: val => {
                    if (!this._state.workspace)
                        return;
                    st[axis] = val;
                    this._host.invalidateStripSlots(this._state.workspace);
                },
                onComplete: () => {
                    this._activeGapProps.delete(prop);
                    if (!this._state.workspace)
                        return;
                    st[axis] = targetVal;
                    if (st.targetX === 0 && st.targetY === 0 &&
                        !NiriDriver.isAnimating(container, otherProp)) {
                        this._state.windowOffsets.delete(win);
                    }
                    this._host.invalidateStripSlots(this._state.workspace);
                },
                onStop: () => {
                    this._activeGapProps.delete(prop);
                },
            }
        );

        // Add after animateSpring because retargeting invokes prevTrack.onStop() synchronously
        if (NiriDriver.isAnimating(container, prop))
            this._activeGapProps.add(prop);
    }

    cancelNeighborSprings() {
        const container = this._state.workspace?._container;
        for (const prop of [...this._activeGapProps]) {
            if (container)
                NiriDriver.cancelProperty(container, prop);
        }
        this._activeGapProps.clear();
    }

    setNeighborShiftTargets(targetMap) {
        const container = this._state.workspace?._container;
        if (!container)
            return;

        const windows = new Set([...this._state.windowOffsets.keys(), ...targetMap.keys()]);

        if (!animationsAllowed()) {
            this.cancelNeighborSprings();
            for (const win of windows) {
                const next = targetMap.get(win) ?? { x: 0, y: 0 };
                if (next.x === 0 && next.y === 0) {
                    this._state.windowOffsets.delete(win);
                } else {
                    this._state.windowOffsets.set(win, {
                        x: next.x,
                        y: next.y,
                        targetX: next.x,
                        targetY: next.y,
                    });
                }
            }
            if (this._state.workspace)
                this._host.invalidateStripSlots(this._state.workspace);
            return;
        }

        for (const win of windows) {
            const next = targetMap.get(win) ?? { x: 0, y: 0 };
            let st = this._state.windowOffsets.get(win);
            if (!st) {
                if (next.x === 0 && next.y === 0)
                    continue;
                st = { x: 0, y: 0, targetX: 0, targetY: 0 };
                this._state.windowOffsets.set(win, st);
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
            if (this._pendingDropTarget && !Main.overview.closing) {
                this._applyPendingTarget({ immediate: false });
                return;
            }
            this.hideDropIndicator();
            this.setNeighborShiftTargets(new Map());
            return;
        }

        this._stopPendingPulse();
        this._applyNeighborShiftsForTarget(target);
        this.updateIndicatorGeometry(false);
    }

    _applyNeighborShiftsForTarget(target) {
        this.setNeighborShiftTargets(computeNeighborShifts(this._state.virtualColumns, target));
    }

    _usesAltStackTone() {
        const accent = St.Settings.get().accent_color;
        return accent === St.SystemAccentColor.GREEN ||
            accent === St.SystemAccentColor.TEAL;
    }

    _ensureDropIndicator() {
        if (this.dropIndicator)
            return this.dropIndicator;

        const ws = this._state.workspace;
        if (!ws)
            return null;

        if (this._accentColorId === 0) {
            this._accentColorId = St.Settings.get().connect('notify::accent-color', () => {
                if (this.hasVisibleIndicatorTarget() && this.dropIndicator?.visible)
                    this.updateIndicatorGeometry(true);
            });
        }

        // Sibling overlay inside Workspace (BinLayout) because WorkspaceLayout ignores non-slot children in _container
        if (!this._indicatorLayer) {
            this._indicatorLayer = new Clutter.Actor({
                name: 'papelwm-overview-drop-layer',
                reactive: false,
                min_width: 0,
                natural_width: 0,
                min_height: 0,
                natural_height: 0,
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

        this._indicatorCore = new St.Widget({
            name: 'papelwm-overview-drop-indicator-core',
            style_class: 'papelwm-overview-drop-indicator-core',
            reactive: false,
        });
        this.dropIndicator = new St.Bin({
            name: 'papelwm-overview-drop-indicator',
            style_class: 'papelwm-overview-drop-indicator',
            reactive: false,
            visible: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            child: this._indicatorCore,
        });
        this._indicatorDestroyId = this.dropIndicator.connect('destroy', () => {
            this.dropIndicator = null;
            this._indicatorCore = null;
            this._indicatorDestroyId = 0;
            this._lastIndicatorKind = null;
        });
        this._indicatorLayer.add_child(this.dropIndicator);
        return this.dropIndicator;
    }

    updateIndicatorGeometry(immediate = false) {
        const activeTarget = this.dropTarget ??
            (!Main.overview.closing ? this._resolvedPendingTarget : null);
        if (!activeTarget) {
            this.hideDropIndicator();
            return;
        }
        const indicator = this._ensureDropIndicator();
        if (!indicator)
            return;

        const isPending = !this.dropTarget;
        const rawRect = this._state.stripToWorkspaceRect(activeTarget.indicatorRect);
        const scaleFactor = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const { x, y, width, height, styleClass, showCore } = resolveDropIndicatorPresentation({
            kind: activeTarget.kind,
            rect: rawRect,
            area: this._state.area,
            scaleFactor,
            useAltStackTone: this._usesAltStackTone(),
            isPending,
        });

        const wasVisible = indicator.visible;
        const kindChanged = this._lastIndicatorKind !== activeTarget.kind;
        this._lastIndicatorKind = activeTarget.kind;

        if (indicator.style_class !== styleClass)
            indicator.set_style_class_name(styleClass);
        if (this._indicatorCore)
            this._indicatorCore.visible = showCore;

        if (this._indicatorLayer && this._state.workspace &&
            this._indicatorLayer.get_next_sibling() !== null) {
            this._state.workspace.set_child_above_sibling(this._indicatorLayer, null);
        }

        if (isPending) {
            if (!wasVisible || kindChanged || immediate || !animationsAllowed()) {
                indicator.remove_all_transitions();
                indicator.set_position(x, y);
                indicator.set_size(width, height);
                indicator.show();
            } else {
                indicator.ease({
                    x,
                    y,
                    width,
                    height,
                    duration: scaleDurationMs(DROP_INDICATOR_DURATION_MS, NiriDriver.getAnimationSpeed()),
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            }
            this._startPendingPulse();
            return;
        }

        this._stopPendingPulse();
        if (!wasVisible || kindChanged || immediate || !animationsAllowed()) {
            indicator.remove_all_transitions();
            indicator.set_position(x, y);
            indicator.set_size(width, height);
            indicator.show();
            if ((!wasVisible || kindChanged) && !immediate && animationsAllowed()) {
                indicator.opacity = 0;
                indicator.ease({
                    opacity: 255,
                    duration: scaleDurationMs(DROP_INDICATOR_DURATION_MS, NiriDriver.getAnimationSpeed()),
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            } else {
                indicator.opacity = 255;
            }
        } else {
            indicator.ease({
                x,
                y,
                width,
                height,
                opacity: 255,
                duration: scaleDurationMs(DROP_INDICATOR_DURATION_MS, NiriDriver.getAnimationSpeed()),
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
    }

    hideDropIndicator() {
        this._stopPendingPulse();
        this._lastIndicatorKind = null;
        if (!this.dropIndicator)
            return;
        this.dropIndicator.remove_all_transitions();
        this.dropIndicator.hide();
    }

    updateEdgeAutoScroll(xWs, stageX, stageY) {
        this._lastStageX = stageX;
        this._lastStageY = stageY;

        const area = this._state.area;
        if (!this._state.canScroll() || area.width <= EDGE_TRIGGER_PX * 2) {
            this.stopEdgeAutoScroll();
            return;
        }

        const leftBound = area.x + EDGE_TRIGGER_PX;
        const rightBound = area.x + area.width - EDGE_TRIGGER_PX;

        let dir = 0;
        let penetration = 0;

        if (xWs < leftBound && this._state.scrollX > this._state.minScrollX) {
            dir = -1;
            penetration = clamp((leftBound - xWs) / EDGE_TRIGGER_PX, 0, 1);
        } else if (xWs > rightBound && this._state.scrollX < this._state.maxScrollX) {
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
        if (!this._host.isDragActive() || !Main.overview.visible || this._edgeDir === 0 || !this._state.workspace) {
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
        const nextScroll = clamp(this._state.scrollX + speed * dt, this._state.minScrollX, this._state.maxScrollX);

        if (Math.abs(nextScroll - this._state.scrollX) < 0.05) {
            this.stopEdgeAutoScroll();
            return;
        }

        this._state.setScrollImmediate(nextScroll);

        // Re-evaluate drop target even while pointer stays still at the card edge
        const container = this._state.workspace?._container;
        if (container) {
            const [ok, xWs, yWs] = container.transform_stage_point(
                this._lastStageX,
                this._lastStageY
            );
            if (ok) {
                const target = resolveDropTarget(this._state, xWs, yWs, {
                    windowGap: Settings.prefs?.window_gap ?? 16,
                    verticalMargin: Settings.prefs?.vertical_margin ?? 0,
                });
                this.setDropTarget(target);
            }
        }
    }

    stopEdgeAutoScroll() {
        const timeline = this._edgeTimeline;
        if (timeline) {
            this._edgeTimeline = null;
            if (this._edgeFrameId !== 0) {
                const frameId = this._edgeFrameId;
                this._edgeFrameId = 0;
                timeline.disconnect(frameId);
            }
            timeline.stop();
        }
        this._edgeDir = 0;
        this._edgePenetration = 0;
        this._edgeEnterUs = 0;
        this._edgeLastTickUs = 0;
    }

    clearDragFeedback(immediate = false) {
        this.stopEdgeAutoScroll();
        const hadDragTarget = Boolean(this.dropTarget);
        this.dropTarget = null;

        if (this._pendingDropTarget && !Main.overview.closing) {
            if (immediate) {
                this._cancelPendingSyncLater();
                this._stopPendingPulse();
                this.hideDropIndicator();
                this.cancelNeighborSprings();
                this._state.windowOffsets.clear();
                if (this._state.workspace)
                    this._host.invalidateStripSlots(this._state.workspace);
                this.schedulePendingDropSync();
            } else if (hadDragTarget || !this._resolvedPendingTarget) {
                this._applyPendingTarget({ immediate: false });
            }
            return;
        }

        this.hideDropIndicator();
        if (immediate) {
            this.cancelNeighborSprings();
            this._state.windowOffsets.clear();
            if (this._state.workspace)
                this._host.invalidateStripSlots(this._state.workspace);
        } else {
            this.setNeighborShiftTargets(new Map());
        }
    }

    settleMotionNow() {
        this._stopPendingPulse();
        this.cancelNeighborSprings();
        for (const [win, st] of this._state.windowOffsets) {
            st.x = st.targetX;
            st.y = st.targetY;
            if (st.targetX === 0 && st.targetY === 0)
                this._state.windowOffsets.delete(win);
        }
        if (this._state.workspace)
            this._host.invalidateStripSlots(this._state.workspace);
        if (this.hasVisibleIndicatorTarget())
            this.updateIndicatorGeometry(true);
        else if (this.dropIndicator)
            this.dropIndicator.remove_all_transitions();
    }

    destroy() {
        this._cancelPendingSyncLater();
        this._stopPendingPulse();
        this.stopEdgeAutoScroll();
        this.cancelNeighborSprings();

        if (this._accentColorId !== 0) {
            const id = this._accentColorId;
            this._accentColorId = 0;
            St.Settings.get().disconnect(id);
        }

        this._indicatorCore = null;
        this._lastIndicatorKind = null;

        if (this.dropIndicator) {
            const indicator = this.dropIndicator;
            this.dropIndicator = null;
            if (this._indicatorDestroyId !== 0) {
                const id = this._indicatorDestroyId;
                this._indicatorDestroyId = 0;
                indicator.disconnect(id);
            }
            indicator.remove_all_transitions();
            indicator.destroy();
        }
        if (this._indicatorLayer) {
            const layer = this._indicatorLayer;
            this._indicatorLayer = null;
            if (this._indicatorLayerDestroyId !== 0) {
                const id = this._indicatorLayerDestroyId;
                this._indicatorLayerDestroyId = 0;
                layer.disconnect(id);
            }
            layer.destroy();
        }

        this._activeGapProps.clear();
        this.dropTarget = null;
        this._pendingDropTarget = null;
        this._resolvedPendingTarget = null;
    }
}
