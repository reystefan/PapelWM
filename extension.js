/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2017-2026 PaperWM contributors (https://github.com/paperwm/PaperWM)
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as PointerWarp from './core/pointerWarp.js';
import * as WindowState from './core/windowState.js';
import * as BlurCompat from './core/blurCompat.js';
import * as WindowStabilizer from './core/windowStabilizer.js';
import { CONFIG_DIR_NAME } from './shared/schema.js';
import * as Settings from './shared/settings.js';
import * as OverrideRegistry from './shell/overrideRegistry.js';
import * as Patches from './shell/patches.js';
import * as Gestures from './shell/gestures.js';
import * as Keybindings from './shell/keybindings.js';
import * as MotionAnimator from './motion/animator.js';
import * as ResizeTransitions from './motion/transitions.js';
import * as OverviewDnd from './overview/overviewDnd.js';
import * as Tiling from './tiling/tiling.js';
import * as Scratch from './tiling/scratch.js';
import * as Navigator from './tiling/navigator.js';
import * as Grab from './tiling/grab.js';
import * as App from './tiling/app.js';
import * as Topbar from './ui/topbar.js';
import * as Stackoverlay from './ui/stackoverlay.js';
import * as LiveAltTab from './ui/liveAltTab.js';
import * as Background from './ui/background.js';

import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

/**
   The currently used modules
     - tiling is the main module, responsible for tiling and workspaces

     - navigator is used to initiate a discrete navigation.
       Focus is only switched when the navigation is done.

     - keybindings is a utility wrapper around mutters keybinding facilities.

     - scratch is used to manage floating windows, or scratch windows.

     - liveAltTab is a simple altTab implementiation with live previews.

     - stackoverlay is somewhat kludgy. It makes clicking on the left or right
       edge of the screen always activate the partially (or sometimes wholly)
       concealed window at the edges.

     - app creates new windows based on the current application. It's possible
       to create custom new window handlers.

     - Patches is used for monkey patching gnome shell behavior which simply
       doesn't fit PapelWM.

     - topbar adds the workspace name to the topbar and styles it.

     - gestures is responsible for 3-finger swiping (only works in wayland).

     Notes of ordering:
        - several modules import settings, so settings should be before them;
          - settings.js should not depend on other PapelWM modules;
        - Settings should be before Patches (for reverse order disable);
 */

export default class PapelWM extends Extension {
    modules = [
        PointerWarp, Settings, WindowState, BlurCompat, OverrideRegistry, Patches, MotionAnimator, WindowStabilizer, ResizeTransitions,
        Gestures, Keybindings, LiveAltTab, Navigator, Stackoverlay, Scratch,
        Background, Tiling, Topbar, App, Grab, OverviewDnd,
    ];

    #userStylesheet = null;
    #gsettings = null;
    #animationSpeedSignalId = 0;

    enable() {
        console.debug('#PapelWM enabled');
        this.enableUserConfig();
        this.enableUserStylesheet();

        this.#gsettings = this.getSettings();
        const syncAnimationSpeed = () => {
            MotionAnimator.driver.setAnimationSpeed(this.#gsettings.get_double('animation-speed'));
        };
        syncAnimationSpeed();
        this.#animationSpeedSignalId = this.#gsettings.connect(
            'changed::animation-speed',
            syncAnimationSpeed
        );

        WindowState.setPurgeScheduler(callback => {
            let id = GLib.idle_add(GLib.PRIORITY_LOW, () => {
                id = 0;
                callback();
                return GLib.SOURCE_REMOVE;
            });
            return () => {
                if (id) {
                    GLib.Source.remove(id);
                    id = 0;
                }
            };
        });

        ResizeTransitions.setHost({
            allocateClone: metaWindow => Tiling.allocateClone(metaWindow),
            showWindow: metaWindow => Tiling.showWindow(metaWindow),
            saveFullscreenFrame: (metaWindow, only) => Tiling.saveFullscreenFrame(metaWindow, only),
            animateWindow: metaWindow => Tiling.animateWindow(metaWindow),
            ensuredX: (metaWindow, space) => Tiling.ensuredX(metaWindow, space),
            move_to: (space, metaWindow, options) => Tiling.move_to(space, metaWindow, options),
            syncCloneCsdOffset: WindowStabilizer.syncCloneCsdOffset,
            clampTargetRect: WindowStabilizer.clampTargetRect,
            isActiveWorkspace: workspace => Tiling.spaces
                ? Tiling.spaces.isActiveWorkspace(workspace)
                : workspace === global.workspace_manager.get_active_workspace(),
        });

        OverviewDnd.setHost({
            getSpaces: () => Tiling.spaces,
            ensureViewport: (metaWindow, space, options) => Tiling.ensureViewport(metaWindow, space, options),
            saveFullscreenFrame: (metaWindow, tiled) => Tiling.saveFullscreenFrame(metaWindow, tiled),
            clampTargetRect: WindowStabilizer.clampTargetRect,
            isScratchWindow: metaWindow => Scratch.isScratchWindow(metaWindow),
            unmakeScratch: metaWindow => Scratch.unmakeScratch(metaWindow),
            registerOverridePrototype: (cls, name, override, scope) =>
                OverrideRegistry.registerOverridePrototype(cls, name, override, scope),
            enableOverride: (proto, name) => OverrideRegistry.enableOverride(proto, name),
            getSavedPrototype: (cls, name) => OverrideRegistry.getSavedPrototype(cls, name),
            unregisterScope: scope => OverrideRegistry.unregisterScope(scope),
        });

        Gestures.setHost({
            setSwipeTrackersEnabled: enabled => Patches.setSwipeTrackersEnabled(enabled),
            getSpaces: () => Tiling.spaces,
            isInPreview: () => Boolean(Tiling.inPreview),
            updateSelection: (space, metaWindow) => Tiling.updateSelection(space, metaWindow),
            ensuredX: (metaWindow, space) => Tiling.ensuredX(metaWindow, space),
            moveTo: (space, metaWindow, options) => Tiling.move_to(space, metaWindow, options),
            getNavigator: () => Navigator.getNavigator(),
        });

        Topbar.setHost({
            getSpaces: () => Tiling.spaces,
            isInPreview: () => Boolean(Tiling.inPreview),
            focusWindow: metaWindow => Tiling.focus_handler(metaWindow),
            cycleWorkspaceSettings: dir => Tiling.cycleWorkspaceSettings(dir),
            switchToNextFocusMode: () => Tiling.switchToNextFocusMode(),
            isScratchWindow: metaWindow => Scratch.isScratchWindow(metaWindow),
            isNavigating: () => Boolean(Navigator.navigating),
            finishNavigation: () => Navigator.getNavigator().finish(),
        });

        BlurCompat.setHost({
            getSpaceForWindow: metaWindow => Tiling.spaces?.spaceOfWindow(metaWindow) ?? null,
            getSpaceForWorkspace: metaWorkspace => Tiling.spaces?.spaceOf(metaWorkspace) ?? null,
            getActiveSpaceForMonitor: monitorIndex =>
                Tiling.spaces?.getVisibleSpaceForMonitorIndex(monitorIndex) ?? null,
        });

        // run enable method (with extension argument on all modules)
        this.modules.forEach(m => {
            if (m['enable']) {
                m.enable(this);
            }
        });
    }

    disable() {
        console.debug('#PapelWM disabled');
        if (this.#gsettings && this.#animationSpeedSignalId) {
            this.#gsettings.disconnect(this.#animationSpeedSignalId);
            this.#animationSpeedSignalId = 0;
        }
        this.#gsettings = null;
        this.prepareForDisable();
        [...this.modules].reverse().forEach(m => {
            if (m['disable']) {
                m.disable();
            }
        });

        this.disableUserStylesheet();
    }

    /**
     * Prepares PapelWM for disable across modules.
     */
    prepareForDisable() {
        /**
         * Abort any active MoveGrab before finishing navigation so Navigator
         * teardown does not trigger beginDnD() or leave a suspended Mutter grab.
         */
        Grab.abortActiveGrab();
        /**
         * Finish any navigation (e.g. workspace switch view).
         * Can put PapelWM in a breakable state of lock/disable
         * while navigating.
         */
        Navigator.finishNavigation();
    }

    getConfigDir() {
        return Gio.file_new_for_path(`${GLib.get_user_config_dir()}/${CONFIG_DIR_NAME}`);
    }

    configDirExists() {
        return this.getConfigDir().query_exists(null);
    }

    hasUserStyleFile() {
        return this.getConfigDir().get_child("user.css").query_exists(null);
    }

    /**
     * Install the default `user.css` template into the user configuration directory
     * if it does not already exist.
     */
    updateUserConfigFiles() {
        if (!this.configDirExists()) {
            return;
        }
        const configDir = this.getConfigDir();

        if (!this.hasUserStyleFile()) {
            try {
                const user = this.dir.get_child("config/user.css");
                user.copy(configDir.get_child("user.css"), Gio.FileCopyFlags.NONE, null, null);
            } catch (error) {
                console.error('PapelWM', `could not install user.css: ${error}`);
            }
        }
    }

    installConfig() {
        const configDir = this.getConfigDir();
        // if user config folder doesn't exist, create it
        if (!this.configDirExists()) {
            configDir.make_directory_with_parents(null);
        }
    }

    enableUserConfig() {
        if (!this.configDirExists()) {
            try {
                this.installConfig();
            } catch (e) {
                console.error('PapelWM', `Failed to create user configuration folder: ${e.message}`);
            }
        }

        this.updateUserConfigFiles();
    }

    /**
     * Reloads user.css styles (if user.css is present in `~/.config/<slug>/`).
     */
    enableUserStylesheet() {
        const userStylesheet = this.getConfigDir().get_child("user.css");
        if (userStylesheet.query_exists(null)) {
            let themeContext = St.ThemeContext.get_for_stage(global.stage);
            themeContext.get_theme().load_stylesheet(userStylesheet);
            this.#userStylesheet = userStylesheet;
        } else {
            this.#userStylesheet = null;
        }
    }

    /**
     * Unloads user.css styles (if user.css is present in `~/.config/<slug>/`).
     */
    disableUserStylesheet() {
        if (this.#userStylesheet) {
            let themeContext = St.ThemeContext.get_for_stage(global.stage);
            themeContext.get_theme().unload_stylesheet(this.#userStylesheet);
            this.#userStylesheet = null;
        }
    }
}
