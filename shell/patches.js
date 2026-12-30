/* eslint-disable no-undef */
/* eslint-disable no-invalid-this */
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';
import * as WorkspacesView from 'resource:///org/gnome/shell/ui/workspacesView.js';
import * as WorkspaceThumbnail from 'resource:///org/gnome/shell/ui/workspaceThumbnail.js';
import * as WorkspaceAnimation from 'resource:///org/gnome/shell/ui/workspaceAnimation.js';
import * as AltTab from 'resource:///org/gnome/shell/ui/altTab.js';
import * as WindowManager from 'resource:///org/gnome/shell/ui/windowManager.js';
import * as WindowPreview from 'resource:///org/gnome/shell/ui/windowPreview.js';
import * as Screenshot from 'resource:///org/gnome/shell/ui/screenshot.js';

import * as Settings from '../shared/settings.js';
import * as Utils from '../core/utils.js';
import * as WindowState from '../core/windowState.js';
import * as NiriTransitions from '../niri/transitions.js';
import * as OverviewLayout from '../overview/overviewLayout.js';
import * as Tiling from '../tiling/tiling.js';
import * as Scratch from '../tiling/scratch.js';

/**
  Some of Gnome Shell's default behavior is really sub-optimal when using
  paperWM. Other features are simply not possible to implement without monkey
  patching. This is a collection of monkey patches and preferences which works
  around these problems and facilitates new features.
 */

let savedProps, signals;
let gsettings;
let pillSwipeTimer;
export function enable(extension) {
    savedProps = new Map();
    gsettings = extension.getSettings();

    signals = new Utils.Signals();
    setupSwipeTrackers();
    setupOverrides();
    enableOverrides();
    if (Main.wm._workspaceTracker?._checkWorkspacesId) {
        Utils.later_remove(Main.wm._workspaceTracker._checkWorkspacesId);
        Main.wm._workspaceTracker._checkWorkspacesId = 0;
    }
    setupRuntimeDisables();
    setupActions();
    syncOverviewThumbnails();

    signals.connect(global.window_manager, 'map', (_wm, actor) => {
        const metaWindow = actor?.get_meta_window();
        if (!metaWindow)
            return;
        if (WindowState.isStabilizing(metaWindow)) {
            actor.remove_all_transitions();
            actor.opacity = 0;
            actor.set_scale(1.0, 1.0);
        } else if (metaWindow.clone && (
            metaWindow.clone.get_transition('opacity') ||
            metaWindow.clone.get_transition('scale-x')
        )) {
            actor.remove_all_transitions();
            actor.set_scale(1.0, 1.0);
            actor.set_pivot_point(0, 0);
            actor.hide();
        }
    });
}

export function disable() {
    disableOverrides();
    restoreRuntimeDisables();
    syncOverviewThumbnails({ restoreOnly: true });
    runtimeDisables = [];
    actions.forEach(a => global.stage.add_action(a));
    actions = null;

    signals.destroy();
    signals = null;

    savedProps = null;
    swipeTrackers = null;
    gsettings = null;
    Utils.timeout_remove(pillSwipeTimer);
    pillSwipeTimer = null;
}

export function registerOverrideProp(obj, name, override, warn = true, scope = 'default') {
    if (!obj || !savedProps)
        return;

    // check if prop exists
    const exists = obj?.[name];
    if (!exists && warn) {
        console.warn(`#PapelWM: attempt to override prop for '${name}' failed: is null or undefined`);
    }

    let props = savedProps.get(obj);
    const saved = props && name in props ? props[name].saved : obj[name];
    if (!props) {
        props = {};
        savedProps.set(obj, props);
    }
    props[name] = {
        saved,
        override,
        scope,
    };
}

export function registerOverridePrototype(obj, name, override, scope = 'default') {
    if (!obj)
        return;

    // check if method for prototype exists
    const exists = obj?.prototype?.[name];
    if (!exists) {
        console.warn(`#PapelWM: attempt to override prototype for '${name}' failed: is null or undefined`);
    }

    registerOverrideProp(obj.prototype, name, override, true, scope);
}

export function getSavedProp(obj, name) {
    if (!savedProps)
        return undefined;
    let props = savedProps.get(obj);
    if (!props)
        return undefined;
    let prop = props[name];
    if (!prop)
        return undefined;
    return prop.saved;
}

export function getSavedPrototype(obj, name) {
    return getSavedProp(obj.prototype, name);
}

