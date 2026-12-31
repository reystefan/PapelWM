/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2017-2026 PaperWM contributors (https://github.com/paperwm/PaperWM)
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Utils from '../core/utils.js';
import { warpPointerToMonitor } from '../core/pointerWarp.js';
import { addSignalMethods } from '../core/signals.js';
import {
    resolveMonitorAssignments,
    resolveWindowWorkspaceTargets,
} from '../core/sessionSnapshot.js';
import * as BlurCompat from '../core/blurCompat.js';
import * as OverviewDnd from '../overview/overviewDnd.js';
import { isTransient, isScratch } from './windowPredicates.js';
import { focusMonitor } from './viewport.js';
import {
    addPositionHandler,
    addResizeHandler,
} from './windowGeometry.js';
import {
    registerWindow,
    allocateClone,
    removePaperWMFlags,
    grabBegin,
    grabEnd,
    animateWindow,
} from './windowLifecycle.js';
import { Space } from './space.js';
import { PendingWindowTracker } from './pendingWindowCreation.js';
import * as WorkspaceNavigation from './workspaceNavigation.js';

export { SaveState } from './saveState.js';

let host = null;

/**
 * Inject runtime host callbacks from `tiling/tiling.js`.
 * @param {{
 *   getGsettings: () => Gio.Settings | null,
 *   getInPreview: () => number,
 *   setInPreview: (mode: number) => void,
 *   getInGrab: () => object | boolean | null,
 *   getBackgroundGroup: () => Clutter.Actor | null,
 *   getDisplayConfig: () => import('../core/displayConfig.js').DisplayConfig | null,
 *   getSaveState: () => import('./saveState.js').SaveState | null,
 *   getSignals: () => Utils.Signals | null,
 *   createClickOverlay: (monitor: object, onlyOnPrimary: boolean) => object,
 *   multimonitorSupport: () => void,
 *   refreshWorkspaceIndicator: () => void,
 *   fixTopBar: () => void,
 *   getPanelMonitor: () => object,
 *   updateWorkspaceIndicator: (index: number) => void,
 *   setTopbarNoBackgroundStyle: () => void,
 *   setTopbarTransparentStyle: () => void,
 *   getNavigator: () => object,
 *   isGestureEnabled: () => boolean,
 *   setSwipeTrackersEnabled: (enabled: boolean) => void,
 *   getHorizontalTouchScroll: () => Function,
 * } | null} newHost
 */
export function setHost(newHost) {
    host = newHost;
}

/**
 * A `Map` storing all `Space` instances, indexed by their `Meta.Workspace`.
 */
export const Spaces = class Spaces extends Map {
    // Fix for eg. space.map, see https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Classes#Species
    static get [Symbol.species]() { return Map; }

    constructor() {
        super();
        const workspaceManager = global.workspace_manager;
        this._initDone = false;
        this._monitorsRestoreLaterId = 0;
        this.monitors = new Map();
        this.clickOverlays = [];
        this._pendingTracker = new PendingWindowTracker(this);
        this.signals = new Utils.Signals();
        this.stack = [];
        const spaceContainer = new Clutter.Actor({ name: 'spaceContainer' });
        spaceContainer.hide();
        this.spaceContainer = spaceContainer;
        this.space_defaultAnimation = true;
        this.space_paperwmAnimation = false;

        host.getBackgroundGroup().add_child(this.spaceContainer);

        // Hook up existing workspaces
        for (let i = 0; i < workspaceManager.n_workspaces; i++) {
            const workspace = workspaceManager.get_workspace_by_index(i);
            this.addSpace(workspace);
        }
        this.signals.connect(workspaceManager, 'notify::n-workspaces',
            () => this.workspacesChanged());

        this.signals.connect(workspaceManager, 'workspaces-reordered',
            () => this.workspacesChanged());

        const OVERRIDE_SCHEMA = 'org.gnome.mutter';
        this.overrideSettings = new Gio.Settings({ schema_id: OVERRIDE_SCHEMA });
    }

    get isInitialized() {
        return this._initDone;
    }

    init() {
        const display = global.display;
        // Create extra workspaces if required
        Main.wm._workspaceTracker._checkWorkspaces();

        // Monitors aren't set up properly on `enable`, so we need it here.
        this.monitorsChanged();
        this._restoreWindowWorkspaces(host.getSaveState());
        this.signals.connect(Main.layoutManager, 'monitors-changed', () => {
            host.getDisplayConfig().upgradeGnomeMonitors(() => this.monitorsChanged());
        });

        this._pendingTracker.enable();

        this.signals.connect(display, 'grab-op-begin', (_display, mw, type) => grabBegin(mw, type));
        this.signals.connect(display, 'grab-op-end', (_display, mw, type) => grabEnd(mw, type));

        this.signals.connect(global.window_manager, 'switch-workspace',
            (wm, from, to, _direction) => this.switchWorkspace(wm, from, to));

        this.signals.connect(this.overrideSettings, 'changed::workspaces-only-on-primary', () => {
            host.getDisplayConfig().upgradeGnomeMonitors(() => this.monitorsChanged());
        });

        // Clone and hook up existing windows
        display.get_tab_list(Meta.TabList.NORMAL_ALL, null)
            .forEach(w => {
                removePaperWMFlags(w);

                if (!registerWindow(w))
                    return;
                // Fixup allocations on reload
                allocateClone(w);
                addResizeHandler(w);
                addPositionHandler(w);
            });
        this._initDone = true;

        // Initialize spaces _after_ monitors are set up
        this.forEach(space => space.init());

        // Bind to visible workspace when starting up
        this.touchSignal = host.getSignals().connect(
            Main.panel,
            'touch-event',
            host.getHorizontalTouchScroll().bind(this.activeSpace)
        );

        this.stack = this.mru();
    }

    syncExistingWindowsToOverview() {
        if (!Main.overview.visible || Main.overview.closing)
            return;

        OverviewDnd.syncOverviewBackgrounds();

        this.forEach(space => {
            space.syncWindowFrames();
            const synced = new Set();
            for (const w of space.getWindows()) {
                synced.add(w);
                OverviewDnd.syncWindowAddedToOverview(space, w);
            }
            for (const w of space._floating) {
                synced.add(w);
                OverviewDnd.syncWindowAddedToOverview(space, w);
            }
            // Also catch Scratch windows on this workspace that were rejected by
            // _isMyWindow before spaces.init() populated Scratch state.
            for (const w of space.workspace.list_windows()) {
                if (!synced.has(w) && w.get_compositor_private())
                    OverviewDnd.syncWindowAddedToOverview(space, w);
            }
        });
    }

    /**
     * Reconcile monitor-to-space assignments after `monitors-changed` events.
     *
     * Monitors are upgraded via `DisplayConfig` with a stable `connector`
     * property (e.g. "eDP-1") so layouts survive hotplug and disable/enable.
     */
    monitorsChanged() {
        const workspaceManager = global.workspace_manager;
        const saveState = host?.getSaveState();
        this.onlyOnPrimary = this.overrideSettings.get_boolean('workspaces-only-on-primary');

        // Snapshot latest connector/targetX state before clearing monitor mappings.
        if (this._initDone && this.monitors?.size > 0)
            saveState?.update(true);

        this.monitors = new Map();

        // Can be called async (after delay) on disable - use activeSpace as check
        if (!this.activeSpace)
            return;

        this.activeSpace.getWindows().forEach(w => {
            animateWindow(w);
        });

        this.spaceContainer.set_size(global.screen_width, global.screen_height);

        for (const overlay of this.clickOverlays) {
            if (overlay.monitor?.clickOverlay === overlay)
                delete overlay.monitor.clickOverlay;
            overlay.destroy();
        }
        this.clickOverlays = [];
        let mru = this.mru();

        const primary = Main.layoutManager.primaryMonitor;
        if (!primary || Main.layoutManager.monitors.length === 0) {
            Utils.later_remove(this._monitorsRestoreLaterId);
            this._monitorsRestoreLaterId = 0;
            this.forEach(s => s.clearMonitor());
            this.spaceContainer.hide();
            host.multimonitorSupport();
            return;
        }

        // Order monitors with primary first
        const monitors = Main.layoutManager.monitors.filter(m => m !== primary);
        monitors.unshift(primary);

        for (const monitor of monitors) {
            const overlay = host.createClickOverlay(monitor, this.onlyOnPrimary);
            monitor.clickOverlay = overlay;
            this.clickOverlays.push(overlay);
        }

        const finish = (goneSpaces = []) => {
            // GNOME may select a workspace whose monitor was just removed;
            // fall back to the most recent space that kept its monitor.
            const recent = this.mru().filter(s => !goneSpaces.includes(s));
            const activeSpace = recent[0] ?? this.monitors.get(primary) ?? this.activeSpace;
            if (!activeSpace || !activeSpace.monitor)
                return;
            activeSpace.activate(false, false);

            this.selectedSpace = activeSpace;
            this.setMonitors(activeSpace.monitor, activeSpace);
            this.monitors.forEach(space => {
                space.show();
                Utils.actor_raise(space.clip);
            });

            this.spaceContainer.show();
            host.refreshWorkspaceIndicator();
            this.forEach(s => s.setSpaceTopbarElementsVisible());
            host.multimonitorSupport();
        };

        if (this.onlyOnPrimary) {
            this.forEach(space => {
                space.setMonitor(primary);
            });
            this.setMonitors(primary, mru[0]);
            finish();
            return;
        }

        // Schedule targetX restoration before subsequent loops update prevTargetX.
        Utils.later_remove(this._monitorsRestoreLaterId);
        this._monitorsRestoreLaterId = Utils.later_add(Meta.LaterType.IDLE, () => {
            this._monitorsRestoreLaterId = 0;
            const currentSaveState = host?.getSaveState();
            if (!this.signals || !currentSaveState || !Main.layoutManager.primaryMonitor)
                return GLib.SOURCE_REMOVE;
            if (currentSaveState.hasPrevTargetX()) {
                for (const [uuid, targetX] of currentSaveState.prevTargetX) {
                    const space = this.spaceOfUuid(uuid);
                    if (space && space.monitor && space.length > 0 && Number.isFinite(targetX))
                        space.viewportMoveToX(targetX, false);
                }
            }

            currentSaveState.update();

            // Re-run layout to match the updated monitor geometry
            this.forEach(space => space.layout(false));
            return GLib.SOURCE_REMOVE;
        });

        // Recreate any workspaces present in the saved snapshot
        let maxSavedIndex = -1;
        if (saveState?.prevSpaces) {
            for (const s of saveState.prevSpaces.values()) {
                if (Number.isInteger(s?.index) && s.index > maxSavedIndex)
                    maxSavedIndex = s.index;
            }
        }
        const requiredSpaces = Math.max(saveState?.prevSpaces?.size ?? 0, maxSavedIndex + 1);
        const addSpaces = Math.max(0, requiredSpaces - workspaceManager.n_workspaces);
        for (let i = 0; i < addSpaces; i++)
            workspaceManager.append_new_workspace(false, global.get_current_time());
        if (addSpaces > 0)
            mru = this.mru();

        const assignments = resolveMonitorAssignments(monitors, saveState?.prevMonitors, mru);
        for (const { monitor, space } of assignments) {
            this.setMonitors(monitor, space);
            space.setMonitor(monitor);
        }

        // Reassign spaces whose previous monitor was disconnected back to primary
        const monitorGoneSpaces = [];
        this.forEach(space => {
            if (!monitors.includes(space.monitor)) {
                monitorGoneSpaces.push(space);
                space.setMonitor(primary);
            }
        });

        finish(monitorGoneSpaces);
    }

    _restoreWindowWorkspaces(saveState) {
        if (!Main.layoutManager.primaryMonitor || Main.layoutManager.monitors.length === 0)
            return;

        const liveWindows = [];
        for (const metaWindow of global.display.get_tab_list(Meta.TabList.NORMAL_ALL, null)) {
            if (!metaWindow.get_compositor_private())
                continue;
            if (metaWindow.above || metaWindow.minimized ||
                metaWindow.window_type !== Meta.WindowType.NORMAL ||
                isTransient(metaWindow) || isScratch(metaWindow)) {
                continue;
            }
            const ws = metaWindow.get_workspace();
            const currentSpace = ws ? this.spaceOf(ws) : null;
            liveWindows.push({
                id: metaWindow.get_id(),
                window: metaWindow,
                workspaceUuid: currentSpace?.uuid ?? null,
                monitorIndex: metaWindow.get_monitor(),
                onAllWorkspaces: metaWindow.is_on_all_workspaces(),
            });
        }

        const liveSpaces = [...this.values()].map(s => ({
            uuid: s.uuid,
            index: s.index,
            monitorIndex: s.monitor?.index ?? null,
        }));
        const monitorSpaceUuids = new Map();
        for (const [monitor, space] of this.monitors) {
            if (monitor && space?.uuid)
                monitorSpaceUuids.set(monitor.index, space.uuid);
        }

        const moves = resolveWindowWorkspaceTargets({
            liveWindows,
            savedSpaces: saveState?.prevSpaces ?? null,
            liveSpaces,
            monitorSpaceUuids,
            activeSpaceUuid: this.activeSpace?.uuid ?? null,
            onlyOnPrimary: Boolean(this.onlyOnPrimary),
            primaryMonitorIndex: Main.layoutManager.primaryMonitor.index,
            wasWorkspacesOnlyOnPrimary:
                host.getGsettings()?.get_string('restore-workspaces-only-on-primary') === 'true',
        });

        for (const { window: metaWindow, targetSpaceUuid, unstick } of moves) {
            const targetSpace = this.spaceOfUuid(targetSpaceUuid);
            if (!targetSpace)
                continue;
            if (unstick && metaWindow.is_on_all_workspaces()) {
                // Mutter 51 leaves window->on_all_workspaces stale after
                // workspaces-only-on-primary turns false, and unstick() is a no-op
                // when on_all_workspaces_requested is false; stick()+unstick()
                // forces meta_window_update_on_all_workspaces().
                metaWindow.stick();
                metaWindow.unstick();
            }
            if (metaWindow.get_workspace() !== targetSpace.workspace)
                metaWindow.change_workspace(targetSpace.workspace);
            if (targetSpace.monitor && metaWindow.get_monitor() !== targetSpace.monitor.index)
                metaWindow.move_to_monitor(targetSpace.monitor.index);
            metaWindow.foreach_transient(t => {
                if (t.is_on_all_workspaces())
                    return;
                if (t.get_workspace() !== targetSpace.workspace)
                    t.change_workspace(targetSpace.workspace);
                if (targetSpace.monitor && t.get_monitor() !== targetSpace.monitor.index)
                    t.move_to_monitor(targetSpace.monitor.index);
            });
        }
    }

    /**
     * Sets this.monitors map and updates prevMonitors map (for restore).
     */
    setMonitors(monitor, space, save = false) {
        this.monitors.set(monitor, space);
        if (Main.overview.visible)
            OverviewDnd.syncOverviewBackgrounds();
        BlurCompat.syncActiveSpaceForMonitor(monitor.index);
        host.getSaveState().update(save);
    }

    onShellShutdown() {
        Utils.later_remove(this._monitorsRestoreLaterId);
        this._monitorsRestoreLaterId = 0;
        if (this._pendingTracker) {
            this._pendingTracker.destroy();
            this._pendingTracker = null;
        }
        if (this.signals) {
            this.signals.destroy();
            this.signals = null;
        }
        this.forEach(space => {
            if (space.signals)
                space.signals.destroy();
        });
    }

    destroy() {
        this._initDone = false;
        const display = global.display;
        const workspaceManager = global.workspace_manager;
        Utils.later_remove(this._monitorsRestoreLaterId);
        this._monitorsRestoreLaterId = 0;
        if (this._pendingTracker) {
            this._pendingTracker.destroy();
            this._pendingTracker = null;
        }

        for (const overlay of this.clickOverlays)
            overlay.destroy();
        this.clickOverlays = [];
        for (const monitor of Main.layoutManager.monitors)
            delete monitor.clickOverlay;

        display.get_tab_list(Meta.TabList.NORMAL_ALL, null)
            .forEach(metaWindow => {
                const actor = metaWindow.get_compositor_private();
                if (actor)
                    actor.remove_clip();

                if (metaWindow.clone) {
                    metaWindow.clone.destroy();
                    metaWindow.clone = null;
                }

                metaWindow._targetHeight = null;
                metaWindow._targetWidth = null;

                if (actor) {
                    if (
                        metaWindow.get_workspace() === workspaceManager.get_active_workspace() &&
                        !metaWindow.minimized
                    ) {
                        actor.show();
                    } else {
                        actor.hide();
                    }
                }
            });

        if (this.signals) {
            this.signals.destroy();
            this.signals = null;
        }

        for (const [, space] of this)
            this.removeSpace(space);

        this.stack = [];
        this.monitors = null;
        this._selectedSpace = null;
        this.overrideSettings = null;
        this.spaceContainer.destroy();
        this.spaceContainer = null;
    }

    workspacesChanged() {
        const workspaceManager = global.workspace_manager;
        const nWorkspaces = workspaceManager.n_workspaces;

        // Gather all indexed workspaces so destroyed ones are detected without
        // querying their index (which would crash in Mutter).
        const workspaces = {};
        for (let i = 0; i < nWorkspaces; i++) {
            const workspace = workspaceManager.get_workspace_by_index(i);
            workspaces[workspace] = true;
            if (this.spaceOf(workspace) === undefined)
                this.addSpace(workspace);
        }

        let nextUnusedWorkspaceIndex = nWorkspaces;
        for (const [, space] of this) {
            if (workspaces[space.workspace] !== true) {
                this.removeSpace(space);

                // Preserve relative ordering of removed workspaces when resurrected.
                space.settings.set_int('index', nextUnusedWorkspaceIndex);
                nextUnusedWorkspaceIndex++;
            }
        }

        for (const [workspace, space] of this) {
            space.settings.set_int('index', workspace.index());
            Meta.prefs_change_workspace_name(workspace.index(), space.name);
        }
    }

    /**
     * Return true if there are less-than-or-equal-to spaces than monitors.
     */
    lteSpacesThanMonitors(onFalseCallback) {
        const cb = onFalseCallback ?? function (_nSpaces, _nMonitors) { };
        const nSpaces = [...this].length;
        const nMonitors = Main.layoutManager.monitors.length;

        if (nSpaces <= nMonitors)
            cb(nSpaces, nMonitors);
        return nSpaces <= nMonitors;
    }

    switchMonitor(direction, move, warp = true) {
        const display = global.display;
        const focus = display.focus_window;
        const monitor = focusMonitor();
        if (!monitor)
            return;
        const currentSpace = this.monitors.get(monitor);
        const i = display.get_monitor_neighbor_index(monitor.index, direction);
        if (i === -1)
            return;
        const newMonitor = Main.layoutManager.monitors[i];
        if (warp)
            warpPointerToMonitor(newMonitor);
        const space = this.monitors.get(newMonitor);

        if (move && focus) {
            const metaWindow = focus.get_transient_for() || focus;

            if (currentSpace && currentSpace.indexOf(metaWindow) !== -1) {
                currentSpace.removeWindow(metaWindow);
                metaWindow.foreach_transient(t => {
                    currentSpace.removeWindow(t);
                });
            } else {
                metaWindow.move_to_monitor(newMonitor.index);
            }
            metaWindow.foreach_transient(t => {
                t.move_to_monitor(newMonitor.index);
            });
            if (space) {
                metaWindow.change_workspace(space.workspace);
                metaWindow.foreach_transient(t => {
                    space.addFloating(t);
                });
                space.activateWithFocus(focus, false, false);
            } else {
                metaWindow.move_to_monitor(newMonitor.index);
            }
        } else if (space) {
            space.activate(false, false);
        }
    }

    moveToMonitor(direction, backDirection) {
        const display = global.display;
        const monitor = focusMonitor();
        if (!monitor)
            return;
        const i = display.get_monitor_neighbor_index(monitor.index, direction);
        if (i === -1)
            return;

        if (this.lteSpacesThanMonitors(
            (_s, m) => Main.notify(
                'PapelWM (cannot move workspace)',
                `You need at least ${m + 1} workspaces to complete this operation.`
            )
        )) {
            return;
        }

        const numSpaces = [...this].filter(([_monitor, space]) => space?.monitor === monitor).length;
        if (numSpaces <= 1) {
            this.swapMonitor(direction, backDirection);
            return;
        }

        const navFinish = () => host.getNavigator().finish();
        this.selectStackSpace(Meta.MotionDirection.DOWN);
        navFinish();
        this.switchMonitor(direction, false, true);
        this.selectStackSpace(Meta.MotionDirection.DOWN);
        navFinish();

        this.forEach(s => s.setSpaceTopbarElementsVisible(true, { force: true }));
    }

    swapMonitor(direction, backDirection, options = {}) {
        const display = global.display;
        const checkIfLast = options.checkIfLast ?? true;
        const warpIfLast = options.warpIfLast ?? true;

        const monitor = focusMonitor();
        if (!monitor)
            return;
        const i = display.get_monitor_neighbor_index(monitor.index, direction);
        if (i === -1)
            return;

        if (this.lteSpacesThanMonitors(
            (_s, m) => Main.notify(
                'PapelWM (cannot swap workspaces)',
                `You need at least ${m + 1} workspaces to complete this operation.`
            )
        )) {
            return;
        }

        if (checkIfLast) {
            const numSpaces = [...this].filter(([_monitor, space]) => space?.monitor === monitor).length;
            if (numSpaces <= 1) {
                this.switchMonitor(direction, false, false);
                this.swapMonitor(backDirection, direction, {
                    checkIfLast: false,
                    warpIfLast: false,
                });

                this.switchMonitor(direction, false, true);
                return;
            }
        }

        const navFinish = () => host.getNavigator().finish();
        this.selectStackSpace(Meta.MotionDirection.DOWN);
        navFinish();
        this.switchMonitor(direction, false, false);
        this.selectStackSpace(Meta.MotionDirection.DOWN);
        navFinish();
        this.switchMonitor(backDirection, false, false);
        this.selectStackSpace(Meta.MotionDirection.DOWN);
        navFinish();
        this.switchMonitor(direction, false, warpIfLast);

        this.forEach(s => s.setSpaceTopbarElementsVisible(true, { force: true }));
    }

    switchSpace(fromSpace, toSpace, animate = false) {
        WorkspaceNavigation.switchSpace(this, host, fromSpace, toSpace, animate);
    }

    switchWorkspace(wm, fromIndex, toIndex, animate = false) {
        WorkspaceNavigation.switchWorkspace(this, host, wm, fromIndex, toIndex, animate);
    }

    _getOrderedSpaces(monitor) {
        return WorkspaceNavigation.getOrderedSpaces(this, monitor);
    }

    _getOrderedSpacesFromAllMonitors(monitor) {
        return WorkspaceNavigation.getOrderedSpacesFromAllMonitors(this, monitor);
    }

    _animateToSpaceOrdered(toSpace, animate = true, onComplete = null) {
        WorkspaceNavigation.animateToSpaceOrdered(this, host, toSpace, animate, onComplete);
    }

    initWorkspaceSequence() {
        WorkspaceNavigation.initWorkspaceSequence(this, host);
    }

    selectSequenceSpace(direction, move, fromAllMonitors = false) {
        WorkspaceNavigation.selectSequenceSpace(this, host, direction, move, fromAllMonitors);
    }

    initWorkspaceStack() {
        WorkspaceNavigation.initWorkspaceStack(this, host);
    }

    selectStackSpace(direction, move) {
        WorkspaceNavigation.selectStackSpace(this, host, direction, move);
    }

    animateToSpace(to, from, animate = true, callback) {
        WorkspaceNavigation.animateToSpace(this, host, to, from, animate, callback);
    }

    addSpace(workspace) {
        const space = new Space(workspace, this.spaceContainer, this._initDone);
        this.set(workspace, space);
        this.stack.push(space);
        if (Main.overview.visible)
            OverviewDnd.syncSpaceBackground(space);
    }

    removeSpace(space) {
        if (this.monitors) {
            for (const [monitor, mappedSpace] of [...this.monitors.entries()]) {
                if (mappedSpace === space)
                    this.monitors.delete(monitor);
            }
        }
        this.delete(space.workspace);
        this.stack.splice(this.stack.indexOf(space), 1);
        space.destroy();
    }

    spaceOfWindow(metaWindow) {
        return this.get(metaWindow.get_workspace());
    }

    /**
     * @param {Meta.Workspace} workspace
     * @returns {Space}
     */
    spaceOf(workspace) {
        return this.get(workspace);
    }

    /**
     * Returns the space by its workspace index value.
     */
    spaceOfIndex(workspaceIndex) {
        const workspace = [...this.keys()].find(w => workspaceIndex === w.index());
        return this.spaceOf(workspace);
    }

    /**
     * Returns the space of a specific uuid.
     */
    spaceOfUuid(uuid) {
        return [...this.values()].find(s => uuid === s.uuid);
    }

    get selectedSpace() {
        return this._selectedSpace ?? this.activeSpace;
    }

    set selectedSpace(space) {
        this._selectedSpace = space;
    }

    /**
     * Returns the currently active Meta.Workspace.
     */
    get activeWorkspace() {
        return global.workspace_manager.get_active_workspace();
    }

    /**
     * Returns the index of the currently active Meta.Workspace.
     */
    get activeWorkspaceIndex() {
        return global.workspace_manager.get_active_workspace_index();
    }

    /**
     * Returns true if `workspace` is the currently active Meta.Workspace.
     * @param {Meta.Workspace} workspace
     * @returns {boolean}
     */
    isActiveWorkspace(workspace) {
        return Boolean(workspace && workspace === this.activeWorkspace);
    }

    /**
     * Returns true if `space` is currently mapped onto a monitor.
     * @param {Space} space
     * @returns {boolean}
     */
    isSpaceVisible(space) {
        return Boolean(space?.monitor && this.monitors?.get(space.monitor) === space);
    }

    /**
     * Returns the Space currently displayed on the monitor with `monitorIndex`.
     * @param {number} monitorIndex
     * @returns {Space | null}
     */
    getVisibleSpaceForMonitorIndex(monitorIndex) {
        if (!this.monitors)
            return null;
        for (const [monitor, space] of this.monitors) {
            if (monitor.index === monitorIndex)
                return space;
        }
        return null;
    }

    /**
     * Returns the currently active space.
     */
    get activeSpace() {
        return this.spaceOf(this.activeWorkspace);
    }

    /**
     * Returns true if the space is the currently active space.
     * @param {Space} space
     * @returns {boolean}
     */
    isActiveSpace(space) {
        return space === this.activeSpace;
    }

    /**
     * Return an array of Space's ordered in most recently used order.
     */
    mru() {
        const workspaceManager = global.workspace_manager;
        const display = global.display;
        const seen = new Map();
        const out = [];
        const active = workspaceManager.get_active_workspace();
        out.push(this.get(active));
        seen.set(active, true);

        display.get_tab_list(Meta.TabList.NORMAL_ALL, null)
            .forEach(metaWindow => {
                const workspace = metaWindow.get_workspace();
                if (!seen.get(workspace)) {
                    out.push(this.get(workspace));
                    seen.set(workspace, true);
                }
            });

        const workspaces = workspaceManager.get_n_workspaces();
        for (let i = 0; i < workspaces; i++) {
            const workspace = workspaceManager.get_workspace_by_index(i);
            if (!seen.get(workspace)) {
                out.push(this.get(workspace));
                seen.set(workspace, true);
            }
        }

        return out;
    }

    hasPendingCreation(metaWindow) {
        return this._pendingTracker.hasPendingCreation(metaWindow);
    }

    cancelPendingCreation(metaWindow) {
        this._pendingTracker.cancelPendingCreation(metaWindow);
    }

    consumeUninsertedOverviewWindows() {
        return this._pendingTracker.consumeUninsertedOverviewWindows();
    }

    handleOverviewPendingWindow(metaWindow) {
        this._pendingTracker.handleOverviewPendingWindow(metaWindow);
    }

    scheduleOverviewWindowInsertion(metaWindow) {
        this._pendingTracker.scheduleOverviewWindowInsertion(metaWindow);
    }

    window_created(metaWindow) {
        this._pendingTracker.handleWindowCreated(metaWindow);
    }
};
addSignalMethods(Spaces.prototype);
