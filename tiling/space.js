import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import * as Utils from '../core/utils.js';
import { DispatcherMode } from '../core/utils.js';
import { Easer, getAuxAnimationTime } from '../core/easer.js';
import { monitorAtCurrentPoint } from '../core/pointerWarp.js';
import { addSignalMethods } from '../core/signals.js';
import * as WindowState from '../core/windowState.js';
import * as BlurCompat from '../core/blurCompat.js';
import { NIRI_PRESETS } from '../niri/animator.js';
import * as NiriTransitions from '../niri/transitions.js';
import * as OverviewDnd from '../overview/overviewDnd.js';
import * as Background from '../ui/background.js';
import {
    stack_margin,
    FocusModes,
    getMonitorScaleFactor,
    isCustomSpaceBackground,
    resolveSpaceBackgroundPath,
    snapToPhysicalPixel,
} from './constants.js';
import { isMaximized, sortWindows } from './windowPredicates.js';
import {
    animateDown,
    ensureViewport,
    getDefaultFocusMode,
    updateSelection,
} from './viewport.js';
import {
    MAX_DRIFT_DT_MS,
    computeDriftBounds,
    stepDriftPosition,
    selectDriftColumn,
} from './driftMath.js';
import {
    setFocusMode,
    switchToNextFocusMode,
} from './windowCommands.js';
import {
    removePaperWMFlags,
    add_handler,
    remove_handler,
    animateWindow,
} from './windowLifecycle.js';
import {
    layoutGrabColumn,
    layoutColumnSimple,
    layoutSpace,
    moveWindowInOverview,
    insertNewWindowAtDropTarget,
    findBestVisibleWindow,
    syncWindowFrames,
    moveDoneSpace,
    applyClipToClone,
    startAnimateSpace,
    fixOverlays,
    addAllWindows,
    swapWindow,
    switchLinear,
    switchWindow,
    switchGlobal,
} from './spaceLayout.js';

const BORDER_WIDTH = 8;

let host = null;

/**
 * Inject runtime host callbacks from `tiling/tiling.js`.
 * @param {{
 *   getSpaces: () => object | null,
 *   getInPreview: () => number,
 *   getInGrab: () => object | boolean | null,
 *   getSaveState: () => object | null,
 *   getWorkspaceSettings: () => object | null,
 *   getGsettings: () => Gio.Settings | null,
 *   getBackgroundSettings: () => Gio.Settings | null,
 *   getInterfaceSettings: () => Gio.Settings | null,
 *   setActiveDriftSpace: (space: Space) => void,
 *   clearActiveDriftSpace: (space: Space) => void,
 *   stopActiveDrift: () => void,
 *   createFocusIcon: (props: object) => St.Widget,
 *   topBarScrollAction: (event: Clutter.Event) => void,
 *   getPanelBoxHeight: () => number,
 *   fixTopBar: () => void,
 *   fixTopbarStyle: () => void,
 *   getPanelMonitor: () => object,
 *   updateWorkspaceIndicator: (index: number) => void,
 *   setTopbarTransparentStyle: () => void,
 *   getTopbarMenuLabel: () => Clutter.Actor,
 *   getTopbarFocusButton: () => Clutter.Actor,
 *   getNavigator: () => object,
 *   isNavigating: () => boolean,
 *   finishNavigation: () => void,
 *   getActionDispatcher: (mode: number) => object,
 *   isGliding: () => boolean,
 *   gesturesHorizontalScroll: (space: Space, actor: Clutter.Actor, event: Clutter.Event) => boolean,
 * } | null} newHost
 */
export function setHost(newHost) {
    host = newHost;
}

/**
   Scrolled and tiled per monitor workspace.

   The tiling is composed of an array of columns. A column being an array of
   MetaWindows. Ie. the type being [[MetaWindow]].

   A Space also contains a visual representation of the tiling. The structure is
   currently like this:

   A @clip actor which spans the monitor and clips all its contents to the
   monitor. The clip lives along side all other space's clips in an actor
   spanning the whole global.workspaceManager

   An @actor to hold everything that's visible, it contains a @background,
   a @label and a @cloneContainer.

   The @cloneContainer holds clones of all the tiled windows, it's clipped
   by @cloneClip to avoid protruding into neighbouringing monitors.

   The @border surrounds the outside of the monitor so is only visible when
   using the workspace carousel.

   Clones are necessary due to restrictions mutter places on MetaWindowActors.
   WindowActors can only live in the `global.window_group` and can't be
   moved reliably outside the monitor. We create a Clutter.Clone for every window which
   live in @cloneContainer to avoid these problems. Scrolling to a window in
   the tiling is then done by simply moving the @cloneContainer.

   While eg. animating the cloneContainer WindowActors are all hidden, while the
   clones are shown. When animation is done, the MetaWindows are moved to their
   correct position and the WindowActors are shown.

   The clones are also useful when constructing the workspace stack as it's
   easier to scale and move the whole @actor in one go.

   # Coordinate system

   MetaWindows live in the stage (global) coordinate system. NB: This system
   covers all monitors - a window positioned top-left in a monitor might have
   non-zero coordinates.

   The space (technically the @clip) has it's own coordinate system relative to
   its monitor. Ie. 0,0 is the top-left corner of the monitor.

   To transform a stage point to space coordinates: `space.actor.transform_stage_point(aX, aY)`
 */
export class Space extends Array {
    /** @type {import('@gi-types/clutter10').Actor} */
    actor;

    /** @type {import('@gi-types/meta').BackgroundActor} */
    background;

