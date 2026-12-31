import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import { KEYBINDINGS_SCHEMA_ID } from '../shared/schema.js';
import * as Utils from '../core/utils.js';
import * as Tiling from '../tiling/tiling.js';
import * as Navigator from '../tiling/navigator.js';
import * as App from '../tiling/app.js';
import * as Scratch from '../tiling/scratch.js';
import * as LiveAltTab from '../ui/liveAltTab.js';
import * as Topbar from '../ui/topbar.js';
import * as Registry from './keybindingsRegistry.js';

export {
    asKeyHandler,
    bindkey,
    byId,
    byMutterName,
    devirtualizeMask,
    disableAction,
    enableAction,
    getBoundActionId,
    getKeybindings,
    handleAccelerator,
    idOf,
    impliedOptions,
    openNavigatorHandler,
    rawMaskOfKeystr,
    registerAction,
    unbindkey,
} from './keybindingsRegistry.js';

let keybindSettings;
let signals;

export function enable(extension) {
    // restore previous keybinds (in case failed to restore last time, e.g. gnome crash etc)
    Settings.updateOverrides();

    Registry.enable({
        getSelectedSpace: () => Tiling.spaces.selectedSpace,
        previewNavigate: (...args) => Navigator.preview_navigate(...args),
    });

    keybindSettings = extension.getSettings(KEYBINDINGS_SCHEMA_ID);
    signals = new Utils.Signals();
    setupActions(keybindSettings);
    signals.connect(global.display, 'accelerator-activated', (display, actionId, deviceId, timestamp) => {
        Registry.handleAccelerator(display, actionId, deviceId, timestamp);
    });
    Registry.enableAllActions();
    Settings.overrideConflicts();

    const schemas = [...Settings.getConflictSettings(), keybindSettings];
    schemas.forEach(schema => {
        signals.connect(schema, 'changed', (settings, key) => {
            const numConflicts = Settings.conflictKeyChanged(settings, key);
            if (numConflicts > 0) {
                Main.notifyError(
                    `PapelWM: overriding '${key}' keybind`,
                    'this Gnome Keybind will be restored when PapelWM is disabled');
            }
        });
    });
}

export function disable() {
    signals.destroy();
    signals = null;
    Registry.disable();
    Settings.restoreConflicts();

    keybindSettings = null;
}

export function registerPaperAction(actionName, handler, flags) {
    Registry.registerAction(
        actionName,
        handler,
        { settings: keybindSettings, mutterFlags: flags, activeInNavigator: true });
}

export function registerNavigatorAction(name, handler) {
    Registry.registerAction(
        name,
        handler,
        { settings: keybindSettings, opensNavigator: true });
}

export function registerMinimapAction(name, handler) {
    Registry.registerAction(
        name,
        handler,
        {
            settings: keybindSettings,
            opensNavigator: true,
            opensMinimap: true,
            mutterFlags: Meta.KeyBindingFlags.PER_WINDOW,
        }
    );
}

