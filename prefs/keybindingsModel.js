/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Shortcut validation adapted from GNOME Control Center cc-keyboard-shortcut-editor.c
 * (Copyright (C) GNOME Control Center / GNOME Shell authors)
 * Copyright (C) 2017-2026 PaperWM contributors
 * Copyright (C) 2026 PapelWM contributors
 */

import Gdk from 'gi://Gdk';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';

import { AcceleratorParse } from '../shared/acceleratorparse.js';

export const KEYBINDING_SECTIONS = Object.freeze([
    Object.freeze({
        id: 'windows',
        title: 'Windows',
        actions: Object.freeze([
            'new-window', 'close-window', 'switch-next', 'switch-previous',
            'switch-left', 'switch-right', 'switch-up', 'switch-down',
            'switch-next-loop', 'switch-previous-loop',
            'switch-left-loop', 'switch-right-loop', 'switch-up-loop', 'switch-down-loop',
            'drift-left', 'drift-right',
            'switch-global-left', 'switch-global-right', 'switch-global-up', 'switch-global-down',
            'switch-up-or-else-workspace', 'switch-down-or-else-workspace',
            'switch-first', 'switch-second', 'switch-third', 'switch-fourth', 'switch-fifth',
            'switch-sixth', 'switch-seventh', 'switch-eighth', 'switch-ninth', 'switch-tenth',
            'switch-eleventh', 'switch-last',
            'live-alt-tab', 'live-alt-tab-backward', 'live-alt-tab-scratch', 'live-alt-tab-scratch-backward',
            'switch-focus-mode', 'switch-open-window-position',
            'open-window-position-right', 'open-window-position-left', 'open-window-position-down',
            'open-window-position-up', 'open-window-position-start', 'open-window-position-end',
            'move-left', 'move-right', 'move-up', 'move-down',
            'slurp-in', 'barf-out', 'barf-out-active',
            'center-horizontally', 'center-vertically', 'center',
            'paper-toggle-fullscreen', 'toggle-maximize-width',
            'resize-h-inc', 'resize-h-dec', 'resize-w-inc', 'resize-w-dec',
            'cycle-width', 'cycle-width-backwards', 'cycle-height', 'cycle-height-backwards',
            'take-window', 'activate-window-under-cursor',
        ]),
    }),
    Object.freeze({
        id: 'workspaces',
        title: 'Workspaces',
        actions: Object.freeze([
            'previous-workspace', 'previous-workspace-backward',
            'move-previous-workspace', 'move-previous-workspace-backward',
            'switch-up-workspace', 'switch-down-workspace',
            'switch-up-workspace-from-all-monitors', 'switch-down-workspace-from-all-monitors',
            'move-up-workspace', 'move-down-workspace',
            'toggle-top-and-position-bar', 'toggle-top-bar', 'toggle-position-bar',
        ]),
    }),
    Object.freeze({
        id: 'monitors',
        title: 'Monitors',
        actions: Object.freeze([
            'switch-monitor-right', 'switch-monitor-left',
            'switch-monitor-above', 'switch-monitor-below',
            'move-space-monitor-right', 'move-space-monitor-left',
            'move-space-monitor-above', 'move-space-monitor-below',
            'swap-monitor-right', 'swap-monitor-left',
            'swap-monitor-above', 'swap-monitor-below',
            'move-monitor-right', 'move-monitor-left',
            'move-monitor-above', 'move-monitor-below',
        ]),
    }),
    Object.freeze({
        id: 'scratch',
        title: 'Scratch Layer',
        actions: Object.freeze([
            'toggle-scratch-layer', 'toggle-scratch', 'toggle-scratch-window',
        ]),
    }),
]);

const FORBIDDEN_KEYVALS = [
    Gdk.KEY_Home, Gdk.KEY_Left, Gdk.KEY_Up, Gdk.KEY_Right, Gdk.KEY_Down,
    Gdk.KEY_Page_Up, Gdk.KEY_Page_Down, Gdk.KEY_End,
    Gdk.KEY_Tab, Gdk.KEY_KP_Enter, Gdk.KEY_Return, Gdk.KEY_Mode_switch,
];

let _aboveTabKeyvals = null;