    constructor(workspace, container, doInit) {
        super(0);
        this.workspace = workspace;
        this.signals = new Utils.Signals();

        // windows that should be represented by their WindowActor
        this.visible = [];
        this._floating = [];
        this._populated = false;
        this._pendingBackgroundLoadedId = 0;
        this._metaBackgroundLoadedId = 0;
        this._defaultShowTopBarSignalId = 0;
        this.usesCustomBackground = false;
        this._driftTimeline = null;
        this._driftFrameId = 0;
        this._driftLastTickUs = 0;
        this._driftX = 0;
        this._driftSpeed = 0;
        this._driftDirection = 0;
        this._driftActionName = null;
        this._driftDispatcher = null;
        this._driftKeyReleaseHandler = null;

        // default focusMode (can be overriden by saved user pref in Space.init method)
        this.focusMode = FocusModes.DEFAULT;
        this.focusModeIcon = host.createFocusIcon({
            name: 'panel',
            style_class: 'space-focus-mode-icon',
        })
            .setClickFunction(() => {
                switchToNextFocusMode(this);
            })
            .setVisible(false); // hide by default
        this.unfocusXPosition = null; // init

        let clip = new Clutter.Actor({ name: "clip" });
        this.clip = clip;
        let actor = new Clutter.Actor({ name: "space-actor" });
        actor.set_pivot_point(0.5, 0);

        this._visible = true;
        this.hide(); // We keep the space actor hidden when inactive due to performance

        this.actor = actor;
        let cloneClip = new Clutter.Actor({ name: "clone-clip" });
        this.cloneClip = cloneClip;
        let cloneContainer = new St.Widget({ name: "clone-container" });
        this.cloneContainer = cloneContainer;

        const workspaceIndicator = new St.Widget({
            reactive: true,
            name: 'panel',
            style_class: 'space-workspace-indicator',
        });
        this.signals.connect(workspaceIndicator, 'button-press-event', () => Main.overview.toggle());
        this.signals.connect(workspaceIndicator, 'scroll-event', (_actor, event) => {
            const direction = event.get_scroll_direction();
            switch (direction) {
            case Clutter.ScrollDirection.DOWN:
                host.getSpaces().selectSequenceSpace(Meta.MotionDirection.DOWN);
                host.getNavigator().finish();
                return Clutter.EVENT_STOP;
            case Clutter.ScrollDirection.UP:
                host.getSpaces().selectSequenceSpace(Meta.MotionDirection.UP);
                host.getNavigator().finish();
                return Clutter.EVENT_STOP;
            default:
                return Clutter.EVENT_STOP;
            }
        });
        this.workspaceIndicator = workspaceIndicator;
        const workspaceLabel = new St.Label();
        workspaceIndicator.add_child(workspaceLabel);
        this.workspaceLabel = workspaceLabel;
        workspaceLabel.hide();

        const selection = new St.Widget({
            name: 'selection',
            style_class: 'papelwm-selection tile-preview',
        });
        this.selection = selection;
        this.signals.connect(selection, 'destroy', () => {
            if (this.selection === selection)
                this.selection = null;
        });
        // initial state is shown (unless border-size is 0)
        if (Settings.prefs.selection_border_size <= 0) {
            this.hideSelection();
        }

        clip.space = this;
        cloneContainer.space = this;

        container.add_child(clip);
        clip.add_child(actor);
        actor.add_child(workspaceIndicator);
        actor.add_child(this.focusModeIcon);
        actor.add_child(cloneClip);
        cloneClip.add_child(cloneContainer);

        this.border = new St.Widget({ name: "border" });
        this.actor.add_child(this.border);
        this.border.hide();

        this.monitor = null;
        this.width = 0;
        this.height = 0;
        this.background = null;
        this.targetX = 0;
        let monitor = Main.layoutManager.primaryMonitor;

        // init workspace settings from preferences
        this.setSettings(host.getWorkspaceSettings().getWorkspaceSettings(this.index));

        this.selectedWindow = null;
        this.leftStack = 0; // not implemented
        this.rightStack = 0; // not implemented

        this.windowPositionBarBackdrop = new St.Widget({
            name: 'windowPositionBarBackdrop',
            style_class: 'papelwm-window-position-bar-backdrop',
            reactive: true,
        });
        this.signals.connect(this.windowPositionBarBackdrop, 'scroll-event', (_actor, event) => {
            host.topBarScrollAction(event);
        });
        this.windowPositionBar = new St.Widget({
            name: 'windowPositionBar',
            style_class: 'papelwm-window-position-bar tile-preview',
        });
        this.windowPositionBar.hide(); // default on empty space
        Utils.actor_raise(this.windowPositionBar);

        this.showPositionBar && this.enableWindowPositionBar();
        this.showFocusModeIcon();

        // now set monitor for this space if one is currently available
        if (monitor)
            this.setMonitor(monitor);

        if (doInit) {
            this.init();
        }
    }

    clearMonitor() {
        this.stopDrift();
        Utils.later_remove(this._layoutLaterId);
        this._layoutLaterId = 0;
        this._layoutQueued = false;
        this.hide();
        this.monitor = null;
        this.width = 0;
        this.height = 0;
    }

    init() {
        if (this._populated || Main.layoutManager._startingUp)
            return;

        const saveState = host.getSaveState();
        const gsettings = host.getGsettings();
        const backgroundSettings = host.getBackgroundSettings();
        const interfaceSettings = host.getInterfaceSettings();

        let workspace = this.workspace;
        let prevSpace = saveState.getPrevSpaceByUUID(this.uuid);

        // get previous focus mode (if exists)
        const focusMode = prevSpace?.focusMode;
        const savedTargetX = saveState.prevTargetX.get(this.uuid) ?? prevSpace?.targetX;
        this.addAll(prevSpace);
        saveState.prevSpaces.delete(this.uuid);
        this._populated = true;

        // init window position bar and space topbar elements
        this.windowPositionBarBackdrop.height = host.getPanelBoxHeight();
        this.setSpaceTopbarElementsVisible();

        // restore focus mode (or fallback to default)
        setFocusMode(focusMode ?? getDefaultFocusMode(), this);

        this.getWindows().forEach(w => {
            animateWindow(w);
        });

        this.layout(false);
        if (this.length > 0 && this.monitor && Number.isFinite(savedTargetX)) {
            const scaleFactor = getMonitorScaleFactor(this.monitor, Main.layoutManager.monitors);
            const snappedX = snapToPhysicalPixel(savedTargetX, scaleFactor);
            this.targetX = snappedX;
            this.cloneContainer.x = snappedX;
            this._restoredTargetX = true;
        }

        this.signals.connect(workspace, "window-added", (ws, metawindow) => add_handler(ws, metawindow));
        this.signals.connect(workspace, "window-removed", (ws, metawindow) => remove_handler(ws, metawindow));
        this.signals.connect(Main.overview, 'showing', this.startAnimate.bind(this));
        this.signals.connect(Main.overview, 'hidden', () => {
            const spaces = host.getSpaces();
            if (!spaces.isActiveSpace(this)) {
                WindowState.clearOverviewFocusOverride(this);
                return;
            }

            // check if after hiding the mouse is on another monitor
            const monitor = monitorAtCurrentPoint();
            const space = monitor ? spaces.monitors.get(monitor) : null;

            // if space is different, activate that one
            if (space && this !== space) {
                space.activateWithFocus(space.selectedWindow, false, false);
            }

            const focusOverride = space ? WindowState.consumeOverviewFocusOverride(space) : null;
            WindowState.clearOverviewFocusOverride(this);

            Utils.later_remove(this._overviewHiddenLaterId);
            this._overviewHiddenLaterId = Utils.later_add(Meta.LaterType.IDLE, () => {
                this._overviewHiddenLaterId = 0;
                const currentSpaces = host?.getSpaces();
                if (!currentSpaces || !this.signals || !space || !space.monitor)
                    return GLib.SOURCE_REMOVE;
                if (focusOverride && !WindowState.isUnmanaging(focusOverride) &&
                    space && space.indexOf(focusOverride) >= 0 &&
                    currentSpaces.isActiveSpace(space)) {
                    space.selectedWindow = focusOverride;
                    space.moveDone();
                    if (global.display.focus_window !== focusOverride)
                        focusOverride.activate(global.get_current_time());
                    return GLib.SOURCE_REMOVE;
                }

                space.moveDone(() => {
                    ensureViewport(global.display.focus_window, this, {
                        moveto: true,
                        force: true,
                    });
                });
                return GLib.SOURCE_REMOVE;
            });
        });

        this.signals.connect(gsettings, 'changed::default-focus-mode', () => {
            setFocusMode(getDefaultFocusMode(), this);
        });

        this.signals.connect(interfaceSettings, "changed::color-scheme", this.updateBackground.bind(this));
        this.signals.connect(gsettings, 'changed::default-background', this.updateBackground.bind(this));
        this.signals.connect(gsettings, 'changed::use-default-background', this.updateBackground.bind(this));
        this.signals.connect(backgroundSettings, 'changed::picture-uri', this.updateBackground.bind(this));
        this.signals.connect(backgroundSettings, "changed::picture-uri-dark", this.updateBackground.bind(this));
        this.signals.connect(backgroundSettings, "changed::picture-options", this.updateBackground.bind(this));
    }

    /**
     * Returns the space index (which is equivalent to the workspace index).
     */
    get index() {
        return this.workspace.index();
    }

