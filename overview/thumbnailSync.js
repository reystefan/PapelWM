/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as WorkspaceThumbnail from 'resource:///org/gnome/shell/ui/workspaceThumbnail.js';

import * as Utils from '../core/utils.js';
import * as WindowState from '../core/windowState.js';

const OVERRIDE_SCOPE = 'overview-thumbnail-sync';

let host = null;

/** @type {Map<object, { windows: Set<Meta.Window>, destroyId: number }> | null} */
let pendingThumbnailAdds = null;
let thumbnailAfterUpdateId = 0;
let thumbnailFlushLaterId = 0;

/** @type {Map<object, { laterId: number, destroyId: number }> | null} */
let pendingThumbnailPositions = null;

function clearPendingThumbnailPositions() {
    if (!pendingThumbnailPositions)
        return;
    for (const [clone, rec] of pendingThumbnailPositions) {
        if (rec.laterId)
            Utils.later_remove(rec.laterId);
        if (rec.destroyId)
            clone.disconnect(rec.destroyId);
    }
    pendingThumbnailPositions.clear();
}

function scheduleThumbnailClonePositionSync(clone, orig) {
    let rec = pendingThumbnailPositions.get(clone);
    if (!rec) {
        rec = { laterId: 0, destroyId: 0 };
        rec.destroyId = clone.connect('destroy', () => {
            if (rec.laterId) {
                Utils.later_remove(rec.laterId);
                rec.laterId = 0;
            }
            rec.destroyId = 0;
            pendingThumbnailPositions.delete(clone);
        });
        pendingThumbnailPositions.set(clone, rec);
    }

    // Hidden MetaWindowActors are allocated lazily by Clutter.Clone inside
    // WorkspaceThumbnail allocation; defer set_position out of allocate().
    if (rec.laterId) {
        Utils.later_remove(rec.laterId);
        rec.laterId = 0;
    }
    rec.laterId = Utils.later_add(Meta.LaterType.BEFORE_REDRAW, () => {
        rec.laterId = 0;
        if (rec.destroyId) {
            clone.disconnect(rec.destroyId);
            rec.destroyId = 0;
        }
        pendingThumbnailPositions.delete(clone);
        if (clone.realWindow && !clone.realWindow.is_destroyed())
            orig.call(clone);
        return GLib.SOURCE_REMOVE;
    });
}

function clearPendingThumbnailAdds() {
    if (thumbnailAfterUpdateId) {
        global.stage.disconnect(thumbnailAfterUpdateId);
        thumbnailAfterUpdateId = 0;
    }
    if (thumbnailFlushLaterId) {
        Utils.later_remove(thumbnailFlushLaterId);
        thumbnailFlushLaterId = 0;
    }
    if (pendingThumbnailAdds) {
        for (const [thumb, entry] of pendingThumbnailAdds) {
            if (entry.destroyId)
                thumb.disconnect(entry.destroyId);
        }
        pendingThumbnailAdds.clear();
    }
}

/**
 * Cancel any deferred WorkspaceThumbnail window additions and WindowClone
 * position resyncs (called on Overview hiding/hidden and during disable()).
 */
export function clearPendingThumbnailSync() {
    clearPendingThumbnailPositions();
    clearPendingThumbnailAdds();
}

function flushPendingThumbnailAdds() {
    thumbnailFlushLaterId = 0;
    if (!pendingThumbnailAdds || pendingThumbnailAdds.size === 0)
        return;

    if (!Main.overview.visible || Main.overview.closing) {
        clearPendingThumbnailAdds();
        return;
    }

    const entries = [...pendingThumbnailAdds.entries()];
    pendingThumbnailAdds.clear();

    for (const [thumb, entry] of entries) {
        if (entry.destroyId) {
            thumb.disconnect(entry.destroyId);
            entry.destroyId = 0;
        }
        if (thumb._removed)
            continue;
        for (const metaWindow of entry.windows) {
            if (WindowState.isUnmanaging(metaWindow) || !metaWindow.get_compositor_private())
                continue;
            thumb._doAddWindow(metaWindow);
        }
    }
}

