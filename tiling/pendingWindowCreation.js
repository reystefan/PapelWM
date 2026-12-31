/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2017-2026 PaperWM contributors (https://github.com/paperwm/PaperWM)
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Utils from '../core/utils.js';
import * as WindowState from '../core/windowState.js';
import { hasCommittedWindowGeometry } from '../core/windowStabilizerGuards.js';
import * as OverviewDnd from '../overview/overviewDnd.js';
import {
    registerWindow,
    allocateClone,
    animateWindow,
} from './windowLifecycle.js';
import { insertWindow } from './windowInsertion.js';

function hasWindowCommittedGeometry(metaWindow) {
    const frame = metaWindow.get_frame_rect();
    const buffer = metaWindow.get_buffer_rect();
    return hasCommittedWindowGeometry(frame.width, frame.height, buffer.width, buffer.height);
}

/**
 * Tracks newly created windows awaiting `first-frame` or committed Overview
 * geometry before inserting them into a Space, owning all related signals and
 * Meta.Later callbacks for deterministic teardown.
 */
export class PendingWindowTracker {
    constructor(spaces) {
        this._spaces = spaces;
        this._pending = new Map();
        this._signals = null;
    }

    enable() {
        this._signals = new Utils.Signals();
        this._signals.connect(global.display, 'window-created',
            (_display, metaWindow) => this.handleWindowCreated(metaWindow));

        this._signals.connect(global.window_manager, 'map', (_wm, actor) => {
            const metaWindow = actor ? actor.get_meta_window() : null;
            if (metaWindow && Main.overview.visible && !Main.overview.closing)
                this.scheduleOverviewWindowInsertion(metaWindow);
        });

        this._signals.connect(Main.overview, 'showing', () => {
            for (const metaWindow of [...this._pending.keys()]) {
                if (!WindowState.isStabilizing(metaWindow))
                    this.handleOverviewPendingWindow(metaWindow);
            }
        });

        this._signals.connect(Main.overview, 'hidden', () => {
            for (const [metaWindow, rec] of this._pending) {
                if (!rec.inserted) {
                    if (rec.laterId) {
                        Utils.later_remove(rec.laterId);
                        rec.laterId = 0;
                    }
                    this._disconnectOverviewReadySignals(rec);
                    WindowState.setOverviewPending(metaWindow, false);
                }
            }
        });
    }

    _disconnectOverviewReadySignals(rec) {
        if (rec.metaWindow && rec.sizeChangedId) {
            rec.metaWindow.disconnect(rec.sizeChangedId);
            rec.sizeChangedId = 0;
        }
        const actorAlive = Boolean(rec.actor && !rec.actorDestroyed && !rec.actor.is_destroyed());
        if (actorAlive && rec.damagedId)
            rec.actor.disconnect(rec.damagedId);
        rec.damagedId = 0;
    }

    hasPendingCreation(metaWindow) {
        const rec = this._pending.get(metaWindow);
        return Boolean(rec && !rec.inserted);
    }

    cancelPendingCreation(metaWindow) {
        const rec = this._pending.get(metaWindow);
        if (!rec)
            return;
        this._pending.delete(metaWindow);
        WindowState.setOverviewPending(metaWindow, false);

        if (rec.laterId) {
            const laterId = rec.laterId;
            rec.laterId = 0;
            Utils.later_remove(laterId);
        }
        this._disconnectOverviewReadySignals(rec);
        const actorAlive = Boolean(rec.actor && !rec.actorDestroyed && !rec.actor.is_destroyed());
        if (actorAlive && rec.firstFrameId)
            rec.actor.disconnect(rec.firstFrameId);
        if (rec.metaWindow && rec.unmanagingId)
            rec.metaWindow.disconnect(rec.unmanagingId);
        if (actorAlive && rec.destroyId)
            rec.actor.disconnect(rec.destroyId);
        rec.firstFrameId = 0;
        rec.unmanagingId = 0;
        rec.destroyId = 0;
    }

    consumeUninsertedOverviewWindows() {
        const adopted = [];
        for (const [metaWindow, rec] of this._pending) {
            if (rec.inserted || !WindowState.isOverviewPending(metaWindow))
                continue;
            if (rec.laterId) {
                const laterId = rec.laterId;
                rec.laterId = 0;
                Utils.later_remove(laterId);
            }
            this._disconnectOverviewReadySignals(rec);
            WindowState.setOverviewPending(metaWindow, false);
            adopted.push(metaWindow);
        }
        return adopted;
    }

    handleOverviewPendingWindow(metaWindow) {
        if (!Main.overview.visible || Main.overview.closing ||
            !metaWindow || WindowState.isStabilizing(metaWindow) || WindowState.isUnmanaging(metaWindow))
            return;

        const rec = this._pending.get(metaWindow);
        if (!rec || rec.inserted)
            return;

        WindowState.setOverviewPending(metaWindow, true);
        const actor = rec.actor;
        if (!actor || rec.actorDestroyed || actor.is_destroyed())
            return;

        if (hasWindowCommittedGeometry(metaWindow)) {
            this.scheduleOverviewWindowInsertion(metaWindow);
            return;
        }

        // MetaWindowActor.get_texture() is already non-null at window-created in Mutter 51
        // before the client commits its first buffer; wait for positive frame and buffer rects.
        // Listen to damaged as well for XWayland clients on inactive workspaces.
        const onGeometryUpdate = () => {
            if (!Main.overview.visible || Main.overview.closing || rec.inserted ||
                !WindowState.isOverviewPending(metaWindow))
                return;
            if (hasWindowCommittedGeometry(metaWindow))
                this.scheduleOverviewWindowInsertion(metaWindow);
        };
        if (!rec.sizeChangedId)
            rec.sizeChangedId = metaWindow.connect('size-changed', onGeometryUpdate);
        if (!rec.damagedId)
            rec.damagedId = actor.connect('damaged', onGeometryUpdate);
    }

    scheduleOverviewWindowInsertion(metaWindow) {
        if (!Main.overview.visible || Main.overview.closing || !metaWindow)
            return;

        const rec = this._pending.get(metaWindow);
        if (!rec || rec.inserted || rec.laterId ||
            WindowState.isStabilizing(metaWindow) || WindowState.isUnmanaging(metaWindow))
            return;

        if (!hasWindowCommittedGeometry(metaWindow))
            return;

        rec.laterId = Utils.later_add(Meta.LaterType.IDLE, () => {
            rec.laterId = 0;
            this.completePendingCreation(metaWindow, { fromOverviewMap: true });
            return GLib.SOURCE_REMOVE;
        });
    }

    completePendingCreation(metaWindow, { fromOverviewMap = false } = {}) {
        const rec = this._pending.get(metaWindow);
        if (!rec || rec.inserted)
            return;
        if (WindowState.isStabilizing(metaWindow) || WindowState.isUnmanaging(metaWindow))
            return;
        if (fromOverviewMap && (!Main.overview.visible || Main.overview.closing))
            return;

        const actor = metaWindow.get_compositor_private();
        if (!actor || actor.is_destroyed()) {
            this.cancelPendingCreation(metaWindow);
            return;
        }

        rec.inserted = true;
        if (fromOverviewMap) {
            if (rec.laterId) {
                const laterId = rec.laterId;
                rec.laterId = 0;
                Utils.later_remove(laterId);
            }
            this._disconnectOverviewReadySignals(rec);
            WindowState.setOverviewPending(metaWindow, false);
        } else {
            this.cancelPendingCreation(metaWindow);
        }

        allocateClone(metaWindow);
        insertWindow(metaWindow, { existing: false });
    }

    /**
     * @param {Meta.Window} metaWindow
     */
    handleWindowCreated(metaWindow) {
        if (!registerWindow(metaWindow))
            return;

        metaWindow.unmapped = true;

        const actor = metaWindow.get_compositor_private();
        if (WindowState.isStabilizing(metaWindow)) {
            if (metaWindow.clone)
                metaWindow.clone.opacity = 0;
            animateWindow(metaWindow);
        } else if (Main.overview.visible && !Main.overview.closing) {
            WindowState.setOverviewPending(metaWindow, true);
        } else {
            animateWindow(metaWindow);
        }

        const rec = {
            metaWindow,
            actor,
            actorDestroyed: false,
            firstFrameId: 0,
            unmanagingId: 0,
            destroyId: 0,
            sizeChangedId: 0,
            damagedId: 0,
            laterId: 0,
            inserted: false,
        };
        this._pending.set(metaWindow, rec);

        // On Wayland, window_type and wm_class are only reliable once first-frame arrives.
        rec.firstFrameId = actor.connect('first-frame', () => {
            if (rec.inserted) {
                this.cancelPendingCreation(metaWindow);
                if (!WindowState.isUnmanaging(metaWindow) && metaWindow.get_compositor_private()) {
                    allocateClone(metaWindow);
                    const spaces = this._spaces;
                    const sp = spaces ? spaces.spaceOfWindow(metaWindow) : null;
                    if (sp && Main.overview.visible)
                        OverviewDnd.syncWindowAddedToOverview(sp, metaWindow);
                }
                return;
            }
            if (WindowState.isStabilizing(metaWindow))
                return;
            this.completePendingCreation(metaWindow);
        });
        rec.unmanagingId = metaWindow.connect('unmanaging', () => this.cancelPendingCreation(metaWindow));
        rec.destroyId = actor.connect('destroy', () => {
            rec.actorDestroyed = true;
            this.cancelPendingCreation(metaWindow);
        });

        if (Main.overview.visible && !Main.overview.closing && !WindowState.isStabilizing(metaWindow))
            this.handleOverviewPendingWindow(metaWindow);
    }

    destroy() {
        if (this._signals) {
            this._signals.destroy();
            this._signals = null;
        }
        for (const metaWindow of [...this._pending.keys()])
            this.cancelPendingCreation(metaWindow);
        this._pending.clear();
        this._spaces = null;
    }
}
