/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2017-2026 PaperWM contributors (https://github.com/paperwm/PaperWM)
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as panelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as popupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import * as Settings from '../shared/settings.js';
import * as Utils from '../core/utils.js';
import { FocusModes } from '../tiling/constants.js';

/**
 * Topbar UI widgets (workspace menu, focus mode button/icon, open-position
 * button/icon, and inline workspace name entry). Runtime callbacks are injected
 * by `ui/topbar.js` so this module remains acyclic from `tiling/`.
 */

let widgetsHost = null;

/**
 * Inject topbar runtime callbacks for the panel widgets.
 * @param {object|null} host
 */
export function setTopbarWidgetsHost(host) {
    widgetsHost = host;
}

export function createButton(icon_name, accessible_name) {
    return new St.Button({
        reactive: true,
        can_focus: true,
        track_hover: true,
        accessible_name,
        style_class: 'button workspace-icon-button',
        child: new St.Icon({ icon_name }),
    });
}

export const PopupMenuEntry = GObject.registerClass({
    GTypeName: 'PapelWMPopupMenuEntry',
},
    class PopupMenuEntry extends popupMenu.PopupBaseMenuItem {
        constructor(text) {
            super({
                activate: false,
                reactive: true,
                hover: false,
                can_focus: false,
            });

            this.label = new St.Entry({
                text,
                // While not a search entry, this looks much better
                style_class: 'search-entry',
                name: 'workspace-name-entry',
                track_hover: true,
                reactive: true,
                can_focus: true,
            });

            this.label.set_style(`
              width: 232px;
            `);

            this.prevIcon = createButton('go-previous-symbolic', 'previous workspace setting');
            this.nextIcon = createButton('go-next-symbolic', 'next workspace setting');

            this.nextIcon.connect('clicked', () => {
                const space = widgetsHost.cycleWorkspaceSettings(-1);
                this.label.text = space.name;
                this.nextIcon.grab_key_focus();
            });
            this.prevIcon.connect('clicked', () => {
                const space = widgetsHost.cycleWorkspaceSettings(1);
                this.label.text = space.name;
                this.prevIcon.grab_key_focus();
            });

            this.actor.add_child(this.prevIcon);
            this.actor.add_child(this.label);
            this.actor.add_child(this.nextIcon);
            this.actor.label_actor = this.label;
            this.label.clutter_text.connect('activate', this.emit.bind(this, 'activate'));
        }

        activate(_event) {
            this.label.grab_key_focus();
        }

        _onKeyFocusIn(_actor) {
            this.activate();
        }
    });

const BaseIcon = GObject.registerClass({
    GTypeName: 'PapelWMBaseIcon',
},
    class BaseIcon extends St.Icon {
        constructor(props = {}, tooltipProps = {}) {
            super(props);

            this.signals = new Utils.Signals();

            // allow custom x position for tooltip
            this.tooltip_parent = tooltipProps?.parent ?? this;
            this.tooltip_x_point = tooltipProps?.x_point ?? 0;
            this.mode;

            this.initToolTip();

            this.reactive = true;
            this.connect('button-press-event', () => {
                if (this.clickFunction) {
                    this.clickFunction();
                    this.updateTooltipText();
                }
            });
            this.connect('destroy', this._onDestroy.bind(this));
        }

        setMode(_mode) {}

        updateTooltipText() {}

        initToolTip() {
            const tt = new St.Label({ style_class: 'focus-button-tooltip' });
            tt.hide();
            Utils.actor_add_child(global.stage, tt);
            this.signals.connect(this.tooltip_parent, 'enter-event', _icon => {
                this._updateTooltipPosition(this.tooltip_x_point);
                this.updateTooltipText();
                tt.show();

                // alignment needs to be set after actor is shown
                tt.clutter_text.set_line_alignment(Pango.Alignment.CENTER);
            });
            this.signals.connect(this.tooltip_parent, 'leave-event', (_icon, _event) => {
                if (!this.has_pointer) {
                    tt.hide();
                }
            });
            this.tooltip = tt;
        }

        /**
         * Updates tooltip position relative to this button.
         */
        _updateTooltipPosition(xpoint = 0) {
            const point = this.apply_transform_to_point(
                new Graphene.Point3D({ x: xpoint, y: 0 }));
            if (Number.isFinite(point.x) && Number.isFinite(point.y))
                this.tooltip.set_position(Math.max(0, point.x - 62), point.y + 34);
        }

        /**
         * Sets a function to be executed on click.
         * @param {Function} clickFunction
         * @returns {BaseIcon}
         */
        setClickFunction(clickFunction) {
            this.clickFunction = clickFunction;
            return this;
        }

        /**
         * Sets visibility of icon.
         * @param {boolean} visible
         */
        setVisible(visible = true) {
            this.visible = visible;
            return this;
        }

        /**
         * Returns a nicely formatted keybind string from PaperWM.
         * @param {string} key
         */
        getKeybindString(key) {
            const gsettings = widgetsHost?.getGSettings();
            if (!gsettings)
                return '';
            const first = gsettings.get_child('keybindings').get_strv(key)[0];
            if (!first)
                return '';

            const kb = first
                .replace(/[<>]/g, ' ')
                .trim()
                .replace(/\s+/g, '+');
            if (kb.length === 0)
                return '';

            return `\n<i>(${kb})</i>`;
        }

        _onDestroy() {
            this.signals.destroy();
            this.signals = null;
            this.tooltip.destroy();
            this.tooltip = null;
            this.tooltip_parent = null;
        }
    }
);

export const FocusIcon = GObject.registerClass({
    GTypeName: 'PapelWMFocusIcon',
},
    class FocusIcon extends BaseIcon {
        constructor(props = {}, tooltipProps = {}) {
            super(props, tooltipProps);
            const pather = relativePath => GLib.uri_resolve_relative(import.meta.url, relativePath, GLib.UriFlags.NONE);
            this.gIconDefault = Gio.icon_new_for_string(pather('../resources/focus-mode-default-symbolic.svg'));
            this.gIconCenter = Gio.icon_new_for_string(pather('../resources/focus-mode-center-symbolic.svg'));
            this.gIconEdge = Gio.icon_new_for_string(pather('../resources/focus-mode-edge-symbolic.svg'));
            this.setMode();
        }

        setMode(mode) {
            mode = mode ?? FocusModes.DEFAULT;
            this.mode = mode;

            switch (mode) {
            case FocusModes.CENTER:
                this.gicon = this.gIconCenter;
                break;
            case FocusModes.EDGE:
                this.gicon = this.gIconEdge;
                break;
            default:
                this.gicon = this.gIconDefault;
                break;
            }

            return this;
        }

        updateTooltipText() {
            const markup = (color, mode) => {
                const ct = this.tooltip.clutter_text;
                ct.set_markup(`<i>Window focus mode</i>
Current mode: <span foreground="${color}"><b>${mode}</b></span>\
${this.getKeybindString('switch-focus-mode')}`);
            };
            switch (this.mode) {
            case FocusModes.DEFAULT:
                markup('#6be67b', 'DEFAULT');
                return;
            case FocusModes.CENTER:
                markup('#6be6cb', 'CENTER');
                break;
            case FocusModes.EDGE:
                markup('#abe67b', 'EDGE');
                break;
            default:
                markup('#6be67b', 'DEFAULT');
                this.tooltip.set_text('');
                break;
            }
        }
    }
);

export const FocusButton = GObject.registerClass({
    GTypeName: 'PapelWMFocusButton',
},
    class FocusButton extends panelMenu.Button {
        constructor() {
            super(0.0, 'FocusMode', true);

            this._icon = new FocusIcon({
                style_class: 'system-status-icon focus-mode-button',
            }, { parent: this, x_point: -10 });

            this.setFocusMode();
            this.add_child(this._icon);
            this.connect('event', this._onClicked.bind(this));
        }

        /**
         * Sets the focus mode with this button.
         * @param {*} mode
         */
        setFocusMode(mode) {
            mode = mode ?? FocusModes.DEFAULT;
            this.focusMode = mode;
            this._icon.setMode(mode);
            return this;
        }

        _onClicked(_actor, event) {
            if (widgetsHost.isInPreview() || Main.overview.visible) {
                return Clutter.EVENT_PROPAGATE;
            }

            if (event.type() !== Clutter.EventType.TOUCH_BEGIN &&
                event.type() !== Clutter.EventType.BUTTON_PRESS) {
                return Clutter.EVENT_PROPAGATE;
            }

            widgetsHost.switchToNextFocusMode();
            this._icon.updateTooltipText();
            return Clutter.EVENT_PROPAGATE;
        }
    }
);

export const OpenPositionIcon = GObject.registerClass({
    GTypeName: 'PapelWMOpenPositionIcon',
},
    class OpenPositionIcon extends BaseIcon {
        constructor(props = {}, tooltipProps = {}) {
            super(props, tooltipProps);
            const pather = relativePath => GLib.uri_resolve_relative(import.meta.url, relativePath, GLib.UriFlags.NONE);
            this.gIconRight = Gio.icon_new_for_string(pather('../resources/open-position-right-symbolic.svg'));
            this.gIconLeft = Gio.icon_new_for_string(pather('../resources/open-position-left-symbolic.svg'));
            this.gIconStart = Gio.icon_new_for_string(pather('../resources/open-position-start-symbolic.svg'));
            this.gIconEnd = Gio.icon_new_for_string(pather('../resources/open-position-end-symbolic.svg'));
            this.gIconDown = Gio.icon_new_for_string(pather('../resources/open-position-down-symbolic.svg'));
            this.gIconUp = Gio.icon_new_for_string(pather('../resources/open-position-up-symbolic.svg'));

            const gsettings = widgetsHost.getGSettings();
            this.signals.connect(gsettings, 'changed::open-window-position', () => {
                this.setMode(gsettings.get_int('open-window-position'));
            });

            this.setMode();
        }

        setMode(mode) {
            mode = mode ?? Settings.OpenWindowPositions.RIGHT;
            this.mode = mode;

            switch (mode) {
            case Settings.OpenWindowPositions.LEFT:
                this.gicon = this.gIconLeft;
                break;
            case Settings.OpenWindowPositions.START:
                this.gicon = this.gIconStart;
                break;
            case Settings.OpenWindowPositions.END:
                this.gicon = this.gIconEnd;
                break;
            case Settings.OpenWindowPositions.DOWN:
                this.gicon = this.gIconDown;
                break;
            case Settings.OpenWindowPositions.UP:
                this.gicon = this.gIconUp;
                break;
            default:
                this.gicon = this.gIconRight;
                break;
            }

            this.updateTooltipText();
            return this;
        }

        updateTooltipText() {
            const markup = mode => {
                const ct = this.tooltip.clutter_text;
                ct.set_markup(`<i>Open Window Position</i>
Current position: <b>${mode}</b>\
${this.getKeybindString('switch-open-window-position')}
<span foreground="#a3a2a2" style="oblique" size="10pt">change available modes
in advanced settings</span>`);
            };
            switch (this.mode) {
            case Settings.OpenWindowPositions.LEFT:
                markup('LEFT');
                return;
            case Settings.OpenWindowPositions.START:
                markup('START');
                break;
            case Settings.OpenWindowPositions.END:
                markup('END');
                break;
            case Settings.OpenWindowPositions.DOWN:
                markup('DOWN');
                break;
            case Settings.OpenWindowPositions.UP:
                markup('UP');
                break;
            default:
                markup('RIGHT');
                break;
            }
        }
    }
);

export const OpenPositionButton = GObject.registerClass({
    GTypeName: 'PapelWMOpenPositionButton',
},
    class OpenPositionButton extends panelMenu.Button {
        constructor() {
            super(0.0, 'OpenPosition', true);

            this._icon = new OpenPositionIcon({
                style_class: 'system-status-icon open-position-icon',
            }, { parent: this, x_point: -10 });

            this.setPositionMode(widgetsHost.getGSettings().get_int('open-window-position'));
            this.add_child(this._icon);
            this.connect('button-press-event', this._onClicked.bind(this));
        }

        /**
         * Sets the position mode with this button.
         * @param {*} mode
         */
        setPositionMode(mode) {
            mode = mode ?? Settings.OpenWindowPositions.RIGHT;
            this.positionMode = mode;
            this._icon.setMode(mode);
            return this;
        }

        _onClicked(_actor, _event) {
            widgetsHost.switchToNextOpenPositionMode();
            return Clutter.EVENT_PROPAGATE;
        }
    }
);

export const WorkspaceMenu = GObject.registerClass({
    GTypeName: 'PapelWMWorkspaceMenu',
},
    class WorkspaceMenu extends panelMenu.Button {
        constructor() {
            super(0.5, 'Workspace', false);

            this.name = 'workspace-button';

            // St.Label min_width is in logical stage pixels; ClutterStageView applies per-monitor scale.
            const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
            this.label = new St.Label({
                y_align: Clutter.ActorAlign.CENTER,
                // Avoid moving the menu on short names
                // TODO: update on scale changes
                min_width: 60 * scale,
            });

            this.setName(Meta.prefs_get_workspace_name(widgetsHost.getActiveWorkspaceIndex()));

            this.add_child(this.label);

            this.signals = new Utils.Signals();
            this.signals.connect(global.window_manager,
                'switch-workspace',
                this.workspaceSwitched.bind(this));

            this.menu.addMenuItem(new popupMenu.PopupSeparatorMenuItem('Workspace Settings'));

            this.entry = new PopupMenuEntry(this.label.text);
            this.menu.addMenuItem(this.entry);
            const changed = () => {
                const name = this.entry.label.text;
                const space = widgetsHost.getActiveSpace();
                space.settings.set_string('name', name);
                this.setName(name);
            };
            this.signals.connect(this.entry.label.clutter_text, 'text-changed',
                changed);

            this.menu.addMenuItem(new popupMenu.PopupSeparatorMenuItem());

            this._prefItem = new popupMenu.PopupImageMenuItem('Workspace preference', 'preferences-system-symbolic');
            this.menu.addMenuItem(this._prefItem);

            this._prefItem.connect('activate', () => {
                this.menu.close(true);
                widgetsHost.openWorkspacePrefs(widgetsHost.getActiveWorkspaceIndex());
            });

            this.state = 'NORMAL';
        }

        _finishWorkspaceSelect() {
            this.state = 'NORMAL';
            this._enterbox.destroy();
            delete this.selected;
            delete this._enterbox;
            delete this._navigator;
        }

        _onEvent(actor, event) {
            if (!this.menu) {
                return Clutter.EVENT_PROPAGATE;
            }

            if (this.state === 'MENU' && !this.menu.isOpen) {
                this.state = 'NORMAL';
            }

            const type = event.type();

            if (type === Clutter.EventType.TOUCH_BEGIN ||
                type === Clutter.EventType.BUTTON_RELEASE) {
                if (widgetsHost.isNavigating()) {
                    widgetsHost.finishNavigation();
                } else {
                    if (this.menu.isOpen) {
                        this.menu.toggle();
                    } else if (event.get_button() === Clutter.BUTTON_SECONDARY) {
                        this.menu.toggle();
                    } else {
                        Main.overview.toggle();
                    }
                    this.state = this.menu.isOpen ? 'MENU' : 'NORMAL';
                }
                return Clutter.EVENT_PROPAGATE;
            }

            if (Main.overview.visible) {
                return Clutter.EVENT_PROPAGATE;
            }

            if (['NORMAL', 'SCROLL'].includes(this.state) &&
                type === Clutter.EventType.SCROLL) {
                const direction = event.get_scroll_direction();
                switch (direction) {
                case Clutter.ScrollDirection.DOWN:
                    widgetsHost.selectSequenceSpace(Meta.MotionDirection.DOWN);
                    widgetsHost.finishNavigation();
                    break;
                case Clutter.ScrollDirection.UP:
                    widgetsHost.selectSequenceSpace(Meta.MotionDirection.UP);
                    widgetsHost.finishNavigation();
                    break;
                }
            }

            return Clutter.EVENT_PROPAGATE;
        }

        vfunc_event(event) {
            this._onEvent(null, event);
        }

        _onOpenStateChanged(menu, open) {
            if (!open)
                return;

            const space = widgetsHost.getActiveSpace();
            this.entry.label.text = space.name;
            Utils.timeout_remove(this._activateIdleId);
            this._activateIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this._activateIdleId = 0;
                this.entry.activate();
                return GLib.SOURCE_REMOVE;
            });
        }

        workspaceSwitched(wm, fromIndex, toIndex) {
            widgetsHost.updateWorkspaceIndicator(toIndex);
        }

        destroy() {
            Utils.timeout_remove(this._activateIdleId);
            this._activateIdleId = 0;
            this.signals.destroy();
            this.signals = null;
            super.destroy();
        }

        setName(name) {
            this.label.text = name;
        }
    });
