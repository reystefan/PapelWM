import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import St from 'gi://St';
import Pango from 'gi://Pango';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as panelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as popupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import * as Settings from '../shared/settings.js';
import { PREFS_SELECTED_WORKSPACE_KEY } from '../shared/schema.js';
import * as Utils from '../core/utils.js';
import * as WindowState from '../core/windowState.js';
import * as Tiling from '../tiling/tiling.js';
import * as Navigator from '../tiling/navigator.js';
import * as Scratch from '../tiling/scratch.js';

/*
  Functionality related to the top bar, often called the statusbar.
 */

const EXTENSIONS_PREFS_WM_CLASS = 'org.gnome.Shell.Extensions';

export let menu, focusButton, openPositionButton;
let openWorkspacePrefs, screenSignals, signals, gsettings;
let activeOpenWindowPositions;

function findOpenPrefsWindow(extensionName) {
    let otherPrefsWindow = null;
    for (const actor of global.get_window_actors()) {
        const metaWindow = actor.meta_window;
        if (!metaWindow || WindowState.isUnmanaging(metaWindow) ||
            metaWindow.get_wm_class() !== EXTENSIONS_PREFS_WM_CLASS)
            continue;
        if (metaWindow.get_title() === extensionName)
            return { window: metaWindow, isOwn: true };
        if (!otherPrefsWindow)
            otherPrefsWindow = metaWindow;
    }
    return otherPrefsWindow ? { window: otherPrefsWindow, isOwn: false } : null;
}

export function enable (extension) {
    gsettings = extension.getSettings();
    activeOpenWindowPositions = [
        {
            mode: Settings.OpenWindowPositions.RIGHT,
            active: () => gsettings.get_boolean('open-window-position-option-right'),
        },
        {
            mode: Settings.OpenWindowPositions.LEFT,
            active: () => gsettings.get_boolean('open-window-position-option-left'),
        },
        {
            mode: Settings.OpenWindowPositions.START,
            active: () => gsettings.get_boolean('open-window-position-option-start'),
        },
        {
            mode: Settings.OpenWindowPositions.END,
            active: () => gsettings.get_boolean('open-window-position-option-end'),
        },
        {
            mode: Settings.OpenWindowPositions.DOWN,
            active: () => gsettings.get_boolean('open-window-position-option-down'),
        },
        {
            mode: Settings.OpenWindowPositions.UP,
            active: () => gsettings.get_boolean('open-window-position-option-up'),
        },
    ];
    openWorkspacePrefs = workspaceIndex => {
        const openPrefs = findOpenPrefsWindow(extension.metadata.name);
        if (openPrefs) {
            if (!openPrefs.isOwn) {
                Main.notify(
                    'PapelWM',
                    'Close the open extension preferences window before opening PapelWM preferences.'
                );
                return;
            }

            gsettings.set_int(PREFS_SELECTED_WORKSPACE_KEY, workspaceIndex);

            const prefsWindow = openPrefs.window;
            const activeWorkspace = global.workspace_manager.get_active_workspace();
            if (!prefsWindow.is_on_all_workspaces() &&
                !prefsWindow.get_transient_for() &&
                prefsWindow.get_workspace() !== activeWorkspace)
                prefsWindow.change_workspace(activeWorkspace);

            const targetWorkspace = prefsWindow.is_on_all_workspaces()
                ? null
                : prefsWindow.get_workspace();
            const wsIndex = targetWorkspace !== null
                ? targetWorkspace.index()
                : global.workspace_manager.get_active_workspace_index();
            Main.activateWindow(prefsWindow, global.get_current_time(), wsIndex);
            return;
        }

        gsettings.set_int(PREFS_SELECTED_WORKSPACE_KEY, workspaceIndex);
        extension.openPreferences();
    };

    screenSignals = [];
    signals = new Utils.Signals();

    Main.panel.statusArea.activities.hide();

    menu = new WorkspaceMenu();
    focusButton = new FocusButton();
    openPositionButton = new OpenPositionButton();

    Main.panel.addToStatusArea('WorkspaceMenu', menu, 1, 'left');
    Main.panel.addToStatusArea('FocusButton', focusButton, 2, 'left');
    Main.panel.addToStatusArea('OpenPositionButton', openPositionButton, 3, 'left');

    fixWorkspaceIndicator();
    fixFocusModeIcon();
    fixOpenPositionIcon();
    fixStyle();

    screenSignals.push(
        global.workspace_manager.connect_after('workspace-switched',
            (_workspaceManager, _from, to) => updateWorkspaceIndicator(to)));

    signals.connect(Main.layoutManager.uiGroup, 'destroy', () => {
        screenSignals.forEach(id => global.workspace_manager.disconnect(id));
        screenSignals = [];
        signals?.destroy();
    });

    signals.connect(Main.overview, 'showing', fixTopBar);
    signals.connect(Main.overview, 'hidden', () => {
        fixTopBar();
    });

    signals.connect(gsettings, 'changed::disable-topbar-styling', (_settings, _key) => {
        if (gsettings.get_boolean('disable-topbar-styling')) {
            removeStyles();
        }
        else {
            fixStyle();
        }
    });

    signals.connect(gsettings, 'changed::show-window-position-bar', (_settings, _key) => {
        Tiling.spaces?.forEach(s => s.showPositionBarChanged());
        fixStyle();
    });

    signals.connect(gsettings, 'changed::show-workspace-indicator', (_settings, _key) => {
        fixWorkspaceIndicator();
    });

    signals.connect(gsettings, 'changed::show-focus-mode-icon', (_settings, _key) => {
        fixFocusModeIcon();
    });

    signals.connect(gsettings, 'changed::show-open-position-icon', (_settings, _key) => {
        fixOpenPositionIcon();
    });

    signals.connect(Main.layoutManager.panelBox, 'show', () => {
        fixTopBar();
    });

    signals.connect(Main.panel, 'scroll-event', (_actor, event) => {
        topBarScrollAction(event);
    });

    /**
     * Set clear-style when hiding overview.
     */
    signals.connect(Main.overview, 'hiding', () => {
        fixStyle();
    });
}

