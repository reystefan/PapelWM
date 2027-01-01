/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors
 */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../../shared/settings.js';
import { getMonitorScaleFactor } from '../../shared/lib.js';
import { driver as MotionDriver, animationsAllowed } from '../../motion/driver.js';
import { clamp } from '../dnd/dropTarget.js';
import {
    MINIMAP_EXPAND_SCALE,
    MINIMAP_EXPAND_SPRING,
    alignLocalPointToPhysicalGrid,
    buildMinimapTopologyKey,
    computeMinimapContentBounds,
    computeMinimapLayout,
    computePointerScrollTarget,
    createEmptyMinimapLayout,
    findHoveredMinimapItem,
} from './overviewMinimapMath.js';
import { MinimapThemeApplier } from './minimapTheme.js';
import {
    buildMinimapWindowItems,
    layoutMinimapWindowItems,
} from './overviewMinimapTiles.js';
import { MinimapTooltip } from './overviewMinimapTooltip.js';

const MINIMAP_EXPAND_PROP = '_motion_overview_minimap_expand';

/**
 * Interactive, hover-expandable Libadwaita minimap scrollbar displayed along the bottom
 * of overflowing Overview workspace cards. Kept independent from the legacy minimap.js.
 */
export class OverviewMinimap {
    constructor(stripState, host) {
        this._state = stripState;
        this._host = host;

        this._minimapLayer = null;
        this._minimapLayerDestroyId = 0;
        this._minimapTrack = null;
        this._trackSignalIds = [];
        this._minimapColumnsBox = null;
        this._minimapViewport = null;
        this._tooltip = null;
        this._minimapPanGesture = null;
        this._minimapPanGestureSignalIds = [];

        this._minimapDragging = false;
        this._minimapDragOffsetX = 0;
        this._minimapTopologyKey = '';
        this._minimapLaterId = 0;
        this._expandProgress = 0;
        this._expandTarget = 0;
        this._isExpanded = false;
        this._themeApplier = new MinimapThemeApplier();
        this._stateAdjValue = 1.0;
        this._windowItems = [];
        this._hoveredItem = null;
        this._lastPointerStage = null;
        this._lastMetrics = null;
        this._lastTrackPosX = NaN;
        this._lastTrackPosY = NaN;
        this._minimapLayout = createEmptyMinimapLayout();
    }

    syncInteractivity() {
        if (!this._minimapTrack)
            return;
        const dragActive = this._host.isDragActive();
        this._minimapTrack.reactive = Boolean(!dragActive && this._minimapTrack.visible);
        if (dragActive) {
            this._lastPointerStage = null;
            this._setHoveredItem(null);
            this._setExpanded(false, { immediate: !animationsAllowed() });
        }
    }

    settleMotionNow() {
        if (!this._minimapTrack)
            return;
        this._stopExpandAnimation();
        if (Math.abs(this._expandProgress - this._expandTarget) > 1e-4) {
            this._expandProgress = this._expandTarget;
            this._applyDynamicLayout();
        }
    }

    _isExpandAllowed() {
        return Boolean(
            Main.overview.visible &&
            !Main.overview.closing &&
            !this._host.isDragActive() &&
            this._stateAdjValue >= 0.95 &&
            this._minimapTrack?.visible
        );
    }

    _syncExpandState({ immediate = false } = {}) {
        const shouldExpand = this._isExpandAllowed() &&
            (this._minimapDragging || Boolean(this._minimapTrack?.hover));
        this._setExpanded(shouldExpand, { immediate });
    }

    _stopExpandAnimation() {
        if (this._minimapTrack)
            MotionDriver.cancelProperty(this._minimapTrack, MINIMAP_EXPAND_PROP);
    }

    applyTheme() {
        this._themeApplier.applyAll({
            track: this._minimapTrack, viewport: this._minimapViewport,
            items: this._windowItems, tooltip: this._tooltip,
            isExpanded: this._isExpanded || Boolean(this._minimapTrack?.hover),
            isActive: this._minimapDragging,
        }, this._host.getMinimapPalette());
        this._syncTooltip();
    }

