import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Utils from './core/utils.js';
import * as WindowState from './core/windowState.js';
import * as WindowStabilizer from './core/windowStabilizer.js';
import * as Settings from './shared/settings.js';
import * as Workspace from './shared/workspace.js';
import * as Patches from './shell/patches.js';
import * as Gestures from './shell/gestures.js';
import * as Keybindings from './shell/keybindings.js';
import * as NiriAnimator from './niri/animator.js';
import * as NiriTransitions from './niri/transitions.js';
import * as OverviewDnd from './overview/overviewDnd.js';
import * as Tiling from './tiling/tiling.js';
import * as Scratch from './tiling/scratch.js';
import * as Navigator from './tiling/navigator.js';
import * as Grab from './tiling/grab.js';
import * as App from './tiling/app.js';
import * as Topbar from './ui/topbar.js';
import * as Stackoverlay from './ui/stackoverlay.js';
import * as LiveAltTab from './ui/liveAltTab.js';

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
       doesn't fit paperwm.

     - topbar adds the workspace name to the topbar and styles it.

     - gestures is responsible for 3-finger swiping (only works in wayland).

     Notes of ordering:
        - several modules import settings, so settings should be before them;
          - settings.js should not depend on other paperwm modules;
        - Settings should be before Patches (for reverse order disable);
 */

export default class PaperWM extends Extension {
    modules = [
        Utils, Settings, WindowState, Patches, NiriAnimator, WindowStabilizer, NiriTransitions,
        Gestures, Keybindings, LiveAltTab, Navigator, Stackoverlay, Scratch,
        Workspace, Tiling, Topbar, App, Grab, OverviewDnd,
    ];

    #userStylesheet = null;

    enable() {
        console.debug('#PaperWM enabled');
        this.enableUserConfig();
        this.enableUserStylesheet();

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

        NiriTransitions.setHost({
            allocateClone: metaWindow => Tiling.allocateClone(metaWindow),
            showWindow: metaWindow => Tiling.showWindow(metaWindow),
            saveFullscreenFrame: (metaWindow, only) => Tiling.saveFullscreenFrame(metaWindow, only),
            animateWindow: metaWindow => Tiling.animateWindow(metaWindow),
            ensuredX: (metaWindow, space) => Tiling.ensuredX(metaWindow, space),
            move_to: (space, metaWindow, options) => Tiling.move_to(space, metaWindow, options),
            syncCloneCsdOffset: WindowStabilizer.syncCloneCsdOffset,
            clampTargetRect: WindowStabilizer.clampTargetRect,
        });

        OverviewDnd.setHost({
            getSpaces: () => Tiling.spaces,
            ensureViewport: (metaWindow, space, options) => Tiling.ensureViewport(metaWindow, space, options),
            isScratchWindow: metaWindow => Scratch.isScratchWindow(metaWindow),
            unmakeScratch: metaWindow => Scratch.unmakeScratch(metaWindow),
            registerOverridePrototype: (cls, name, override, scope) =>
                Patches.registerOverridePrototype(cls, name, override, scope),
            enableOverride: (proto, name) => Patches.enableOverride(proto, name),
            getSavedPrototype: (cls, name) => Patches.getSavedPrototype(cls, name),
            unregisterScope: scope => Patches.unregisterScope(scope),
        });

        // run enable method (with extension argument on all modules)
        this.modules.forEach(m => {
            if (m['enable']) {
                m.enable(this);
            }
        });
    }

    disable() {
        console.debug('#PaperWM disabled');
        this.prepareForDisable();
        [...this.modules].reverse().forEach(m => {
            if (m['disable']) {
                m.disable();
            }
        });

        this.disableUserStylesheet();
    }

    /**
     * Prepares PaperWM for disable across modules.
     */
    prepareForDisable() {
        /**
         * Finish any navigation (e.g. workspace switch view).
         * Can put PaperWM in a breakable state of lock/disable
         * while navigating.
         */
        Navigator.finishNavigation();
    }

    getConfigDir() {
        return Gio.file_new_for_path(`${GLib.get_user_config_dir()}/paperwm`);
    }

    configDirExists() {
        return this.getConfigDir().query_exists(null);
    }

    hasUserStyleFile() {
        return this.getConfigDir().get_child("user.css").query_exists(null);
    }

    /**
     * Update the metadata.json in user config dir to always keep it up to date.
     * We copy metadata.json to the config directory so gnome-shell-mode
     * knows which extension the files belong to (ideally we'd symlink, but
     * that trips up the importer: Extension.imports.<complete> in
     * gnome-shell-mode crashes gnome-shell..)
     */
    updateUserConfigFiles() {
        if (!this.configDirExists()) {
            return;
        }
        const configDir = this.getConfigDir();

        try {
            const metadata = this.dir.get_child("metadata.json");
            metadata.copy(configDir.get_child("metadata.json"), Gio.FileCopyFlags.OVERWRITE, null, null);
        } catch (error) {
            console.error('PaperWM', `could not update user config metadata.json: ${error}`);
        }

        if (!this.hasUserStyleFile()) {
            try {
                const user = this.dir.get_child("config/user.css");
                user.copy(configDir.get_child("user.css"), Gio.FileCopyFlags.NONE, null, null);
            } catch (error) {
                console.error('PaperWM', `could not update user config metadata.json: ${error}`);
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

                const configDir = this.getConfigDir().get_path();
                Main.notify("PaperWM", `Created user configuration folder: ${configDir}`);
            } catch (e) {
                Main.notifyError("PaperWM", `Failed create user configuration folder: ${e.message}`);
            }
        }

        this.updateUserConfigFiles();
    }

    /**
     * Reloads user.css styles (if user.css present in ~/.config/paperwm).
     */
    enableUserStylesheet() {
        this.#userStylesheet = this.getConfigDir().get_child("user.css");
        if (this.#userStylesheet.query_exists(null)) {
            let themeContext = St.ThemeContext.get_for_stage(global.stage);
            themeContext.get_theme().load_stylesheet(this.#userStylesheet);
        }
    }

    /**
     * Unloads user.css styles (if user.css present in ~/.config/paperwm).
     */
    disableUserStylesheet() {
        if (this.#userStylesheet) {
            let themeContext = St.ThemeContext.get_for_stage(global.stage);
            themeContext.get_theme().unload_stylesheet(this.#userStylesheet);
            this.#userStylesheet = null;
        }
    }
}
