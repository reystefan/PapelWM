import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import * as Utils from '../core/utils.js';
import { Easer, getAuxAnimationTime } from '../core/easer.js';
import { monitorAtCurrentPoint } from '../core/pointerWarp.js';
import { addSignalMethods } from '../core/signals.js';
import * as WindowState from '../core/windowState.js';
import * as BlurCompat from '../core/blurCompat.js';
import { NIRI_PRESETS } from '../niri/animator.js';
import * as NiriTransitions from '../niri/transitions.js';
import * as OverviewDnd from '../overview/overviewDnd.js';
import {
    stack_margin,
    FocusModes,
    getMonitorScaleFactor,
    snapToPhysicalPixel,
} from './constants.js';
import { isMaximized, sortWindows } from './windowPredicates.js';
import { ensureViewport, getDefaultFocusMode } from './viewport.js';
import { setFocusMode } from './windowCommands.js';
import {
    removePaperWMFlags,
    animateWindow,
} from './windowLifecycle.js';
import {
    add_handler,
    remove_handler,
} from './windowInsertion.js';
import {
    layoutGrabColumn,
    layoutColumnSimple,
    layoutSpace,
    moveWindowInOverview,
    insertNewWindowAtDropTarget,
    addAllWindows,
} from './spaceLayout.js';
import {
    findBestVisibleWindow,
    syncWindowFrames,
    moveDoneSpace,
    applyClipToClone,
    startAnimateSpace,
    fixOverlays,
} from './spaceFrames.js';
import {
    swapWindow,
    switchLinear,
    switchWindow,
    switchGlobal,
} from './spaceNavigation.js';
import { SpaceDriftController } from './spaceDrift.js';
import { SpaceBackgroundController } from './spaceBackground.js';
import { SpaceChromeController } from './spaceChrome.js';

const BORDER_WIDTH = 8;

let host = null;

/**
 * Inject runtime host callbacks from `tiling/tiling.js`.
 * @param {object | null} newHost
 */
export function setHost(newHost) {
    host = newHost;
}

/**
 * Scrolled and tiled per-monitor workspace (`[[Meta.Window]]` array of columns).
 *
 * Scene hierarchy (monitor-relative coordinates inside `clip`):
 * `clip` -> `actor` (`space-actor`) -> `[background, workspaceIndicator, focusModeIcon,
 * cloneClip -> cloneContainer, border, windowPositionBarBackdrop, windowPositionBar]`.
 *
 * Clones live in `cloneContainer` during scrolling/workspace transitions because
 * real `Meta.WindowActor`s must stay in `global.window_group`; `moveDone()` syncs
 * `move_frame()` and reveals the real actors again.
 */
export class Space extends Array {
    constructor(workspace, container, doInit) {
        super(0);
        this.workspace = workspace;
        this.signals = new Utils.Signals();

        // Windows currently represented by their live Meta.WindowActor
        this.visible = [];
        this._floating = [];
        this._populated = false;
        this._overviewHiddenLaterId = 0;
        this._layoutLaterId = 0;
        this._layoutQueued = false;

        this.focusMode = FocusModes.DEFAULT;
        this.unfocusXPosition = null;

        const getHost = () => host;
        this._drift = new SpaceDriftController(this, getHost);
        this._background = new SpaceBackgroundController(this, getHost);

        const clip = new Clutter.Actor({ name: 'clip' });
        this.clip = clip;
        const actor = new Clutter.Actor({ name: 'space-actor' });
        actor.set_pivot_point(0.5, 0);
        this.actor = actor;

        this._visible = true;
        this.hide(); // Keep inactive spaces hidden for compositor performance

        this._chrome = new SpaceChromeController(this, getHost);

        const cloneClip = new Clutter.Actor({ name: 'clone-clip' });
        this.cloneClip = cloneClip;
        const cloneContainer = new St.Widget({ name: 'clone-container' });
        this.cloneContainer = cloneContainer;

        const selection = new St.Widget({
            name: 'selection',
            style_class: 'papelwm-selection tile-preview',
        });
        this.selection = selection;
        this.signals.connect(selection, 'destroy', () => {
            if (this.selection === selection)
                this.selection = null;
        });
        if (Settings.prefs.selection_border_size <= 0)
            this.hideSelection();

        clip.space = this;
        cloneContainer.space = this;

        container.add_child(clip);
        clip.add_child(actor);
        actor.add_child(cloneClip);
        cloneClip.add_child(cloneContainer);

        this.border = new St.Widget({ name: 'border' });
        this.actor.add_child(this.border);
        this.border.hide();

        this.monitor = null;
        this.width = 0;
        this.height = 0;
        this.targetX = 0;
        this.selectedWindow = null;
        this.leftStack = 0;
        this.rightStack = 0;

        const monitor = Main.layoutManager.primaryMonitor;
        this.setSettings(host.getWorkspaceSettings().getWorkspaceSettings(this.index));

        if (this.showPositionBar)
            this.enableWindowPositionBar();
        this.showFocusModeIcon();

        if (monitor)
            this.setMonitor(monitor);

        if (doInit)
            this.init();
    }