    _syncTrackStyle() {
        this._themeApplier.syncTrack(this._minimapTrack, this._host.getMinimapPalette(), {
            isExpanded: this._isExpanded || Boolean(this._minimapTrack?.hover),
            isActive: this._minimapDragging,
        });
    }

    _setExpanded(desired, { immediate = false } = {}) {
        const nextExpanded = Boolean(desired);
        const expandedChanged = this._isExpanded !== nextExpanded;
        this._isExpanded = nextExpanded;
        const target = nextExpanded ? 1.0 : 0.0;
        if (this._minimapTrack) {
            if (nextExpanded)
                this._minimapTrack.add_style_class_name('expanded');
            else
                this._minimapTrack.remove_style_class_name('expanded');
            this._syncTrackStyle();
        }
        if (expandedChanged) {
            const palette = this._host.getMinimapPalette();
            for (const item of this._windowItems)
                this._themeApplier.syncTile(item, palette, this._isExpanded);
        }

        if (!nextExpanded && this._tooltip)
            this._tooltip.hide();

        if (!immediate && target === this._expandTarget &&
            Math.abs(this._expandProgress - target) < 1e-4) {
            return;
        }
        this._expandTarget = target;

        if (immediate || !animationsAllowed() || !this._minimapTrack) {
            this._stopExpandAnimation();
            this._expandProgress = target;
            this._applyDynamicLayout();
            return;
        }

        MotionDriver.animateSpring(
            this._minimapTrack,
            MINIMAP_EXPAND_PROP,
            target * MINIMAP_EXPAND_SCALE,
            MINIMAP_EXPAND_SPRING,
            {
                from: this._expandProgress * MINIMAP_EXPAND_SCALE,
                onUpdate: val => {
                    if (!this._minimapTrack)
                        return;
                    this._expandProgress = clamp(val / MINIMAP_EXPAND_SCALE, 0, 1);
                    this._applyDynamicLayout();
                },
                onComplete: () => {
                    if (!this._minimapTrack)
                        return;
                    this._expandProgress = this._expandTarget;
                    this._applyDynamicLayout();
                },
            }
        );
    }

    _applyPointerX(localX, animate = false) {
        if (!this._state.canScroll())
            return;
        const { thumbInset, thumbTrackW, thumbW } = this._minimapLayout;
        const targetScroll = computePointerScrollTarget({
            localX,
            dragOffsetX: this._minimapDragOffsetX,
            padX: thumbInset,
            innerW: thumbTrackW,
            thumbW,
            minScrollX: this._state.minScrollX,
            maxScrollX: this._state.maxScrollX,
        });
        if (animate)
            this._state.animateScrollTo(targetScroll);
        else
            this._state.setScrollImmediate(targetScroll);
    }

    _setHoveredItem(nextItem) {
        if (this._hoveredItem === nextItem) {
            this._syncTooltip();
            return;
        }
        const palette = this._host.getMinimapPalette();
        if (this._hoveredItem) {
            this._hoveredItem.isHovered = false;
            this._hoveredItem.widget.remove_style_class_name('papelwm-overview-minimap-window-hovered');
            this._themeApplier.syncTile(this._hoveredItem, palette, this._isExpanded);
        }
        this._hoveredItem = nextItem;
        if (nextItem) {
            nextItem.isHovered = true;
            nextItem.widget.add_style_class_name('papelwm-overview-minimap-window-hovered');
            this._themeApplier.syncTile(nextItem, palette, this._isExpanded);
        }
        this._syncTooltip();
    }

    _updateHoveredItemFromStage(stageX, stageY) {
        if (!this._minimapTrack || this._minimapDragging || !this._isExpandAllowed()) {
            this._setHoveredItem(null);
            return;
        }
        const [ok, localX, localY] = this._minimapTrack.transform_stage_point(stageX, stageY);
        if (!ok) {
            this._setHoveredItem(null);
            return;
        }
        this._setHoveredItem(findHoveredMinimapItem(this._windowItems, localX, localY));
    }