    /**
     * Activates this space. Safer alternative to space.workspace.activate.  Also allows
     * setting animation on workspaceSwitch.
     * @param {Boolean} defaultAnimation
     * @param {Boolean} paperwmAnimation
     */
    activate(defaultAnimation = true, paperwmAnimation = false) {
        const spaces = host.getSpaces();
        spaces.space_defaultAnimation = defaultAnimation;
        spaces.space_paperwmAnimation = paperwmAnimation;

        this.workspace.activate(global.get_current_time());

        spaces.space_defaultAnimation = true;
        spaces.space_paperwmAnimation = false; // switch to default
    }

    /**
     * Activates this space. Safer alternative to space.workspace.activate_with_focus. Also allows
     * setting animation on workspaceSwitch.
     * @param {Meta.Window} metaWindow
     * @param {Boolean} defaultAnimation
     * @param {Boolean} paperwmAnimation
     */
    activateWithFocus(metaWindow, defaultAnimation = true, paperwmAnimation = false) {
        const spaces = host.getSpaces();
        spaces.space_defaultAnimation = defaultAnimation;
        spaces.space_paperwmAnimation = paperwmAnimation;

        if (metaWindow) {
            this.workspace.activate_with_focus(metaWindow, global.get_current_time());
        }
        else {
            this.workspace.activate(global.get_current_time());
        }
        spaces.space_defaultAnimation = true;
        spaces.space_paperwmAnimation = false; // switch to default
    }

    show() {
        if (this._visible)
            return;
        this._visible = true;
        this.clip.show();
        for (let col of this) {
            for (let w of col) {
                let actor = w.get_compositor_private();
                w.clone.cloneActor.source = actor;
            }
        }
    }

    hide() {
        this.stopDrift();
        if (!this._visible)
            return;
        this._visible = false;
        this.clip.hide();
        for (let col of this) {
            for (let w of col) {
                BlurCompat.deactivateBackdrop(w);
                w.clone.cloneActor.source = null;
            }
        }
        for (let w of this._floating)
            BlurCompat.deactivateBackdrop(w);
        BlurCompat.releaseSpaceCache(this);
    }

    /**
     * Returns current workArea parameters for this space.
     * @returns object with x, y, width, and height values for this WorkArea.
     */
    workArea() {
        if (!this.monitor || !Main.layoutManager.monitors.includes(this.monitor))
            return { x: 0, y: 0, width: 0, height: 0 };
        let workArea = Main.layoutManager.getWorkAreaForMonitor(this.monitor.index);
        return {
            x: workArea.x - this.monitor.x,
            y: workArea.y - this.monitor.y + Settings.prefs.vertical_margin,
            width: workArea.width,
            height: workArea.height - Settings.prefs.vertical_margin - Settings.prefs.vertical_margin_bottom,
        };
    }

    layoutGrabColumn(column, x, y0, targetWidth, availableHeight, time, grabWindow,
        preset = NIRI_PRESETS.windowMovement, scaleFactor = 1.0) {
        return layoutGrabColumn(
            this, column, x, y0, targetWidth, availableHeight, time, grabWindow, preset, scaleFactor
        );
    }

    layoutColumnSimple(windows, x, y0, targetWidth, targetHeights, time,
        preset = NIRI_PRESETS.windowMovement, scaleFactor = 1.0, animateResizes = true,
        consumePreferredWidth = true) {
        return layoutColumnSimple(
            this, windows, x, y0, targetWidth, targetHeights, time, preset, scaleFactor,
            animateResizes, consumePreferredWidth
        );
    }

    layout(animate = true, options = {}) {
        layoutSpace(this, animate, options);
    }

    moveWindowInOverview(metaWindow, target) {
        return moveWindowInOverview(this, metaWindow, target);
    }

    insertNewWindowAtDropTarget(metaWindow, target, options = {}) {
        return insertNewWindowAtDropTarget(this, metaWindow, target, options);
    }

    finishHiddenLayout() {
        if (this._isAnimating) {
            Main.layoutManager.untrackChrome(this.background);
            this._isAnimating = false;
        }
        this.syncWindowFrames();
    }

    detachHiddenCloneSource(metaWindow) {
        if (!this._visible && metaWindow?.clone?.cloneActor)
            metaWindow.clone.cloneActor.source = null;
    }

    queueLayout(animate = true, options = {}) {
        if (this._layoutQueued)
            return;
        this._layoutQueued = true;

        const laterType = options.laterType ?? Meta.LaterType.RESIZE;
        Utils.later_remove(this._layoutLaterId);
        this._layoutLaterId = Utils.later_add(laterType, () => {
            this._layoutLaterId = 0;
            this._layoutQueued = false;
            if (!this.signals)
                return GLib.SOURCE_REMOVE;
            this.layout(animate, options);
            return GLib.SOURCE_REMOVE;
        });
    }

    isVisible(metaWindow, margin = 0) {
        let clone = metaWindow.clone;
        let x = clone.x + this.cloneContainer.x;
        let workArea = this.workArea();
        let min = workArea.x;

        if (x - margin + clone.width < min ||
            x + margin > min + workArea.width) {
            return false;
        } else {
            return true;
        }
    }

    isFullyVisible(metaWindow) {
        let clone = metaWindow.clone;
        let x = this.visibleX(metaWindow);
        let workArea = this.workArea();
        let min = workArea.x;

        return min <= x && x + clone.width < min + workArea.width;
    }

    visibleRatio(metaWindow) {
        let clone = metaWindow.clone;
        let x = this.visibleX(metaWindow);
        let workArea = this.workArea();
        let min = workArea.x;
        return min <= x && x + clone.width < min + workArea.width;
    }

    isPlaceable(metaWindow) {
        if (!this.monitor || !Main.layoutManager.monitors.includes(this.monitor))
            return false;
        let clone = metaWindow.clone;
        let x = this.visibleX(metaWindow);
        let workArea = Main.layoutManager.getWorkAreaForMonitor(this.monitor.index);
        let min = workArea.x - this.monitor.x;

        if (x + clone.width < min + stack_margin ||
            x > min + workArea.width - stack_margin) {
            return false;
        } else {
            // Fullscreen windows are only placeable on the monitor origin
            if ((isMaximized(metaWindow) && x !== min) ||
                (metaWindow.fullscreen && x !== 0)) {
                return false;
            }
            return true;
        }
    }

    getWindows() {
        return this.reduce((ws, column) => ws.concat(column), []);
    }

    getWindow(index, row) {
        if (row < 0 || index < 0 || index >= this.length)
            return false;

        let column = this[index];
        if (row >= column.length)
            return false;
        return column[row];
    }

    isWindowAtPoint(metaWindow, x, y) {
        let clone = metaWindow.clone;
        let wX = clone.x + this.cloneContainer.x;
        return x >= wX && x <= wX + clone.width &&
            y >= clone.y && y <= clone.y + clone.height;
    }

    getWindowAtPoint(x, y) {
        for (let column of this) {
            for (let w of column) {
                if (this.isWindowAtPoint(w, x, y))
                    return w;
            }
        }
        return null;
    }

    findBestVisibleWindow() {
        return findBestVisibleWindow(this);
    }

