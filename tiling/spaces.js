import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import * as Utils from '../core/utils.js';
import { Easer } from '../core/utils.js';
import { addSignalMethods } from '../core/signals.js';
import * as WindowState from '../core/windowState.js';
import { NIRI_PRESETS } from '../niri/animator.js';
import * as OverviewDnd from '../overview/overviewDnd.js';
import {
    PreviewMode,
    StackPositions,
    getMonitorScaleFactor,
    snapToPhysicalPixel,
} from './constants.js';
import { focusMonitor, ensureViewport } from './viewport.js';
import { takeWindow } from './windowCommands.js';
import {
    registerWindow,
    allocateClone,
    removePaperWMFlags,
    addPositionHandler,
    addResizeHandler,
    insertWindow,
    grabBegin,
    grabEnd,
    animateWindow,
} from './windowLifecycle.js';
import { Space } from './space.js';

let host = null;

/**
 * Inject runtime host callbacks from `tiling/tiling.js`.
 * @param {{
 *   getSpaces: () => Spaces | null,
 *   getInPreview: () => number,
 *   setInPreview: (mode: number) => void,
 *   getInGrab: () => object | boolean | null,
 *   getBackgroundGroup: () => Clutter.Actor | null,
 *   getDisplayConfig: () => Utils.DisplayConfig | null,
 *   getSaveState: () => SaveState | null,
 *   getSignals: () => Utils.Signals | null,
 *   setMonitorChangeTimeout: (timeout: number | null) => void,
 *   clearMonitorChangeTimeout: () => void,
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
 * Saves current state for controlled restarts of PaperWM.
 */
export class SaveState {
    constructor() {
        this.prevMonitors = new Map();
        this.prevSpaces = new Map();
        this.prevTargetX = new Map();
    }

    hasPrevMonitors() {
        return this.prevMonitors?.size > 0;
    }

    hasPrevSpaces() {
        return this.prevSpaces?.size > 0;
    }

    hasPrevTargetX() {
        return this.prevTargetX?.size > 0;
    }

    getPrevSpaceByUUID(uuid) {
        return [...this.prevSpaces.values()].find(s => uuid === s.uuid);
    }

    /**
     * Updates save state based on current monitors, spaces, and layouts.
     */
    update(save = true) {
        const spaces = host?.getSpaces();
        if (!save || !spaces) {
            return;
        }

        /**
         * For monitors, since these are upgraded with "connector" field,
         * which we delete on disable. Beefore we delete this field, we want
         * a copy on connector (and index) to restore space to monitor.
         */
        if (spaces?.monitors) {
            for (let [monitor, space] of spaces.monitors) {
                this.prevMonitors.set(monitor.connector, space.index);
            }
        }

        // store space targetx values
        this.prevTargetX = new Map();
        spaces.forEach(s => {
            if (s.getWindows().length > 0 && s.targetX !== 0) {
                this.prevTargetX.set(s.uuid, s.targetX);
            }
        });

        // save spaces (for window restore)
        this.prevSpaces = new Map(spaces);
    }

    /**
     * Prepares state for restoring on next enable.
     */
    prepare() {
        const spaces = host?.getSpaces();
        if (!spaces) {
            return;
        }
        spaces.forEach(space => {
            let windows = space.getWindows();
            let selected = windows.indexOf(space.selectedWindow);
            if (selected === -1)
                return;
            // Stack windows correctly for controlled restarts
            for (let i = selected; i < windows.length; i++) {
                windows[i].lower();
            }
            for (let i = selected; i >= 0; i--) {
                windows[i].lower();
            }
        });
    }

    clear() {
        this.prevMonitors.clear();
        this.prevSpaces.clear();
        this.prevTargetX.clear();
    }
}