    _resolveLayerStageOrigin() {
        const ws = this._state.workspace;
        const layer = this._minimapLayer;
        if (!ws || !layer)
            return null;
        if (Math.abs(ws.scale_x - 1) >= 1e-3 || Math.abs(ws.scale_y - 1) >= 1e-3)
            return null;
        const [stageX, stageY] = layer.get_transformed_position();
        if (!Number.isFinite(stageX) || !Number.isFinite(stageY))
            return null;
        return { x: stageX, y: stageY };
    }

    _syncTooltip() {
        if (!this._tooltip)
            return;
        if (!this._hoveredItem || this._minimapDragging || !this._lastMetrics || !this._isExpandAllowed()) {
            this._tooltip.hide();
            return;
        }
        this._tooltip.update({
            item: this._hoveredItem, layout: this._minimapLayout,
            expandProgress: this._expandProgress, areaY: this._lastMetrics.area.y,
            scaleFactor: this._lastMetrics.scaleFactor,
            physicalScale: this._lastMetrics.physicalScale,
            layerStageOrigin: this._resolveLayerStageOrigin(),
            palette: this._host.getMinimapPalette(),
        });
    }

    _ensureMinimap() {
        if (this._minimapTrack)
            return this._minimapTrack;

        const ws = this._state.workspace;
        if (!ws)
            return null;

        if (!this._minimapLayer) {
            this._minimapLayer = new Clutter.Actor({
                name: 'papelwm-overview-minimap-layer',
                reactive: false,
                min_width: 0,
                natural_width: 0,
                min_height: 0,
                natural_height: 0,
                x_expand: true,
                y_expand: true,
                clip_to_allocation: true,
            });
            this._minimapLayerDestroyId = this._minimapLayer.connect('destroy', () => {
                this._minimapLayer = null;
                this._tooltip = null;
                this._minimapLayerDestroyId = 0;
            });
            ws.add_child(this._minimapLayer);
        }

        const track = new St.Widget({
            name: 'papelwm-overview-minimap',
            style_class: 'papelwm-overview-minimap',
            reactive: true,
            track_hover: true,
            visible: false,
        });
        this._trackSignalIds = [
            track.connect('destroy', () => {
                this._minimapTrack = null;
                this._trackSignalIds = [];
                this._minimapColumnsBox = null;
                this._minimapViewport = null;
                this._minimapPanGesture = null;
                this._minimapPanGestureSignalIds = [];
                this._minimapTopologyKey = '';
                this._windowItems = [];
                this._hoveredItem = null;
                this._lastPointerStage = null;
                this._lastTrackPosX = NaN;
                this._lastTrackPosY = NaN;
                this._themeApplier.reset();
            }),
            track.connect(
                'scroll-event',
                (_actor, event) => this._state.handleScrollEvent(event, {
                    treatWheelVerticalAsHorizontal: true,
                })
            ),
            track.connect('notify::hover', () => {
                if (track.hover) {
                    const [stageX, stageY] = this._host.getPointerCoordsAndMods();
                    this._lastPointerStage = { x: stageX, y: stageY };
                    this._updateHoveredItemFromStage(stageX, stageY);
                } else if (!this._minimapDragging) {
                    this._lastPointerStage = null;
                    this._setHoveredItem(null);
                }
                this._syncTrackStyle();
                this._syncExpandState();
            }),
            track.connect('motion-event', (_actor, event) => {
                if (this._minimapDragging || !this._isExpandAllowed())
                    return Clutter.EVENT_PROPAGATE;
                const [stageX, stageY] = event.get_coords();
                this._lastPointerStage = { x: stageX, y: stageY };
                this._updateHoveredItemFromStage(stageX, stageY);
                return Clutter.EVENT_PROPAGATE;
            }),
            track.connect('leave-event', () => {
                this._lastPointerStage = null;
                this._setHoveredItem(null);
                return Clutter.EVENT_PROPAGATE;
            }),
        ];

        this._minimapColumnsBox = new Clutter.Actor({ reactive: false });
        track.add_child(this._minimapColumnsBox);

        this._minimapViewport = new St.Widget({
            style_class: 'papelwm-overview-minimap-viewport',
            reactive: false,
        });
        track.add_child(this._minimapViewport);

        const gesture = new Clutter.PanGesture({
            pan_axis: Clutter.PanAxis.X,
            begin_threshold: 0,
            required_button: Clutter.BUTTON_PRIMARY,
        });
        const endPan = () => {
            this._minimapDragging = false;
            if (this._minimapTrack)
                this._minimapTrack.remove_style_pseudo_class('active');
            this._syncTrackStyle();
            this._syncExpandState();
            this._applyDynamicLayout();
            if (this._minimapTrack?.hover && this._lastPointerStage)
                this._updateHoveredItemFromStage(this._lastPointerStage.x, this._lastPointerStage.y);
        };
        this._minimapPanGestureSignalIds = [
            gesture.connect('may-recognize', () => {
                return Boolean(
                    Main.overview.visible &&
                    !this._host.isDragActive() &&
                    this._state.canScroll() &&
                    this._minimapTrack?.visible &&
                    this._host.isPaperStripLayout(this._state.workspace?._container?.layout_manager)
                );
            }),
            gesture.connect('recognize', () => {
                this._state.markUserScrolled();
                this._minimapDragging = true;
                this._setHoveredItem(null);
                if (this._minimapTrack)
                    this._minimapTrack.add_style_pseudo_class('active');
                this._syncTrackStyle();
                this._syncExpandState();
                this._applyDynamicLayout();
                const coords = gesture.get_centroid();
                const x = coords?.x ?? 0;
                const { thumbLeft, thumbW } = this._minimapLayout;
                if (x >= thumbLeft - 4 && x <= thumbLeft + thumbW + 4) {
                    this._state.stopScroll();
                    this._minimapDragOffsetX = clamp(x - thumbLeft, 0, thumbW);
                } else {
                    this._minimapDragOffsetX = thumbW / 2;
                    this._applyPointerX(x, true);
                }
            }),
            gesture.connect('pan-update', () => {
                if (!this._minimapDragging)
                    return;
                const coords = gesture.get_centroid();
                if (coords)
                    this._applyPointerX(coords.x, false);
            }),
            gesture.connect('end', endPan),
            gesture.connect('cancel', endPan),
        ];
        track.add_action(gesture);
        this._minimapPanGesture = gesture;

        this._minimapLayer.add_child(track);
        this._minimapTrack = track;
        this._tooltip = new MinimapTooltip(this._minimapLayer);
        this.applyTheme();
        return track;
    }