    addWindow(metaWindow, index, row) {
        if (!this.selectedWindow)
            this.selectedWindow = metaWindow;
        if (this.indexOf(metaWindow) !== -1)
            return false;

        if (row !== undefined && this[index]) {
            let column = this[index];
            column.splice(row, 0, metaWindow);
        } else {
            this.splice(index, 0, [metaWindow]);
        }

        /*
         * Fix (still needed in 45) for bug where move_frame sometimes triggers
         * another move back to its original position. Make sure tiled windows are
         * always positioned correctly (synced with clone position).
         */
        this.signals.connect(metaWindow, 'position-changed', w => {
            // Skip frame snap-back during Overview so Main.moveWindowToMonitorAndWorkspace
            // can complete move_to_monitor() before changing workspace.
            if (host.getInGrab() || WindowState.isBusy(w) || Main.overview.visible || !this.monitor)
                return;

            let f = w.get_frame_rect();
            let clone = w.clone;
            if (!clone)
                return;
            let x = this.visibleX(w);
            let y = this.monitor.y + clone.targetY;
            x = Math.min(this.width - stack_margin, Math.max(stack_margin - f.width, x));
            x += this.monitor.x;

            // check if mismatch tracking needed, otherwise leave
            if (f.x === x && f.y === y) {
                // delete any mismatch counter (e.g. from previous attempt)
                delete w._pos_mismatch_count;
                return;
            }

            // guard against recursively calling this method
            // see https://github.com/paperwm/PaperWM/issues/769
            if (w._pos_mismatch_count &&
                w._pos_mismatch_count > 1) {
                console.warn(`clone/window position-changed recursive call: ${w.title}`);
                return;
            }

            // mismatch detected
            // move frame to ensure window position matches clone
            if (!w._pos_mismatch_count) {
                w._pos_mismatch_count = 0;
            }
            else {
                w._pos_mismatch_count += 1;
            }
            w.move_frame(true, x, y);
        });

        Utils.actor_reparent(metaWindow.clone, this.cloneContainer);

        // Make sure the cloneContainer is in a clean state (centered) before layout
        if (this.length === 1) {
            let workArea = this.workArea();
            this.targetX = workArea.x + Math.round((workArea.width - this.cloneContainer.width) / 2);
        }
        this.emit('window-added', metaWindow, index, row);
        return true;
    }

    removeWindow(metaWindow) {
        const index = this.indexOf(metaWindow);
        if (index === -1)
            return this.removeFloating(metaWindow);

        this.signals.disconnect(metaWindow);

        const wasSelected = this.selectedWindow === metaWindow;
        if (wasSelected) {
            // Select a new window using the stack ordering;
            let windows = this.getWindows();
            let i = windows.indexOf(metaWindow);
            let neighbours = [windows[i - 1], windows[i + 1]].filter(w => w);
            let stack = sortWindows(this, neighbours);
            this.selectedWindow = stack[stack.length - 1];
        }

        const column = this[index];
        const row = column.indexOf(metaWindow);
        column.splice(row, 1);
        const hadSiblings = column.length > 0;
        if (!hadSiblings) {
            this.splice(index, 1);
        }

        this.visible.splice(this.visible.indexOf(metaWindow), 1);

        if (WindowState.isResizing(metaWindow))
            NiriTransitions.cancelWindowResize(metaWindow, false);
        OverviewDnd.cancelOverviewResize(metaWindow);

        const clone = metaWindow.clone;
        Utils.actor_remove_child(this.cloneContainer, clone);

        // Don't destroy the selection highlight widget
        if (clone.first_child.name === 'selection') {
            Utils.actor_remove_child(clone, clone.first_child);
        }

        const actor = metaWindow.get_compositor_private();
        if (actor)
            actor.remove_clip();

        this.layout(true, hadSiblings ? { preset: NIRI_PRESETS.windowResize } : undefined);
        if (this.selectedWindow) {
            ensureViewport(this.selectedWindow, this);
        } else {
            // can also be undefined here, will set to null explicitly
            this.selectedWindow = null;
        }

        this.emit('window-removed', metaWindow, index, row);
        if (Main.overview.visible)
            OverviewDnd.notifySpaceTopologyChanged(this, wasSelected ? this.selectedWindow : null);
        return true;
    }

    isFloating(metaWindow) {
        return this._floating.indexOf(metaWindow) !== -1;
    }

    addFloating(metaWindow) {
        if (this._floating.indexOf(metaWindow) !== -1 ||
            metaWindow.is_on_all_workspaces())
            return false;
        this._floating.push(metaWindow);
        let clone = metaWindow.clone;
        Utils.actor_reparent(clone, this.actor);
        return true;
    }

    removeFloating(metaWindow) {
        let i = this._floating.indexOf(metaWindow);
        if (i === -1)
            return false;
        if (WindowState.isResizing(metaWindow))
            NiriTransitions.cancelWindowResize(metaWindow, false);
        OverviewDnd.cancelOverviewResize(metaWindow);
        this._floating.splice(i, 1);
        Utils.actor_remove_child(this.actor, metaWindow.clone);
        return true;
    }

    /**
     * Returns true iff this space has a currently fullscreened window.
     */
    hasFullScreenWindow() {
        return this.getWindows().some(w => w.fullscreen);
    }

    swap(direction, metaWindow) {
        swapWindow(this, direction, metaWindow);
    }

    switchLinear(dir, loop) {
        return switchLinear(this, dir, loop);
    }

    switchLeft(loop) { return this.switch(Meta.MotionDirection.LEFT, loop); }
    switchRight(loop) { return this.switch(Meta.MotionDirection.RIGHT, loop); }
    switchUp(loop) { return this.switch(Meta.MotionDirection.UP, loop); }
    switchDown(loop) { return this.switch(Meta.MotionDirection.DOWN, loop); }
    switch(direction, loop) {
        return switchWindow(this, direction, loop);
    }

    switchGlobalLeft() { this.switchGlobal(Meta.MotionDirection.LEFT); }
    switchGlobalRight() { this.switchGlobal(Meta.MotionDirection.RIGHT); }
    switchGlobalUp() { this.switchGlobal(Meta.MotionDirection.UP); }
    switchGlobalDown() { this.switchGlobal(Meta.MotionDirection.DOWN); }
    switchGlobal(direction) {
        switchGlobal(this, direction);
    }

    get drifting() {
        return this._driftTimeline !== null;
    }

    stopDrift() {
        const timeline = this._driftTimeline;
        if (timeline) {
            this._driftTimeline = null;
            if (this._driftFrameId !== 0) {
                const frameId = this._driftFrameId;
                this._driftFrameId = 0;
                timeline.disconnect(frameId);
            }
            timeline.stop();
        }

        if (this._driftDispatcher && this._driftKeyReleaseHandler)
            this._driftDispatcher.removeKeyReleaseCallback(this._driftKeyReleaseHandler);
        this._driftDispatcher = null;
        this._driftKeyReleaseHandler = null;

        this._driftLastTickUs = 0;
        this._driftSpeed = 0;
        this._driftDirection = 0;
        this._driftActionName = null;
        if (host)
            host.clearActiveDriftSpace(this);
    }

