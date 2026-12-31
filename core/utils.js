/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2017-2026 PaperWM contributors (https://github.com/paperwm/PaperWM)
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

export function assert(condition, message, ...dump) {
    if (!condition)
        throw new Error(`${message}\n`, dump);
}

/**
 * Internal mode tracking for ActionDispatcher.
 * Tracks whether the dispatcher was requested for keyboard, pointer, or both.
 * Replaces the removed Clutter.GrabState enum (GNOME 50+).
 */
export const DispatcherMode = { NONE: 0, POINTER: 1, KEYBOARD: 2 };

export function is_wayland_compositor() {
    return true;
}

/**
 * Parses a color string into a Cogl.Color.
 * @param {string} colorString
 */
export function color_from_string(colorString) {
    return Cogl.Color.from_string(colorString);
}

export function actor_raise(actor, above) {
    const parent = actor.get_parent();
    if (!parent)
        return;
    // needs to be null (not undefined) for valid second argument, and share parent
    above = (above && above.get_parent() === parent) ? above : null;
    parent.set_child_above_sibling(actor, above);
}

export function actor_reparent(actor, newParent) {
    actor_remove_parent(actor);
    newParent.add_child(actor);
}

/**
 * Removes a child from a parent actor if it is currently attached.
 * @param {Clutter.Actor} parent
 * @param {Clutter.Actor} child
 */
export function actor_remove_child(parent, child) {
    if (parent.get_children().includes(child))
        parent.remove_child(child);
}

/**
 * Removes the parent from this actor if it has one.
 * @param {Clutter.Actor} actor
 */
export function actor_remove_parent(actor) {
    const parent = actor.get_parent();
    if (parent)
        parent.remove_child(actor);
}

/**
 * Adds a child to a parent actor, reparenting it if already attached elsewhere.
 * @param {Clutter.Actor} parent
 * @param {Clutter.Actor} child
 */
export function actor_add_child(parent, child) {
    if (parent.get_children().includes(child))
        return;

    actor_remove_parent(child);
    parent.add_child(child);
}

/**
 * Schedule a compositor later callback.
 */
export function later_add(...args) {
    return global.compositor.get_laters().add(...args);
}

/**
 * Safely remove a compositor later source ID if non-zero.
 */
export function later_remove(id) {
    if (!id)
        return;
    global.compositor.get_laters().remove(id);
}

export function grab_accelerator(keystr, keyBindingFlags = Meta.KeyBindingFlags.NONE) {
    return global.display.grab_accelerator(keystr, keyBindingFlags);
}

/**
 * Convenience helper for removing GLib timeout sources.
 */
export function timeout_remove(...timeouts) {
    timeouts.forEach(t => {
        if (t)
            GLib.Source.remove(t);
    });
}

/**
 * Schedule a periodic `GLib.timeout_add` callback with optional lifecycle hooks.
 * @param {object} options
 * @param {number} [options.period_ms]
 * @param {number} [options.count]
 * @param {Function} [options.init]
 * @param {Function} [options.callback]
 * @param {Function} [options.onContinue]
 * @param {Function} [options.onComplete]
 * @returns {number} GLib timeout source ID
 */
export function periodic_timeout(options = {}) {
    const operiod = options?.period_ms ?? 1000;
    const ocount = options?.count ?? 1;
    const oinit = options?.init ?? function() {};
    const ocallback = options?.callback ?? function() {};
    const ocontinue = options?.onContinue ?? function() {};
    const ocomplete = options?.onComplete ?? function() {};

    oinit();
    let called = 0;
    return GLib.timeout_add(
        GLib.PRIORITY_DEFAULT,
        operiod,
        () => {
            if (ocallback() === false) {
                ocomplete();
                return false;
            }

            if (called < ocount) {
                called++;
                ocontinue(called);
                return true;
            }

            ocomplete();
            return false;
        });
}

export class Signals extends Map {
    static get [Symbol.species]() { return Map; }

    constructor(...args) {
        super(...args);
        this._destroyIds = new Map();
    }

    _getOrCreateSignals(object) {
        let signals = this.get(object);
        if (!signals) {
            signals = [];
            this.set(object, signals);
            if (object instanceof Clutter.Actor) {
                const destroyId = object.connect('destroy', () => {
                    this._destroyIds.delete(object);
                    this.delete(object);
                });
                this._destroyIds.set(object, destroyId);
            }
        }
        return signals;
    }

    _untrackDestroy(object) {
        const destroyId = this._destroyIds.get(object);
        if (destroyId) {
            this._destroyIds.delete(object);
            this._disconnect(object, destroyId);
        }
    }

    connectOneShot(object, signal, handler) {
        let id = this.connect(object, signal, (...args) => {
            this.disconnect(object, id);
            return handler(...args);
        });
    }

    connect(object, signal, handler) {
        let id = object.connect(signal, handler);
        let signals = this._getOrCreateSignals(object);
        signals.push(id);
        return id;
    }

    disconnect(object, id = null) {
        let ids = this.get(object);
        if (!ids)
            return;

        if (id === null) {
            this._untrackDestroy(object);
            this.delete(object);
            ids.forEach(signalId => this._disconnect(object, signalId));
        } else {
            let i = ids.indexOf(id);
            if (i > -1) {
                ids.splice(i, 1);
                if (ids.length === 0) {
                    this._untrackDestroy(object);
                    this.delete(object);
                }
                this._disconnect(object, id);
            }
        }
    }

    _disconnect(object, id) {
        if (object instanceof Meta.WindowActor && object.is_destroyed())
            return;
        object.disconnect(id);
    }

    destroy() {
        for (let [object, signals] of [...this.entries()]) {
            this._untrackDestroy(object);
            this.delete(object);
            signals.forEach(id => this._disconnect(object, id));
        }
    }
}