    _cancelMinimapLater() {
        if (this._minimapLaterId !== 0) {
            const id = this._minimapLaterId;
            this._minimapLaterId = 0;
            global.compositor.get_laters().remove(id);
        }
    }

    scheduleSync() {
        if (!this._state.workspace || this._minimapLaterId !== 0)
            return;
        this._minimapLaterId = this._host.laterAdd(Meta.LaterType.BEFORE_REDRAW, () => {
            this._minimapLaterId = 0;
            if (this._state.workspace)
                this.sync();
            return GLib.SOURCE_REMOVE;
        });
    }

    hide() {
        this._cancelMinimapLater();
        this._stopExpandAnimation();
        this._minimapDragging = false;
        this._expandProgress = 0;
        this._expandTarget = 0;
        this._isExpanded = false;
        this._lastPointerStage = null;
        this._setHoveredItem(null);
        if (this._tooltip)
            this._tooltip.hide();
        if (this._minimapTrack) {
            this._minimapTrack.remove_style_pseudo_class('active');
            this._minimapTrack.remove_style_class_name('expanded');
            this._syncTrackStyle();
            this._minimapTrack.reactive = false;
            this._minimapTrack.hide();
        }
    }

    _rebuildWindowItems({ spanMin, totalSpan, stripTop, workH, selectedWin, scaleFactor, expandedLayout }) {
        if (!this._minimapColumnsBox)
            return;

        this._hoveredItem = null;
        if (this._tooltip)
            this._tooltip.hide();
        this._windowItems = buildMinimapWindowItems({
            columnsBox: this._minimapColumnsBox,
            virtualColumns: this._state.virtualColumns,
            spanMin, totalSpan, stripTop, workH, selectedWin, scaleFactor, expandedLayout,
            themeApplier: this._themeApplier,
            palette: this._host.getMinimapPalette(),
            isExpanded: this._isExpanded,
        });
    }