    _drift(direction) {
        const speedMagnitude = Settings.prefs.drift_speed;
        if (!Number.isFinite(speedMagnitude) || speedMagnitude <= 0 ||
            this.length === 0 || !this.monitor || Main.overview.visible) {
            return;
        }

        const speed = direction * speedMagnitude;
        const actionName = direction < 0 ? 'drift-left' : 'drift-right';

        if (this._driftTimeline) {
            this._driftSpeed = speed;
            this._driftDirection = direction;
            this._driftActionName = actionName;
            return;
        }

        host.stopActiveDrift();
        Easer.removeEase(this.cloneContainer);
        this.startAnimate();

        this._driftX = this.cloneContainer.x;
        this.targetX = this.cloneContainer.x;
        this._driftSpeed = speed;
        this._driftDirection = direction;
        this._driftActionName = actionName;
        this._driftLastTickUs = GLib.get_monotonic_time();

        if (host.isNavigating()) {
            const dispatcher = host.getActionDispatcher(DispatcherMode.KEYBOARD);
            const onKeyRelease = (_event, releasedAction) => {
                // Ignore stale release of the opposite drift key during roll-over.
                if ((releasedAction === 'drift-left' || releasedAction === 'drift-right') &&
                    releasedAction !== this._driftActionName) {
                    return;
                }
                this.stopDrift();
            };
            this._driftDispatcher = dispatcher;
            this._driftKeyReleaseHandler = onKeyRelease;
            dispatcher.addKeyReleaseCallback(onKeyRelease);
        }

        host.setActiveDriftSpace(this);

        this._driftTimeline = new Clutter.Timeline({
            actor: global.stage,
            duration: 1000,
            repeat_count: -1,
        });
        this._driftFrameId = this._driftTimeline.connect('new-frame', () => this._tickDrift());
        this._driftTimeline.start();
    }

    _tickDrift() {
        if (!this.signals || !this.monitor || !this.cloneContainer ||
            this.length === 0 || Main.overview.visible) {
            this.stopDrift();
            return;
        }

        const nowUs = GLib.get_monotonic_time();
        const dtMs = (nowUs - this._driftLastTickUs) / 1000;
        this._driftLastTickUs = nowUs;

        const workArea = this.workArea();
        const columns = [];
        for (let i = 0; i < this.length; i++) {
            const column = this[i];
            const firstClone = column.find(w => w.clone)?.clone;
            if (!firstClone)
                continue;
            const width = column.reduce(
                (maxW, w) => Math.max(maxW, w.clone ? w.clone.width : 0),
                firstClone.width
            );
            columns.push({
                index: i,
                targetX: firstClone.targetX,
                width,
            });
        }

        const bounds = computeDriftBounds({
            columns,
            workAreaX: workArea.x,
            workAreaWidth: workArea.width,
            focusMode: this.focusMode,
            horizontalMargin: Settings.prefs.horizontal_margin,
        });
        if (!bounds) {
            this.stopDrift();
            return;
        }

        const nextX = stepDriftPosition({
            currentX: this._driftX,
            speedPxPerMs: this._driftSpeed,
            dtMs,
            bounds,
            maxDtMs: MAX_DRIFT_DT_MS,
        });
        this._driftX = nextX;

        const scaleFactor = getMonitorScaleFactor(this.monitor, Main.layoutManager.monitors);
        const snappedX = snapToPhysicalPixel(nextX, scaleFactor);
        this.cloneContainer.x = snappedX;
        this.targetX = snappedX;

        const currentSpaceColIndex = this.selectedWindow ? this.indexOf(this.selectedWindow) : -1;
        const currentColumnPos = currentSpaceColIndex !== -1
            ? columns.findIndex(col => col.index === currentSpaceColIndex)
            : -1;
        const nextColumnPos = selectDriftColumn({
            columns,
            targetX: snappedX,
            workAreaX: workArea.x,
            workAreaWidth: workArea.width,
            direction: this._driftDirection,
            currentColIndex: currentColumnPos,
            focusMode: this.focusMode,
        });
        if (nextColumnPos < 0 || nextColumnPos >= columns.length)
            return;

        const nextSpaceColIndex = columns[nextColumnPos].index;
        const column = this[nextSpaceColIndex];
        let nextSelected;
        if (this.selectedWindow && column.includes(this.selectedWindow)) {
            nextSelected = this.selectedWindow;
        } else {
            const stacked = sortWindows(this, column);
            nextSelected = stacked[stacked.length - 1] ?? column[0];
        }

        if (nextSelected && nextSelected !== this.selectedWindow) {
            const prevSelected = this.selectedWindow;
            if (prevSelected?.fullscreen && !nextSelected.fullscreen)
                animateDown(prevSelected);
            this.selectedWindow = nextSelected;
            updateSelection(this, nextSelected);
            this.emit('select');
        }
    }

    driftLeft() { this._drift(-1); }
    driftRight() { this._drift(1); }

    /**
     * Return the x position of the visible element of this window.
     */
    visibleX(metaWindow) {
        return metaWindow.clone.targetX + this.targetX;
    }

    /**
     * Return the y position of the visible element of this window.
     */
    visibleY(metaWindow) {
        return metaWindow.clone.targetY + (this.monitor ? this.monitor.y : 0);
    }

    positionOf(metaWindow) {
        metaWindow = metaWindow || this.selectedWindow;
        for (let i = 0; i < this.length; i++) {
            if (this[i].includes(metaWindow))
                return [i, this[i].indexOf(metaWindow)];
        }
        return false;
    }

    indexOf(metaWindow) {
        for (let i = 0; i < this.length; i++) {
            if (this[i].includes(metaWindow))
                return i;
        }
        return -1;
    }

    rowOf(metaWindow) {
        let column = this[this.indexOf(metaWindow)];
        return column.indexOf(metaWindow);
    }

    globalToViewport(gx, gy) {
        let [, vx, vy] = this.actor.transform_stage_point(gx, gy);
        return [Math.round(vx), Math.round(vy)];
    }

    /** Transform global coordinates to scroll cooridinates (cloneContainer relative) */
    globalToScroll(gx, gy, { useTarget = false } = {}) {
        // Use the smart transform on the actor, as that's the one we scale etc.
        // We can then use straight translation on the scroll which makes it possible to use target instead if wanted.
        let [vx, vy] = this.globalToViewport(gx, gy);
        let sx = vx - (useTarget ? this.targetX : this.cloneContainer.x);
        let sy = vy - this.cloneContainer.y;
        return [Math.round(sx), Math.round(sy)];
    }

    viewportToScroll(vx, vy = 0) {
        return [vx - this.cloneContainer.x, vy - this.cloneContainer.y];
    }

    /**
     * Moves the space viewport to position x.
     * @param {Number} x
     */
    viewportMoveToX(x, animate = true) {
        const scaleFactor = getMonitorScaleFactor(this.monitor, Main.layoutManager.monitors);
        const snappedX = snapToPhysicalPixel(x, scaleFactor);
        this.targetX = snappedX;
        this.cloneContainer.x = snappedX;
        this.startAnimate();
        if (animate) {
            Easer.addEase(this.cloneContainer,
                {
                    x: snappedX,
                    time: getAuxAnimationTime(),
                    scaleFactor,
                    onComplete: this.moveDone.bind(this),
                });
        }
        else {
            Easer.removeEase(this.cloneContainer);
            this.moveDone();
        }
    }

    syncWindowFrames() {
        syncWindowFrames(this);
    }

    moveDone(focusedWindowCallback = _focusedWindow => { }) {
        moveDoneSpace(this, focusedWindowCallback);
    }

    applyClipToClone(metaWindow) {
        applyClipToClone(this, metaWindow);
    }

    startAnimate() {
        startAnimateSpace(this);
    }

    fixOverlays(metaWindow) {
        fixOverlays(this, metaWindow);
    }

    hideSelection() {
        this.selection.set_style_class_name('background-clear');
    }

    showSelection() {
        if (Settings.prefs.selection_border_size <= 0) {
            return;
        }
        this.selection.set_style_class_name('papelwm-selection tile-preview');
    }

    setSelectionActive() {
        this.selection.opacity = 255;
    }

    setSelectionInactive() {
        this.selection.opacity = 140;
    }

