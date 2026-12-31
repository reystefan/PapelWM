/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2017-2026 PaperWM contributors (https://github.com/paperwm/PaperWM)
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import GLib from 'gi://GLib';

import {
    captureSessionSnapshot,
    serializeSessionSnapshot,
    parseSessionSnapshot,
} from '../core/sessionSnapshot.js';

/**
 * Saves strictly primitive session state (connectors, UUIDs, targetX, numeric
 * window IDs, and column order) across disable()/enable() cycles.
 */
export class SaveState {
    /**
     * @param {() => import('./spaces.js').Spaces | null} [getSpaces]
     */
    constructor(getSpaces = () => null) {
        this._getSpaces = getSpaces;
        this.prevMonitors = new Map();
        this.prevSpaces = new Map();
        this.prevTargetX = new Map();
    }

    hasPrevMonitors() {
        return this.prevMonitors.size > 0;
    }

    hasPrevSpaces() {
        return this.prevSpaces.size > 0;
    }

    hasPrevTargetX() {
        return this.prevTargetX.size > 0;
    }

    getPrevSpaceByUUID(uuid) {
        return this.prevSpaces.get(uuid) ?? null;
    }

    /**
     * Hydrate primitive maps from a serialized GSettings snapshot string.
     */
    loadFromSerialized(rawJson, options = {}) {
        const parsed = parseSessionSnapshot(rawJson, options);
        if (!parsed)
            return false;

        this.clear();
        for (const [connector, mapping] of Object.entries(parsed.monitors))
            this.prevMonitors.set(connector, mapping);
        for (const spaceSnap of parsed.spaces) {
            this.prevSpaces.set(spaceSnap.uuid, spaceSnap);
            if (spaceSnap.columns.length > 0 && Number.isFinite(spaceSnap.targetX))
                this.prevTargetX.set(spaceSnap.uuid, spaceSnap.targetX);
        }
        return true;
    }

    /**
     * Updates save state based on current monitors, spaces, and layouts using
     * primitive data only (no GObjects retained).
     */
    update(save = true) {
        const spaces = this._getSpaces();
        // Never overwrite a loaded snapshot before spaces.init() has consumed it.
        if (!save || !spaces || !spaces.isInitialized)
            return;

        const monitorEntries = [];
        if (spaces.monitors) {
            for (const [monitor, space] of spaces.monitors) {
                if (monitor?.connector && space) {
                    monitorEntries.push({
                        connector: monitor.connector,
                        spaceUuid: space.uuid,
                        spaceIndex: space.index,
                    });
                }
            }
        }

        const spaceInputs = [...spaces.values()].map(s => ({
            uuid: s.uuid,
            index: s.index,
            targetX: s.targetX,
            focusMode: s.focusMode,
            selectedWindow: s.selectedWindow,
            columns: [...s],
        }));

        const snapshot = captureSessionSnapshot({
            spaces: spaceInputs,
            monitorEntries,
            prevMonitors: this.prevMonitors,
            nowMs: Date.now(),
            monotonicUs: GLib.get_monotonic_time(),
        });

        this.prevMonitors.clear();
        for (const [connector, mapping] of Object.entries(snapshot.monitors))
            this.prevMonitors.set(connector, mapping);

        this.prevSpaces.clear();
        this.prevTargetX.clear();
        for (const spaceSnap of snapshot.spaces) {
            this.prevSpaces.set(spaceSnap.uuid, spaceSnap);
            if (spaceSnap.columns.length > 0 && Number.isFinite(spaceSnap.targetX))
                this.prevTargetX.set(spaceSnap.uuid, spaceSnap.targetX);
        }
    }

    /**
     * Serialize the current primitive snapshot maps for GSettings persistence.
     */
    serialize({ nowMs = Date.now(), monotonicUs = GLib.get_monotonic_time() } = {}) {
        const monitors = {};
        for (const [connector, mapping] of this.prevMonitors)
            monitors[connector] = mapping;
        return serializeSessionSnapshot({
            version: 1,
            savedAtMs: nowMs,
            monotonicUs,
            monitors,
            spaces: [...this.prevSpaces.values()],
        });
    }

    /**
     * Prepares state for restoring on next enable.
     */
    prepare() {
        const spaces = this._getSpaces();
        if (!spaces)
            return;

        spaces.forEach(space => {
            const windows = space.getWindows();
            const selected = windows.indexOf(space.selectedWindow);
            if (selected === -1)
                return;
            // Stack windows correctly for controlled restarts
            for (let i = selected; i < windows.length; i++)
                windows[i].lower();
            for (let i = selected; i >= 0; i--)
                windows[i].lower();
        });
    }

    clear() {
        this.prevMonitors.clear();
        this.prevSpaces.clear();
        this.prevTargetX.clear();
    }
}
