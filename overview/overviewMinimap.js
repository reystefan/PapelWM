import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import { clamp } from './dropTarget.js';

/**
 * Interactive column minimap overlay displayed at the bottom of overflowing Overview cards.
 * Kept independent from the legacy minimap.js module.
 */
export class OverviewMinimap {
    constructor(stripState, host) {
        this._state = stripState;
        this._host = host;

        this._minimapLayer = null;
        this._minimapLayerDestroyId = 0;
        this._minimapTrack = null;
        this._minimapTrackDestroyId = 0;
        this._minimapScrollId = 0;
        this._minimapColumnsBox = null;
        this._minimapViewport = null;
        this._minimapPanGesture = null;
        this._minimapPanGestureSignalIds = [];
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
    }

    syncInteractivity() {
        if (!this._minimapTrack)
            return;
        this._minimapTrack.reactive = Boolean(!this._host.isDragActive() && this._minimapTrack.visible);
    }

    _applyPointerX(localX, animate = false) {
        if (!this._state.canScroll())
            return;
        const { padX, innerW, thumbW } = this._minimapLayout;
        const travelW = Math.max(1, innerW - thumbW);
        const desiredThumbLeft = clamp(localX - this._minimapDragOffsetX, padX, padX + travelW);
        const frac = clamp((desiredThumbLeft - padX) / travelW, 0, 1);
        const targetScroll = this._state.minScrollX + frac * (this._state.maxScrollX - this._state.minScrollX);
        if (animate)
            this._state.animateScrollTo(targetScroll);
        else
            this._state.setScrollImmediate(targetScroll);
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
        this._minimapTrackDestroyId = track.connect('destroy', () => {
            this._minimapTrack = null;
            this._minimapColumnsBox = null;
            this._minimapViewport = null;
            this._minimapPanGesture = null;
            this._minimapPanGestureSignalIds = [];
            this._minimapTrackDestroyId = 0;
            this._minimapScrollId = 0;
            this._minimapTopologyKey = '';
        });
        this._minimapScrollId = track.connect(
            'scroll-event',
            (_actor, event) => this._state.handleScrollEvent(event)
        );

        this._minimapColumnsBox = new Clutter.Actor({
            reactive: false,
        });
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
            this._minimapTrack?.remove_style_pseudo_class('active');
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
                this._minimapTrack?.add_style_pseudo_class('active');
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
        this._minimapDragging = false;
        if (this._minimapTrack) {
            this._minimapTrack.remove_style_pseudo_class('active');
            this._minimapTrack.reactive = false;
            this._minimapTrack.hide();
        }
    }

    sync() {
        const ws = this._state.workspace;
        const lm = ws?._container?.layout_manager;
        if (Settings.prefs?.overview_show_minimap === false ||
            !Main.overview.visible ||
            !this._host.isPaperStripLayout(lm) ||
            !this._state.canScroll() ||
            this._state.virtualColumns.length === 0 ||
            this._state.area.width <= 80) {
            this.hide();
            return;
        }

        const stateAdjValue = lm?._stateAdjustment?.value ?? 1.0;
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

        const area = this._state.area;
        const scaleFactor = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const trackH = Math.round(clamp(area.height * 0.085, 16 * scaleFactor, 24 * scaleFactor));
        const maxTrackW = Math.max(40, area.width - 16 * scaleFactor);
        const trackW = Math.round(clamp(
            area.width * 0.42,
            Math.min(maxTrackW, 140 * scaleFactor),
            Math.min(maxTrackW, 420 * scaleFactor)
        ));
        const bottomMargin = Math.round(6 * scaleFactor);
        const trackX = Math.round(area.x + (area.width - trackW) / 2);
        const trackY = Math.round(area.y + area.height - trackH - bottomMargin);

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

        const visW = this._state.getVisibleStripWidth();
        const offsetX = this._state.workAreaOffsetX ?? 0;
        const spanMin = Math.min(0, this._state.virtualColumns[0]?.x ?? 0, this._state.minScrollX + offsetX);
        const spanMax = Math.max(this._state.totalStripWidth, this._state.maxScrollX + offsetX + visW);
        const totalSpan = Math.max(1, spanMax - spanMin);

        const space = this._host.getSpaceForWorkspace(this._state.metaWorkspace);
        const selectedWin = space?.selectedWindow ?? null;
        const stripTop = this._state.stripTopY ?? 0;
        const workH = Math.max(1, this._state.workAreaHeight || 600);

        const topoKey = `${innerW}:${innerH}:${Math.round(spanMin)}:${Math.round(totalSpan)}:` +
            this._state.virtualColumns.map(c =>
                `${c.spaceColIndex}:${Math.round(c.x)}:${Math.round(c.width)}:${c.windows.map(w =>
                    `${w.metaWindow === selectedWin ? 1 : 0},${Math.round(w.y)},${Math.round(w.height)}`
                ).join(';')}`
            ).join('|');

        if (topoKey !== this._minimapTopologyKey) {
            this._minimapColumnsBox.destroy_all_children();
            for (const col of this._state.virtualColumns) {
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
                            ? 'papelwm-overview-minimap-window papelwm-overview-minimap-window-selected'
                            : 'papelwm-overview-minimap-window',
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
            (this._state.scrollX - this._state.minScrollX) /
                Math.max(0.001, this._state.maxScrollX - this._state.minScrollX),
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
        this.syncInteractivity();
    }

    destroy() {
        this._cancelMinimapLater();
        this._minimapDragging = false;
        this._minimapTopologyKey = '';
        if (this._minimapTrack) {
            const track = this._minimapTrack;
            this._minimapTrack = null;
            this._minimapColumnsBox = null;
            this._minimapViewport = null;
            if (this._minimapPanGesture) {
                const gesture = this._minimapPanGesture;
                this._minimapPanGesture = null;
                for (const id of this._minimapPanGestureSignalIds)
                    gesture.disconnect(id);
                this._minimapPanGestureSignalIds = [];
                if (gesture.get_actor() === track)
                    track.remove_action(gesture);
            }
            if (this._minimapScrollId !== 0) {
                const id = this._minimapScrollId;
                this._minimapScrollId = 0;
                track.disconnect(id);
            }
            if (this._minimapTrackDestroyId !== 0) {
                const id = this._minimapTrackDestroyId;
                this._minimapTrackDestroyId = 0;
                track.disconnect(id);
            }
            track.destroy();
        }
        if (this._minimapLayer) {
            const layer = this._minimapLayer;
            this._minimapLayer = null;
            if (this._minimapLayerDestroyId !== 0) {
                const id = this._minimapLayerDestroyId;
                this._minimapLayerDestroyId = 0;
                layer.disconnect(id);
            }
            layer.destroy();
        }
    }
}
