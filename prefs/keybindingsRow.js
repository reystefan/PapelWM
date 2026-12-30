/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Shortcut capture logic adapted from GNOME Control Center cc-keyboard-shortcut-editor.c
 * (Copyright (C) GNOME Control Center / GNOME Shell authors)
 * Copyright (C) 2017-2026 PaperWM contributors
 * Copyright (C) 2026 PapelWM contributors
 */

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';
import Pango from 'gi://Pango';

import {
    Combo,
    Keybinding,
    isEmptyBinding,
    isValidBinding,
    normalizeCapturedKey,
} from './keybindingsModel.js';
import {
    SignalScope,
    createIconButton,
} from './prefsWidgets.js';

export const ComboRow = GObject.registerClass({
    GTypeName: 'PapelWMComboRow',
    Signals: {
        'collision-activated': {
            param_types: [Keybinding.$gtype],
        },
    },
}, class ComboRow extends Adw.ActionRow {
    constructor({ keybinding, combo } = {}) {
        super({
            use_markup: false,
            activatable: true,
            focusable: true,
            title_lines: 2,
            subtitle_lines: 2,
        });

        this._scope = new SignalScope();
        this._keybinding = keybinding;
        this._combo = combo;
        this._editing = false;
        this._keyboardGrabbed = false;
        this._editIdleId = 0;
        this._deleteIdleId = 0;
        this._collisions = [];
        this._conflictPopover = null;
        this._conflictList = null;

        this._shortcutLabel = new Gtk.ShortcutLabel({
            disabled_text: 'Disabled',
            valign: Gtk.Align.CENTER,
        });
        this.add_prefix(this._shortcutLabel);

        this._conflictButton = new Gtk.MenuButton({
            icon_name: 'dialog-error-symbolic',
            tooltip_text: 'Shortcut conflicts',
            valign: Gtk.Align.CENTER,
            visible: false,
            css_classes: ['flat', 'circular', 'error'],
        });
        this.add_suffix(this._conflictButton);

        this._deleteButton = createIconButton({
            iconName: 'edit-clear-symbolic',
            tooltip: 'Remove shortcut',
            cssClasses: ['flat', 'circular'],
        });
        this._scope.connect(this._deleteButton, 'clicked', () => {
            this.editing = false;
            this._scheduleRemoveCombo();
        });
        this.add_suffix(this._deleteButton);

        this._scope.connect(this, 'activated', () => {
            this.editing = !this.editing;
        });

        const keyController = new Gtk.EventControllerKey({
            propagation_phase: Gtk.PropagationPhase.CAPTURE,
        });
        this._scope.connect(keyController, 'key-pressed', (controller, keyval, keycode, state) => {
            const event = controller.get_current_event();
            return this.applyCapturedKey(keyval, keycode, state, event ? event.is_modifier() : false);
        });
        this.add_controller(keyController);

        const focusController = new Gtk.EventControllerFocus();
        this._scope.connect(focusController, 'leave', () => this._onFocusLeave());
        this.add_controller(focusController);

        this._scope.connect(this, 'destroy', () => this.cleanup());
        this._updateState();
    }

    get keybinding() {
        return this._keybinding;
    }

    get combo() {
        return this._combo;
    }

    get editing() {
        return this._editing;
    }

    set editing(value) {
        const next = Boolean(value);
        if (this._editing === next)
            return;
        this._editing = next;
        this._updateState();
    }

    get collisions() {
        return [...this._collisions];
    }

    set collisions(value) {
        this._collisions = [...value];
        if (this._collisions.length > 0)
            this._syncConflictPopover();
        else if (this._conflictList)
            this._clearConflictRows();
        this._updateState();
    }

    _clearConflictRows() {
        let child = this._conflictList.get_first_child();
        while (child) {
            const next = child.get_next_sibling();
            this._conflictList.remove(child);
            child = next;
        }
    }

    _syncConflictPopover() {
        if (!this._conflictPopover) {
            this._conflictList = new Gtk.ListBox({
                selection_mode: Gtk.SelectionMode.NONE,
                css_classes: ['boxed-list'],
            });
            const box = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL,
                spacing: 8,
                margin_top: 12, margin_bottom: 12, margin_start: 12, margin_end: 12,
            });
            box.append(new Gtk.Label({ label: 'Conflicts', xalign: 0, css_classes: ['heading'] }));
            box.append(this._conflictList);
            this._conflictPopover = new Gtk.Popover({ child: box });
            this._conflictButton.set_popover(this._conflictPopover);
        }

        this._clearConflictRows();
        for (const binding of this._collisions) {
            const row = new Adw.ActionRow({ use_markup: false, activatable: true, title_lines: 2 });
            row.title = binding.description;
            row.add_suffix(new Gtk.Image({
                icon_name: 'go-next-symbolic',
                valign: Gtk.Align.CENTER,
                css_classes: ['dim-label'],
            }));
            row.connect('activated', () => {
                if (this._conflictPopover)
                    this._conflictPopover.popdown();
                this.emit('collision-activated', binding);
            });
            this._conflictList.append(row);
        }
    }

    _grabKeyboard() {
        if (this._keyboardGrabbed)
            return;
        const root = this.get_root();
        const surface = root ? root.get_surface() : null;
        if (surface) {
            surface.inhibit_system_shortcuts(null);
            this._keyboardGrabbed = true;
        }
    }

    _ungrabKeyboard() {
        if (!this._keyboardGrabbed)
            return;
        const root = this.get_root();
        const surface = root ? root.get_surface() : null;
        if (surface)
            surface.restore_system_shortcuts();
        this._keyboardGrabbed = false;
    }

    scheduleEdit() {
        if (this._editIdleId) {
            GLib.Source.remove(this._editIdleId);
            this._editIdleId = 0;
        }
        this._editIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._editIdleId = 0;
            this.editing = true;
            return GLib.SOURCE_REMOVE;
        });
    }

    _scheduleRemoveCombo() {
        if (this._deleteIdleId) {
            GLib.Source.remove(this._deleteIdleId);
            this._deleteIdleId = 0;
        }
        this._deleteIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._deleteIdleId = 0;
            if (this._keybinding && this._combo)
                this._keybinding.remove(this._combo);
            return GLib.SOURCE_REMOVE;
        });
    }

    _onFocusLeave() {
        if (!this._editing)
            return;
        const wasPlaceholder = Boolean(this._combo && this._combo.placeholder);
        this.editing = false;
        if (wasPlaceholder)
            this._scheduleRemoveCombo();
    }

    applyCapturedKey(keyval, keycode, state, isModifier = false) {
        if (!this._editing)
            return Gdk.EVENT_PROPAGATE;

        const key = normalizeCapturedKey(keyval, keycode, state);

        if (!isModifier && key.rawMods === 0 && key.keyval === Gdk.KEY_Escape) {
            const wasPlaceholder = Boolean(this._combo && this._combo.placeholder);
            this.editing = false;
            if (wasPlaceholder && this._keybinding)
                this._keybinding.remove(this._combo);
            return Gdk.EVENT_STOP;
        }

        if (!isModifier && key.rawMods === 0 && key.keyval === Gdk.KEY_BackSpace) {
            this._applyNewCombo(new Combo());
            return Gdk.EVENT_STOP;
        }

        if (!isModifier)
            this._applyNewCombo(new Combo(key));
        return Gdk.EVENT_STOP;
    }

    _applyNewCombo(newCombo) {
        const oldCombo = this._combo;
        if (isEmptyBinding(newCombo)) {
            this.editing = false;
            if (!oldCombo.disabled || oldCombo.placeholder)
                this._keybinding.remove(oldCombo);
            return;
        }

        if (!isValidBinding(newCombo))
            return;

        this.editing = false;
        this._keybinding.replace(oldCombo, newCombo);
    }

    _updateState() {
        if (this._editing) {
            this.add_css_class('papelwm-combo-editing');
            this.title = 'Press a new shortcut…';
            this.subtitle = 'Backspace to remove, Esc to cancel';
            this._shortcutLabel.visible = false;
            this._deleteButton.visible = false;
            this._conflictButton.visible = false;
            this.grab_focus();
            this._grabKeyboard();
            return;
        }

        this.remove_css_class('papelwm-combo-editing');
        this.title = '';
        this.subtitle = '';
        this._ungrabKeyboard();
        this._shortcutLabel.visible = true;

        const enabled = Boolean(this._combo && !this._combo.disabled);
        this._shortcutLabel.accelerator = enabled ? this._combo.keystr : '';
        this._deleteButton.visible = enabled;
        this._conflictButton.visible = enabled && this._collisions.length > 0;
    }

    cleanup() {
        this._scope.destroy();
        if (this._editIdleId) {
            GLib.Source.remove(this._editIdleId);
            this._editIdleId = 0;
        }
        if (this._deleteIdleId) {
            GLib.Source.remove(this._deleteIdleId);
            this._deleteIdleId = 0;
        }
        this._ungrabKeyboard();
        if (this._conflictList) {
            this._clearConflictRows();
            this._conflictList = null;
        }
        if (this._conflictButton)
            this._conflictButton.set_popover(null);
        this._conflictPopover = null;
        this._collisions = [];
        this._keybinding = null;
        this._combo = null;
    }
});