export function disable() {
    signals.destroy();
    signals = null;
    focusButton.destroy();
    focusButton = null;
    openPositionButton.destroy();
    openPositionButton = null;
    activeOpenWindowPositions = null;
    menu.destroy();
    menu = null;
    Main.panel.statusArea.activities.show();
    // remove PaperWM style classes names for Main.panel
    removeStyles();

    screenSignals.forEach(id => global.workspace_manager.disconnect(id));
    screenSignals = [];
    openWorkspacePrefs = null;
    gsettings = null;
}

/**
 * Action when mouse scrolling on topbar.
 * @param {Clutter.event} event
 * @returns
 */
export function topBarScrollAction(event) {
    if (!gsettings || !gsettings.get_boolean('topbar-mouse-scroll-enable')) {
        return Clutter.EVENT_PROPAGATE;
    }

    // if topbar workspaceMenu (indicator) has pointer, exit
    if (menu && menu.has_pointer) {
        return Clutter.EVENT_PROPAGATE;
    }

    // same check for gnome pill
    const pill = Main.panel?.statusArea?.activities;
    if (pill && pill.has_pointer) {
        return Clutter.EVENT_PROPAGATE;
    }

    let direction = event.get_scroll_direction();
    switch (direction) {
    case Clutter.ScrollDirection.DOWN:
        Tiling.spaces?.activeSpace?.switchRight(false);
        break;
    case Clutter.ScrollDirection.UP:
        Tiling.spaces?.activeSpace?.switchLeft(false);
        break;
    }
    const selected = Tiling.spaces?.activeSpace?.selectedWindow;
    if (selected) {
        let hasFocus = selected.has_focus();
        selected.foreach_transient(mw => {
            hasFocus = mw.has_focus() || hasFocus;
        });
        if (hasFocus) {
            Tiling.focus_handler(selected);
        } else {
            Main.activateWindow(selected);
        }
    }

    return Clutter.EVENT_PROPAGATE;
}

