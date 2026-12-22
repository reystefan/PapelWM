import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import * as Tiling from './tiling.js';

/*
  Application functionality, like duplicating windows.
 */

let Tracker = null;

// Lookup table for custom handlers, keys being the app id
export let customHandlers;

export function enable() {
    Tracker = Shell.WindowTracker.get_default();
    customHandlers = { 'org.gnome.Terminal.desktop': newGnomeTerminal };
}

export function disable() {
    Tracker = null;
    customHandlers = null;
}

export function newGnomeTerminal(_metaWindow, app) {
    /* Note: this action activation is _not_ bound to the window - instead it
       relies on the window being active when called.

       If the new window doesn't start in the same directory it's probably
       because 'vte.sh' haven't been sourced by the shell in this terminal */
    app.action_group.activate_action(
        'win.new-terminal', new GLib.Variant('(ss)', ['window', 'current']));
}

export function duplicateWindow(metaWindow) {
    metaWindow = metaWindow || global.display.focus_window;
    const app = (Tracker ?? Shell.WindowTracker.get_default()).get_window_app(metaWindow);
    if (!app)
        return false;

    const handler = customHandlers[app.id];
    if (handler) {
        const space = Tiling.spaces.spaceOfWindow(metaWindow);
        return handler(metaWindow, app, space);
    }

    const workspaceId = metaWindow.get_workspace().workspace_index;
    app.open_new_window(workspaceId);
    return true;
}