    setSettings([uuid, settings]) {
        const gsettings = host.getGsettings();
        this.signals.disconnect(this.settings);

        this.settings = settings;
        this.uuid = uuid;
        if (this.background) {
            this.updateColor();
            this.updateBackground();
        }
        this.updateName();
        this.signals.connect(this.settings, 'changed::name', this.updateName.bind(this));
        this.signals.connect(this.settings, 'changed::color', () => {
            this.updateColor();
            this.updateBackground();
        });
        this.signals.connect(this.settings, 'changed::background',
            this.updateBackground.bind(this));

        this.updateShowTopBar();
        if (this._defaultShowTopBarSignalId) {
            this.signals.disconnect(gsettings, this._defaultShowTopBarSignalId);
            this._defaultShowTopBarSignalId = 0;
        }
        this._defaultShowTopBarSignalId = this.signals.connect(gsettings, 'changed::default-show-top-bar',
            this.showTopBarChanged.bind(this));
        this.signals.connect(this.settings, 'changed::show-top-bar', () => {
            this.showTopBarChanged();
            this.layout(false);
        });

        this.updateShowPositionBar();
        this.signals.connect(this.settings, 'changed::show-position-bar', () => {
            this.showPositionBarChanged();
            this.layout(false);
        });
    }

    /**
     * Returns the user show-top-bar setting if it exists, otherwise returns the
     * default-show-top-bar setting.
     * @returns Boolean
     */
    _getShowTopBarSetting() {
        const value = host.getGsettings().get_boolean('default-show-top-bar');
        const userValue = this.settings ? this.settings.get_boolean('show-top-bar') : true;
        return value && userValue;
    }

    updateShowTopBar() {
        this.showTopBar = this._getShowTopBarSetting();
        this._populated && host.fixTopBar();
    }

    showTopBarChanged() {
        this._removeAddPositionBar();
        this.updateShowTopBar();
    }

    /**
     * Removes the window position bar actor, and re-adds if needed.
     */
    _removeAddPositionBar() {
        // remove window position bar actors
        Utils.actor_remove_child(this.actor, this.windowPositionBarBackdrop);
        Utils.actor_remove_child(this.actor, this.windowPositionBar);

        // adds them is should show for this space
        if (this._getShowPositionBar()) {
            Utils.actor_add_child(this.actor, this.windowPositionBarBackdrop);
            Utils.actor_add_child(this.actor, this.windowPositionBar);
        }
    }

    /**
     * Returns the show-position-bar (workspace) setting.
     * @returns Boolean
     */
    _getShowPositionBar() {
        const value = host.getGsettings().get_boolean('show-window-position-bar');
        const userValue = this.settings ? this.settings.get_boolean('show-position-bar') : true;
        return value && userValue;
    }

    updateShowPositionBar() {
        this.showPositionBar = this._getShowPositionBar();
        host.fixTopbarStyle();
    }

    showPositionBarChanged() {
        this._removeAddPositionBar();
        this.updateShowPositionBar();
        this.setSpaceTopbarElementsVisible(true);
    }

    /**
     * Returns true if this space has the topbar.
     */
    get hasTopBar() {
        return this.monitor && this.monitor === host.getPanelMonitor();
    }

    updateColor() {
        let color = this.settings.get_string('color');
        if (color === '') {
            let colors = Settings.prefs.workspace_colors;
            let index = this.index % Settings.prefs.workspace_colors.length;
            color = colors[index];
        }
        this.color = color;
        this.border.set_style(`
border: ${BORDER_WIDTH}px ${this.color};
border-radius: ${BORDER_WIDTH}px;
`);
    }

    _disconnectMetaBackgroundLoaded() {
        if (this.metaBackground && this._metaBackgroundLoadedId) {
            this.metaBackground.disconnect(this._metaBackgroundLoadedId);
            this._metaBackgroundLoadedId = 0;
        }
    }

    updateBackground() {
        if (!this.monitor) {
            return;
        }

        const gsettings = host.getGsettings();
        const backgroundSettings = host.getBackgroundSettings();
        const interfaceSettings = host.getInterfaceSettings();

        // Cancel any in-progress crossfade overlay
        if (this._bgTransitionActor) {
            this._bgTransitionActor.remove_all_transitions();
            if (this._bgTransitionActor.get_parent()) {
                this.actor.remove_child(this._bgTransitionActor);
            }
            this._bgTransitionActor.destroy();
            this._bgTransitionActor = null;
            // Explicitly destroy the old background held by the cancelled transition
            // so its signal connections and timers are cleaned up now rather than
            // waiting for JS GC to drop the onComplete closure.
            this._bgTransitionOldBackground?.destroy();
            this._bgTransitionOldBackground = null;
        }

        // Cancel any pending (still-loading) background
        if (this._pendingBackground) {
            if (this._pendingBackgroundLoadedId) {
                this._pendingBackground.disconnect(this._pendingBackgroundLoadedId);
                this._pendingBackgroundLoadedId = 0;
            }
            this._pendingBackground.destroy();
            this._pendingBackground = null;
        }

        const bgConfig = {
            workspaceBackground: this.settings.get_string('background'),
            defaultBackground: gsettings.get_string('default-background'),
            useGnomeDefault: gsettings.get_boolean('use-default-background'),
            gnomePictureUri: backgroundSettings.get_string('picture-uri'),
            gnomePictureUriDark: backgroundSettings.get_string('picture-uri-dark'),
            colorScheme: interfaceSettings.get_string('color-scheme'),
            gnomePictureOptions: backgroundSettings.get_string('picture-options'),
        };
        const path = resolveSpaceBackgroundPath(bgConfig);
        const customBackground = isCustomSpaceBackground(bgConfig);

        const newMetaBackground = new Background.Background({
            monitorIndex: this.monitor.index,
            layoutManager: Main.layoutManager,
            settings: backgroundSettings,
            file: path ? Gio.File.new_for_commandline_arg(path) : null,
            style: backgroundSettings.get_enum('picture-options'),
        });

        if (!this.metaBackground) {
            // First load: switch instantly, nothing to crossfade from
            this.usesCustomBackground = customBackground;
            this.metaBackground = newMetaBackground;
            this.background.content.set({ background: this.metaBackground });
            if (this.color) {
                this.metaBackground.set_color(Utils.color_from_string(this.color)[1]);
            }
            OverviewDnd.syncSpaceBackground(this);
            BlurCompat.syncSpaceBackground(this);
            if (!newMetaBackground.isLoaded) {
                this._metaBackgroundLoadedId = newMetaBackground.connect('loaded', () => {
                    if (this.metaBackground === newMetaBackground && this._metaBackgroundLoadedId) {
                        newMetaBackground.disconnect(this._metaBackgroundLoadedId);
                        this._metaBackgroundLoadedId = 0;
                    }
                    OverviewDnd.syncSpaceBackground(this);
                    BlurCompat.syncSpaceBackground(this);
                });
            }
            return;
        }

        // Crossfade: wait for the new image to finish loading, then fade.
        // Duration and easing match GNOME Shell's own BackgroundManager transition.
        this._pendingBackground = newMetaBackground;

        const applyTransition = () => {
            if (this._pendingBackground !== newMetaBackground) return;
            this._pendingBackground = null;

            if (!this.background || !this.monitor) return; // space was destroyed or monitor detached while loading

            this._disconnectMetaBackgroundLoaded();
            const oldMetaBackground = this.metaBackground;

            // Overlay the old background on top so it stays visible during the swap
            const oldOverlay = new Meta.BackgroundActor(
                Object.assign({
                    name: 'old-background-overlay',
                    monitor: this.monitor.index,
                }, { meta_display: global.display })
            );
            oldOverlay.set_size(this.width, this.height);
            oldOverlay.content.set({ background: oldMetaBackground });
            this.actor.insert_child_above(oldOverlay, this.background);

            // Swap the main background to the new image (hidden under the overlay)
            this.usesCustomBackground = customBackground;
            this.metaBackground = newMetaBackground;
            this.background.content.set({ background: this.metaBackground });
            if (this.color) {
                this.metaBackground.set_color(Utils.color_from_string(this.color)[1]);
            }
            OverviewDnd.syncSpaceBackground(this);
            BlurCompat.syncSpaceBackground(this);

            // Fade out the old overlay to reveal the new background beneath
            this._bgTransitionActor = oldOverlay;
            this._bgTransitionOldBackground = oldMetaBackground;
            Easer.addEase(oldOverlay, {
                opacity: 0,
                duration: 1000,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    if (this._bgTransitionActor === oldOverlay) {
                        this._bgTransitionActor = null;
                        this._bgTransitionOldBackground = null;
                    }
                    if (oldOverlay.get_parent()) {
                        this.actor.remove_child(oldOverlay);
                    }
                    oldOverlay.destroy();
                    oldMetaBackground.destroy();
                },
            });
        };

