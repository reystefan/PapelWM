/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2017-2026 PaperWM contributors (https://github.com/paperwm/PaperWM)
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import { PREFS_SELECTED_WORKSPACE_KEY } from '../shared/schema.js';
import * as Utils from '../core/utils.js';
import * as WindowState from '../core/windowState.js';
import {
    FocusButton,
    FocusIcon,
    OpenPositionButton,
    OpenPositionIcon,
    PopupMenuEntry,
    WorkspaceMenu,
    createButton,
    setTopbarWidgetsHost,
} from './topbarWidgets.js';

export {
    FocusButton,
    FocusIcon,
    OpenPositionButton,
    OpenPositionIcon,
    PopupMenuEntry,
    WorkspaceMenu,
    createButton,
};

/*
  Functionality related to the top bar, often called the statusbar.
 */

const EXTENSIONS_PREFS_WM_CLASS = 'org.gnome.Shell.Extensions';

export let menu, focusButton, openPositionButton;
let openWorkspacePrefs, screenSignals, signals, gsettings;
let activeOpenWindowPositions;
let host = null;

/**
 * Inject runtime host callbacks so `ui/topbar.js` stays acyclic from `tiling/`.
 * @param {object|null} callbacks
 */
export function setHost(callbacks) {
    host = callbacks;
}

function findOpenPrefsWindow(extensionName) {
    let otherPrefsWindow = null;
    for (const actor of global.get_window_actors()) {
        const metaWindow = actor.meta_window;
        if (!metaWindow || WindowState.isUnmanaging(metaWindow) ||
            metaWindow.get_wm_class() !== EXTENSIONS_PREFS_WM_CLASS)
            continue;
        if (metaWindow.get_title() === extensionName)
            return { window: metaWindow, isOwn: true };
        if (!otherPrefsWindow)
            otherPrefsWindow = metaWindow;
    }
    return otherPrefsWindow ? { window: otherPrefsWindow, isOwn: false } : null;
}

export function enable(extension) {
    gsettings = extension.getSettings();
    activeOpenWindowPositions = [
        {
            mode: Settings.OpenWindowPositions.RIGHT,
            active: () => gsettings.get_boolean('open-window-position-option-right'),
        },
        {
            mode: Settings.OpenWindowPositions.LEFT,
            active: () => gsettings.get_boolean('open-window-position-option-left'),
        },
        {
            mode: Settings.OpenWindowPositions.START,
            active: () => gsettings.get_boolean('open-window-position-option-start'),
        },
        {
            mode: Settings.OpenWindowPositions.END,
            active: () => gsettings.get_boolean('open-window-position-option-end'),
        },
        {
            mode: Settings.OpenWindowPositions.DOWN,
            active: () => gsettings.get_boolean('open-window-position-option-down'),
        },
        {
            mode: Settings.OpenWindowPositions.UP,
            active: () => gsettings.get_boolean('open-window-position-option-up'),
        },
    ];
    openWorkspacePrefs = workspaceIndex => {
        const openPrefs = findOpenPrefsWindow(extension.metadata.name);
        if (openPrefs) {
            if (!openPrefs.isOwn) {
                Main.notify(
                    'PapelWM',
                    'Close the open extension preferences window before opening PapelWM preferences.'
                );
                return;
            }

            gsettings.set_int(PREFS_SELECTED_WORKSPACE_KEY, workspaceIndex);

            const prefsWindow = openPrefs.window;
            const activeWorkspace = global.workspace_manager.get_active_workspace();
            if (!prefsWindow.is_on_all_workspaces() &&
                !prefsWindow.get_transient_for() &&
                prefsWindow.get_workspace() !== activeWorkspace)
                prefsWindow.change_workspace(activeWorkspace);

            const targetWorkspace = prefsWindow.is_on_all_workspaces()
                ? null
                : prefsWindow.get_workspace();
            const wsIndex = targetWorkspace !== null
                ? targetWorkspace.index()
                : global.workspace_manager.get_active_workspace_index();
            Main.activateWindow(prefsWindow, global.get_current_time(), wsIndex);
            return;
        }

        gsettings.set_int(PREFS_SELECTED_WORKSPACE_KEY, workspaceIndex);
        extension.openPreferences();
    };

    setTopbarWidgetsHost({
        getGSettings: () => gsettings,
        openWorkspacePrefs: workspaceIndex => openWorkspacePrefs(workspaceIndex),
        updateWorkspaceIndicator: index => updateWorkspaceIndicator(index),
        switchToNextOpenPositionMode: () => switchToNextOpenPositionMode(),
        cycleWorkspaceSettings: dir => host.cycleWorkspaceSettings(dir),
        switchToNextFocusMode: () => host.switchToNextFocusMode(),
        isInPreview: () => host.isInPreview(),
        isNavigating: () => host.isNavigating(),
        finishNavigation: () => host.finishNavigation(),
        getActiveSpace: () => host.getSpaces().activeSpace,
        getActiveWorkspaceIndex: () => host.getSpaces().activeWorkspaceIndex,
        selectSequenceSpace: direction => host.getSpaces().selectSequenceSpace(direction),
    });

    screenSignals = [];
    signals = new Utils.Signals();

    Main.panel.statusArea.activities.hide();

    menu = new WorkspaceMenu();
    focusButton = new FocusButton();
    openPositionButton = new OpenPositionButton();

    Main.panel.addToStatusArea('WorkspaceMenu', menu, 1, 'left');
    Main.panel.addToStatusArea('FocusButton', focusButton, 2, 'left');
    Main.panel.addToStatusArea('OpenPositionButton', openPositionButton, 3, 'left');

    fixWorkspaceIndicator();
    fixFocusModeIcon();
    fixOpenPositionIcon();
    fixStyle();

    screenSignals.push(
        global.workspace_manager.connect_after('workspace-switched',
            (_workspaceManager, _from, to) => updateWorkspaceIndicator(to)));

    signals.connect(Main.layoutManager.uiGroup, 'destroy', () => {
        screenSignals.forEach(id => global.workspace_manager.disconnect(id));
        screenSignals = [];
        signals?.destroy();
    });

    signals.connect(Main.overview, 'showing', fixTopBar);
    signals.connect(Main.overview, 'hidden', () => {
        fixTopBar();
    });

    signals.connect(gsettings, 'changed::disable-topbar-styling', (_settings, _key) => {
        if (gsettings.get_boolean('disable-topbar-styling')) {
            removeStyles();
        }
        else {
            fixStyle();
        }
    });

    signals.connect(gsettings, 'changed::show-window-position-bar', (_settings, _key) => {
        host?.getSpaces()?.forEach(s => s.showPositionBarChanged());
        fixStyle();
    });

    signals.connect(gsettings, 'changed::show-workspace-indicator', (_settings, _key) => {
        fixWorkspaceIndicator();
    });

    signals.connect(gsettings, 'changed::show-focus-mode-icon', (_settings, _key) => {
        fixFocusModeIcon();
    });

    signals.connect(gsettings, 'changed::show-open-position-icon', (_settings, _key) => {
        fixOpenPositionIcon();
    });

    signals.connect(Main.layoutManager.panelBox, 'show', () => {
        fixTopBar();
    });

    signals.connect(Main.panel, 'scroll-event', (_actor, event) => {
        topBarScrollAction(event);
    });

    /**
     * Set clear-style when hiding overview.
     */
    signals.connect(Main.overview, 'hiding', () => {
        fixStyle();
    });
}

export function disable() {
    signals.destroy();
    signals = null;
    focusButton.destroy();
    focusButton = null;
    openPositionButton.destroy();
    openPositionButton = null;
    activeOpenWindowPositions = null;
    menu.destroy();
    menu = null;
    Main.panel.statusArea.activities.show();
    // remove PaperWM style classes names for Main.panel
    removeStyles();

    screenSignals.forEach(id => global.workspace_manager.disconnect(id));
    screenSignals = [];
    openWorkspacePrefs = null;
    gsettings = null;
    setTopbarWidgetsHost(null);
    host = null;
}

/**
 * Action when mouse scrolling on topbar.
 * @param {Clutter.Event} event
 * @returns {boolean}
 */
export function topBarScrollAction(event) {
    if (!gsettings || !gsettings.get_boolean('topbar-mouse-scroll-enable')) {
        return Clutter.EVENT_PROPAGATE;
    }

    // if topbar workspaceMenu (indicator) has pointer, exit
    if (menu && menu.has_pointer) {
        return Clutter.EVENT_PROPAGATE;
    }

    // same check for gnome pill
    const pill = Main.panel?.statusArea?.activities;
    if (pill && pill.has_pointer) {
        return Clutter.EVENT_PROPAGATE;
    }

    const spaces = host?.getSpaces();
    const direction = event.get_scroll_direction();
    switch (direction) {
    case Clutter.ScrollDirection.DOWN:
        spaces?.activeSpace?.switchRight(false);
        break;
    case Clutter.ScrollDirection.UP:
        spaces?.activeSpace?.switchLeft(false);
        break;
    }
    const selected = spaces?.activeSpace?.selectedWindow;
    if (selected) {
        let hasFocus = selected.has_focus();
        selected.foreach_transient(mw => {
            hasFocus = mw.has_focus() || hasFocus;
        });
        if (hasFocus) {
            host?.focusWindow(selected);
        } else {
            Main.activateWindow(selected);
        }
    }

    return Clutter.EVENT_PROPAGATE;
}

export function showWorkspaceMenu(show = false) {
    if (show) {
        Main.panel.statusArea.activities.hide();
        menu.show();
    }
    else {
        menu.hide();
        Main.panel.statusArea.activities.show();
    }
}

/**
 * Switches to the next position for opening new windows.
 */
export function switchToNextOpenPositionMode() {
    const activeModes = activeOpenWindowPositions
        .filter(m => m.active())
        .map(m => m.mode);

    // if activeModes are empty, do nothing
    if (activeModes.length <= 0) {
        return;
    }

    const currIndex = activeModes.indexOf(gsettings.get_int('open-window-position'));
    // if current mode is -1, then set the mode to the first option
    let nextMode;
    if (currIndex < 0) {
        nextMode = activeModes[0];
    }
    else {
        nextMode = activeModes[(currIndex + 1) % activeModes.length];
    }

    // simply need to set gsettings and mode will be set and updated
    gsettings.set_int('open-window-position', nextMode);
}

/**
 * Sets the position mode for opening new windows.
 * @param {number} mode
 */
export function setOpenPositionMode(mode) {
    gsettings.set_int('open-window-position', mode);
}

/**
 * Returns monitor where panel is currently on.
 * @returns {object} Monitor
 */
export function panelMonitor() {
    return Main.layoutManager.primaryMonitor;
}

/**
 * Returns space where panel is currently on.
 * @returns {object|undefined} Space
 */
export function panelSpace() {
    return host?.getSpaces()?.monitors?.get(panelMonitor());
}

export function setNoBackgroundStyle() {
    if (!gsettings || gsettings.get_boolean('disable-topbar-styling')) {
        return;
    }

    removeStyles();
    Main.panel.add_style_class_name('background-clear');
}

export function setTransparentStyle() {
    if (!gsettings || gsettings.get_boolean('disable-topbar-styling')) {
        return;
    }

    removeStyles();
    Main.panel.add_style_class_name('topbar-transparent-background');
}

export function removeStyles() {
    ['background-clear', 'topbar-transparent-background'].forEach(s => {
        Main.panel.remove_style_class_name(s);
    });
}

/**
 * Applies correct style based on whether we use the windowPositionBar or not.
 */
export function fixStyle() {
    if (!gsettings)
        return;

    const space = panelSpace();
    if (
        gsettings.get_boolean('show-window-position-bar') &&
        (space?.showPositionBar ?? true)
    ) {
        setNoBackgroundStyle();
    }
    else {
        setTransparentStyle();
    }
}

export function fixTopBar() {
    const space = panelSpace();
    if (!space)
        return;

    const normal = !Main.overview.visible && !host?.isInPreview();
    // selected is current (tiled) selected window (can be different to focused window)
    const selected = space.selectedWindow;
    const focused = global.display.focus_window;
    const focusIsFloatOrScratch = focused && (space.isFloating(focused) || host?.isScratchWindow(focused));
    // check if is currently fullscreened (check focused-floating, focused-scratch, and selected/tiled window)
    const fullscreen = focusIsFloatOrScratch ? focused.fullscreen : selected && selected.fullscreen;

    if (normal && !space.showTopBar) {
        hideTopBar();
    }
    else if (normal && fullscreen) {
        hideTopBar();
    }
    else {
        showTopBar();
    }
}

export function showTopBar() {
    Main.layoutManager.panelBox.show();
}

export function hideTopBar() {
    Main.layoutManager.panelBox.hide();
}

export function fixWorkspaceIndicator() {
    if (!gsettings)
        return;

    const show = gsettings.get_boolean('show-workspace-indicator');
    if (show) {
        Main.panel.statusArea.activities.hide();
        menu.show();
    }
    else {
        menu.hide();
        Main.panel.statusArea.activities.show();
    }
}

export function fixFocusModeIcon() {
    if (!gsettings)
        return;

    gsettings.get_boolean('show-focus-mode-icon') ? focusButton.show() : focusButton.hide();
    host?.getSpaces()?.forEach(s => s.showFocusModeIcon());
}

export function fixOpenPositionIcon() {
    if (!gsettings)
        return;

    gsettings.get_boolean('show-open-position-icon') ? openPositionButton.show() : openPositionButton.hide();
}

/**
 * Override the activities label with the workspace name.
 * @param {number} index
 */
export function updateWorkspaceIndicator(index) {
    const spaces = host?.getSpaces();
    const space = spaces?.spaceOf(global.workspace_manager.get_workspace_by_index(index));
    if (space && space.monitor && space.monitor === panelMonitor()) {
        setWorkspaceName(space.name);

        // also update focus mode
        focusButton.setFocusMode(space.focusMode);
    }
}

/**
 * Refreshes topbar workspace indicator.
 */
export function refreshWorkspaceIndicator() {
    const space = panelSpace();
    if (space) {
        updateWorkspaceIndicator(space.index);
    }
}

export function setWorkspaceName(name) {
    menu && menu.setName(name);
}