export function showWorkspaceMenu(show = false) {
    if (show) {
        Main.panel.statusArea.activities.hide();
        menu.show();
    }
    else {
        menu.hide();
        Main.panel.statusArea.activities.show();
    }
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

// registerClass, breaking our somewhat lame registerClass polyfill.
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
                let space = Tiling.cycleWorkspaceSettings(-1);
                this.label.text = space.name;
                this.nextIcon.grab_key_focus();
            });
            this.prevIcon.connect('clicked', () => {
                let space = Tiling.cycleWorkspaceSettings(1);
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
            // global.stage.add_child(tt);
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
            let point = this.apply_transform_to_point(
                new Graphene.Point3D({ x: xpoint, y: 0 }));
            if (Number.isFinite(point.x) && Number.isFinite(point.y))
                this.tooltip.set_position(Math.max(0, point.x - 62), point.y + 34);
        }

        /**
         * Sets a function to be executed on click.
         * @param {Function} clickFunction
         * @returns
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
         * Returns a nicely formatted keybind string from PaperWM
         * @param {String} key
         */
        getKeybindString(key) {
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
            mode = mode ?? Tiling.FocusModes.DEFAULT;
            this.mode = mode;

            switch (mode) {
            case Tiling.FocusModes.CENTER:
                this.gicon = this.gIconCenter;
                break;
            case Tiling.FocusModes.EDGE:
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
            case Tiling.FocusModes.DEFAULT:
                markup('#6be67b', 'DEFAULT');
                return;
            case Tiling.FocusModes.CENTER:
                markup('#6be6cb', 'CENTER');
                break;
            case Tiling.FocusModes.EDGE:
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
            mode = mode ?? Tiling.FocusModes.DEFAULT;
            this.focusMode = mode;
            this._icon.setMode(mode);
            return this;
        }

        _onClicked(_actor, event) {
            if (Tiling.inPreview !== Tiling.PreviewMode.NONE || Main.overview.visible) {
                return Clutter.EVENT_PROPAGATE;
            }

            if (event.type() !== Clutter.EventType.TOUCH_BEGIN &&
                event.type() !== Clutter.EventType.BUTTON_PRESS) {
                return Clutter.EVENT_PROPAGATE;
            }

            Tiling.switchToNextFocusMode();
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

            // connection to update based on gsetting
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

/**
 * Switches to the next position for opening new windows.
 */
export function switchToNextOpenPositionMode() {
    const activeModes = activeOpenWindowPositions
        .filter(m => m.active())
        .map(m => m.mode);

    // if activeModes are empty, do nothing
    if (activeModes.length <= 0) {
        return;
    }

    const currIndex = activeModes.indexOf(gsettings.get_int('open-window-position'));
    // if current mode is -1, then set the mode to the first option
    let nextMode;
    if (currIndex < 0) {
        nextMode = activeModes[0];
    }
    else {
        nextMode = activeModes[(currIndex + 1) % activeModes.length];
    }

    // simply need to set gsettings and mode will be set and updated
    gsettings.set_int('open-window-position', nextMode);
}

/**
 * Switches to the next position for opening new windows.
 */
export function setOpenPositionMode(mode) {
    gsettings.set_int('open-window-position', mode);
}

export const OpenPositionButton = GObject.registerClass({
    GTypeName: 'PapelWMOpenPositionButton',
},
    class OpenPositionButton extends panelMenu.Button {
        constructor() {
            super(0.0, 'OpenPosition', true);

            this._icon = new OpenPositionIcon({
                style_class: 'system-status-icon open-position-icon',
            }, { parent: this, x_point: -10 });

            this.setPositionMode(gsettings.get_int('open-window-position'));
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
            switchToNextOpenPositionMode();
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

            this.setName(Meta.prefs_get_workspace_name(Tiling.spaces.activeWorkspaceIndex));

            this.add_child(this.label);

            this.signals = new Utils.Signals();
            // eslint-disable-next-line no-undef
            this.signals.connect(global.window_manager,
                'switch-workspace',
                this.workspaceSwitched.bind(this));

            this.menu.addMenuItem(new popupMenu.PopupSeparatorMenuItem('Workspace Settings'));

            this.entry = new PopupMenuEntry(this.label.text);
            this.menu.addMenuItem(this.entry);
            let changed = () => {
                let name = this.entry.label.text;
                let space = Tiling.spaces.activeSpace;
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
                openWorkspacePrefs(Tiling.spaces.activeWorkspaceIndex);
            });

            this.state = "NORMAL";
        }

        _finishWorkspaceSelect() {
            this.state = "NORMAL";
            this._enterbox.destroy();
            delete this.selected;
            delete this._enterbox;
            delete this._navigator;
        }

        _onEvent(actor, event) {
            if (!this.menu) {
                return Clutter.EVENT_PROPAGATE;
            }

            if (this.state === "MENU" && !this.menu.isOpen) {
                this.state = "NORMAL";
            }

            let type = event.type();

            if (type === Clutter.EventType.TOUCH_BEGIN ||
                type === Clutter.EventType.BUTTON_RELEASE) {
                if (Navigator.navigating) {
                    Navigator.getNavigator().finish();
                } else {
                    if (this.menu.isOpen) {
                        this.menu.toggle();
                    } else if (event.get_button() === Clutter.BUTTON_SECONDARY) {
                        this.menu.toggle();
                    } else {
                        Main.overview.toggle();
                    }
                    this.state = this.menu.isOpen ? "MENU" : "NORMAL";
                }
                return Clutter.EVENT_PROPAGATE;
            }

            if (Main.overview.visible) {
                return Clutter.EVENT_PROPAGATE;
            }

            if (["NORMAL", "SCROLL"].includes(this.state) &&
                type === Clutter.EventType.SCROLL) {
                const direction = event.get_scroll_direction();
                switch (direction) {
                case Clutter.ScrollDirection.DOWN:
                    Tiling.spaces.selectSequenceSpace(Meta.MotionDirection.DOWN);
                    Navigator.getNavigator().finish();
                    break;
                case Clutter.ScrollDirection.UP:
                    Tiling.spaces.selectSequenceSpace(Meta.MotionDirection.UP);
                    Navigator.getNavigator().finish();
                    break;
                }
            }

            return Clutter.EVENT_PROPAGATE;
        }

        vfunc_event(event) {
            this._onEvent(null, event);
        }

        // WorkspaceMenu.prototype._onOpenStateChanged = function
        _onOpenStateChanged(menu, open) {
            if (!open)
                return;

            let space = Tiling.spaces.activeSpace;
            this.entry.label.text = space.name;
            Utils.timeout_remove(this._activateIdleId);
            this._activateIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this._activateIdleId = 0;
                this.entry.activate();
                return GLib.SOURCE_REMOVE;
            });
        }

        workspaceSwitched(wm, fromIndex, toIndex) {
            updateWorkspaceIndicator(toIndex);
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

/**
 * Returns monitor where panel is currently on.
 * @returns Monitor
 */
export function panelMonitor() {
    return Main.layoutManager.primaryMonitor;
}

/**
 * Returns space where panel is currently on.
 * @returns Tiling.Space
 */
export function panelSpace() {
    return Tiling?.spaces?.monitors?.get(panelMonitor());
}

export function setNoBackgroundStyle() {
    if (!gsettings || gsettings.get_boolean('disable-topbar-styling')) {
        return;
    }

    removeStyles();
    Main.panel.add_style_class_name('background-clear');
}

export function setTransparentStyle() {
    if (!gsettings || gsettings.get_boolean('disable-topbar-styling')) {
        return;
    }

    removeStyles();
    Main.panel.add_style_class_name('topbar-transparent-background');
}

export function removeStyles() {
    ['background-clear', 'topbar-transparent-background'].forEach(s => {
        Main.panel.remove_style_class_name(s);
    });
}

/**
 * Applies correct style based on whether we use the windowPositionBar or not.
 */
export function fixStyle() {
    if (!gsettings)
        return;

    const space = panelSpace();
    if (
        gsettings.get_boolean('show-window-position-bar') &&
        (space?.showPositionBar ?? true)
    ) {
        setNoBackgroundStyle();
    }
    else {
        setTransparentStyle();
    }
}

export function fixTopBar() {
    const space = panelSpace();
    if (!space)
        return;

    const normal = !Main.overview.visible && !Tiling.inPreview;
    // selected is current (tiled) selected window (can be different to focused window)
    const selected = space.selectedWindow;
    const focused = global.display.focus_window;
    const focusIsFloatOrScratch = focused && (space.isFloating(focused) || Scratch.isScratchWindow(focused));
    // check if is currently fullscreened (check focused-floating, focused-scratch, and selected/tiled window)
    const fullscreen = focusIsFloatOrScratch ? focused.fullscreen : selected && selected.fullscreen;

    if (normal && !space.showTopBar) {
        hideTopBar();
    }
    else if (normal && fullscreen) {
        hideTopBar();
    }
    else {
        showTopBar();
    }
}

export function showTopBar() {
    Main.layoutManager.panelBox.show();
}

export function hideTopBar() {
    Main.layoutManager.panelBox.hide();
}

export function fixWorkspaceIndicator() {
    if (!gsettings)
        return;

    const show = gsettings.get_boolean('show-workspace-indicator');
    if (show) {
        Main.panel.statusArea.activities.hide();
        menu.show();
    }
    else {
        menu.hide();
        Main.panel.statusArea.activities.show();
    }
}

export function fixFocusModeIcon() {
    if (!gsettings)
        return;

    gsettings.get_boolean('show-focus-mode-icon') ? focusButton.show() : focusButton.hide();
    Tiling.spaces.forEach(s => s.showFocusModeIcon());
}

export function fixOpenPositionIcon() {
    if (!gsettings)
        return;

    gsettings.get_boolean('show-open-position-icon') ? openPositionButton.show() : openPositionButton.hide();
}

/**
   Override the activities label with the workspace name.
   let workspaceIndex = 0
*/
export function updateWorkspaceIndicator(index) {
    let spaces = Tiling.spaces;
    let space = spaces?.spaceOf(global.workspace_manager.get_workspace_by_index(index));
    if (space && space.monitor && space.monitor === panelMonitor()) {
        setWorkspaceName(space.name);

        // also update focus mode
        focusButton.setFocusMode(space.focusMode);
    }
}

/**
 * Refreshes topbar workspace indicator.
 */
export function refreshWorkspaceIndicator() {
    const space = panelSpace();
    if (space) {
        updateWorkspaceIndicator(space.index);
    }
}

export function setWorkspaceName (name) {
    menu && menu.setName(name);
}
