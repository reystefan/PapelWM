/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors
 */

import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import { clamp } from '../dnd/dropTarget.js';
import {
    alignLocalPointToPhysicalGrid,
    computeTooltipPosition,
} from './overviewMinimapMath.js';

/**
 * Floating Libadwaita window-title pill anchored above the hovered Overview minimap tile.
 */
export class MinimapTooltip {
    constructor(parentLayer) {
        this._maxLabelPx = 0;
        this._boxStyle = null;
        this._dotStyle = null;
        this._labelStyle = null;
        this._labelColor = null;
        this._labelFont = null;
        this._actor = new St.BoxLayout({
            style_class: 'papelwm-overview-minimap-tooltip',
            reactive: false,
            visible: false,
        });
        Shell.util_set_hidden_from_pick(this._actor, true);

        this._dot = new St.Widget({
            style_class: 'papelwm-overview-minimap-tooltip-dot',
            y_align: Clutter.ActorAlign.CENTER,
            reactive: false,
            visible: false,
        });
        this._actor.add_child(this._dot);

        this._label = new St.Label({
            style_class: 'papelwm-overview-minimap-tooltip-label',
            y_align: Clutter.ActorAlign.CENTER,
            reactive: false,
        });
        this._label.clutter_text.single_line_mode = true;
        this._label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._actor.add_child(this._label);

        this._destroyId = this._actor.connect('destroy', () => {
            this._actor = null;
            this._dot = null;
            this._label = null;
            this._destroyId = 0;
            this._maxLabelPx = 0;
            this._boxStyle = null;
            this._dotStyle = null;
            this._labelStyle = null;
            this._labelColor = null;
            this._labelFont = null;
        });
        parentLayer.add_child(this._actor);
    }

    _syncLabelStyle() {
        if (!this._label)
            return;
        const parts = [];
        if (this._maxLabelPx > 0)
            parts.push(`max-width: ${this._maxLabelPx}px;`);
        if (this._labelColor)
            parts.push(`color: ${this._labelColor};`);
        if (this._labelFont)
            parts.push(this._labelFont);
        const nextStyle = parts.length > 0 ? parts.join(' ') : null;
        if (this._labelStyle !== nextStyle) {
            this._labelStyle = nextStyle;
            this._label.set_style(nextStyle);
        }
    }

    applyTheme(palette) {
        if (!this._actor || !this._dot || !this._label)
            return;
        const tip = palette?.styles?.tooltip ?? null;
        const nextBox = tip?.box ?? null;
        if (this._boxStyle !== nextBox) {
            this._boxStyle = nextBox;
            this._actor.set_style(nextBox);
        }
        const nextDot = tip?.dot ?? null;
        if (this._dotStyle !== nextDot) {
            this._dotStyle = nextDot;
            this._dot.set_style(nextDot);
        }
        this._labelColor = tip?.labelColor ?? null;
        this._labelFont = tip?.labelFont ?? null;
        this._syncLabelStyle();
    }

    hide() {
        if (this._actor)
            this._actor.hide();
    }

    update({
        item,
        layout,
        expandProgress,
        areaY,
        scaleFactor,
        physicalScale = 1,
        layerStageOrigin = null,
        palette = null,
    }) {
        if (!this._actor || !this._label || !this._dot)
            return;
        if (!item || expandProgress <= 0.35) {
            this._actor.hide();
            return;
        }

        const title = item.metaWindow.title || item.app?.get_name() || '';
        if (!title) {
            this._actor.hide();
            return;
        }

        if (palette)
            this.applyTheme(palette);

        const maxLabelW = Math.max(
            100,
            Math.min(Math.round(layout.trackW * 0.55), Math.round(320 * scaleFactor))
        );
        this._maxLabelPx = Math.round(maxLabelW / scaleFactor);
        this._syncLabelStyle();
        if (this._label.text !== title)
            this._label.text = title;

        if (item.isSelected)
            this._dot.show();
        else
            this._dot.hide();

        this._actor.show();
        this._actor.set_size(-1, -1);
        this._actor.ensure_style();
        this._label.ensure_style();
        const [, natW] = this._actor.get_preferred_width(-1);
        const [, natH] = this._actor.get_preferred_height(natW);
        const tooltipW = Math.max(1, Math.ceil(natW));
        const tooltipH = Math.max(1, Math.ceil(natH));
        const anchorCenterX = layout.trackX + item.rectX + item.rectW / 2;

        const { x, y } = computeTooltipPosition({
            anchorCenterX,
            trackX: layout.trackX,
            trackY: layout.trackY,
            trackW: layout.trackW,
            tooltipW,
            tooltipH,
            scaleFactor,
            areaY,
        });
        const pos = layerStageOrigin
            ? alignLocalPointToPhysicalGrid({
                localX: x,
                localY: y,
                parentStageX: layerStageOrigin.x,
                parentStageY: layerStageOrigin.y,
                physicalScale,
            })
            : { x, y };

        this._actor.set_position(pos.x, pos.y);
        this._actor.set_size(tooltipW, tooltipH);
        const fade = clamp((expandProgress - 0.35) / 0.45, 0, 1);
        this._actor.opacity = Math.round(fade * 255);
    }

    destroy() {
        if (!this._actor)
            return;
        const actor = this._actor;
        this._actor = null;
        this._dot = null;
        this._label = null;
        this._maxLabelPx = 0;
        this._boxStyle = null;
        this._dotStyle = null;
        this._labelStyle = null;
        this._labelColor = null;
        this._labelFont = null;
        if (this._destroyId !== 0) {
            const id = this._destroyId;
            this._destroyId = 0;
            actor.disconnect(id);
        }
        actor.destroy();
    }
}