export function disableOverride(obj, name) {
    obj[name] = getSavedProp(obj, name);
}

export function unregisterOverride(obj, name) {
    if (!savedProps || !obj)
        return;
    let props = savedProps.get(obj);
    if (!props || !(name in props))
        return;
    obj[name] = props[name].saved;
    delete props[name];
    if (Object.keys(props).length === 0)
        savedProps.delete(obj);
}

export function unregisterScope(scope) {
    if (!savedProps || !scope)
        return;

    const entries = [];
    for (const [obj, props] of savedProps) {
        for (const name in props) {
            if (props[name].scope === scope)
                entries.push([obj, name]);
        }
    }

    for (const [obj, name] of entries.reverse())
        unregisterOverride(obj, name);
}

export function enableOverride(obj, name) {
    if (!savedProps || !obj)
        return;
    let props = savedProps.get(obj);
    if (!props || !(name in props))
        return;
    let override = props[name].override;
    if (override !== undefined) {
        obj[name] = override;
    }
}

/**
 * Sets up PaperWM overrides (needed for operations).  These overrides are registered and restored
 * on PaperWM disable.
 */
export function setupOverrides() {
    registerOverridePrototype(WorkspaceAnimation.WorkspaceAnimationController, 'animateSwitch',
        // WorkspaceAnimation.WorkspaceAnimationController.animateSwitch
        // Disable the workspace switching animation in Gnome 40+
        function (_from, _to, _direction, onComplete) {
            // ensure swipeTrackers are disabled after this
            const reset = () => {
                // gnome windows switch animation time = 250, do that plus a little more
                Utils.timeout_remove(pillSwipeTimer);
                pillSwipeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
                    pillSwipeTimer = null;
                    swipeTrackers?.forEach(t => {
                        t.enabled = false;
                    });
                    return GLib.SOURCE_REMOVE;
                });
            };

            if (Tiling.inPreview) {
                onComplete();
                reset();
                return;
            }

            // if using PaperWM workspace switch animation, just do complete here
            if (!Tiling.spaces.space_defaultAnimation) {
                onComplete();
                reset();
                return;
            }

            // if switching to a paperwm space that is already shown on a monitor
            // from / to are workspace indices
            const toSpace = Tiling.spaces.spaceOfIndex(_to);

            const spaces = Array.from(Tiling.spaces.monitors.values());
            const toOnMonitor = spaces.some(space => space === toSpace);
            if (toOnMonitor) {
                onComplete();
                reset();
                return;
            }

            // standard gnome switch animation
            const saved = getSavedPrototype(WorkspaceAnimation.WorkspaceAnimationController, 'animateSwitch');
            saved.call(this, _from, _to, _direction, onComplete);
            reset();
        });

    registerOverridePrototype(WorkspaceAnimation.WorkspaceAnimationController, '_prepareWorkspaceSwitch',
        function (workspaceIndices) {
            const saved = getSavedPrototype(WorkspaceAnimation.WorkspaceAnimationController, '_prepareWorkspaceSwitch');
            // hide selection during workspace switch
            Tiling.spaces.forEach(s => s.hideSelection());
            saved.call(this, workspaceIndices);
        });

    registerOverridePrototype(WorkspaceAnimation.WorkspaceAnimationController, '_finishWorkspaceSwitch',
        function (switchData) {
            const saved = getSavedPrototype(WorkspaceAnimation.WorkspaceAnimationController,
                '_finishWorkspaceSwitch');
            // ensure selection is shown after workspaces swtching
            Tiling.spaces.forEach(s => s.showSelection());
            saved.call(this, switchData);
        });

    registerOverrideProp(Main.wm._workspaceTracker, '_checkWorkspaces', _checkWorkspaces);

    if (WindowManager.TouchpadWorkspaceSwitchAction) // disable 4-finger swipe
        registerOverridePrototype(WindowManager.TouchpadWorkspaceSwitchAction, '_checkActivated', () => false);

    // disable swipe gesture trackers
    swipeTrackers.forEach(t => {
        registerOverrideProp(t, "enabled", false, false);
    });

    /**
     * Used on overview layout.  UnalignedLayoutStrategy is not exported in Gnome 45, and hence
     * we need to override this function and call PaperWM customised UnalignedLayoutStrategy found
     * in overlayout.js.
     */
    registerOverridePrototype(Workspace.WorkspaceLayout, '_createBestLayout', function(area) {
        // Delegate non-Workspace subclasses (e.g. ScreenshotUI's UIWindowSelectorLayout) to native layout
        if (!(this._container?.get_parent() instanceof Workspace.Workspace)) {
            const saved = getSavedPrototype(Workspace.WorkspaceLayout, '_createBestLayout');
            return saved.call(this, area);
        }

        const [rowSpacing, columnSpacing] =
        this._adjustSpacingAndPadding(this._spacing, this._spacing, null);

        const metaWorkspace = this._metaWorkspace;
        const space = metaWorkspace ? Tiling.spaces?.spaceOf(metaWorkspace) : null;
        const usePaperStrip = Boolean(
            space &&
            space.monitor?.index === this._monitorIndex &&
            !gsettings.get_boolean('only-scratch-in-overview')
        );

        if (usePaperStrip) {
            this._layoutStrategy = new OverviewLayout.StripLayoutStrategy({
                monitor: Main.layoutManager.monitors[this._monitorIndex] ?? space.monitor,
                space,
                layoutManager: this,
                rowSpacing,
                columnSpacing,
                centerFocusMode: Tiling.FocusModes.CENTER,
            });
            return this._layoutStrategy.computeLayout(this._sortedWindows, { numRows: 1 });
        }

        // Fallback for only-scratch-in-overview and non-strip workspaces (e.g. ExtraWorkspaceView)
        this._layoutStrategy = new OverviewLayout.UnalignedLayoutStrategy({
            monitor: Main.layoutManager.monitors[this._monitorIndex],
            rowSpacing,
            columnSpacing,
            spaceOfWindow: mw => Tiling.spaces?.spaceOfWindow(mw) ?? null,
        });

        let lastLayout = null;
        let lastNumColumns = -1;
        let lastScale = 0;
        let lastSpace = 0;

        for (let numRows = 1; ; numRows++) {
            const numColumns = Math.ceil(this._sortedWindows.length / numRows);

            // If adding a new row does not change column count just stop
            // (for instance: 9 windows, with 3 rows -> 3 columns, 4 rows ->
            // 3 columns as well => just use 3 rows then)
            if (numColumns === lastNumColumns)
                break;

            const layout = this._layoutStrategy.computeLayout(this._sortedWindows, {
                numRows,
            });

            const [scale, spaceLeft] = this._layoutStrategy.computeScaleAndSpace(layout, area);

            if (lastLayout && !this._isBetterScaleAndSpace(lastScale, lastSpace, scale, spaceLeft))
                break;

            lastLayout = layout;
            lastNumColumns = numColumns;
            lastScale = scale;
            lastSpace = spaceLeft;
        }

        return lastLayout;
    });


    registerOverridePrototype(Workspace.Workspace, '_isOverviewWindow', function (win) {
        win = win.meta_window ?? win; // should be metawindow, but get if not
        // upstream (gnome value result - whta it would have done)
        const saved = getSavedPrototype(Workspace.Workspace, '_isOverviewWindow');
        const upstreamValue = saved?.call(this, win) ?? !win.skip_taskbar;

        if (Scratch.isScratchWindow(win)) {
            if (gsettings.get_boolean('only-scratch-in-overview')) {
                return upstreamValue;
            }

            if (gsettings.get_boolean('disable-scratch-in-overview')) {
                return false;
            }
        }

        // if here then not scratch
        if (gsettings.get_boolean('only-scratch-in-overview')) {
            return false;
        }

        return upstreamValue;
    });

    const checkScratch = (metaWindow, metaWorkspace) => {
        if (Scratch.isScratchWindow(metaWindow)) {
            // check workspace match
            return metaWorkspace === metaWindow?.get_workspace();
        }

        return false;
    };
    registerOverridePrototype(Workspace.Workspace, '_isMyWindow', function(window) {
        if (checkScratch(window, this.metaWorkspace)) {
            return true;
        }

        const space = Tiling.spaces?.spaceOf(this.metaWorkspace);
        if (!space)
            return false;
        const onSpace = space.indexOf(window) >= 0;
        const onMonitor = this._monitor === space.monitor;
        return onSpace && onMonitor;
    });
    registerOverridePrototype(WorkspaceThumbnail.WorkspaceThumbnail, '_isMyWindow', function(actor) {
        const window = actor.meta_window;
        if (checkScratch(window, this.metaWorkspace)) {
            return true;
        }

        const space = Tiling.spaces?.spaceOf(this.metaWorkspace);
        if (!space)
            return false;
        const onSpace = space.indexOf(window) >= 0;
        const onMonitor = this.monitorIndex === space.monitor?.index;
        return onSpace && onMonitor;
    });

    const origWorkspaceWindowLeftMonitor = Workspace.Workspace.prototype._windowLeftMonitor;
    registerOverridePrototype(Workspace.Workspace, '_windowLeftMonitor',
        function(metaDisplay, monitorIndex, metaWin) {
            const saved = getSavedPrototype(Workspace.Workspace, '_windowLeftMonitor') ??
                origWorkspaceWindowLeftMonitor;
            // Off-edge strip windows can overlap an adjacent monitor while still owned
            // by this Space; keep their preview unless _isMyWindow no longer holds.
            if (savedProps && monitorIndex === this.monitorIndex &&
                metaWin && !Scratch.isScratchWindow(metaWin) &&
                this._isMyWindow(metaWin)) {
                return;
            }
            saved.call(this, metaDisplay, monitorIndex, metaWin);
        });

    const origThumbnailWindowLeftMonitor =
        WorkspaceThumbnail.WorkspaceThumbnail.prototype._windowLeftMonitor;
    registerOverridePrototype(WorkspaceThumbnail.WorkspaceThumbnail, '_windowLeftMonitor',
        function(metaDisplay, monitorIndex, metaWin) {
            const saved = getSavedPrototype(
                WorkspaceThumbnail.WorkspaceThumbnail, '_windowLeftMonitor'
            ) ?? origThumbnailWindowLeftMonitor;
            if (savedProps && monitorIndex === this.monitorIndex &&
                metaWin && !Scratch.isScratchWindow(metaWin)) {
                const winActor = metaWin.get_compositor_private();
                if (winActor && this._isMyWindow(winActor))
                    return;
            }
            saved.call(this, metaDisplay, monitorIndex, metaWin);
        });

    /**
     * Resolve issue where window that is set to minimise-on-close should be removed
     * from tiling (stick) before closing.  See https://github.com/paperwm/PaperWM/issues/608.
     */
    registerOverridePrototype(WindowPreview.WindowPreview, '_deleteAll', function() {
        const windows = this.window_container.layout_manager.get_windows();

        // Delete all windows, starting from the bottom-most (most-modal) one
        for (const window of windows.reverse()) {
            window.stick();
            window.delete(global.get_current_time());
        }

        this._closeRequested = true;
    });

    /**
     * Always show workspace thumbnails in overview if more than one workspace.
     * See original function at:
     * https://gitlab.gnome.org/GNOME/gnome-shell/-/blob/gnome-44/js/ui/workspaceThumbnail.js#L690
     */
    registerOverridePrototype(WorkspaceThumbnail.ThumbnailsBox, '_updateShouldShow',
        function () {
            const { nWorkspaces } = global.workspace_manager;
            const shouldShow = nWorkspaces > 1;

            if (this._shouldShow === shouldShow)
                return;

            this._shouldShow = shouldShow;
            this.notify('should-show');
        });

    const origUpdateWorkspacesViews =
        WorkspacesView.WorkspacesDisplay.prototype._updateWorkspacesViews;
    registerOverridePrototype(WorkspacesView.WorkspacesDisplay, '_updateWorkspacesViews',
        function () {
            const saved = getSavedPrototype(
                WorkspacesView.WorkspacesDisplay, '_updateWorkspacesViews'
            ) ?? origUpdateWorkspacesViews;
            saved.call(this);
            if (savedProps && Main.overview.visible && !Main.overview.closing)
                syncOverviewThumbnails();
        });

    /**
     * Provides ability to set AltTab window preview sizes (which is a little harder in 45+).
     * https://gitlab.gnome.org/GNOME/gnome-shell/-/blob/main/js/ui/altTab.js#L1002
     */
    registerOverridePrototype(AltTab.WindowIcon, '_init', function(window, mode) {
        const saved = getSavedPrototype(AltTab.WindowIcon, '_init');
        saved.call(this, window, mode);

        const WINDOW_PREVIEW_SIZE = 128;
        const AppIconMode = {
            THUMBNAIL_ONLY: 1,
            APP_ICON_ONLY: 2,
            BOTH: 3,
        };
        const APP_ICON_SIZE = 96;
        const APP_ICON_SIZE_SMALL = 48;

        let mutterWindow = this.window.get_compositor_private();

        this._icon.destroy_all_children();

        this.monitor = Tiling.spaces?.selectedSpace?.monitor ?? Main.layoutManager.primaryMonitor;
        let _createWindowClone = (window, size) => {
            let [width, height] = window.get_size();
            let scale = Math.min(1.0, size / width, size / height);
            return new Clutter.Clone({
                source: window,
                width: width * scale,
                height: height * scale,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                // usual hack for the usual bug in ClutterBinLayout...
                x_expand: true,
                y_expand: true,
            });
        };

        let size;
        let scaleFactor = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const scale = Settings.prefs.window_switcher_preview_scale;
        // scale size based on PaperWM's minimap-scale
        if (scale > 0 && this.monitor) {
            size = Math.round(this.monitor.height * scale);
        } else {
            size = WINDOW_PREVIEW_SIZE;
        }
        switch (mode) {
        case AppIconMode.THUMBNAIL_ONLY:
            this._icon.add_child(_createWindowClone(mutterWindow, size * scaleFactor));
            break;

        case AppIconMode.BOTH:
            this._icon.add_child(_createWindowClone(mutterWindow, size * scaleFactor));

            if (this.app) {
                this._icon.add_child(
                    this._createAppIcon(this.app, APP_ICON_SIZE_SMALL));
            }
            break;

        case AppIconMode.APP_ICON_ONLY:
            size = APP_ICON_SIZE;
            this._icon.add_child(this._createAppIcon(this.app, size));
        }

        this._icon.set_size(size * scaleFactor, size * scaleFactor);
    });

    registerOverridePrototype(Screenshot.ScreenshotUI, 'open', async function(mode) {
        const saved = getSavedPrototype(Screenshot.ScreenshotUI, 'open');

        if (!Main.overview.visible) {
            Tiling?.spaces.forEach(s => {
                s.visible.forEach(w => {
                    w.get_compositor_private()?.remove_clip();
                });
            });
        }

        await saved.call(this, mode);
    });

    registerOverridePrototype(Screenshot.ScreenshotUI, 'close', function(instantly) {
        const saved = getSavedPrototype(Screenshot.ScreenshotUI, 'close');

        if (!Main.overview.visible) {
            Tiling?.spaces.forEach(s => {
                s.visible.forEach(w => {
                    s.applyClipToClone(w);
                });
            });
        }

        saved.call(this, instantly);
    });

    /**
     * Suppress GNOME Shell's built-in map/resize/size-change actor animations for
     * windows managed by PapelWM's stabilizer, manual resize transitions, and tiling
     * layout, while leaving window close (`_destroyWindow`) and non-tiled windows to
     * GNOME Shell's native animations.
     *
     * Why `_shouldAnimateActor` (with stack inspection for `_mapWindow` and
     * `_sizeChangeWindow`) is required on GNOME Shell 51:
     * 1. `WindowManager` connects `_mapWindow.bind(this)` and
     *    `_sizeChangeWindow.bind(this)` at shell startup (`ui/windowManager.js`),
     *    so prototype overrides on those handlers are never invoked, and extension
     *    listeners run after `_shouldAnimateActor` has already decided to wait for
     *    Overview hide or call `_prepareAnimationInfo()`.
     * 2. `_shouldAnimate()` returns `true` during `Main.overview.visible && Main.overview.closing`,
     *    which would otherwise enter `_waitForOverviewToHide()` on map.
     * 3. `_mapWindow`, `_destroyWindow`, `_minimizeWindow`, and `_unminimizeWindow` all pass
     *    the exact same `[NORMAL, DIALOG, MODAL_DIALOG]` `types` array, so `types` alone cannot
     *    distinguish `_mapWindow` in Overview from other window transitions.
     * 4. For `_sizeChangeWindow`, returning `false` lets `WindowManager` skip
     *    `_prepareAnimationInfo()` and call `completed_size_change(actor)` itself.
     *    `shellwm::size-change` fires before `metaWindow.fullscreen` becomes `true`
     *    on `make_fullscreen`, so suppressing all tiled `_sizeChangeWindow` calls
     *    avoids overriding private `_prepareAnimationInfo()` and keeps fullscreen
     *    enter/exit symmetric without overlapping `Space.cloneContainer`.
     */
    registerOverridePrototype(WindowManager.WindowManager, '_shouldAnimateActor', function (actor, types) {
        const metaWindow = actor?.get_meta_window();
        if (metaWindow) {
            const stabilizing = Boolean(WindowState.isStabilizing(metaWindow));
            const resizing = Boolean(
                WindowState.isResizing(metaWindow) || NiriTransitions.isWindowResizing(metaWindow)
            );
            if (stabilizing || resizing) {
                this._sizeChangeWindowDone(this._shellwm, actor);
                actor.remove_all_transitions();
                if (stabilizing)
                    actor.opacity = 0;
                return false;
            }

            // Check top call frames (resilient to other extensions wrapping _shouldAnimateActor)
            const stackFrames = (new Error().stack || '').split('\n').slice(1, 5);
            const space = Tiling.spaces?.spaceOfWindow(metaWindow);
            const isTiledWindow = Boolean(space && space.indexOf(metaWindow) !== -1);
            const inGrab = Tiling.inGrab;
            const isGrabWindow = Boolean(
                WindowState.isEndingGrab(metaWindow) ||
                (inGrab && inGrab.window === metaWindow)
            );

            if (stackFrames.some(line => line.includes('_mapWindow'))) {
                if (Main.overview.visible &&
                    metaWindow.window_type === Meta.WindowType.NORMAL &&
                    !metaWindow.is_override_redirect()) {
                    actor.remove_all_transitions();
                    actor.opacity = 255;
                    actor.set_scale(1.0, 1.0);
                    actor.set_pivot_point(0, 0);
                    return false;
                }

                const openingOnClone = Boolean(metaWindow.clone && (
                    metaWindow.clone.get_transition('opacity') ||
                    metaWindow.clone.get_transition('scale-x')
                ));
                if (openingOnClone || isTiledWindow) {
                    actor.remove_all_transitions();
                    actor.set_scale(1.0, 1.0);
                    actor.set_pivot_point(0, 0);
                    if (openingOnClone)
                        actor.hide();
                    return false;
                }
            }

            if ((isTiledWindow || isGrabWindow) &&
                stackFrames.some(line => line.includes('_sizeChangeWindow'))) {
                this._sizeChangeWindowDone(this._shellwm, actor);
                return false;
            }
        }

        const saved = getSavedPrototype(WindowManager.WindowManager, '_shouldAnimateActor');
        return saved.call(this, actor, types);
    });
}