function getAboveTabKeyvals() {
    if (_aboveTabKeyvals !== null)
        return _aboveTabKeyvals;
    const display = Gdk.Display.get_default();
    if (!display)
        return null;
    const [ok, , keyvals] = display.map_keycode(0x29 + 8); // Hardware keycode for KEY_GRAVE
    if (ok && keyvals.length > 0)
        _aboveTabKeyvals = keyvals;
    return _aboveTabKeyvals;
}

function translateAboveTab(keystr) {
    if (!keystr.includes('Above_Tab'))
        return keystr;
    const keyvals = getAboveTabKeyvals();
    if (!keyvals)
        return keystr.replace('Above_Tab', 'grave');
    const keyname = Gdk.keyval_name(keyvals[0]);
    return keystr.replace('Above_Tab', keyname || 'grave');
}

function symmetricDifference(setA, setB) {
    const diff = new Set(setA);
    for (const elem of setB) {
        if (diff.has(elem))
            diff.delete(elem);
        else
            diff.add(elem);
    }
    return diff;
}

export function normalizeCapturedKey(keyval, keycode, state) {
    // Replace KEY_less ("<") with comma (PaperWM #545).
    if (keyval === Gdk.KEY_less) {
        keycode = Gdk.KEY_comma;
        keyval = Gdk.KEY_comma;
    }

    let mods = state & Gtk.accelerator_get_default_mod_mask();
    let keyvalLower = Gdk.keyval_to_lower(keyval);

    if (keyvalLower === Gdk.KEY_ISO_Left_Tab)
        keyvalLower = Gdk.KEY_Tab;
    if (keyvalLower !== keyval)
        mods |= Gdk.ModifierType.SHIFT_MASK;
    // Disallow SysRq as a keybinding, but allow Alt+Print.
    if (keyvalLower === Gdk.KEY_Sys_Req && (mods & Gdk.ModifierType.ALT_MASK) !== 0)
        keyvalLower = Gdk.KEY_Print;

    return {
        keycode,
        keyval: keyvalLower,
        mods: mods & ~Gdk.ModifierType.LOCK_MASK,
        rawMods: mods,
    };
}

export function isEmptyBinding(combo) {
    return combo.keyval === 0 && combo.mods === 0 && combo.keycode === 0;
}

export function isValidBinding(combo) {
    if ((combo.mods === 0 || combo.mods === Gdk.ModifierType.SHIFT_MASK) && combo.keycode !== 0) {
        const keyval = combo.keyval;
        if ((keyval >= Gdk.KEY_a && keyval <= Gdk.KEY_z) ||
            (keyval >= Gdk.KEY_A && keyval <= Gdk.KEY_Z) ||
            (keyval >= Gdk.KEY_0 && keyval <= Gdk.KEY_9) ||
            (keyval >= Gdk.KEY_kana_fullstop && keyval <= Gdk.KEY_semivoicedsound) ||
            (keyval >= Gdk.KEY_Arabic_comma && keyval <= Gdk.KEY_Arabic_sukun) ||
            (keyval >= Gdk.KEY_Serbian_dje && keyval <= Gdk.KEY_Cyrillic_HARDSIGN) ||
            (keyval >= Gdk.KEY_Greek_ALPHAaccent && keyval <= Gdk.KEY_Greek_omega) ||
            (keyval >= Gdk.KEY_hebrew_doublelowline && keyval <= Gdk.KEY_hebrew_taf) ||
            (keyval >= Gdk.KEY_Thai_kokai && keyval <= Gdk.KEY_Thai_lekkao) ||
            (keyval >= Gdk.KEY_Hangul_Kiyeog && keyval <= Gdk.KEY_Hangul_J_YeorinHieuh) ||
            (keyval === Gdk.KEY_space && combo.mods === 0) ||
            FORBIDDEN_KEYVALS.includes(keyval)) {
            return false;
        }
    }

    // Allow Tab combinations in addition to accelerators accepted by GTK.
    if (!Gtk.accelerator_valid(combo.keyval, combo.mods) &&
        (combo.keyval !== Gdk.KEY_Tab || combo.mods === 0)) {
        return false;
    }

    return true;
}