function queueThumbnailWindowAdd(thumb, metaWindow) {
    if (!pendingThumbnailAdds)
        return;

    let entry = pendingThumbnailAdds.get(thumb);
    if (!entry) {
        entry = { windows: new Set(), destroyId: 0 };
        entry.destroyId = thumb.connect('destroy', () => {
            entry.destroyId = 0;
            pendingThumbnailAdds.delete(thumb);
        });
        pendingThumbnailAdds.set(thumb, entry);
    }
    entry.windows.add(metaWindow);

    // Sibling frame moves invalidate thumbnail allocation; wait for the next
    // stage update + idle so WorkspaceThumbnail._doAddWindow runs after relayout.
    if (thumbnailFlushLaterId) {
        Utils.later_remove(thumbnailFlushLaterId);
        thumbnailFlushLaterId = 0;
    }
    if (thumbnailAfterUpdateId) {
        global.stage.disconnect(thumbnailAfterUpdateId);
        thumbnailAfterUpdateId = 0;
    }
    thumbnailAfterUpdateId = global.stage.connect('after-update', () => {
        global.stage.disconnect(thumbnailAfterUpdateId);
        thumbnailAfterUpdateId = 0;
        if (thumbnailFlushLaterId) {
            Utils.later_remove(thumbnailFlushLaterId);
            thumbnailFlushLaterId = 0;
        }
        thumbnailFlushLaterId = Utils.later_add(Meta.LaterType.IDLE, () => {
            flushPendingThumbnailAdds();
            return GLib.SOURCE_REMOVE;
        });
    });
}

/**
 * Synchronize a newly added window into matching live WorkspaceThumbnails,
 * deferring mapped-but-unallocated thumbnails until the next stage update + idle.
 * @param {object[]} thumbnails
 * @param {Meta.Workspace} metaWorkspace
 * @param {number} monitorIndex
 * @param {Meta.Window} metaWindow
 */
export function syncThumbnailsWindowAdded(thumbnails, metaWorkspace, monitorIndex, metaWindow) {
    for (const thumb of thumbnails) {
        if (!thumb || thumb._removed)
            continue;
        if (thumb.metaWorkspace !== metaWorkspace || thumb.monitorIndex !== monitorIndex)
            continue;
        if (thumb.mapped && !thumb.has_allocation())
            queueThumbnailWindowAdd(thumb, metaWindow);
        else
            thumb._doAddWindow(metaWindow);
    }
}

/**
 * Enable deferred WorkspaceThumbnail synchronization and WindowClone position guard.
 * @param {{
 *   installPrototypeOverride: Function,
 *   getSavedPrototype: Function,
 *   unregisterScope: Function,
 * }} callbacks
 */
export function enable(callbacks) {
    host = callbacks;
    pendingThumbnailAdds = new Map();
    pendingThumbnailPositions = new Map();

    host.installPrototypeOverride(
        WorkspaceThumbnail.WindowClone,
        '_onPositionChanged',
        savedOrig => function() {
            const orig = host?.getSavedPrototype(WorkspaceThumbnail.WindowClone, '_onPositionChanged') ?? savedOrig;
            if (!pendingThumbnailPositions || !this.mapped || !this.get_parent()) {
                orig.call(this);
                return;
            }
            if (this.x === this.realWindow.x && this.y === this.realWindow.y)
                return;
            scheduleThumbnailClonePositionSync(this, orig);
        },
        OVERRIDE_SCOPE
    );
}

/**
 * Synchronously cancel pending thumbnail updates and restore WindowClone overrides.
 */
export function disable() {
    clearPendingThumbnailSync();
    pendingThumbnailAdds = null;
    pendingThumbnailPositions = null;

    host?.unregisterScope(OVERRIDE_SCOPE);
    host = null;
}