function syncOverviewThumbnails({ restoreOnly = false } = {}) {
    const controls = Main.overview._overview?._controls;
    if (!controls)
        return;

    // Only populate thumbnails once 'showing' has already been emitted; during normal
    // _animateVisible(), _updateWorkspacesViews() runs before 'showing' and Topbar
    // restores panelBox/workArea on 'showing'.
    const overviewShown =
        Main.overview.visible &&
        !Main.overview.closing &&
        Main.overview._shownState !== 'HIDDEN';

    const syncBox = tb => {
        if (!restoreOnly && overviewShown && tb._thumbnails.length === 0)
            tb._createThumbnails();
        else
            tb._updateShouldShow();
    };

    const primaryThumbnails = controls._thumbnailsBox;
    if (primaryThumbnails)
        syncBox(primaryThumbnails);

    for (const view of controls._workspacesDisplay._workspacesViews) {
        const tb = view._thumbnails;
        if (!tb)
            continue;
        syncBox(tb);
        if (restoreOnly)
            continue;

        // SecondaryMonitorDisplay._updateThumbnailVisibility() returns early when
        // tb.visible already matches while an earlier expand-fraction hide ease is
        // still in flight; cancel mismatched or initial hide transitions so the
        // secondary thumbnails box cannot vanish after enable() or workspace creation.
        const expectedVisible =
            tb.should_show && !view._settings.get_boolean('workspaces-only-on-primary');
        const targetExpand = expectedVisible ? 1 : 0;
        const transition = tb.get_transition('expand-fraction');
        const transitionFinal = transition
            ? transition.get_interval().peek_final_value()
            : null;
        const hasStaleTransition = Boolean(
            transition && (transitionFinal !== targetExpand || !expectedVisible)
        );
        if (hasStaleTransition ||
            (!transition && (tb.visible !== expectedVisible || tb.expandFraction !== targetExpand))) {
            tb.remove_transition('expand-fraction');
            tb.visible = expectedVisible;
            tb.expandFraction = targetExpand;
            if (expectedVisible)
                view._updateThumbnailParams();
            view.queue_relayout();
        }
    }
}