    _applyDynamicLayout() {
        const track = this._minimapTrack;
        const metrics = this._lastMetrics;
        if (!track || !metrics || !this._minimapColumnsBox || !this._minimapViewport)
            return;

        const { area, scaleFactor, physicalScale, visibleStripWidth, viewportSpan } = metrics;
        const layout = computeMinimapLayout({
            area, scaleFactor, expandProgress: this._expandProgress,
            scrollX: this._state.scrollX, minScrollX: this._state.minScrollX,
            maxScrollX: this._state.maxScrollX, visibleStripWidth, totalSpan: viewportSpan,
        });

        const layerStageOrigin = this._resolveLayerStageOrigin();
        const alignedTrack = layerStageOrigin
            ? alignLocalPointToPhysicalGrid({
                localX: layout.trackX, localY: layout.trackY,
                parentStageX: layerStageOrigin.x, parentStageY: layerStageOrigin.y,
                physicalScale,
            })
            : { x: layout.trackX, y: layout.trackY };
        if (this._lastTrackPosX !== alignedTrack.x || this._lastTrackPosY !== alignedTrack.y) {
            this._lastTrackPosX = alignedTrack.x;
            this._lastTrackPosY = alignedTrack.y;
            track.set_position(alignedTrack.x, alignedTrack.y);
        }

        const prev = this._minimapLayout;
        if (prev.trackW !== layout.trackW || prev.trackH !== layout.trackH) {
            track.set_size(layout.trackW, layout.trackH);
            this._minimapColumnsBox.set_position(0, 0);
            this._minimapColumnsBox.set_size(layout.trackW, layout.trackH);
        }

        const trackStageOrigin = layerStageOrigin
            ? { x: layerStageOrigin.x + alignedTrack.x, y: layerStageOrigin.y + alignedTrack.y }
            : null;
        layoutMinimapWindowItems({
            items: this._windowItems, layout, scaleFactor, physicalScale, trackStageOrigin,
            expandProgress: this._expandProgress, isExpanded: this._isExpanded,
            themeApplier: this._themeApplier, palette: this._host.getMinimapPalette(),
        });

        this._minimapViewport.set_position(Math.round(layout.thumbLeft), layout.thumbTop);
        this._minimapViewport.set_size(Math.max(8, layout.thumbW), layout.thumbH);

        this._minimapLayout = layout;
        if (this._lastPointerStage && track.hover && !this._minimapDragging)
            this._updateHoveredItemFromStage(this._lastPointerStage.x, this._lastPointerStage.y);
        else
            this._syncTooltip();
    }

    _resolveWallpaperArea() {
        const bgBox = this._state.workspace?._background?.allocation;
        if (bgBox) {
            const width = bgBox.get_width();
            const height = bgBox.get_height();
            if (width > 80 && height > 80)
                return { x: bgBox.x1, y: bgBox.y1, width, height };
        }
        return this._state.area;
    }

