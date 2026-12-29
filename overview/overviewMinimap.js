/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors
 */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import { driver as NiriDriver, animationsAllowed } from '../niri/driver.js';
import { clamp } from './dropTarget.js';
import {
    MINIMAP_BASE_ICON_SIZE,
    MINIMAP_EXPAND_SCALE,
    MINIMAP_EXPAND_SPRING,
    buildMinimapTopologyKey,
    computeMinimapIconState,
    computeMinimapLayout,
    computeMinimapTileRect,
    computePointerScrollTarget,
    createEmptyMinimapLayout,
    findHoveredMinimapItem,
    isTileVisibleInViewport,
} from './overviewMinimapMath.js';
import { MinimapTooltip } from './overviewMinimapTooltip.js';

const MINIMAP_EXPAND_PROP = '_niri_overview_minimap_expand';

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
        this._minimapHandle = null;
        this._tooltip = null;
        this._minimapPanGesture = null;
        this._minimapPanGestureSignalIds = [];

        this._minimapDragging = false;
        this._minimapDragOffsetX = 0;
        this._minimapTopologyKey = '';
        this._minimapLaterId = 0;
        this._expandProgress = 0;
        this._expandTarget = 0;
        this._stateAdjValue = 1.0;
        this._windowItems = [];
        this._hoveredItem = null;
        this._lastPointerStage = null;
        this._lastMetrics = null;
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
            NiriDriver.cancelProperty(this._minimapTrack, MINIMAP_EXPAND_PROP);
    }

    _setExpanded(desired, { immediate = false } = {}) {
        const target = desired ? 1.0 : 0.0;
        if (this._minimapTrack) {
            if (desired)
                this._minimapTrack.add_style_class_name('expanded');
            else
                this._minimapTrack.remove_style_class_name('expanded');
        }

        if (!desired)
            this._tooltip?.hide();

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

        NiriDriver.animateSpring(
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
        const { padX, innerW, thumbW } = this._minimapLayout;
        const targetScroll = computePointerScrollTarget({
            localX,
            dragOffsetX: this._minimapDragOffsetX,
            padX,
            innerW,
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
        if (this._hoveredItem) {
            this._hoveredItem.isHovered = false;
            this._hoveredItem.widget.remove_style_class_name('papelwm-overview-minimap-window-hovered');
        }
        this._hoveredItem = nextItem;
        if (nextItem) {
            nextItem.isHovered = true;
            nextItem.widget.add_style_class_name('papelwm-overview-minimap-window-hovered');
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

    _syncTooltip() {
        if (!this._tooltip)
            return;
        if (!this._hoveredItem || this._minimapDragging || !this._lastMetrics || !this._isExpandAllowed()) {
            this._tooltip.hide();
            return;
        }
        this._tooltip.update({
            item: this._hoveredItem,
            layout: this._minimapLayout,
            expandProgress: this._expandProgress,
            areaY: this._lastMetrics.area.y,
            scaleFactor: this._lastMetrics.scaleFactor,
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
                this._minimapHandle = null;
                this._minimapPanGesture = null;
                this._minimapPanGestureSignalIds = [];
                this._minimapTopologyKey = '';
                this._windowItems = [];
                this._hoveredItem = null;
                this._lastPointerStage = null;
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
        this._minimapHandle = new St.Widget({
            style_class: 'papelwm-overview-minimap-handle',
            reactive: false,
            visible: false,
        });
        this._minimapViewport.add_child(this._minimapHandle);
        track.add_child(this._minimapViewport);

        const gesture = new Clutter.PanGesture({
            pan_axis: Clutter.PanAxis.X,
            begin_threshold: 0,
            required_button: Clutter.BUTTON_PRIMARY,
        });
        const endPan = () => {
            this._minimapDragging = false;
            this._minimapTrack?.remove_style_pseudo_class('active');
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
                this._minimapTrack?.add_style_pseudo_class('active');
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
        this._lastPointerStage = null;
        this._setHoveredItem(null);
        this._tooltip?.hide();
        if (this._minimapTrack) {
            this._minimapTrack.remove_style_pseudo_class('active');
            this._minimapTrack.remove_style_class_name('expanded');
            this._minimapTrack.reactive = false;
            this._minimapTrack.hide();
        }
    }

    _rebuildWindowItems({ spanMin, totalSpan, stripTop, workH, selectedWin, scaleFactor }) {
        if (!this._minimapColumnsBox)
            return;

        this._hoveredItem = null;
        this._tooltip?.hide();
        this._minimapColumnsBox.destroy_all_children();
        this._windowItems = [];

        const tracker = Shell.WindowTracker.get_default();
        const baseIconPx = Math.round(MINIMAP_BASE_ICON_SIZE * scaleFactor);

        for (const col of this._state.virtualColumns) {
            const normX = clamp((col.x - spanMin) / totalSpan, 0, 1);
            const normW = clamp(col.width / totalSpan, 0, 1);
            const rowCount = col.windows.length;
            const isStacked = rowCount > 1;

            for (let rowIndex = 0; rowIndex < rowCount; rowIndex++) {
                const winEntry = col.windows[rowIndex];
                const metaWindow = winEntry.metaWindow;
                const isSelected = metaWindow === selectedWin;
                const normY = clamp((winEntry.y - stripTop) / workH, 0, 1);
                const normH = clamp(winEntry.height / workH, 0, 1);

                const winWidget = new St.Widget({
                    style_class: isSelected
                        ? 'papelwm-overview-minimap-window papelwm-overview-minimap-window-selected'
                        : 'papelwm-overview-minimap-window',
                    reactive: false,
                    clip_to_allocation: true,
                });

                const app = tracker.get_window_app(metaWindow);
                const iconActor = app ? app.create_icon_texture(MINIMAP_BASE_ICON_SIZE) : null;
                if (iconActor) {
                    iconActor.add_style_class_name('papelwm-overview-minimap-icon');
                    iconActor.add_style_class_name('icon-dropshadow');
                    iconActor.reactive = false;
                    iconActor.pivot_point = new Graphene.Point({ x: 0.5, y: 0.5 });
                    iconActor.set_size(baseIconPx, baseIconPx);
                    iconActor.opacity = 0;
                    iconActor.hide();
                    winWidget.add_child(iconActor);
                }

                this._minimapColumnsBox.add_child(winWidget);
                this._windowItems.push({
                    metaWindow, app,
                    spaceColIndex: col.spaceColIndex,
                    normX, normW, normY, normH,
                    isStacked, rowIndex, rowCount, isSelected,
                    isVisibleInViewport: false, isHovered: false,
                    widget: winWidget, iconActor, baseIconPx,
                    rectX: 0, rectY: 0, rectW: 0, rectH: 0,
                });
            }
        }
    }

    _applyDynamicLayout() {
        const track = this._minimapTrack;
        const metrics = this._lastMetrics;
        if (!track || !metrics || !this._minimapColumnsBox || !this._minimapViewport)
            return;

        const { area, scaleFactor, visibleStripWidth, totalSpan } = metrics;
        const layout = computeMinimapLayout({
            area,
            scaleFactor,
            expandProgress: this._expandProgress,
            scrollX: this._state.scrollX,
            minScrollX: this._state.minScrollX,
            maxScrollX: this._state.maxScrollX,
            visibleStripWidth,
            totalSpan,
            dragging: this._minimapDragging,
        });

        const prev = this._minimapLayout;
        if (prev.trackX !== layout.trackX || prev.trackY !== layout.trackY)
            track.set_position(layout.trackX, layout.trackY);
        if (prev.trackW !== layout.trackW || prev.trackH !== layout.trackH) {
            track.set_size(layout.trackW, layout.trackH);
            this._minimapColumnsBox.set_position(0, 0);
            this._minimapColumnsBox.set_size(layout.trackW, layout.trackH);
        }

        for (const item of this._windowItems) {
            const rect = computeMinimapTileRect({
                normX: item.normX, normW: item.normW,
                normY: item.normY, normH: item.normH,
                isStacked: item.isStacked, rowIndex: item.rowIndex, rowCount: item.rowCount,
                padX: layout.padX, padTop: layout.padTop,
                innerW: layout.innerW, innerH: layout.innerH,
                scaleFactor, expandProgress: this._expandProgress,
            });
            item.rectX = rect.x;
            item.rectY = rect.y;
            item.rectW = rect.width;
            item.rectH = rect.height;
            item.widget.set_position(rect.x, rect.y);
            item.widget.set_size(rect.width, rect.height);

            const inViewport = isTileVisibleInViewport({
                tileLeft: rect.x, tileWidth: rect.width,
                thumbLeft: layout.thumbLeft, thumbWidth: layout.thumbW,
            });
            if (inViewport !== item.isVisibleInViewport) {
                item.isVisibleInViewport = inViewport;
                if (inViewport)
                    item.widget.add_style_class_name('papelwm-overview-minimap-window-visible');
                else
                    item.widget.remove_style_class_name('papelwm-overview-minimap-window-visible');
            }

            if (item.iconActor) {
                const iconState = computeMinimapIconState({
                    tileW: rect.width, tileH: rect.height,
                    expandProgress: this._expandProgress,
                    scaleFactor, baseIconPx: item.baseIconPx,
                });
                if (iconState.visible) {
                    item.iconActor.set_position(iconState.x, iconState.y);
                    item.iconActor.set_scale(iconState.scale, iconState.scale);
                    item.iconActor.opacity = iconState.opacity;
                    item.iconActor.show();
                } else {
                    item.iconActor.opacity = 0;
                    item.iconActor.hide();
                }
            }
        }

        this._minimapViewport.set_position(Math.round(layout.thumbLeft), layout.thumbTop);
        this._minimapViewport.set_size(Math.max(8, Math.round(layout.thumbW)), layout.thumbH);

        if (this._minimapHandle) {
            if (layout.handleOpacity > 0) {
                this._minimapHandle.set_position(layout.handleX, layout.handleY);
                this._minimapHandle.set_size(layout.handleW, layout.handleH);
                this._minimapHandle.opacity = layout.handleOpacity;
                this._minimapHandle.show();
            } else {
                this._minimapHandle.opacity = 0;
                this._minimapHandle.hide();
            }
        }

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
        const visibleStripWidth = this._state.getVisibleStripWidth();
        const offsetX = this._state.workAreaOffsetX ?? 0;
        const spanMin = Math.min(0, this._state.virtualColumns[0]?.x ?? 0, this._state.minScrollX + offsetX);
        const spanMax = Math.max(this._state.totalStripWidth, this._state.maxScrollX + offsetX + visibleStripWidth);
        const totalSpan = Math.max(1, spanMax - spanMin);

        const space = this._host.getSpaceForWorkspace(this._state.metaWorkspace);
        const selectedWin = space?.selectedWindow ?? null;
        const stripTop = this._state.stripTopY ?? 0;
        const workH = Math.max(1, this._state.workAreaHeight || 600);

        this._lastMetrics = {
            area: { x: area.x, y: area.y, width: area.width, height: area.height },
            scaleFactor,
            visibleStripWidth,
            totalSpan,
        };

        const topoKey = buildMinimapTopologyKey({
            scaleFactor, spanMin, totalSpan, stripTop, workH,
            virtualColumns: this._state.virtualColumns,
            selectedWin,
        });

        if (topoKey !== this._minimapTopologyKey) {
            this._rebuildWindowItems({ spanMin, totalSpan, stripTop, workH, selectedWin, scaleFactor });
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
        this._minimapTopologyKey = '';
        this._windowItems = [];
        this._hoveredItem = null;
        this._lastPointerStage = null;
        this._lastMetrics = null;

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
            this._minimapHandle = null;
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