/**
 * Enables any registered overrides.
 */
export function enableOverrides() {
    if (!savedProps)
        return;
    for (let [obj, props] of savedProps) {
        for (let name in props) {
            enableOverride(obj, name);
        }
    }
}

export function disableOverrides() {
    if (!savedProps)
        return;
    for (let [obj, props] of savedProps) {
        for (let name in props) {
            obj[name] = props[name].saved;
        }
    }
}

/**
 * Saves the original setting value (boolean) to restore on disable.
 * We save a backup of the user's setting to PaperWM settings (schema)
 * for safety (in case gnome terminates etc.).  This ensures original
 * user settings will be restored on next PaperWM disable.
 * @param key
 */
let runtimeDisables = [];
export function saveRuntimeDisable(schemaSettings, key, disableValue, backupSettings = gsettings) {
    try {
        let origValue = schemaSettings.get_boolean(key);
        schemaSettings.set_boolean(key, disableValue);

        // save a backup copy to PaperWM settings (for restore)
        let pkey = `restore-${key}`;

        /**
         * Now if paperwm settings has restore values, it means
         * that they weren't previously restore properly (since on
         * successful restore we clear the values).
         */
        if (backupSettings.get_string(pkey) === '') {
            backupSettings.set_string(pkey, origValue.toString());
        }

        // we want to restore from PaperWM back settings (safer)
        let restore = (targetSettings = schemaSettings, targetBackup = backupSettings) => {
            let value = targetBackup.get_string(pkey);
            // if value is empty, do nothing
            if (value === '') {
                return;
            }

            let bvalue = value === 'true';
            targetSettings.set_boolean(key, bvalue);

            // after restore, empty papermw saved value
            targetBackup.set_string(pkey, '');
        };

        runtimeDisables.push(restore);
    } catch (e) {
        console.error(e);
    }
}