    sync() {
        const ws = this._state.workspace;
        const lm = ws?._container?.layout_manager;
        const area = this._resolveWallpaperArea();
        if (Settings.prefs?.overview_show_minimap === false ||
            !Main.overview.visible ||
            !this._host.isPaperStripLayout(lm) ||
            !this._state.canScroll() ||
            this._state.virtualColumns.length === 0 ||
            area.width <= 80 ||
            area.height <= 80) {
            this.hide();
            return;
        }

        const stateAdjValue = lm?._stateAdjustment?.value ?? 1.0;
        this._stateAdjValue = stateAdjValue;
        const opacity = Math.round(clamp((stateAdjValue - 0.35) / 0.65, 0, 1) * 255);
        if (opacity <= 0) {
            this.hide();
            return;
        }

        const track = this._ensureMinimap();
        if (!track || !this._minimapColumnsBox || !this._minimapViewport)
            return;

        if (this._minimapLayer && ws && this._minimapLayer.get_parent() === ws) {
            const indicatorLayer = this._state.getIndicatorLayer();
            if (indicatorLayer && indicatorLayer.get_parent() === ws)
                ws.set_child_below_sibling(this._minimapLayer, indicatorLayer);
            else
                ws.set_child_above_sibling(this._minimapLayer, null);
        }

        const scaleFactor = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const physicalScale = getMonitorScaleFactor(this._state.monitorIndex, Main.layoutManager.monitors);
        const visibleStripWidth = this._state.getVisibleStripWidth();
        const cols = this._state.virtualColumns;
        const { spanMin, contentSpan, stripTop, workH } = computeMinimapContentBounds({
            virtualColumns: cols,
            workAreaHeight: this._state.workAreaHeight || 600,
            fallbackStripTop: this._state.stripTopY ?? 0,
        });
        const scrollSpan = Math.max(0, this._state.maxScrollX - this._state.minScrollX);
        const viewportSpan = Math.max(contentSpan, visibleStripWidth + scrollSpan);

        const space = this._host.getSpaceForWorkspace(this._state.metaWorkspace);
        const selectedWin = space?.selectedWindow ?? null;

        this._lastMetrics = {
            area: { x: area.x, y: area.y, width: area.width, height: area.height },
            scaleFactor,
            physicalScale,
            visibleStripWidth,
            viewportSpan,
        };

        const topoKey = buildMinimapTopologyKey({
            scaleFactor, spanMin, totalSpan: contentSpan, stripTop, workH,
            virtualColumns: cols,
            selectedWin,
        });

        if (topoKey !== this._minimapTopologyKey) {
            const expandedLayout = computeMinimapLayout({
                area, scaleFactor, expandProgress: 1, visibleStripWidth, totalSpan: viewportSpan,
            });
            this._rebuildWindowItems({
                spanMin, totalSpan: contentSpan, stripTop, workH, selectedWin,
                scaleFactor, expandedLayout,
            });
            this._minimapTopologyKey = topoKey;
        }

        track.opacity = opacity;
        track.show();
        this.syncInteractivity();
        this._syncExpandState({ immediate: stateAdjValue < 0.95 });
        this._applyDynamicLayout();
    }

    destroy() {
        this._cancelMinimapLater();
        this._stopExpandAnimation();
        this._minimapDragging = false;
        this._isExpanded = false;
        this._minimapTopologyKey = '';
        this._themeApplier.reset();
        this._windowItems = [];
        this._hoveredItem = null;
        this._lastPointerStage = null;
        this._lastMetrics = null;
        this._lastTrackPosX = NaN;
        this._lastTrackPosY = NaN;

        if (this._tooltip) {
            const tooltip = this._tooltip;
            this._tooltip = null;
            tooltip.destroy();
        }
        if (this._minimapTrack) {
            const track = this._minimapTrack;
            this._minimapTrack = null;
            this._minimapColumnsBox = null;
            this._minimapViewport = null;
            if (this._minimapPanGesture) {
                const gesture = this._minimapPanGesture;
                this._minimapPanGesture = null;
                this._minimapPanGestureSignalIds.forEach(id => gesture.disconnect(id));
                this._minimapPanGestureSignalIds = [];
                if (gesture.get_actor() === track)
                    track.remove_action(gesture);
            }
            this._trackSignalIds.forEach(id => track.disconnect(id));
            this._trackSignalIds = [];
            track.destroy();
        }
        if (this._minimapLayer) {
            const layer = this._minimapLayer;
            this._minimapLayer = null;
            if (this._minimapLayerDestroyId !== 0) {
                layer.disconnect(this._minimapLayerDestroyId);
                this._minimapLayerDestroyId = 0;
            }
            layer.destroy();
        }
    }
}