export const Combo = GObject.registerClass({
    GTypeName: 'PapelWMCombo',
}, class Combo extends GObject.Object {
    constructor({ keycode = 0, keyval = 0, mods = 0, placeholder = false } = {}) {
        super();
        this.keycode = keycode;
        this.keyval = keyval;
        this.mods = mods;
        this.placeholder = Boolean(placeholder);
    }

    get keystr() {
        return this.disabled ? '' : Gtk.accelerator_name(this.keyval, this.mods);
    }

    get label() {
        return this.disabled ? 'Disabled' : Gtk.accelerator_get_label(this.keyval, this.mods);
    }

    get disabled() {
        return !this.keyval && !this.mods;
    }

    toString() {
        return `Combo(keycode=${this.keycode}, keyval=${this.keyval}, mods=${this.mods})`;
    }
});

export const Keybinding = GObject.registerClass({
    GTypeName: 'PapelWMKeybinding',
    Signals: {
        'combos-changed': {},
    },
}, class Keybinding extends GObject.Object {
    constructor({ section, action }, settings, acceleratorParse) {
        super();
        this.section = section;
        this.action = action;
        this._settings = settings;
        this._acceleratorParse = acceleratorParse;
        this._storing = false;
        this._combos = [];
        this._description = settings.settings_schema.get_key(action).get_summary();

        this._settingsChangedId = this._settings.connect(`changed::${action}`, () => {
            if (!this._storing)
                this._load();
        });
        this._load();
    }

    destroy() {
        if (this._settings && this._settingsChangedId) {
            this._settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = 0;
        }
        this._combos = [];
        this._settings = null;
        this._acceleratorParse = null;
    }

    get description() {
        return this._description;
    }

    get label() {
        const labels = this._combos
            .filter(combo => !combo.disabled)
            .map(combo => combo.label);
        return labels.length === 0 ? 'Disabled' : labels.join(', ');
    }

    get combos() {
        return this._combos;
    }

    get modified() {
        return this._settings !== null && this._settings.get_user_value(this.action) !== null;
    }

    get enabled() {
        return this._combos.some(combo => !combo.disabled);
    }

    _indexOfCombo(combo) {
        const direct = this._combos.indexOf(combo);
        if (direct !== -1)
            return direct;
        return this._combos.findIndex(c => c.keystr === combo.keystr);
    }

    addPlaceholder() {
        const existing = this._combos.find(combo => combo.placeholder);
        if (existing)
            return existing;
        const placeholder = new Combo({ placeholder: true });
        this._combos.push(placeholder);
        this.emit('combos-changed');
        return placeholder;
    }

    add(combo) {
        if (combo.placeholder)
            return this.addPlaceholder();
        if (this.find(combo)[0])
            return combo;
        this._combos = this._combos.filter(existing => !existing.disabled);
        this._combos.push(combo);
        this._store();
        return combo;
    }

    remove(combo) {
        const pos = this._indexOfCombo(combo);
        if (pos === -1)
            return;
        this._combos.splice(pos, 1);
        if (this._combos.length === 0)
            this._combos.push(new Combo());
        if (combo.placeholder)
            this.emit('combos-changed');
        else
            this._store();
    }

    replace(oldCombo, newCombo) {
        if (newCombo.disabled) {
            this.remove(oldCombo);
            return;
        }
        if (this._combos.some(c => c !== oldCombo && c.keystr === newCombo.keystr)) {
            if (oldCombo.placeholder)
                this.remove(oldCombo);
            return;
        }
        const pos = this._indexOfCombo(oldCombo);
        if (pos !== -1)
            this._combos.splice(pos, 1, newCombo);
        else
            this._combos.push(newCombo);
        this._combos = this._combos.filter(c => !c.disabled);
        this._store();
    }

    disable() {
        this._settings.set_strv(this.action, ['']);
    }

    reset() {
        if (this._settings.get_user_value(this.action) !== null)
            this._settings.reset(this.action);
    }

    find(combo) {
        const pos = this._combos.findIndex(c => c.keystr === combo.keystr);
        return pos === -1 ? [false, -1] : [true, pos];
    }

    _load() {
        const combos = this._settings.get_strv(this.action)
            .map(translateAboveTab)
            .filter(keystr => keystr !== '')
            .map(keystr => this._acceleratorParse.accelerator_parse(keystr))
            .map(([, keyval, mods]) => new Combo({ keyval, mods }))
            .filter(combo => !combo.disabled);
        if (combos.length === 0)
            combos.push(new Combo());
        this._combos = combos;
        this.emit('combos-changed');
    }

    _store() {
        const filtered = this._combos.filter(c => !c.disabled).map(c => c.keystr);
        this._storing = true;
        this._settings.set_strv(this.action, filtered.length > 0 ? filtered : ['']);
        this._storing = false;
        this.emit('combos-changed');
    }
});

