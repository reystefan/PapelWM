/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2017-2026 PaperWM contributors (https://github.com/paperwm/PaperWM)
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    DEFAULT_DISPLAY_CONFIG_DEBOUNCE_MS,
    createDisplayConfigController,
} from './displayConfigController.js';

/**
 * D-Bus proxy wrapper for `org.gnome.Mutter.DisplayConfig` used to attach
 * stable hardware connector names (e.g. "eDP-1", "DP-1") onto
 * `Main.layoutManager.monitors` with debouncing and cancellation.
 */
export class DisplayConfig {
    static get proxyWrapper() {
        return Gio.DBusProxy.makeProxyWrapper('<node>\
        <interface name="org.gnome.Mutter.DisplayConfig">\
            <method name="GetCurrentState">\
            <arg name="serial" direction="out" type="u" />\
            <arg name="monitors" direction="out" type="a((ssss)a(siiddada{sv})a{sv})" />\
            <arg name="logical_monitors" direction="out" type="a(iiduba(ssss)a{sv})" />\
            <arg name="properties" direction="out" type="a{sv}" />\
            </method>\
            <signal name="MonitorsChanged" />\
        </interface>\
    </node>');
    }

    constructor({ debounceMs = DEFAULT_DISPLAY_CONFIG_DEBOUNCE_MS } = {}) {
        this._proxyCancellable = new Gio.Cancellable();
        this._requestCancellable = null;
        this._debounceTimeoutId = 0;
        this._controller = createDisplayConfigController({
            debounceMs,
            scheduleTimer: (delayMs, callback) => {
                if (this._debounceTimeoutId) {
                    GLib.Source.remove(this._debounceTimeoutId);
                    this._debounceTimeoutId = 0;
                }
                this._debounceTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
                    this._debounceTimeoutId = 0;
                    callback();
                    return GLib.SOURCE_REMOVE;
                });
                return this._debounceTimeoutId;
            },
            clearTimer: id => {
                if (id)
                    GLib.Source.remove(id);
                if (this._debounceTimeoutId === id)
                    this._debounceTimeoutId = 0;
            },
            dispatchRequest: (_token, done) => this._dispatchGetCurrentState(done),
            onError: error => console.error(error),
        });

        this.proxy = new DisplayConfig.proxyWrapper(
            Gio.DBus.session,
            'org.gnome.Mutter.DisplayConfig',
            '/org/gnome/Mutter/DisplayConfig',
            (_proxy, error) => {
                if (error && !this._isCancelledError(error))
                    console.error(error);
            },
            this._proxyCancellable
        );
    }

    _isCancelledError(error) {
        return error instanceof GLib.Error &&
            error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
    }

    _applyMonitorsState(state) {
        const gnomeMonitors = this.gnomeMonitors;
        if (!Array.isArray(state) || !gnomeMonitors || gnomeMonitors.length === 0)
            return;

        const [, monitors] = state;
        if (!Array.isArray(monitors))
            return;

        for (const monitor of monitors) {
            const [specs] = monitor;
            const [connector] = specs;
            const gnomeIndex = this.monitorManager.get_monitor_for_connector(connector);
            const gnomeMonitor = gnomeMonitors.find(m => m.index === gnomeIndex);
            if (gnomeMonitor)
                gnomeMonitor.connector = connector;
        }
    }

    _dispatchGetCurrentState(done) {
        if (!this.proxy) {
            done({ ok: false, cancelled: true, error: null });
            return null;
        }

        const cancellable = new Gio.Cancellable();
        this._requestCancellable = cancellable;

        this.proxy.GetCurrentStateRemote((state, error) => {
            if (this._requestCancellable === cancellable)
                this._requestCancellable = null;

            if (cancellable.is_cancelled() || !this.proxy) {
                done({ ok: false, cancelled: true, error: null });
                return;
            }

            if (error) {
                done({
                    ok: false,
                    cancelled: this._isCancelledError(error),
                    error,
                });
                return;
            }

            this._applyMonitorsState(state);
            done({ ok: true, cancelled: false, error: null });
        }, cancellable);

        return () => {
            cancellable.cancel();
            if (this._requestCancellable === cancellable)
                this._requestCancellable = null;
        };
    }

    /**
     * Upgrades `Main.layoutManager.monitors` with D-Bus hardware connectors
     * using debouncing, generation tracking, and cancellation.
     */
    upgradeGnomeMonitors(callback = () => {}, options = {}) {
        if (!this.proxy || !this._controller)
            return;
        this._controller.request(callback, options);
    }

    /**
     * Cancels any pending debounced or in-flight DisplayConfig D-Bus call.
     */
    cancelPending() {
        if (this._controller)
            this._controller.cancelAll();
        if (this._debounceTimeoutId) {
            GLib.Source.remove(this._debounceTimeoutId);
            this._debounceTimeoutId = 0;
        }
        this._requestCancellable = null;
    }

    /**
     * Removes custom `connector` annotations from `Main.layoutManager.monitors`.
     */
    downgradeGnomeMonitors() {
        this.gnomeMonitors.forEach(m => {
            delete m.connector;
        });
    }

    destroy() {
        this.cancelPending();
        this._controller = null;
        if (this._proxyCancellable) {
            this._proxyCancellable.cancel();
            this._proxyCancellable = null;
        }
        this.downgradeGnomeMonitors();
        this.proxy = null;
    }

    get monitorManager() {
        return global.backend.get_monitor_manager();
    }

    get gnomeMonitors() {
        return Main.layoutManager.monitors;
    }
}