/**
   A `Map` to store all `Spaces`'s, indexed by the corresponding workspace.
*/
export const Spaces = class Spaces extends Map {
    // Fix for eg. space.map, see https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Classes#Species
    static get [Symbol.species]() { return Map; }
    constructor() {
        super();
        const workspaceManager = global.workspace_manager;
        this._initDone = false;
        this.monitors = new Map();
        this.clickOverlays = [];
        this._pendingCreatedWindows = new Map();
        this.signals = new Utils.Signals();
        this.stack = [];
        let spaceContainer = new Clutter.Actor({ name: 'spaceContainer' });
        spaceContainer.hide();
        this.spaceContainer = spaceContainer;
        this.space_defaultAnimation = true;
        this.space_paperwmAnimation = false;

        host.getBackgroundGroup().add_child(this.spaceContainer);

        // Hook up existing workspaces
        for (let i = 0; i < workspaceManager.n_workspaces; i++) {
            let workspace = workspaceManager.get_workspace_by_index(i);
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

        // Monitors aren't set up properly on `enable`, so we need it enable here.
        this.monitorsChanged();
        this.signals.connect(Main.layoutManager, 'monitors-changed', () => {
            host.getDisplayConfig().upgradeGnomeMonitors(() => this.monitorsChanged());
        });

        this.signals.connect(display, 'window-created',
            (_display, metaWindow, _user_data) => this.window_created(metaWindow));

        this.signals.connect(global.window_manager, 'map', (_wm, actor) => {
            const metaWindow = actor?.get_meta_window();
            if (metaWindow && Main.overview.visible && !Main.overview.closing)
                this.scheduleOverviewWindowInsertion(metaWindow);
        });

        this.signals.connect(Main.overview, 'showing', () => {
            for (const metaWindow of [...this._pendingCreatedWindows.keys()]) {
                if (!WindowState.isStabilizing(metaWindow))
                    this.handleOverviewPendingWindow(metaWindow);
            }
        });

        this.signals.connect(Main.overview, 'hidden', () => {
            const laters = global.compositor.get_laters();
            for (const [metaWindow, rec] of this._pendingCreatedWindows) {
                if (!rec.inserted) {
                    if (rec.laterId) {
                        laters.remove(rec.laterId);
                        rec.laterId = 0;
                    }
                    WindowState.setOverviewPending(metaWindow, false);
                }
            }
        });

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
                // remove flags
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
            "touch-event",
            host.getHorizontalTouchScroll().bind(this.activeSpace)
        );

        this.stack = this.mru();
    }

    syncExistingWindowsToOverview() {
        if (!Main.overview.visible || Main.overview.closing)
            return;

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
       The monitors-changed signal can trigger _many_ times when
       connection/disconnecting monitors.

       Monitors are now upgraded via a dbus proxy connector which upgrades
       Main.layoutManager.monitors with a "connector" property (e.g "eDP-1")
       which is more stable for restoring monitor layouts.
     */
    monitorsChanged() {
        const workspaceManager = global.workspace_manager;
        this.onlyOnPrimary = this.overrideSettings.get_boolean('workspaces-only-on-primary');
        this.monitors = new Map();

        // can be called async (after delay) on disable - use activeSpace as check
        if (!this.activeSpace) {
            return;
        }

        this.activeSpace.getWindows().forEach(w => {
            animateWindow(w);
        });

        this.spaceContainer.set_size(global.screen_width, global.screen_height);

        for (let overlay of this.clickOverlays) {
            overlay.destroy();
        }
        this.clickOverlays = [];
        let mru = this.mru();

        let primary = Main.layoutManager.primaryMonitor;
        if (!primary) {
            // setup periodic timout to call layout on all spaces 5 times (1 second apart)
            const timeout = Utils.periodic_timeout({
                count: 5,
                init: () => {
                    host?.clearMonitorChangeTimeout();
                },
                callback: () => {
                    this?.forEach(s => s.layout());
                },
                onContinue: called => {
                    console.warn(`MONITORS_CHANGED: no primary monitor - 'layout' on spaces call ${called}`);
                },
                onComplete: () => {
                    host?.setMonitorChangeTimeout(null);
                },
            });
            host.setMonitorChangeTimeout(timeout);
            return;
        }

        // get monitors but ensure primary monitor is first
        let monitors = Main.layoutManager.monitors.filter(m => m !== primary);
        monitors.unshift(primary);

        for (let monitor of monitors) {
            let overlay = host.createClickOverlay(monitor, this.onlyOnPrimary);
            monitor.clickOverlay = overlay;
            this.clickOverlays.push(overlay);
        }

        let finish = (goneSpaces = []) => {
            /**
             * Gnome may select a workspace that just had it monitor removed (gone).
             * This this case find the next most recent space that's maintained it's
             * monitor, and select that.
             */
            let recent = this.mru().filter(s => !goneSpaces.includes(s));
            let activeSpace = recent?.[0] ?? this.monitors.get(primary);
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

        /**
         * Schedule to restore space targetX after this.  Needs to be
         * scheduled before other loops since prevTargetX will be
         * updated after this.
         */
        Utils.later_remove(this._monitorsRestoreLaterId);
        this._monitorsRestoreLaterId = Utils.later_add(Meta.LaterType.IDLE, () => {
            this._monitorsRestoreLaterId = 0;
            const saveState = host?.getSaveState();
            if (!this.signals || !saveState)
                return GLib.SOURCE_REMOVE;
            if (saveState.hasPrevTargetX()) {
                for (let [uuid, targetX] of saveState.prevTargetX) {
                    let space = this.spaceOfUuid(uuid);
                    if (space && Number.isFinite(targetX)) {
                        space.viewportMoveToX(targetX, false);
                    }
                }
            }

            // save restore state after restored previous targetX's
            saveState.update();

            // run layout on spaces after monitor to ensure windows layout is correct
            this.forEach(space => space.layout(false));
            return GLib.SOURCE_REMOVE;
        });

        const saveState = host.getSaveState();

        // add any new / need workspaces that were present from prev state
        let prevNSpaces = saveState?.prevSpaces?.size ?? 0;
        let addSpaces = Math.max(0, prevNSpaces - workspaceManager.n_workspaces);
        for (let i = 0; i < addSpaces; i++) {
            workspaceManager.append_new_workspace(false, global.get_current_time());
        }

        // Persist as many monitors as possible
        let indexTracker = [];
        if (saveState.hasPrevMonitors()) {
            for (let monitor of monitors) {
                // if processed spaceIndex, skip
                let spaceIndex = saveState.prevMonitors.get(monitor.connector);
                if (indexTracker.includes(spaceIndex)) {
                    continue;
                }
                indexTracker.push(spaceIndex);

                let space = this.spaceOfIndex(spaceIndex);
                if (space) {
                    this.setMonitors(monitor, space);
                    space.setMonitor(monitor);
                    mru = mru.filter(s => s !== space);
                }
            }
        }

        // Populate any remaining monitors
        for (let monitor of monitors) {
            if (this.monitors.get(monitor) === undefined) {
                let space = mru[0];
                if (space === undefined) {
                    continue;
                }
                this.setMonitors(monitor, space);
                space.setMonitor(monitor);
                mru = mru.slice(1);
            }
        }

        /**
         * Reset spaces where their monitors no longer exist.
         * These spaces should be be restored.  We'll track
         * which spaces have their monitor gone.
         */
        let monitorGoneSpaces = [];
        this.forEach(space => {
            if (!monitors.includes(space.monitor)) {
                monitorGoneSpaces.push(space);
                space.setMonitor(primary);
            }
        });

        finish(monitorGoneSpaces);
    }

    /**
     * Sets this.monitors map and updates prevMonitors map (for restore).
     */
    setMonitors(monitor, space, save = false) {
        this.monitors.set(monitor, space);
        host.getSaveState().update(save);
    }

    _updateMonitor() {
        let monitorSpaces = this._getOrderedSpaces(this.selectedSpace.monitor);
        let currentMonitor = this.selectedSpace.monitor;
        monitorSpaces.forEach((space, _i) => {
            space.setMonitor(currentMonitor);
        });
    }

    destroy() {
        this._initDone = false;
        const display = global.display;
        const workspaceManager = global.workspace_manager;
        Utils.later_remove(this._monitorsRestoreLaterId);
        this._monitorsRestoreLaterId = 0;
        for (const metaWindow of [...this._pendingCreatedWindows.keys()])
            this.cancelPendingCreation(metaWindow);
        this._pendingCreatedWindows.clear();

        for (let overlay of this.clickOverlays) {
            overlay.destroy();
        }
        this.clickOverlays = [];
        for (let monitor of Main.layoutManager.monitors) {
            delete monitor.clickOverlay;
        }

        display.get_tab_list(Meta.TabList.NORMAL_ALL, null)
            .forEach(metaWindow => {
                let actor = metaWindow.get_compositor_private();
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
                    }
                    else {
                        actor.hide();
                    }
                }
            });

        this.signals.destroy();
        this.signals = null;

        // remove spaces
        for (let [, space] of this) {
            this.removeSpace(space);
        }

        this.stack = [];
        this.monitors = null;
        this._selectedSpace = null;
        this.overrideSettings = null;
        this.spaceContainer.destroy();
        this.spaceContainer = null;
    }

    workspacesChanged() {
        const workspaceManager = global.workspace_manager;
        let nWorkspaces = workspaceManager.n_workspaces;

        // Identifying destroyed workspaces is rather bothersome,
        // as it will for example report having windows,
        // but will crash when looking at the workspace index

        // Gather all indexed workspaces for easy comparison
        let workspaces = {};
        for (let i = 0; i < nWorkspaces; i++) {
            let workspace = workspaceManager.get_workspace_by_index(i);
            workspaces[workspace] = true;
            if (this.spaceOf(workspace) === undefined) {
                this.addSpace(workspace);
            }
        }

        let nextUnusedWorkspaceIndex = nWorkspaces;
        for (let [, space] of this) {
            if (workspaces[space.workspace] !== true) {
                this.removeSpace(space);

                // Maps in javascript (and thus Spaces) remember insertion order
                // so the workspaces are sorted by index. The relative ordering
                // of the removed workspaces will thus be preserved when resurrected.
                space.settings.set_int('index', nextUnusedWorkspaceIndex);
                nextUnusedWorkspaceIndex++;
            }
        }

        // Ensure the live spaces have correct indices
        for (let [workspace, space] of this) {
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

        if (nSpaces <= nMonitors) {
            cb(nSpaces, nMonitors);
        }
        return nSpaces <= nMonitors;
    }

    switchMonitor(direction, move, warp = true) {
        const display = global.display;
        let focus = display.focus_window;
        let monitor = focusMonitor();
        let currentSpace = this.monitors.get(monitor);
        let i = display.get_monitor_neighbor_index(monitor.index, direction);
        if (i === -1)
            return;
        let newMonitor = Main.layoutManager.monitors[i];
        if (warp) {
            Utils.warpPointerToMonitor(newMonitor);
        }
        let space = this.monitors.get(newMonitor);

        if (move && focus) {
            let metaWindow = focus.get_transient_for() || focus;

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
        } else {
            space.activate(false, false);
        }
    }

    moveToMonitor(direction, backDirection) {
        const display = global.display;
        const monitor = focusMonitor();
        const i = display.get_monitor_neighbor_index(monitor.index, direction);
        if (i === -1)
            return;

        if (this.lteSpacesThanMonitors(
            (s, m) => Main.notify(
                `PapelWM (cannot move workspace)`,
                `You need at least ${m + 1} workspaces to complete this operation.`
            )
        )) {
            return;
        }

        // check how many spaces are on this monitor
        const numSpaces = [...this].filter(([_monitor, space]) => space?.monitor === monitor).length;
        // if last space on this monitor, then swap
        if (numSpaces <= 1) {
            this.swapMonitor(direction, backDirection);
            return;
        }

        let navFinish = () => host.getNavigator().finish();
        // action on current monitor
        this.selectStackSpace(Meta.MotionDirection.DOWN);
        navFinish();
        // switch to target monitor and action mru
        this.switchMonitor(direction, false, true);
        this.selectStackSpace(Meta.MotionDirection.DOWN);
        navFinish();

        // ensure after swapping that the space elements are shown correctly
        this.forEach(s => s.setSpaceTopbarElementsVisible(true, { force: true }));
    }

    swapMonitor(direction, backDirection, options = {}) {
        const display = global.display;
        const checkIfLast = options.checkIfLast ?? true;
        const warpIfLast = options.warpIfLast ?? true;

        const monitor = focusMonitor();
        const i = display.get_monitor_neighbor_index(monitor.index, direction);
        if (i === -1)
            return;

        if (this.lteSpacesThanMonitors(
            (s, m) => Main.notify(
                `PapelWM (cannot swap workspaces)`,
                `You need at least ${m + 1} workspaces to complete this operation.`
            )
        )) {
            return;
        }

        if (checkIfLast) {
            // check how many spaces are on this monitor
            const numSpaces = [...this].filter(([_monitor, space]) => space?.monitor === monitor).length;
            // if last space on this monitor, then swap
            if (numSpaces <= 1) {
                // focus other monitor for a switchback
                this.switchMonitor(direction, false, false);
                this.swapMonitor(backDirection, direction, {
                    checkIfLast: false,
                    warpIfLast: false,
                });

                // now switch monitor with warp since we back-flipped
                this.switchMonitor(direction, false, true);
                return;
            }
        }

        let navFinish = () => host.getNavigator().finish();
        // action on current monitor
        this.selectStackSpace(Meta.MotionDirection.DOWN);
        navFinish();
        // switch to target monitor and action mru
        this.switchMonitor(direction, false, false);
        this.selectStackSpace(Meta.MotionDirection.DOWN);
        navFinish();
        // switch back to orig monitor and action mru
        this.switchMonitor(backDirection, false, false);
        this.selectStackSpace(Meta.MotionDirection.DOWN);
        navFinish();
        // final switch with warp
        this.switchMonitor(direction, false, warpIfLast);

        // ensure after swapping that the space elements are shown correctly
        this.forEach(s => s.setSpaceTopbarElementsVisible(true, { force: true }));
    }

    switchSpace(fromSpace, toSpace, animate = false) {
        const fromId = fromSpace?.index;
        const toId = toSpace?.index;
        if (!fromSpace || !toSpace) {
            return;
        }
        this.switchWorkspace(null, fromId, toId, animate);
    }

    switchWorkspace(wm, fromIndex, toIndex, animate = false) {
        const workspaceManager = global.workspace_manager;
        /**
         * disable swipetrackers on workspace switch to avoid gesture confusion
         * see https://github.com/paperwm/PaperWM/issues/682
         */
        if (host.isGestureEnabled()) {
            // if in overview exit -> overview will disable swipetrackers when done
            if (!Main.overview.visible) {
                host.setSwipeTrackersEnabled(false);
            }
        }

        let to = workspaceManager.get_workspace_by_index(toIndex);
        let from = workspaceManager.get_workspace_by_index(fromIndex);
        let toSpace = this.spaceOf(to);
        let fromSpace = this.spaceOf(from);

        const inGrab = host.getInGrab();
        if (inGrab && inGrab.window) {
            inGrab.window.change_workspace(toSpace.workspace);
        }

        for (let metaWindow of toSpace.getWindows()) {
            // Make sure all windows belong to the correct workspace.
            // Note: The 'switch-workspace' signal (this method) runs before mutter decides on focus window.
            // This simplifies other code moving windows between workspaces.
            // Eg.: The DnD-window defer changing its workspace until the workspace actually is activated.
            //      This ensures the DnD window keep focus the whole time.
            metaWindow.change_workspace(toSpace.workspace);
        }

        if (host.getInPreview() === PreviewMode.NONE &&
            toSpace.monitor === fromSpace.monitor) {
            // Only start an animation if we're moving between workspaces on the
            // same monitor
            this.initWorkspaceSequence();
        } else {
            this.selectedSpace.setMonitor(this.selectedSpace.monitor);
        }

        this.stack = this.stack.filter(s => s !== toSpace);
        this.stack = [toSpace, ...this.stack];

        let monitor = toSpace.monitor;
        this.setMonitors(monitor, toSpace, true);

        this.forEach(s => s.setSpaceTopbarElementsVisible());
        let doAnimate = animate || this.space_paperwmAnimation;
        this.animateToSpace(
            toSpace,
            fromSpace,
            doAnimate);

        // Update panel to handle target workspace
        const signals = host.getSignals();
        signals.disconnect(Main.panel, this.touchSignal);
        this.touchSignal = signals.connect(
            Main.panel,
            "touch-event",
            host.getHorizontalTouchScroll().bind(toSpace)
        );

        host.setInPreview(PreviewMode.NONE);
    }

    _getOrderedSpaces(monitor) {
        const workspaceManager = global.workspace_manager;
        let nWorkspaces = workspaceManager.n_workspaces;
        let out = [];
        for (let i = 0; i < nWorkspaces; i++) {
            let space = this.spaceOf(workspaceManager.get_workspace_by_index(i));

            if (space.monitor === monitor) {
                out.push(space);
                continue;
            }

            // include workspace if it is the current one
            // or if it is empty and not active on another monitor
            if (space.length === 0 &&
                this.monitors.get(space.monitor) !== space) {
                out.push(space);
                continue;
            }
        }
        return out;
    }

    _getOrderedSpacesFromAllMonitors(monitor) {
        const workspaceManager = global.workspace_manager;
        let nWorkspaces = workspaceManager.n_workspaces;
        let out = [];
        for (let i = 0; i < nWorkspaces; i++) {
            let space = this.spaceOf(workspaceManager.get_workspace_by_index(i));
            if (this.monitors.get(space.monitor) !== space || space.monitor === monitor) {
                // include workspace if it is the current one
                // or if it is not active on another monitor
                out.push(space);
            }
        }
        return out;
    }

    _animateToSpaceOrdered(toSpace, animate = true, onComplete = null) {
        // Always show the topbar when using the workspace stack
        host.fixTopBar();

        toSpace = toSpace || this.selectedSpace;
        let monitorSpaces = this._getOrderedSpaces(toSpace.monitor);

        let currentMonitor = toSpace.monitor;
        this.selectedSpace = toSpace;

        const scale = 1;
        const padding_percentage = 4;
        const to = monitorSpaces.indexOf(toSpace);
        const scaleFactor = getMonitorScaleFactor(currentMonitor, Main.layoutManager.monitors);
        let completionAttached = false;

        monitorSpaces.forEach((space, i) => {
            space.setMonitor(currentMonitor);
            space.startAnimate();

            Easer.removeEase(space.border);
            space.border.opacity = 255;
            space.border.show();

            space.show();

            let padding = (space.height * scale / 100) * padding_percentage;
            let y = snapToPhysicalPixel(((space.height + padding) * (i - to)) * scale, scaleFactor);
            if (animate) {
                const isTarget = space === toSpace && Boolean(onComplete);
                if (isTarget)
                    completionAttached = true;
                Easer.springTo(space.actor, {
                    y, scale_y: scale, scale_x: scale,
                }, NIRI_PRESETS.workspaceSwitch, {
                    snapToPixel: true,
                    scaleFactor,
                    onComplete: isTarget ? onComplete : undefined,
                });
            } else {
                // Remove any lingering onComplete handlers from animateToSpace
                Easer.removeEase(space.actor);

                space.actor.y = y;
                space.actor.scale_y = scale;
                space.actor.scale_x = scale;
            }

            let selected = space.selectedWindow;
            if (selected && selected.fullscreen && space !== toSpace) {
                selected.clone.y = Main.panel.height + Settings.prefs.vertical_margin;
            }
        });

        if (!completionAttached)
            onComplete?.();
    }

    initWorkspaceSequence() {
        if (host.getInPreview()) {
            return;
        }
        host.setInPreview(PreviewMode.SEQUENTIAL);

        if (Main.panel.statusArea.appMenu) {
            Main.panel.statusArea.appMenu.container.hide();
        }

        this.forEach(s => s.setSpaceTopbarElementsVisible(true));
        this._animateToSpaceOrdered(this.selectedSpace, false);

        let selected = this.selectedSpace.selectedWindow;
        if (selected && selected.fullscreen) {
            Easer.addEase(selected.clone, {
                y: Main.panel.height + Settings.prefs.vertical_margin,
                time: Settings.prefs.animation_time,
            });
        }
    }

    selectSequenceSpace(direction, move, fromAllMonitors = false) {
        // if in stack preview do not run sequence preview
        if (host.getInPreview() === PreviewMode.STACK) {
            return;
        }

        let currentSpace = this.activeSpace;
        let monitorSpaces;
        if (fromAllMonitors) {
            monitorSpaces = this._getOrderedSpacesFromAllMonitors(currentSpace.monitor);
        } else {
            monitorSpaces = this._getOrderedSpaces(currentSpace.monitor);
        }

        let from = monitorSpaces.indexOf(this.selectedSpace);
        let newSpace = this.selectedSpace;
        let to = from;

        if (move && this.selectedSpace.selectedWindow) {
            const navigator = host.getNavigator();
            if (!navigator._moving ||
                (Array.isArray(navigator._moving) && navigator._moving.length === 0)) {
                takeWindow(this.selectedSpace.selectedWindow,
                    this.selectedSpace,
                    { navigator });
            }
        }

        if (direction === Meta.MotionDirection.DOWN) {
            to = from + 1;
        }
        else {
            to = from - 1;
        }

        if (to < 0 || to >= monitorSpaces.length) {
            return;
        }

        if (to === from && Easer.isEasing(newSpace.actor)) {
            return;
        }

        if (!host.getInPreview()) {
            this.initWorkspaceSequence();
        }

        newSpace = monitorSpaces[to];
        this.selectedSpace = newSpace;

        // if active (source space) is panelMonitor update indicator
        if (currentSpace.monitor === host.getPanelMonitor()) {
            host.updateWorkspaceIndicator(newSpace.index);
        }

        const scale = 0.825;
        const padding_percentage = 4;
        let last = monitorSpaces.length - 1;
        monitorSpaces.forEach((space, i) => {
            // need to set monitor here so it shows up during selection, when it
            // was previously on another monitor
            space.setMonitor(currentSpace.monitor, false, { commit: false });

            let padding = (space.height * scale / 100) * padding_percentage;
            let center = (space.height - (space.height * scale)) / 2;
            let space_y;
            if (to === 0) {
                space_y = padding + (space.height + padding) * (i - to) * scale;
            } else if (to === last) {
                space_y = (center * 2 - padding) + (space.height + padding) * (i - to) * scale;
            } else {
                space_y = center + (space.height + padding) * (i - to) * scale;
            }

            space.show();
            Easer.addEase(space.actor, {
                y: space_y,
                time: Settings.prefs.animation_time,
                scale_x: scale,
                scale_y: scale,
                niriPreset: NIRI_PRESETS.workspaceSwitch,
            });
        });
    }

    initWorkspaceStack() {
        if (host.getInPreview()) {
            return;
        }

        host.setInPreview(PreviewMode.STACK);

        // Always show the topbar when using the workspace stack
        host.fixTopBar();
        const scale = 0.9;
        let space = this.activeSpace;
        let mru = [...this.stack];
        this.monitors.forEach(s => mru.splice(mru.indexOf(s), 1));
        mru = [space, ...mru];

        if (Main.panel.statusArea.appMenu)
            Main.panel.statusArea.appMenu.container.hide();
        let monitor = space.monitor;
        this.selectedSpace = space;

        this.forEach(s => s.setSpaceTopbarElementsVisible(true));
        let cloneParent = space.clip.get_parent();
        mru.forEach((s, i) => {
            s.startAnimate();

            if (s.length !== 0) {
                let scaleX = monitor.width / s.width;
                let scaleY = monitor.height / s.height;
                s.clip.set_scale(scaleX, scaleY);
                s.clip.set_position(monitor.x, monitor.y);
            } else {
                s.setMonitor(monitor);
            }

            Easer.removeEase(s.border);
            s.border.opacity = 255;
            s.border.show();

            let h;
            if (i === 0) {
                h = 0;
                s.show();
            } else if (i === 1) {
                h = StackPositions.up;
                s.show();
            } else if (i === 2) {
                h = StackPositions.top;
                s.show();
            } else {
                h = StackPositions.top;
                s.hide();
            }

            s.actor.set_position(0, s.height * h);

            s.actor.scale_y = scale - i * 0.01;
            s.actor.scale_x = scale - i * 0.01;

            // Remove any lingering onComplete handlers from animateToSpace
            Easer.removeEase(s.actor);

            if (mru[i - 1] === undefined) {
                return;
            }
            let child = s.clip;
            let sibling = mru[i - 1].clip;
            child !== sibling && cloneParent.set_child_below_sibling(child, sibling);
            let selected = s.selectedWindow;
            if (selected && selected.fullscreen) {
                selected.clone.y = Main.panel.height + Settings.prefs.vertical_margin;
            }
        });

        space.actor.scale_y = 1;
        space.actor.scale_x = 1;

        let selected = space.selectedWindow;
        if (selected && selected.fullscreen) {
            Easer.addEase(selected.clone, {
                y: Main.panel.height + Settings.prefs.vertical_margin,
                time: Settings.prefs.animation_time,
            });
        }
    }

    selectStackSpace(direction, move) {
        // if in sequence preview do not run stack preview
        if (host.getInPreview() === PreviewMode.SEQUENTIAL) {
            return;
        }

        const scale = 0.9;
        let space = this.activeSpace;
        let mru = [...this.stack];

        this.monitors.forEach(s => mru.splice(mru.indexOf(s), 1));
        mru = [space, ...mru];

        if (!host.getInPreview()) {
            this.initWorkspaceStack();
        }

        let from = mru.indexOf(this.selectedSpace);
        let newSpace = this.selectedSpace;
        let to = from;
        if (move && this.selectedSpace.selectedWindow) {
            takeWindow(this.selectedSpace.selectedWindow,
                this.selectedSpace,
                { navigator: host.getNavigator() });
        }

        if (direction === Meta.MotionDirection.DOWN)
            to = from + 1;
        else
            to = from - 1;

        // wrap around workspaces
        if (to < 0) {
            to = mru.length - 1;
        }
        else if (to >= mru.length) {
            to = 0;
        }

        if (to === from && Easer.isEasing(newSpace.actor)) {
            return;
        }

        newSpace = mru[to];
        this.selectedSpace = newSpace;

        // if active (source space) is panelMonitor update indicator
        if (space.monitor === host.getPanelMonitor()) {
            host.updateWorkspaceIndicator(newSpace.index);
        }

        mru.forEach((s, i) => {
            let actor = s.actor;
            let h, onComplete = () => { };
            if (to === i)
                h = StackPositions.selected;
            else if (to + 1 === i)
                h = StackPositions.up;
            else if (to - 1 === i)
                h = StackPositions.down;
            else if (i > to)
                h = StackPositions.top;
            else if (i < to)
                h = StackPositions.bottom;

            if (Math.abs(i - to) > 2) {
                onComplete = () => {
                    s.hide();
                };
            } else {
                s.show();
            }
            Easer.addEase(actor,
                {
                    y: h * s.height,
                    time: Settings.prefs.animation_time,
                    scale_x: scale + (to - i) * 0.01,
                    scale_y: scale + (to - i) * 0.01,
                    niriPreset: NIRI_PRESETS.workspaceSwitch,
                    onComplete,
                });
        });
    }

    animateToSpace(to, from, animate = true, callback) {
        let currentPreviewMode = host.getInPreview();
        host.setInPreview(PreviewMode.NONE);

        host.updateWorkspaceIndicator(to.index);
        if (to.hasTopBar) {
            if (to.showPositionBar) {
                host.setTopbarNoBackgroundStyle();
            } else {
                host.setTopbarTransparentStyle();
            }
        }

        this.selectedSpace = to;
        to.show();
        let selected = to.selectedWindow;
        if (selected)
            ensureViewport(selected, to);

        if (from) {
            from.startAnimate();
        }

        let visible = new Map();
        for (let [, space] of this.monitors) {
            visible.set(space, true);
        }

        let time = animate ? Settings.prefs.animation_time : 0;
        let onComplete = () => {
            // Hide any spaces that aren't visible This
            // avoids a nasty preformance degregration in some
            // cases
            for (const space of this.values()) {
                if (!visible.get(space)) {
                    space.hide();
                }
            }

            to.border.hide();
            to.border.opacity = 255;
            Utils.actor_raise(to.clip);

            // Ensures window clones are clickable after switching monitors.
            // Originally X11-only but also needed on Wayland for proper
            // input handling after space switches.
            to.startAnimate();

            to.moveDone();
            if (callback) {
                callback();
            }
        };

        if (currentPreviewMode === PreviewMode.SEQUENTIAL) {
            this._animateToSpaceOrdered(to, animate, onComplete);
            return;
        }

        this._updateMonitor();
        Easer.addEase(to.actor,
            {
                x: 0,
                y: 0,
                scale_x: 1,
                scale_y: 1,
                time,
                niriPreset: NIRI_PRESETS.workspaceSwitch,
                onComplete,
            });

        // Animate all the spaces above `to` down below the monitor. We get
        // these spaces by looking at siblings of upper most actor, ie. the
        // `clip`. This is done since `this.stack` is already updated.
        let above = to.clip.get_next_sibling();
        while (above) {
            let space = above.space;
            if (!visible.get(space)) {
                Easer.addEase(space.actor,
                    {
                        x: 0, y: space.height + 20,
                        time,
                        niriPreset: NIRI_PRESETS.workspaceSwitch,
                    });
            }
            above = above.get_next_sibling();
        }
    }

    addSpace(workspace) {
        let space = new Space(workspace, this.spaceContainer, this._initDone);
        this.set(workspace, space);
        this.stack.push(space);
    }

    removeSpace(space) {
        this.delete(space.workspace);
        this.stack.splice(this.stack.indexOf(space), 1);
        space.destroy();
    }

    spaceOfWindow(meta_window) {
        return this.get(meta_window.get_workspace());
    }

    /**
     *
     * @param {import('@gi-types/meta').Workspace} workspace
     * @returns {Space}
     */
    spaceOf(workspace) {
        return this.get(workspace);
    }

    /**
     * Returns the space by it's workspace index value.
     */
    spaceOfIndex(workspaceIndex) {
        let workspace = [...this.keys()].find(w => workspaceIndex === w.index());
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
     * Returns the currently active space.
     */
    get activeSpace() {
        return this.spaceOf(global.workspace_manager.get_active_workspace());
    }

    /**
     * Returns true if the space is the currently active space.
     * @param {Space} space
     * @returns
     */
    isActiveSpace(space) {
        return space === this.activeSpace;
    }

    /**
       Return an array of Space's ordered in most recently used order.
     */
    mru() {
        const workspaceManager = global.workspace_manager;
        const display = global.display;
        let seen = new Map(), out = [];
        let active = workspaceManager.get_active_workspace();
        out.push(this.get(active));
        seen.set(active, true);

        display.get_tab_list(Meta.TabList.NORMAL_ALL, null)
            .forEach((metaWindow, _i) => {
                let workspace = metaWindow.get_workspace();
                if (!seen.get(workspace)) {
                    out.push(this.get(workspace));
                    seen.set(workspace, true);
                }
            });

        let workspaces = workspaceManager.get_n_workspaces();
        for (let i = 0; i < workspaces; i++) {
            let workspace = workspaceManager.get_workspace_by_index(i);
            if (!seen.get(workspace)) {
                out.push(this.get(workspace));
                seen.set(workspace, true);
            }
        }

        return out;
    }

    cancelPendingCreation(metaWindow) {
        const rec = this._pendingCreatedWindows.get(metaWindow);
        if (!rec)
            return;
        this._pendingCreatedWindows.delete(metaWindow);
        WindowState.setOverviewPending(metaWindow, false);

        if (rec.laterId) {
            const laterId = rec.laterId;
            rec.laterId = 0;
            global.compositor.get_laters().remove(laterId);
        }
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
        const laters = global.compositor.get_laters();
        for (const [metaWindow, rec] of this._pendingCreatedWindows) {
            if (rec.inserted || !WindowState.isOverviewPending(metaWindow))
                continue;
            if (rec.laterId) {
                const laterId = rec.laterId;
                rec.laterId = 0;
                laters.remove(laterId);
            }
            WindowState.setOverviewPending(metaWindow, false);
            adopted.push(metaWindow);
        }
        return adopted;
    }

    handleOverviewPendingWindow(metaWindow) {
        if (!Main.overview.visible || Main.overview.closing ||
            !metaWindow || WindowState.isStabilizing(metaWindow) || WindowState.isUnmanaging(metaWindow))
            return;

        const rec = this._pendingCreatedWindows.get(metaWindow);
        if (!rec || rec.inserted)
            return;

        WindowState.setOverviewPending(metaWindow, true);
        const actor = metaWindow.get_compositor_private();
        const frame = metaWindow.get_frame_rect();
        if (actor && !actor.is_destroyed() &&
            (actor.get_texture() || (frame.width > 0 && frame.height > 0))) {
            this.scheduleOverviewWindowInsertion(metaWindow);
        }
    }

    scheduleOverviewWindowInsertion(metaWindow) {
        if (!Main.overview.visible || Main.overview.closing || !metaWindow)
            return;

        const rec = this._pendingCreatedWindows.get(metaWindow);
        if (!rec || rec.inserted || rec.laterId ||
            WindowState.isStabilizing(metaWindow) || WindowState.isUnmanaging(metaWindow))
            return;

        rec.laterId = Utils.later_add(Meta.LaterType.IDLE, () => {
            rec.laterId = 0;
            this._completePendingCreation(metaWindow, { fromOverviewMap: true });
            return GLib.SOURCE_REMOVE;
        });
    }

    _completePendingCreation(metaWindow, { fromOverviewMap = false } = {}) {
        const rec = this._pendingCreatedWindows.get(metaWindow);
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
                global.compositor.get_laters().remove(laterId);
            }
            WindowState.setOverviewPending(metaWindow, false);
        } else {
            this.cancelPendingCreation(metaWindow);
        }

        allocateClone(metaWindow);
        insertWindow(metaWindow, { existing: false });
    }

    /**
     * @param metaWindow {import("@gi-types/meta").Window}
     */
    window_created(metaWindow) {
        if (!registerWindow(metaWindow)) {
            return;
        }

        metaWindow.unmapped = true;

        let actor = metaWindow.get_compositor_private();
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
            laterId: 0,
            inserted: false,
        };
        this._pendingCreatedWindows.set(metaWindow, rec);

        /*
          We need reliable `window_type`, `wm_class` et. all to handle window insertion correctly.

          On wayland this is completely broken before `first-frame`. It's
          somewhat more stable on X11, but there's at minimum some racing with
          `wm_class` which can break the users winprop rules.
        */
        rec.firstFrameId = actor.connect('first-frame', () => {
            if (rec.inserted) {
                this.cancelPendingCreation(metaWindow);
                if (!WindowState.isUnmanaging(metaWindow) && metaWindow.get_compositor_private()) {
                    allocateClone(metaWindow);
                    const sp = host?.getSpaces()?.spaceOfWindow(metaWindow);
                    if (sp && Main.overview.visible)
                        OverviewDnd.syncWindowAddedToOverview(sp, metaWindow);
                }
                return;
            }
            if (WindowState.isStabilizing(metaWindow))
                return;
            this._completePendingCreation(metaWindow);
        });
        rec.unmanagingId = metaWindow.connect('unmanaging', () => this.cancelPendingCreation(metaWindow));
        rec.destroyId = actor.connect('destroy', () => {
            rec.actorDestroyed = true;
            this.cancelPendingCreation(metaWindow);
        });

        if (Main.overview.visible && !Main.overview.closing && !WindowState.isStabilizing(metaWindow))
            this.handleOverviewPendingWindow(metaWindow);
    }
};
addSignalMethods(Spaces.prototype);