        this._pendingBackgroundLoadedId = newMetaBackground.connect('loaded', () => {
            if (this._pendingBackground === newMetaBackground && this._pendingBackgroundLoadedId) {
                newMetaBackground.disconnect(this._pendingBackgroundLoadedId);
                this._pendingBackgroundLoadedId = 0;
            }
            applyTransition();
        });
        // Image may already be loaded from cache (isLoaded set synchronously)
        if (newMetaBackground.isLoaded) {
            if (this._pendingBackground === newMetaBackground && this._pendingBackgroundLoadedId) {
                newMetaBackground.disconnect(this._pendingBackgroundLoadedId);
                this._pendingBackgroundLoadedId = 0;
            }
            applyTransition();
        }
    }

    updateName() {
        let name = host.getWorkspaceSettings().getWorkspaceName(this.settings, this.index);
        Meta.prefs_change_workspace_name(this.index, name);
        this.workspaceLabel.text = name;
        this.name = name;

        const spaces = host.getSpaces();
        if (spaces && (spaces.isActiveSpace(this) || spaces.isSpaceVisible(this))) {
            host.updateWorkspaceIndicator(this.index);
        }
    }

    /**
     * Enables or disables this space's window position bar.
     * @param {boolean} enable
     */
    enableWindowPositionBar(enable = true) {
        const add = enable && this.showPositionBar;
        if (add) {
            Utils.actor_add_child(this.actor, this.windowPositionBarBackdrop);
            Utils.actor_add_child(this.actor, this.windowPositionBar);
            this.updateWindowPositionBar();
        }
        else {
            Utils.actor_remove_child(this.actor, this.windowPositionBarBackdrop);
            Utils.actor_remove_child(this.actor, this.windowPositionBar);
        }
    }

    updateWindowPositionBar() {
        // if pref show-window-position-bar or no monitor attached, exit
        if (!this.showPositionBar || !this.monitor) {
            return;
        }

        // show space duplicate elements if not primary monitor
        if (!this.hasTopBar) {
            Utils.actor_raise(this.workspaceIndicator);
            this.workspaceLabel.show();
        }

        // number of columns (a column have one or more windows)
        let cols = this.length;
        if (cols <= 1) {
            this.windowPositionBar.hide();
            return;
        } else {
            this.windowPositionBar.show();
        }

        let width = this.monitor.width;
        this.windowPositionBarBackdrop.width = width;
        let segments = width / cols;
        this.windowPositionBar.width = segments;
        this.windowPositionBar.height = host.getPanelBoxHeight();

        // index of currently selected window
        let windex = this.indexOf(this.selectedWindow);
        this.windowPositionBar.x = windex * segments;
    }

    /**
     * A space contains several elements that are duplicated (in the topbar) so that
     * they can be seen in the space "topbar" when switching workspaces. This function
     * sets these elements' visibility when not needed.
     * @param {boolean} visible
     */
    setSpaceTopbarElementsVisible(visible = false, options = {}) {
        const force = options?.force ?? false;
        const setVisible = v => {
            if (v) {
                this.updateSpaceIconPositions();
                this.showWorkspaceIndicator(true, force);
                this.showFocusModeIcon(true, force);
            }
            else {
                this.showWorkspaceIndicator(false, force);
                this.showFocusModeIcon(false, force);
            }
        };

        // if windowPositionBar is disabled ==> don't show elements
        if (!this.showPositionBar) {
            setVisible(false);
            this.enableWindowPositionBar(false);
            return;
        }

        if (this.selectedWindow?.fullscreen) {
            setVisible(false);
            this.enableWindowPositionBar(false);
            return;
        }

        const inPreview = host.getInPreview();
        if (this.hasTopBar && inPreview) {
            host.setTopbarTransparentStyle();
        }

        // if on different monitor then override to show elements
        if (!this.hasTopBar) {
            visible = true;
        }

        // don't show elements on spaces with actual TopBar (unless inPreview)
        if (this.hasTopBar && !inPreview) {
            visible = false;
        }

        setVisible(visible);
    }

    /**
     * Updates workspace topbar icon positions.
     */
    updateSpaceIconPositions() {
        // get positions of topbar elements to replicate positions in spaces
        const vertex = new Graphene.Point3D({ x: 0, y: 0 });
        const labelPosition = host.getTopbarMenuLabel().apply_relative_transform_to_point(Main.panel, vertex);
        if (Number.isFinite(labelPosition.x) && Number.isFinite(labelPosition.y))
            this.workspaceLabel.set_position(labelPosition.x, labelPosition.y);

        if (host.getGsettings().get_boolean('show-workspace-indicator')) {
            const focusPosition = host.getTopbarFocusButton().apply_relative_transform_to_point(Main.panel, vertex);
            if (Number.isFinite(focusPosition.x) && Number.isFinite(focusPosition.y))
                this.focusModeIcon.set_position(focusPosition.x, focusPosition.y);
        } else {
            // using gnome pill, set focus icon at first position
            this.focusModeIcon.set_position(0, 0);
        }
    }

    /**
     * Shows the workspace indicator space element.
     * @param {boolean} show
     */
    showWorkspaceIndicator(show = true, force = false) {
        this.updateName();
        if (show && host.getGsettings().get_boolean('show-workspace-indicator')) {
            // if already shown then do nothing
            if (!force && this.workspaceIndicator.is_visible()) {
                return;
            }

            Utils.actor_raise(this.workspaceIndicator);
            this.workspaceIndicator.opacity = 0;
            this.workspaceIndicator.show();
            Easer.addEase(this.workspaceIndicator, {
                opacity: 255,
                time: getAuxAnimationTime(),
            });
        } else {
            // if already shown then do nothing
            if (!force && !this.workspaceIndicator.is_visible()) {
                return;
            }

            Easer.addEase(this.workspaceIndicator, {
                opacity: 0,
                time: getAuxAnimationTime(),
                onComplete: () => this.workspaceIndicator.hide(),
            });
        }
    }

    /**
     * Shows the focusModeIcon space element.
     * @param {boolean} show
     */
    showFocusModeIcon(show = true, force = false) {
        if (show && host.getGsettings().get_boolean('show-focus-mode-icon')) {
            // if already shown then do nothing
            if (!force && this.focusModeIcon.is_visible()) {
                return;
            }

            Utils.actor_raise(this.focusModeIcon);
            this.focusModeIcon.opacity = 0;
            this.focusModeIcon.show();
            Easer.addEase(this.focusModeIcon, {
                opacity: 255,
                time: getAuxAnimationTime(),
            });
        } else {
            // if already hidden then do nothing
            if (!force && !this.focusModeIcon.is_visible()) {
                return;
            }
            Easer.addEase(this.focusModeIcon, {
                opacity: 0,
                time: getAuxAnimationTime(),
                onComplete: () => this.focusModeIcon.hide(),
            });
        }
    }

    createBackground() {
        const monitor = this.monitor;
        if (!monitor) {
            return;
        }

        if (this.background) {
            this.signals.disconnect(this.background);
            this.background.destroy();
        }

        this.background = new Meta.BackgroundActor(
            Object.assign({
                name: "background",
                monitor: monitor.index,
                reactive: true, // Disable the background menu
            }, { meta_display: global.display })
        );

        // GNOME 51 assumes a BackgroundActor always has background content
        // when it is painted. Give it a placeholder before adding it to the
        // scene; updateBackground() replaces this with the workspace image.
        const placeholder = new Meta.Background({ meta_display: global.display });
        placeholder.set_color(Utils.color_from_string(this.color ?? '#000000')[1]);
        this.background.content.set({ background: placeholder });

        this.actor.insert_child_below(this.background, null);

        this.signals.connect(this.background, 'button-press-event',
            (_actor, _event) => {
                if (host.getInGrab()) {
                    return;
                }

                /**
                 * if user clicks on window, then ensureViewport on that window before exiting
                 */
                let [gx, gy] = global.get_pointer();
                let [, x, y] = this.actor.transform_stage_point(gx, gy);
                let windowAtPoint = !host.isGliding() && this.getWindowAtPoint(x, y);
                if (windowAtPoint) {
                    ensureViewport(windowAtPoint, this);
                }

                host.getSpaces().selectedSpace = this;
                host.finishNavigation();
            });

        // ensure this space is active if touched
        this.signals.connect(this.background, 'touch-event',
            (_actor, _event) => {
                this.activateWithFocus(this.selectedWindow, false, false);
            });

        this.signals.connect(this.background, 'scroll-event',
            (_actor, event) => {
                if (!host.getInGrab() && !host.isNavigating())
                    return;
                let dir = event.get_scroll_direction();
                if (dir === Clutter.ScrollDirection.SMOOTH)
                    return;

                let [gx] = event.get_coords();
                if (!gx) {
                    return;
                }

                switch (dir) {
                case Clutter.ScrollDirection.LEFT:
                case Clutter.ScrollDirection.UP:
                    this.switchLeft(false);
                    break;
                case Clutter.ScrollDirection.RIGHT:
                case Clutter.ScrollDirection.DOWN:
                    this.switchRight(false);
                    break;
                }
            });

        this.signals.connect(this.background, 'captured-event', (actor, event) => {
            return host.gesturesHorizontalScroll(this, actor, event);
        });
    }

    setMonitor(monitor, animate = false, options = {}) {
        const commit = options?.commit ?? true;

        // check monitor exists
        if (!monitor) {
            return;
        }

        // Remake the background when we move monitors or after clearMonitor().
        // The size/scale will be incorrect when using fractional scaling.
        if (monitor !== this.monitor || !this.background) {
            if (monitor !== this.monitor) {
                for (const w of this.getWindows())
                    delete w._clampedLayoutSize;
            }
            if (commit) {
                this.monitor = monitor;
            }
            this.createBackground();
            this.updateColor();
            this.updateBackground();

            // update width of windowPositonBarBackdrop (to match monitor)
            this.windowPositionBarBackdrop.width = monitor.width;
        }

        let background = this.background;
        let clip = this.clip;

        this.width = monitor.width;
        this.height = monitor.height;

        let time = animate ? getAuxAnimationTime() : 0;

        Easer.addEase(this.actor,
            {
                x: 0, y: 0, scale_x: 1, scale_y: 1,
                time,
            });
        Easer.addEase(clip,
            { scale_x: 1, scale_y: 1, time });

        clip.set_position(monitor.x, monitor.y);
        clip.set_size(monitor.width, monitor.height);
        clip.set_clip(0, 0,
            monitor.width,
            monitor.height);

        // Border width is CSS px, scaled by St.ThemeContext rather than per-monitor geometry_scale.
        let scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        this.border.set_position(-BORDER_WIDTH * scale, -BORDER_WIDTH * scale);
        this.border.set_size(monitor.width + scale * BORDER_WIDTH * 2,
            monitor.height + scale * BORDER_WIDTH * 2);

        background.set_size(this.width, this.height);
        if (Main.overview.visible)
            OverviewDnd.syncSpaceBackground(this);
        BlurCompat.syncSpaceMonitor(this);

        this.cloneClip.set_size(monitor.width, monitor.height);
        this.cloneClip.set_clip(0, 0, this.width, this.height);
        // transforms break if there's no height
        this.cloneContainer.height = monitor.height;

        this.layout(true, { centerIfOne: false });
        this.emit('monitor-changed');
    }

    addAll(prevSpace) {
        addAllWindows(this, prevSpace);
    }

    // Fix for eg. space.map, see https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Classes#Species
    static get [Symbol.species]() { return Array; }

    selectedIndex() {
        if (this.selectedWindow) {
            return this.indexOf(this.selectedWindow);
        } else {
            return -1;
        }
    }

    destroy() {
        this.stopDrift();
        Utils.later_remove(this._overviewHiddenLaterId);
        this._overviewHiddenLaterId = 0;
        Utils.later_remove(this._layoutLaterId);
        this._layoutLaterId = 0;
        WindowState.clearOverviewFocusOverride(this);
        this._disconnectMetaBackgroundLoaded();
        OverviewDnd.clearSpaceBackground(this);
        BlurCompat.destroySpaceCache(this);
        this.getWindows().forEach(w => {
            removePaperWMFlags(w);
        });
        this.signals.destroy();
        this.signals = null;
        this._defaultShowTopBarSignalId = 0;
        if (this._bgTransitionActor) {
            this._bgTransitionActor.remove_all_transitions();
            this._bgTransitionActor = null;
        }
        if (this._pendingBackground) {
            if (this._pendingBackgroundLoadedId) {
                this._pendingBackground.disconnect(this._pendingBackgroundLoadedId);
                this._pendingBackgroundLoadedId = 0;
            }
            this._pendingBackground.destroy();
            this._pendingBackground = null;
        }
        this._pendingBackgroundLoadedId = 0;
        this._bgTransitionOldBackground?.destroy();
        this._bgTransitionOldBackground = null;
        this.metaBackground?.destroy();
        this.metaBackground = null;
        if (this.background) {
            this.background.destroy();
            this.background = null;
        }
        this.monitor = null;
        if (this.selection) {
            this.selection.get_parent()?.remove_child(this.selection);
            this.selection.destroy();
            this.selection = null;
        }
        if (this.windowPositionBar) {
            this.windowPositionBar.get_parent()?.remove_child(this.windowPositionBar);
            this.windowPositionBar.destroy();
            this.windowPositionBar = null;
        }
        if (this.windowPositionBarBackdrop) {
            this.windowPositionBarBackdrop.get_parent()?.remove_child(this.windowPositionBarBackdrop);
            this.windowPositionBarBackdrop.destroy();
            this.windowPositionBarBackdrop = null;
        }
        this.cloneContainer.destroy();
        this.cloneContainer = null;
        this.clip.destroy();
        this.clip = null;
    }
}

addSignalMethods(Space.prototype);
