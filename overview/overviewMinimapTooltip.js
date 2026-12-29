/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors
 */

import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import { clamp } from './dropTarget.js';
import { computeTooltipPosition } from './overviewMinimapMath.js';

/**
 * Floating Libadwaita window-title pill anchored above the hovered Overview minimap tile.
 */
export class MinimapTooltip {
    constructor(parentLayer) {
        this._maxLabelStyle = '';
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
            this._maxLabelStyle = '';
        });
        parentLayer.add_child(this._actor);
    }

    hide() {
        if (this._actor)
            this._actor.hide();
    }

    update({ item, layout, expandProgress, areaY, scaleFactor }) {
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

        const maxLabelW = Math.max(
            100,
            Math.min(Math.round(layout.trackW * 0.55), Math.round(320 * scaleFactor))
        );
        const labelStyle = `max-width: ${Math.round(maxLabelW / scaleFactor)}px;`;
        if (this._maxLabelStyle !== labelStyle) {
            this._maxLabelStyle = labelStyle;
            this._label.set_style(labelStyle);
        }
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
        const tooltipW = Math.max(1, Math.round(natW));
        const tooltipH = Math.max(1, Math.round(natH));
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

        this._actor.set_position(x, y);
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
        this._maxLabelStyle = '';
        if (this._destroyId !== 0) {
            const id = this._destroyId;
            this._destroyId = 0;
            actor.disconnect(id);
        }
        actor.destroy();
    }
}