/**
 * PaperWM disables certain behaviours during runtime.
 * The user original settings are saved to PaperWM's settings (schema) for restoring
 * purposes (we save to PaperWM's setting just in gnome terminates before PaperWM can
 * restore the original user settings).  These settings are then restored on disable().
 */
export function setupRuntimeDisables() {
    runtimeDisables = [];
    // Use short-lived Gio.Settings instances because delay() permanently enables
    // delay_apply even after apply().
    const mutterBatch = new Gio.Settings({ schema_id: 'org.gnome.mutter' });
    const backupBatch = new Gio.Settings({ settings_schema: gsettings.settings_schema });
    mutterBatch.delay();
    backupBatch.delay();

    saveRuntimeDisable(mutterBatch, 'attach-modal-dialogs', false, backupBatch);
    saveRuntimeDisable(mutterBatch, 'workspaces-only-on-primary', false, backupBatch);
    saveRuntimeDisable(mutterBatch, 'edge-tiling', false, backupBatch);
    saveRuntimeDisable(mutterBatch, 'auto-maximize', false, backupBatch);

    backupBatch.apply();
    mutterBatch.apply();
}

/**
 * Restores the runtime settings that were disabled when
 * PaperWM was enabled.
 */
export function restoreRuntimeDisables() {
    const mutterBatch = new Gio.Settings({ schema_id: 'org.gnome.mutter' });
    const backupBatch = new Gio.Settings({ settings_schema: gsettings.settings_schema });
    mutterBatch.delay();
    backupBatch.delay();

    runtimeDisables.forEach(restore => {
        try {
            restore(mutterBatch, backupBatch);
        } catch (e) {
            console.error(e);
        }
    });

    mutterBatch.apply();
    backupBatch.apply();
}