export const KeybindingsRow = GObject.registerClass({
    GTypeName: 'PapelWMKeybindingsRow',
    Signals: {
        'collision-activated': {
            param_types: [Keybinding.$gtype],
        },
    },
}, class KeybindingsRow extends Adw.ExpanderRow {
    constructor({ keybindings, keybinding } = {}) {
        super({ use_markup: false, title_lines: 2 });

        this._scope = new SignalScope();
        this._keybindings = keybindings;
        this._keybinding = keybinding;
        this._comboRows = [];
        this._combosPopulated = false;
        this._collisions = new Map();

        this.title = keybinding.description;
        this.tooltip_text = keybinding.description;

        this._conflictIcon = new Gtk.Image({
            icon_name: 'dialog-error-symbolic',
            tooltip_text: 'Shortcut conflict',
            valign: Gtk.Align.CENTER,
            visible: false,
            css_classes: ['error'],
        });
        this._accelLabel = new Gtk.Label({
            valign: Gtk.Align.CENTER,
            halign: Gtk.Align.END,
            ellipsize: Pango.EllipsizeMode.END,
            max_width_chars: 26,
            css_classes: ['dim-label'],
        });
        this.add_suffix(this._conflictIcon);
        this.add_suffix(this._accelLabel);

        this._resetButton = new Gtk.Button({
            label: 'Reset', valign: Gtk.Align.CENTER, sensitive: keybinding.modified,
        });
        this._scope.connect(this._resetButton, 'clicked', () => this._keybinding.reset());

        this._addButton = new Gtk.Button({
            label: 'Add Shortcut…', valign: Gtk.Align.CENTER,
            halign: Gtk.Align.END, hexpand: true, css_classes: ['suggested-action'],
        });
        this._scope.connect(this._addButton, 'clicked', () => this._onAddShortcutClicked());

        const actionsBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL, spacing: 12,
            margin_start: 12, margin_end: 12, margin_top: 8, margin_bottom: 8,
        });
        actionsBox.append(this._resetButton);
        actionsBox.append(this._addButton);
        this._actionsRow = new Adw.PreferencesRow({
            activatable: false, focusable: false, child: actionsBox,
        });
        this.add_row(this._actionsRow);

        this._scope.connect(this, 'notify::expanded', () => this._onExpandedChanged());
        this._scope.connect(this._keybinding, 'combos-changed', () => {
            if (this._combosPopulated)
                this._rebuildComboRows();
            this._syncSummary();
        });
        this._scope.connect(
            this._keybindings,
            `collisions-changed::${this._keybinding.action}`,
            () => this._refreshCollisions()
        );
        this._scope.connect(this, 'destroy', () => this.cleanup());

        this._refreshCollisions();
        this._syncSummary();
    }

    get keybinding() {
        return this._keybinding;
    }

    get collisions() {
        return this._collisions;
    }

    get comboRows() {
        return [...this._comboRows];
    }

    _onExpandedChanged() {
        if (this.expanded && !this._combosPopulated) {
            this._combosPopulated = true;
            this._rebuildComboRows();
        }
        this._syncSummary();
    }

    _rebuildComboRows() {
        for (const row of this._comboRows) {
            row.cleanup();
            this.remove(row);
        }
        this._comboRows = [];
        this.remove(this._actionsRow);

        for (const combo of this._keybinding.combos) {
            const row = new ComboRow({ keybinding: this._keybinding, combo });
            row.collisions = this._collisions.get(combo.keystr) || [];
            row.connect('collision-activated', (_row, binding) => {
                this.emit('collision-activated', binding);
            });
            this.add_row(row);
            this._comboRows.push(row);
            if (combo.placeholder)
                row.scheduleEdit();
        }

        this.add_row(this._actionsRow);
    }

    _onAddShortcutClicked() {
        if (!this._combosPopulated) {
            this._combosPopulated = true;
            this._rebuildComboRows();
        }

        const firstRow = this._comboRows[0];
        if (this._comboRows.length === 1 && firstRow.combo.disabled && !firstRow.combo.placeholder) {
            firstRow.editing = true;
            return;
        }

        const existingPlaceholder = this._comboRows.find(row => row.combo.placeholder);
        if (existingPlaceholder) {
            existingPlaceholder.editing = true;
            return;
        }

        this._keybinding.addPlaceholder();
    }

    _refreshCollisions() {
        this._collisions = this._keybindings.getCollisionsForAction(this._keybinding.action);
        for (const row of this._comboRows)
            row.collisions = this._collisions.get(row.combo.keystr) || [];
        this._syncSummary();
    }

    _syncSummary() {
        this._accelLabel.label = this._keybinding.label;
        if (this._keybinding.modified) {
            this._accelLabel.remove_css_class('dim-label');
            this._accelLabel.add_css_class('papelwm-keybinding-modified');
        } else {
            this._accelLabel.remove_css_class('papelwm-keybinding-modified');
            this._accelLabel.add_css_class('dim-label');
        }
        this._resetButton.sensitive = this._keybinding.modified;
        this._accelLabel.visible = !this.expanded;
        this._conflictIcon.visible = !this.expanded && this._collisions.size > 0;
    }

    cleanup() {
        this._scope.destroy();
        for (const row of this._comboRows)
            row.cleanup();
        this._comboRows = [];
        this._collisions.clear();
        this._keybinding = null;
        this._keybindings = null;
    }
});