export const KeybindingsModel = GObject.registerClass({
    GTypeName: 'PapelWMKeybindingsModel',
    Signals: {
        'collisions-changed': {
            flags: GObject.SignalFlags.RUN_LAST | GObject.SignalFlags.DETAILED,
        },
    },
}, class KeybindingsModel extends GObject.Object {
    constructor() {
        super();
        this._acceleratorParse = new AcceleratorParse();
        this._bindings = [];
        this._bindingSignals = [];
        this._actionToBinding = new Map();
        this._collisions = new Map();
        this._settings = null;
        this._loading = false;
    }

    init(settings) {
        this._settings = settings;
        this.load();
    }

    get bindings() {
        return this._bindings;
    }

    get collisions() {
        return this._collisions;
    }

    getKeybinding(action) {
        return this._actionToBinding.get(action) || null;
    }

    getCollisionsForAction(action) {
        const binding = this._actionToBinding.get(action);
        const result = new Map();
        if (!binding)
            return result;

        for (const combo of binding.combos) {
            if (combo.disabled)
                continue;
            const actions = this._collisions.get(combo.keystr);
            if (!actions)
                continue;
            const others = [...actions]
                .filter(other => other !== action)
                .map(other => this._actionToBinding.get(other))
                .filter(Boolean);
            if (others.length > 0)
                result.set(combo.keystr, others);
        }
        return result;
    }

    _clearBindings() {
        for (const [binding, id] of this._bindingSignals)
            binding.disconnect(id);
        this._bindingSignals = [];

        for (const binding of this._bindings)
            binding.destroy();
        this._bindings = [];
        this._actionToBinding.clear();
        this._collisions.clear();
    }

    load() {
        this._loading = true;
        this._clearBindings();

        for (const { id: section, actions } of KEYBINDING_SECTIONS) {
            for (const action of actions) {
                const binding = new Keybinding({ section, action }, this._settings, this._acceleratorParse);
                const sigId = binding.connect('combos-changed', () => {
                    if (!this._loading)
                        this._updateCollisions();
                });
                this._bindings.push(binding);
                this._bindingSignals.push([binding, sigId]);
                this._actionToBinding.set(action, binding);
            }
        }

        this._loading = false;
        this._updateCollisions();
    }

    destroy() {
        this._loading = true;
        this._clearBindings();
        this._settings = null;
        this._acceleratorParse = null;
    }

    _updateCollisions() {
        const current = new Map();
        for (const binding of this._bindings) {
            for (const combo of binding.combos) {
                if (combo.disabled)
                    continue;
                let actionSet = current.get(combo.keystr);
                if (!actionSet) {
                    actionSet = new Set();
                    current.set(combo.keystr, actionSet);
                }
                actionSet.add(binding.action);
            }
        }

        const changed = new Set();
        for (const [keystr, oldActions] of this._collisions.entries()) {
            if (!current.has(keystr)) {
                for (const action of oldActions)
                    changed.add(action);
                this._collisions.delete(keystr);
            }
        }

        for (const [keystr, actionSet] of current.entries()) {
            if (actionSet.size > 1) {
                const old = this._collisions.get(keystr);
                if (!old || symmetricDifference(old, actionSet).size > 0) {
                    for (const action of old || [])
                        changed.add(action);
                    for (const action of actionSet)
                        changed.add(action);
                }
                this._collisions.set(keystr, actionSet);
            } else if (this._collisions.has(keystr)) {
                for (const action of this._collisions.get(keystr))
                    changed.add(action);
                this._collisions.delete(keystr);
            }
        }

        for (const action of changed)
            this.emit(`collisions-changed::${action}`);
    }
});