export function setupActions(settings) {
    /* Initialize keybindings */
    Registry.registerAction('live-alt-tab', LiveAltTab.liveAltTab, { settings });
    Registry.registerAction('live-alt-tab-backward', LiveAltTab.liveAltTab,
        { settings, mutterFlags: Meta.KeyBindingFlags.IS_REVERSED });

    Registry.registerAction('live-alt-tab-scratch', LiveAltTab.liveAltTabScratch, { settings });
    Registry.registerAction('live-alt-tab-scratch-backward', LiveAltTab.liveAltTabScratch,
        { settings, mutterFlags: Meta.KeyBindingFlags.IS_REVERSED });

    Registry.registerAction('move-monitor-right', () => {
        Tiling.spaces.switchMonitor(Meta.DisplayDirection.RIGHT, true);
    }, { settings });
    Registry.registerAction('move-monitor-left', () => {
        Tiling.spaces.switchMonitor(Meta.DisplayDirection.LEFT, true);
    }, { settings });
    Registry.registerAction('move-monitor-above', () => {
        Tiling.spaces.switchMonitor(Meta.DisplayDirection.UP, true);
    }, { settings });
    Registry.registerAction('move-monitor-below', () => {
        Tiling.spaces.switchMonitor(Meta.DisplayDirection.DOWN, true);
    }, { settings });

    Registry.registerAction('switch-monitor-right', () => {
        Tiling.spaces.switchMonitor(Meta.DisplayDirection.RIGHT, false);
    }, { settings });
    Registry.registerAction('switch-monitor-left', () => {
        Tiling.spaces.switchMonitor(Meta.DisplayDirection.LEFT, false);
    }, { settings });
    Registry.registerAction('switch-monitor-above', () => {
        Tiling.spaces.switchMonitor(Meta.DisplayDirection.UP, false);
    }, { settings });
    Registry.registerAction('switch-monitor-below', () => {
        Tiling.spaces.switchMonitor(Meta.DisplayDirection.DOWN, false);
    }, { settings });

    Registry.registerAction('move-space-monitor-right', () => {
        Tiling.spaces.moveToMonitor(Meta.DisplayDirection.RIGHT, Meta.DisplayDirection.LEFT);
    }, { settings });
    Registry.registerAction('move-space-monitor-left', () => {
        Tiling.spaces.moveToMonitor(Meta.DisplayDirection.LEFT, Meta.DisplayDirection.RIGHT);
    }, { settings });
    Registry.registerAction('move-space-monitor-above', () => {
        Tiling.spaces.moveToMonitor(Meta.DisplayDirection.UP, Meta.DisplayDirection.DOWN);
    }, { settings });
    Registry.registerAction('move-space-monitor-below', () => {
        Tiling.spaces.moveToMonitor(Meta.DisplayDirection.DOWN, Meta.DisplayDirection.UP);
    }, { settings });

    Registry.registerAction('swap-monitor-right', () => {
        Tiling.spaces.swapMonitor(Meta.DisplayDirection.RIGHT, Meta.DisplayDirection.LEFT);
    }, { settings });
    Registry.registerAction('swap-monitor-left', () => {
        Tiling.spaces.swapMonitor(Meta.DisplayDirection.LEFT, Meta.DisplayDirection.RIGHT);
    }, { settings });
    Registry.registerAction('swap-monitor-above', () => {
        Tiling.spaces.swapMonitor(Meta.DisplayDirection.UP, Meta.DisplayDirection.DOWN);
    }, { settings });
    Registry.registerAction('swap-monitor-below', () => {
        Tiling.spaces.swapMonitor(Meta.DisplayDirection.DOWN, Meta.DisplayDirection.UP);
    }, { settings });

    registerNavigatorAction('previous-workspace', Tiling.selectPreviousSpace);
    registerNavigatorAction('previous-workspace-backward', Tiling.selectPreviousSpaceBackwards);

    registerNavigatorAction('move-previous-workspace', Tiling.movePreviousSpace);
    registerNavigatorAction('move-previous-workspace-backward', Tiling.movePreviousSpaceBackwards);

    registerNavigatorAction('switch-down-workspace', (mw, space) => {
        Tiling.selectDownSpace(mw, space, false);
    });
    registerNavigatorAction('switch-up-workspace', (mw, space) => {
        Tiling.selectUpSpace(mw, space, false);
    });
    registerNavigatorAction('switch-down-workspace-from-all-monitors', (mw, space) => {
        Tiling.selectDownSpace(mw, space, true);
    });
    registerNavigatorAction('switch-up-workspace-from-all-monitors', (mw, space) => {
        Tiling.selectUpSpace(mw, space, true);
    });

    registerNavigatorAction('move-down-workspace', Tiling.moveDownSpace);
    registerNavigatorAction('move-up-workspace', Tiling.moveUpSpace);

    registerPaperAction('toggle-top-and-position-bar', (_mw, space) => {
        const value = !space.settings.get_boolean('show-top-bar');
        space.settings.set_boolean('show-top-bar', value);
        space.settings.set_boolean('show-position-bar', value);
    });
    registerPaperAction('toggle-top-bar', (_mw, space) => {
        const value = space.settings.get_boolean('show-top-bar');
        space.settings.set_boolean('show-top-bar', !value);
    });
    registerPaperAction('toggle-position-bar', (_mw, space) => {
        const value = space.settings.get_boolean('show-position-bar');
        space.settings.set_boolean('show-position-bar', !value);
    });

    registerNavigatorAction('take-window', Tiling.takeWindow);

    registerMinimapAction("switch-next", (mw, space) => space.switchLinear(1, false));
    registerMinimapAction("switch-previous", (mw, space) => space.switchLinear(-1, false));
    registerMinimapAction("switch-next-loop", (mw, space) => space.switchLinear(1, true));
    registerMinimapAction("switch-previous-loop", (mw, space) => space.switchLinear(-1, true));

    registerMinimapAction("switch-right", (mw, space) => space.switchRight(false));
    registerMinimapAction("switch-left", (mw, space) => space.switchLeft(false));
    registerMinimapAction("switch-up", (mw, space) => space.switchUp(false));
    registerMinimapAction("switch-down", (mw, space) => space.switchDown(false));

    registerNavigatorAction("drift-left", (mw, space) => space.driftLeft());
    registerNavigatorAction("drift-right", (mw, space) => space.driftRight());

    registerMinimapAction("switch-right-loop", (mw, space) => space.switchRight(true));
    registerMinimapAction("switch-left-loop", (mw, space) => space.switchLeft(true));
    registerMinimapAction("switch-up-loop", (mw, space) => space.switchUp(true));
    registerMinimapAction("switch-down-loop", (mw, space) => space.switchDown(true));

    registerNavigatorAction("switch-up-or-else-workspace", Tiling.switchUpOrElseWorkspace);
    registerNavigatorAction("switch-down-or-else-workspace", Tiling.switchDownOrElseWorkspace);

    registerMinimapAction("switch-first", Tiling.activateFirstWindow);
    registerMinimapAction("switch-second", (mw, space) => Tiling.activateNthWindow(1, space));
    registerMinimapAction("switch-third", (mw, space) => Tiling.activateNthWindow(2, space));
    registerMinimapAction("switch-fourth", (mw, space) => Tiling.activateNthWindow(3, space));
    registerMinimapAction("switch-fifth", (mw, space) => Tiling.activateNthWindow(4, space));
    registerMinimapAction("switch-sixth", (mw, space) => Tiling.activateNthWindow(5, space));
    registerMinimapAction("switch-seventh", (mw, space) => Tiling.activateNthWindow(6, space));
    registerMinimapAction("switch-eighth", (mw, space) => Tiling.activateNthWindow(7, space));
    registerMinimapAction("switch-ninth", (mw, space) => Tiling.activateNthWindow(8, space));
    registerMinimapAction("switch-tenth", (mw, space) => Tiling.activateNthWindow(9, space));
    registerMinimapAction("switch-eleventh", (mw, space) => Tiling.activateNthWindow(10, space));
    registerMinimapAction("switch-last", Tiling.activateLastWindow);

    registerMinimapAction("switch-global-right", (mw, space) => space.switchGlobalRight());
    registerMinimapAction("switch-global-left", (mw, space) => space.switchGlobalLeft());
    registerMinimapAction("switch-global-up", (mw, space) => space.switchGlobalUp());
    registerMinimapAction("switch-global-down", (mw, space) => space.switchGlobalDown());

    registerMinimapAction("move-left",
        (_mw, space) => space.swap(Meta.MotionDirection.LEFT));
    registerMinimapAction("move-right",
        (_mw, space) => space.swap(Meta.MotionDirection.RIGHT));
    registerMinimapAction("move-up",
        (_mw, space) => space.swap(Meta.MotionDirection.UP));
    registerMinimapAction("move-down",
        (_mw, space) => space.swap(Meta.MotionDirection.DOWN));

    registerPaperAction("toggle-scratch-window",
        Scratch.toggleScratchWindow);

    registerPaperAction("toggle-scratch-layer",
        Scratch.toggleScratch);

    registerPaperAction("toggle-scratch",
        Scratch.toggle,
        Meta.KeyBindingFlags.PER_WINDOW);

    registerPaperAction("activate-window-under-cursor",
        Tiling.activateWindowUnderCursor);

    registerPaperAction("switch-focus-mode",
        (_mw, space) => Tiling.switchToNextFocusMode(space));

    registerPaperAction("switch-open-window-position",
        Topbar.switchToNextOpenPositionMode);
    registerPaperAction("open-window-position-right",
        (_mw, _space) => Topbar.setOpenPositionMode(Settings.OpenWindowPositions.RIGHT));
    registerPaperAction("open-window-position-left",
        (_mw, _space) => Topbar.setOpenPositionMode(Settings.OpenWindowPositions.LEFT));
    registerPaperAction("open-window-position-start",
        (_mw, _space) => Topbar.setOpenPositionMode(Settings.OpenWindowPositions.START));
    registerPaperAction("open-window-position-end",
        (_mw, _space) => Topbar.setOpenPositionMode(Settings.OpenWindowPositions.END));
    registerPaperAction("open-window-position-down",
        (_mw, _space) => Topbar.setOpenPositionMode(Settings.OpenWindowPositions.DOWN));
    registerPaperAction("open-window-position-up",
        (_mw, _space) => Topbar.setOpenPositionMode(Settings.OpenWindowPositions.UP));

    registerPaperAction("resize-h-inc",
        Tiling.resizeHInc,
        Meta.KeyBindingFlags.PER_WINDOW);

    registerPaperAction("resize-h-dec",
        Tiling.resizeHDec,
        Meta.KeyBindingFlags.PER_WINDOW);

    registerPaperAction("resize-w-inc",
        Tiling.resizeWInc,
        Meta.KeyBindingFlags.PER_WINDOW);

    registerPaperAction("resize-w-dec",
        Tiling.resizeWDec,
        Meta.KeyBindingFlags.PER_WINDOW);

    registerPaperAction("cycle-width",
        Tiling.cycleWindowWidth,
        Meta.KeyBindingFlags.PER_WINDOW);

    registerPaperAction("cycle-width-backwards",
        Tiling.cycleWindowWidthBackwards,
        Meta.KeyBindingFlags.PER_WINDOW);

    registerPaperAction("cycle-height",
        Tiling.cycleWindowHeight,
        Meta.KeyBindingFlags.PER_WINDOW);

    registerPaperAction("cycle-height-backwards",
        Tiling.cycleWindowHeightBackwards,
        Meta.KeyBindingFlags.PER_WINDOW);

    registerPaperAction("center-horizontally",
        (mw, _space) => Tiling.centerWindow(mw, true, false),
        Meta.KeyBindingFlags.PER_WINDOW);

    registerPaperAction("center-vertically",
        (mw, _space) => Tiling.centerWindow(mw, false, true),
        Meta.KeyBindingFlags.PER_WINDOW);

    registerPaperAction("center",
        (mw, _space) => Tiling.centerWindow(mw, true, true),
        Meta.KeyBindingFlags.PER_WINDOW);

    registerPaperAction('new-window',
        App.duplicateWindow,
        Meta.KeyBindingFlags.PER_WINDOW);

    registerPaperAction('close-window',
        metaWindow => metaWindow.delete(global.get_current_time()),
        Meta.KeyBindingFlags.PER_WINDOW);

    registerPaperAction('slurp-in',
        (mw, _space) => Tiling.slurp(mw),
        Meta.KeyBindingFlags.PER_WINDOW);

    registerPaperAction('barf-out',
        (mw, _space) => Tiling.barf(mw),
        Meta.KeyBindingFlags.PER_WINDOW);

    registerPaperAction('barf-out-active',
        (mw, _space) => Tiling.barf(mw, mw),
        Meta.KeyBindingFlags.PER_WINDOW);

    registerPaperAction('toggle-maximize-width',
        Tiling.toggleMaximizeHorizontally,
        Meta.KeyBindingFlags.PER_WINDOW);

    registerPaperAction('paper-toggle-fullscreen',
        metaWindow => {
            if (metaWindow.fullscreen) {
                metaWindow.unmake_fullscreen();
            }
            else {
                metaWindow.make_fullscreen();
            }
            Tiling.resizeHandler(metaWindow);
        }, Meta.KeyBindingFlags.PER_WINDOW);
}