/**
 * Swipetrackers that should be disabled.  Locations of swipetrackers may
 * move from gnome version to gnome version.  Next to the swipe tracker locations
 * below are the gnome versions when they were first (or last) seen.
 */
export let swipeTrackers; // exported
export function setupSwipeTrackers() {
    swipeTrackers = [
        Main?.overview?._overview?._controls?._appDisplay?._swipeTracker, // gnome 49+
        Main?.overview?._swipeTracker, // gnome 40+
        Main?.overview?._overview?._controls?._workspacesDisplay?._swipeTracker, // gnome 40+
        Main?.wm?._workspaceAnimation?._swipeTracker, // gnome 40+
        Main?.wm?._swipeTracker, // gnome 38 (and below)
    ].filter(t => typeof t !== 'undefined');
}

let actions;
export function setupActions() {
    /*
     * Some actions work rather poorly.
     * In particular the 3-finger hold + tap can randomly activate a minimized
     * window when tapping after a 3-finger swipe
     */
    // eslint-disable-next-line array-callback-return
    actions = global.stage.get_actions().filter(a => {
        switch (a.constructor) {
        case WindowManager.AppSwitchAction:
            return true;
        }
    });
    actions.forEach(a => global.stage.remove_action(a));
}

export function _checkWorkspaces() {
    let workspaceManager = global.workspace_manager;
    let i;
    let emptyWorkspaces = [];
    let minimum = Meta.prefs_get_dynamic_workspaces()
        ? Main.layoutManager.monitors.length + 1
        : Main.layoutManager.monitors.length;

    if (!Meta.prefs_get_dynamic_workspaces()) {
        // if less spaces than minimum, create!
        let created = 0;
        while (workspaceManager.nWorkspaces < minimum) {
            workspaceManager.append_new_workspace(false, global.get_current_time());
            created++;
        }

        if (created > 0) {
            Main.notify(
                `PapelWM (created ${created} workspaces)`,
                `PapelWM requires a minimum of ${minimum} workspaces for you monitor configuration.`
            );
        }

        this._checkWorkspacesId = 0;
        return false;
    }

    // Update workspaces only if Dynamic Workspace Management has not been paused by some other function
    if (this._pauseWorkspaceCheck || Tiling.inPreview)
        return true;

    for (i = 0; i < this._workspaces.length; i++) {
        let lastRemoved = this._workspaces[i]._lastRemovedWindow;
        if ((lastRemoved &&
             (lastRemoved.get_window_type() === Meta.WindowType.SPLASHSCREEN ||
              lastRemoved.get_window_type() === Meta.WindowType.DIALOG ||
              lastRemoved.get_window_type() === Meta.WindowType.MODAL_DIALOG)) ||
            this._workspaces[i]._keepAliveId)
            emptyWorkspaces[i] = false;
        else
            emptyWorkspaces[i] = true;
    }

    let sequences = Shell.WindowTracker.get_default().get_startup_sequences();
    for (i = 0; i < sequences.length; i++) {
        let index = sequences[i].get_workspace();
        if (index >= 0 && index <= workspaceManager.n_workspaces)
            emptyWorkspaces[index] = false;
    }

    let windows = global.get_window_actors();
    for (i = 0; i < windows.length; i++) {
        let actor = windows[i];
        let win = actor.get_meta_window();

        if (win.is_on_all_workspaces())
            continue;

        let workspaceIndex = win.get_workspace().index();
        emptyWorkspaces[workspaceIndex] = false;
    }

    // If dynamic workspaces are enabled, keep an extra spare workspace.
    // Otherwise, require only one workspace per monitor.
    for (i = 0; i < minimum; i++) {
        if (i >= emptyWorkspaces.length) {
            workspaceManager.append_new_workspace(false, global.get_current_time());
            emptyWorkspaces.push(true);
        }
    }

    // If we don't have an empty workspace at the end, add one
    if (!emptyWorkspaces[emptyWorkspaces.length - 1]) {
        workspaceManager.append_new_workspace(false, global.get_current_time());
        emptyWorkspaces.push(true);
    }

    let lastIndex = emptyWorkspaces.length - 1;
    let lastEmptyIndex = emptyWorkspaces.lastIndexOf(false) + 1;
    let activeWorkspaceIndex = workspaceManager.get_active_workspace_index();

    // Keep the active workspace
    emptyWorkspaces[activeWorkspaceIndex] = false;

    // Keep a minimum number of spaces
    for (i = 0; i < Math.max(Main.layoutManager.monitors.length, minimum); i++) {
        emptyWorkspaces[i] = false;
    }

    // Keep visible spaces
    if (Tiling?.spaces?.monitors) {
        for (let [, space] of Tiling.spaces.monitors) {
            emptyWorkspaces[space.workspace.index()] = false;
        }
    }

    // Delete empty workspaces except for the last one; do it from the end
    // to avoid index changes
    for (i = lastIndex; i >= 0; i--) {
        // eslint-disable-next-line eqeqeq
        if (emptyWorkspaces[i] && i != lastEmptyIndex) {
            workspaceManager.remove_workspace(this._workspaces[i]
                , global.get_current_time());
        }
    }

    this._checkWorkspacesId = 0;
    return false;
}