    get background() {
        return this._background?.background ?? null;
    }

    get metaBackground() {
        return this._background?.metaBackground ?? null;
    }

    get usesCustomBackground() {
        return this._background?.usesCustomBackground ?? false;
    }

    get color() {
        return this._background?.color ?? null;
    }

    get focusModeIcon() {
        return this._chrome?.focusModeIcon ?? null;
    }

    get workspaceIndicator() {
        return this._chrome?.workspaceIndicator ?? null;
    }

    get workspaceLabel() {
        return this._chrome?.workspaceLabel ?? null;
    }

    get windowPositionBar() {
        return this._chrome?.windowPositionBar ?? null;
    }

    get windowPositionBarBackdrop() {
        return this._chrome?.windowPositionBarBackdrop ?? null;
    }

    get showTopBar() {
        return this._chrome?.showTopBar ?? false;
    }

    get showPositionBar() {
        return this._chrome?.showPositionBar ?? false;
    }

    get hasTopBar() {
        return Boolean(this.monitor && this.monitor === host.getPanelMonitor());
    }

    get drifting() {
        return this._drift?.active ?? false;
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
        const workspace = this.workspace;
        const prevSpace = saveState.getPrevSpaceByUUID(this.uuid);

        const focusMode = prevSpace?.focusMode;
        const savedTargetX = saveState.prevTargetX.get(this.uuid) ?? prevSpace?.targetX;
        this.addAll(prevSpace);
        saveState.prevSpaces.delete(this.uuid);
        this._populated = true;

        this._chrome.syncBackdropHeight(host.getPanelBoxHeight());
        this.setSpaceTopbarElementsVisible();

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

        this.signals.connect(workspace, 'window-added', (ws, metawindow) => add_handler(ws, metawindow));
        this.signals.connect(workspace, 'window-removed', (ws, metawindow) => remove_handler(ws, metawindow));
        this.signals.connect(Main.overview, 'showing', this.startAnimate.bind(this));
        this.signals.connect(Main.overview, 'hidden', () => {
            const spaces = host.getSpaces();
            if (!spaces.isActiveSpace(this)) {
                WindowState.clearOverviewFocusOverride(this);
                return;
            }

            const monitor = monitorAtCurrentPoint();
            const space = monitor ? spaces.monitors.get(monitor) : null;
            if (space && this !== space)
                space.activateWithFocus(space.selectedWindow, false, false);

            const focusOverride = space ? WindowState.consumeOverviewFocusOverride(space) : null;
            WindowState.clearOverviewFocusOverride(this);

            Utils.later_remove(this._overviewHiddenLaterId);
            this._overviewHiddenLaterId = Utils.later_add(Meta.LaterType.IDLE, () => {
                this._overviewHiddenLaterId = 0;
                const currentSpaces = host?.getSpaces();
                if (!currentSpaces || !this.signals || !space || !space.monitor)
                    return GLib.SOURCE_REMOVE;
                if (focusOverride && !WindowState.isUnmanaging(focusOverride) &&
                    space.indexOf(focusOverride) >= 0 &&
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

        this._background.connectGlobalSettings();
    }

    get index() {
        return this.workspace.index();
    }

    activate(defaultAnimation = true, paperwmAnimation = false) {
        const spaces = host.getSpaces();
        spaces.space_defaultAnimation = defaultAnimation;
        spaces.space_paperwmAnimation = paperwmAnimation;

        this.workspace.activate(global.get_current_time());

        spaces.space_defaultAnimation = true;
        spaces.space_paperwmAnimation = false;
    }

    activateWithFocus(metaWindow, defaultAnimation = true, paperwmAnimation = false) {
        const spaces = host.getSpaces();
        spaces.space_defaultAnimation = defaultAnimation;
        spaces.space_paperwmAnimation = paperwmAnimation;

        if (metaWindow)
            this.workspace.activate_with_focus(metaWindow, global.get_current_time());
        else
            this.workspace.activate(global.get_current_time());

        spaces.space_defaultAnimation = true;
        spaces.space_paperwmAnimation = false;
    }

    show() {
        if (this._visible)
            return;
        this._visible = true;
        this.clip.show();
        for (const col of this) {
            for (const w of col) {
                const actor = w.get_compositor_private();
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
        for (const col of this) {
            for (const w of col) {
                BlurCompat.deactivateBackdrop(w);
                w.clone.cloneActor.source = null;
            }
        }
        for (const w of this._floating)
            BlurCompat.deactivateBackdrop(w);
        BlurCompat.releaseSpaceCache(this);
    }

    workArea() {
        if (!this.monitor || !Main.layoutManager.monitors.includes(this.monitor))
            return { x: 0, y: 0, width: 0, height: 0 };
        const workArea = Main.layoutManager.getWorkAreaForMonitor(this.monitor.index);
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
        const clone = metaWindow.clone;
        const x = clone.x + this.cloneContainer.x;
        const workArea = this.workArea();
        const min = workArea.x;

        return !(x - margin + clone.width < min || x + margin > min + workArea.width);
    }

    isFullyVisible(metaWindow) {
        const clone = metaWindow.clone;
        const x = this.visibleX(metaWindow);
        const workArea = this.workArea();
        const min = workArea.x;

        return min <= x && x + clone.width < min + workArea.width;
    }

    visibleRatio(metaWindow) {
        const clone = metaWindow.clone;
        const x = this.visibleX(metaWindow);
        const workArea = this.workArea();
        const min = workArea.x;
        return min <= x && x + clone.width < min + workArea.width;
    }

    isPlaceable(metaWindow) {
        if (!this.monitor || !Main.layoutManager.monitors.includes(this.monitor))
            return false;
        const clone = metaWindow.clone;
        const x = this.visibleX(metaWindow);
        const workArea = Main.layoutManager.getWorkAreaForMonitor(this.monitor.index);
        const min = workArea.x - this.monitor.x;

        if (x + clone.width < min + stack_margin ||
            x > min + workArea.width - stack_margin) {
            return false;
        }
        // Fullscreen/maximized windows are only placeable aligned to their origin
        if ((isMaximized(metaWindow) && x !== min) ||
            (metaWindow.fullscreen && x !== 0)) {
            return false;
        }
        return true;
    }

    getWindows() {
        return this.reduce((ws, column) => ws.concat(column), []);
    }

    getWindow(index, row) {
        if (row < 0 || index < 0 || index >= this.length)
            return false;

        const column = this[index];
        if (row >= column.length)
            return false;
        return column[row];
    }

    isWindowAtPoint(metaWindow, x, y) {
        const clone = metaWindow.clone;
        const wX = clone.x + this.cloneContainer.x;
        return x >= wX && x <= wX + clone.width &&
            y >= clone.y && y <= clone.y + clone.height;
    }

    getWindowAtPoint(x, y) {
        for (const column of this) {
            for (const w of column) {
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

        if (row !== undefined && this[index])
            this[index].splice(row, 0, metaWindow);
        else
            this.splice(index, 0, [metaWindow]);

        // Keep tiled frames synced when Mutter snaps a window back after move_frame.
        this.signals.connect(metaWindow, 'position-changed', w => {
            // Skip frame snap-back during Overview so Main.moveWindowToMonitorAndWorkspace
            // can complete move_to_monitor() before changing workspace.
            if (host.getInGrab() || WindowState.isBusy(w) || Main.overview.visible || !this.monitor)
                return;

            const f = w.get_frame_rect();
            const clone = w.clone;
            if (!clone)
                return;
            let x = this.visibleX(w);
            const y = this.monitor.y + clone.targetY;
            x = Math.min(this.width - stack_margin, Math.max(stack_margin - f.width, x));
            x += this.monitor.x;

            if (f.x === x && f.y === y) {
                delete w._pos_mismatch_count;
                return;
            }

            // Guard against recursive position-changed loops (PaperWM#769).
            if (w._pos_mismatch_count && w._pos_mismatch_count > 1) {
                console.warn(`clone/window position-changed recursive call: ${w.title}`);
                return;
            }

            w._pos_mismatch_count = w._pos_mismatch_count ? w._pos_mismatch_count + 1 : 0;
            w.move_frame(true, x, y);
        });

        Utils.actor_reparent(metaWindow.clone, this.cloneContainer);

        if (this.length === 1) {
            const workArea = this.workArea();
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
            const windows = this.getWindows();
            const i = windows.indexOf(metaWindow);
            const neighbours = [windows[i - 1], windows[i + 1]].filter(w => w);
            const stack = sortWindows(this, neighbours);
            this.selectedWindow = stack[stack.length - 1];
        }

        const column = this[index];
        const row = column.indexOf(metaWindow);
        column.splice(row, 1);
        const hadSiblings = column.length > 0;
        if (!hadSiblings)
            this.splice(index, 1);

        this.visible.splice(this.visible.indexOf(metaWindow), 1);

        if (WindowState.isResizing(metaWindow))
            NiriTransitions.cancelWindowResize(metaWindow, false);
        OverviewDnd.cancelOverviewResize(metaWindow);

        const clone = metaWindow.clone;
        Utils.actor_remove_child(this.cloneContainer, clone);

        // Detach selection highlight before caller potentially destroys clone
        if (clone.first_child.name === 'selection')
            Utils.actor_remove_child(clone, clone.first_child);

        const actor = metaWindow.get_compositor_private();
        if (actor)
            actor.remove_clip();

        this.layout(true, hadSiblings ? { preset: NIRI_PRESETS.windowResize } : undefined);
        if (this.selectedWindow)
            ensureViewport(this.selectedWindow, this);
        else
            this.selectedWindow = null;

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
            metaWindow.is_on_all_workspaces()) {
            return false;
        }
        this._floating.push(metaWindow);
        Utils.actor_reparent(metaWindow.clone, this.actor);
        return true;
    }

    removeFloating(metaWindow) {
        const i = this._floating.indexOf(metaWindow);
        if (i === -1)
            return false;
        if (WindowState.isResizing(metaWindow))
            NiriTransitions.cancelWindowResize(metaWindow, false);
        OverviewDnd.cancelOverviewResize(metaWindow);
        this._floating.splice(i, 1);
        Utils.actor_remove_child(this.actor, metaWindow.clone);
        return true;
    }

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

    stopDrift() {
        this._drift.stop();
    }

    driftLeft() {
        this._drift.start(-1);
    }

    driftRight() {
        this._drift.start(1);
    }

    visibleX(metaWindow) {
        return metaWindow.clone.targetX + this.targetX;
    }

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
        const column = this[this.indexOf(metaWindow)];
        return column.indexOf(metaWindow);
    }

    globalToViewport(gx, gy) {
        const [, vx, vy] = this.actor.transform_stage_point(gx, gy);
        return [Math.round(vx), Math.round(vy)];
    }

    globalToScroll(gx, gy, { useTarget = false } = {}) {
        const [vx, vy] = this.globalToViewport(gx, gy);
        const sx = vx - (useTarget ? this.targetX : this.cloneContainer.x);
        const sy = vy - this.cloneContainer.y;
        return [Math.round(sx), Math.round(sy)];
    }

    viewportToScroll(vx, vy = 0) {
        return [vx - this.cloneContainer.x, vy - this.cloneContainer.y];
    }

    viewportMoveToX(x, animate = true) {
        const scaleFactor = getMonitorScaleFactor(this.monitor, Main.layoutManager.monitors);
        const snappedX = snapToPhysicalPixel(x, scaleFactor);
        this.targetX = snappedX;
        this.cloneContainer.x = snappedX;
        this.startAnimate();
        if (animate) {
            Easer.addEase(this.cloneContainer, {
                x: snappedX,
                time: getAuxAnimationTime(),
                scaleFactor,
                onComplete: this.moveDone.bind(this),
            });
        } else {
            Easer.removeEase(this.cloneContainer);
            this.moveDone();
        }
    }

    syncWindowFrames() {
        syncWindowFrames(this);
    }

    moveDone(focusedWindowCallback = _focusedWindow => {}) {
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
        if (Settings.prefs.selection_border_size <= 0)
            return;
        this.selection.set_style_class_name('papelwm-selection tile-preview');
    }

    setSelectionActive() {
        this.selection.opacity = 255;
    }

    setSelectionInactive() {
        this.selection.opacity = 140;
    }

    setSettings([uuid, settings]) {
        this.settings = settings;
        this.uuid = uuid;
        this._background.bindWorkspaceSettings(settings);
        this._chrome.bindWorkspaceSettings(settings);
    }

    updateShowTopBar() {
        this._chrome.updateShowTopBar();
    }

    showTopBarChanged() {
        this._chrome.showTopBarChanged();
    }

    updateShowPositionBar() {
        this._chrome.updateShowPositionBar();
    }

    showPositionBarChanged() {
        this._chrome.showPositionBarChanged();
    }

    updateColor() {
        const color = this._background.updateColor();
        this.border.set_style(`
border: ${BORDER_WIDTH}px ${color};
border-radius: ${BORDER_WIDTH}px;
`);
    }

    updateBackground() {
        this._background.updateBackground();
    }

    createBackground() {
        this._background.create();
    }

    updateName() {
        this._chrome.updateName();
    }

    enableWindowPositionBar(enable = true) {
        this._chrome.enableWindowPositionBar(enable);
    }

    updateWindowPositionBar() {
        this._chrome.updateWindowPositionBar();
    }

    setSpaceTopbarElementsVisible(visible = false, options = {}) {
        this._chrome.setSpaceTopbarElementsVisible(visible, options);
    }

    updateSpaceIconPositions() {
        this._chrome.updateSpaceIconPositions();
    }

    showWorkspaceIndicator(show = true, force = false) {
        this._chrome.showWorkspaceIndicator(show, force);
    }

    showFocusModeIcon(show = true, force = false) {
        this._chrome.showFocusModeIcon(show, force);
    }

    setMonitor(monitor, animate = false, { commit = true } = {}) {
        if (!monitor)
            return;

        // Remake the background when moving monitors or after clearMonitor()
        // because fractional scaling invalidates the cached actor dimensions.
        if (monitor !== this.monitor || !this.background) {
            if (monitor !== this.monitor) {
                for (const w of this.getWindows())
                    delete w._clampedLayoutSize;
            }
            if (commit)
                this.monitor = monitor;
            this.createBackground();
            this.updateColor();
            this.updateBackground();
            this._chrome.syncBackdropWidth(monitor.width);
        }

        const clip = this.clip;
        this.width = monitor.width;
        this.height = monitor.height;

        const time = animate ? getAuxAnimationTime() : 0;
        Easer.addEase(this.actor, {
            x: 0, y: 0, scale_x: 1, scale_y: 1,
            time,
        });
        Easer.addEase(clip, { scale_x: 1, scale_y: 1, time });

        clip.set_position(monitor.x, monitor.y);
        clip.set_size(monitor.width, monitor.height);
        clip.set_clip(0, 0, monitor.width, monitor.height);

        // Border width is CSS px, scaled by St.ThemeContext rather than per-monitor geometry_scale.
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        this.border.set_position(-BORDER_WIDTH * scale, -BORDER_WIDTH * scale);
        this.border.set_size(
            monitor.width + scale * BORDER_WIDTH * 2,
            monitor.height + scale * BORDER_WIDTH * 2
        );

        this._background.resize(this.width, this.height);
        if (Main.overview.visible)
            OverviewDnd.syncSpaceBackground(this);
        BlurCompat.syncSpaceMonitor(this);

        this.cloneClip.set_size(monitor.width, monitor.height);
        this.cloneClip.set_clip(0, 0, this.width, this.height);
        // Transforms break if cloneContainer has zero height
        this.cloneContainer.height = monitor.height;

        this.layout(true, { centerIfOne: false });
        this.emit('monitor-changed');
    }

    addAll(prevSpace) {
        addAllWindows(this, prevSpace);
    }

    static get [Symbol.species]() {
        return Array;
    }

    selectedIndex() {
        return this.selectedWindow ? this.indexOf(this.selectedWindow) : -1;
    }

    destroy() {
        this._drift.destroy();
        this._drift = null;
        Utils.later_remove(this._overviewHiddenLaterId);
        this._overviewHiddenLaterId = 0;
        Utils.later_remove(this._layoutLaterId);
        this._layoutLaterId = 0;
        this._layoutQueued = false;
        WindowState.clearOverviewFocusOverride(this);
        this._background.disconnectLoaded();
        OverviewDnd.clearSpaceBackground(this);
        BlurCompat.destroySpaceCache(this);
        this.getWindows().forEach(w => {
            removePaperWMFlags(w);
        });
        this.signals.destroy();
        this.signals = null;
        this._background.destroy();
        this._background = null;
        this.monitor = null;
        if (this.selection) {
            this.selection.get_parent()?.remove_child(this.selection);
            this.selection.destroy();
            this.selection = null;
        }
        this._chrome.destroy();
        this._chrome = null;
        this.cloneContainer.destroy();
        this.cloneContainer = null;
        this.clip.destroy();
        this.clip = null;
    }
}

addSignalMethods(Space.prototype);
