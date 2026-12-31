import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import { RESTORE_SESSION_LAYOUT_KEY } from '../shared/schema.js';
import { WorkspaceSettings } from '../shared/workspace.js';
import * as Utils from '../core/utils.js';
import { DisplayConfig } from '../core/displayConfig.js';
import * as Gestures from '../shell/gestures.js';
import * as Navigator from './navigator.js';
import * as Grab from './grab.js';
import * as Scratch from './scratch.js';
import * as Topbar from '../ui/topbar.js';
import * as Stackoverlay from '../ui/stackoverlay.js';
import { ClickOverlay } from '../ui/stackoverlay.js';

import { PreviewMode } from './constants.js';
import { setHost as setWindowPredicatesHost } from './windowPredicates.js';
import { setHost as setViewportHost, ensureViewport } from './viewport.js';
import { setHost as setResizeCommandsHost } from './resizeCommands.js';
import { setHost as setWindowCommandsHost } from './windowCommands.js';
import { setHost as setWindowGeometryHost } from './windowGeometry.js';
import {
    setHost as setWindowLifecycleHost,
    allocateClone,
    callbackOnActorShow,
    animateWindow,
} from './windowLifecycle.js';
import {
    setHost as setWindowInsertionHost,
    insertWindow,
} from './windowInsertion.js';
import { setHost as setSpaceLayoutHost } from './spaceLayout.js';
import { setHost as setSpaceFramesHost } from './spaceFrames.js';
import { setHost as setSpaceNavigationHost } from './spaceNavigation.js';
import { setHost as setSpaceHost } from './space.js';
import { SaveState } from './saveState.js';
import { setHost as setSpacesHost, Spaces } from './spaces.js';

export {
    stack_margin,
    PreviewMode,
    FocusModes,
    CycleWindowSizesDirection,
    SlurpInsertPosition,
    StackPositions,
    fitProportionally,
    rotated,
} from './constants.js';
export {
    isTiled,
    isTransient,
    hasTransient,
    isFloating,
    isScratch,
    isMaximized,
    is_override_redirect,
    allocateDefault,
    allocateEqualHeight,
    sortWindows,
} from './windowPredicates.js';
export {
    focusMonitor,
    getOpenWindowPositionIndex,
    animateDown,
    ensuredX,
    ensureViewport,
    updateSelection,
    move_to,
    setAllWorkspacesInactive,
    getDefaultFocusMode,
} from './viewport.js';
export {
    toggleMaximizeHorizontally,
    resizeHInc,
    resizeHDec,
    resizeWInc,
    resizeWDec,
    getCycleWindowWidths,
    cycleWindowWidth,
    cycleWindowWidthBackwards,
    cycleWindowWidthDirection,
    cycleWindowHeight,
    cycleWindowHeightBackwards,
    cycleWindowHeightDirection,
} from './resizeCommands.js';
export {
    activateNthWindow,
    activateFirstWindow,
    activateLastWindow,
    centerWindow,
    activateWindowUnderCursor,
    setFocusMode,
    switchToNextFocusMode,
    slurp,
    barf,
    selectPreviousSpace,
    selectPreviousSpaceBackwards,
    movePreviousSpace,
    movePreviousSpaceBackwards,
    selectDownSpace,
    selectUpSpace,
    switchDownOrElseWorkspace,
    switchUpOrElseWorkspace,
    moveDownSpace,
    moveUpSpace,
    takeWindow,
    cycleWorkspaceSettings,
    defwinprop,
} from './windowCommands.js';
export {
    addPositionHandler,
    addResizeHandler,
    positionChangeHandler,
    resizeHandler,
    nonTiledSizeHandler,
    saveFullscreenFrame,
} from './windowGeometry.js';
export {
    registerWindow,
    allocateClone,
    destroyHandler,
    removePaperWMFlags,
    grabBegin,
    grabEnd,
    focus_handler,
    minimizeHandler,
    showHandler,
    showWindow,
    animateWindow,
    isWindowAnimating,
} from './windowLifecycle.js';
export {
    add_filter,
    remove_handler,
    add_handler,
    insertWindow,
} from './windowInsertion.js';
export { Space } from './space.js';
export { Spaces } from './spaces.js';

/** @type {Spaces} */
export let spaces;

export let inPreview = PreviewMode.NONE; // export

export let inGrab;

let signals, backgroundGroup, grabSignals;
let gsettings, backgroundSettings, interfaceSettings;
let displayConfig;
let saveState;
let startupTimeoutId, timerId, fullscreenStartTimeout, stackSlurpTimeout, workspaceChangeTimeouts;
let activeDriftSpace, initIdleLaterId, activeLaters;
let workspaceSettings;

export function stopActiveDrift() {
    const driftingSpace = activeDriftSpace;
    activeDriftSpace = null;
    if (driftingSpace)
        driftingSpace.stopDrift();
}

function scheduleLater(type, callback) {
    if (!activeLaters)
        return 0;

    let id = 0;
    id = Utils.later_add(type, () => {
        if (!activeLaters || !activeLaters.delete(id))
            return GLib.SOURCE_REMOVE;
        callback();
        return GLib.SOURCE_REMOVE;
    });
    if (id)
        activeLaters.add(id);
    return id;
}

function wireSubmoduleHosts() {
    setWindowPredicatesHost({
        getSpaces: () => spaces,
        isScratchWindow: metaWindow => Scratch.isScratchWindow(metaWindow),
    });
    setViewportHost({
        getSpaces: () => spaces,
        getInPreview: () => inPreview,
        allocateClone,
    });
    setResizeCommandsHost({
        getSpaces: () => spaces,
    });
    setWindowCommandsHost({
        getSpaces: () => spaces,
        getBackgroundGroup: () => backgroundGroup,
        getWorkspaceSettings: () => workspaceSettings,
        getNavigator: () => Navigator.getNavigator(),
        getActionDispatcher: mode => Navigator.getActionDispatcher(mode),
        dismissDispatcher: mode => Navigator.dismissDispatcher(mode),
        animateWindow,
        insertWindow,
        callbackOnActorShow,
        connectOneShot: (obj, signal, callback) => signals.connectOneShot(obj, signal, callback),
        scheduleLater,
        easeScratch: (metaWindow, x, y) => Scratch.easeScratch(metaWindow, x, y),
        setTopbarFocusMode: mode => Topbar.focusButton.setFocusMode(mode),
    });
    setWindowGeometryHost({
        getSpaces: () => spaces,
        getInGrab: () => inGrab,
        getSignals: () => signals,
        scheduleLater,
        isNavigating: () => Navigator.navigating,
        resetMinimaps: () => Navigator.getNavigator().minimaps.forEach(m => typeof m !== 'number' && m.reset()),
    });
    setWindowLifecycleHost({
        getSpaces: () => spaces,
        getInGrab: () => inGrab,
        setInGrab: value => { inGrab = value; },
        getSignals: () => signals,
        scheduleLater,
        trackWorkspaceChangeTimeout: timeout => { workspaceChangeTimeouts?.push(timeout); },
        untrackWorkspaceChangeTimeout: timeout => {
            if (!workspaceChangeTimeouts)
                return;
            const index = workspaceChangeTimeouts.indexOf(timeout);
            if (index !== -1)
                workspaceChangeTimeouts.splice(index, 1);
        },
        isScratchWindow: metaWindow => Scratch.isScratchWindow(metaWindow),
        makeScratch: metaWindow => Scratch.makeScratch(metaWindow),
        unmakeScratch: metaWindow => Scratch.unmakeScratch(metaWindow),
        createMoveGrab: (metaWindow, type) => new Grab.MoveGrab(metaWindow, type),
        createResizeGrab: () => new Grab.ResizeGrab(),
        fixTopBar: () => Topbar.fixTopBar(),
    });
    setWindowInsertionHost({
        getSpaces: () => spaces,
        getInGrab: () => inGrab,
        getSignals: () => signals,
        scheduleLater,
        setFullscreenStartTimeout: timeout => { fullscreenStartTimeout = timeout; },
        clearFullscreenStartTimeout: () => {
            Utils.timeout_remove(fullscreenStartTimeout);
            fullscreenStartTimeout = null;
        },
        setStackSlurpTimeout: timeout => { stackSlurpTimeout = timeout; },
        clearStackSlurpTimeout: () => {
            Utils.timeout_remove(stackSlurpTimeout);
            stackSlurpTimeout = null;
        },
        isScratchWindow: metaWindow => Scratch.isScratchWindow(metaWindow),
        makeScratch: metaWindow => Scratch.makeScratch(metaWindow),
    });
    setSpaceLayoutHost({
        getInGrab: () => inGrab,
        isResizeGrab: grab => grab instanceof Grab.ResizeGrab,
        getPanelBoxHeight: () => Main.layoutManager.panelBox.height,
        makeScratch: metaWindow => Scratch.makeScratch(metaWindow),
    });
    setSpaceFramesHost({
        getInGrab: () => inGrab,
        getInPreview: () => inPreview,
        isNavigating: () => Navigator.navigating,
    });
    setSpaceNavigationHost({
        getSpaces: () => spaces,
        getNavigator: () => Navigator.getNavigator(),
        finishNavigation: () => Navigator.finishNavigation(),
    });
    setSpaceHost({
        getSpaces: () => spaces,
        getInPreview: () => inPreview,
        getInGrab: () => inGrab,
        getSaveState: () => saveState,
        getWorkspaceSettings: () => workspaceSettings,
        getGsettings: () => gsettings,
        getBackgroundSettings: () => backgroundSettings,
        getInterfaceSettings: () => interfaceSettings,
        setActiveDriftSpace: space => {
            if (activeDriftSpace && activeDriftSpace !== space)
                activeDriftSpace.stopDrift();
            activeDriftSpace = space;
        },
        clearActiveDriftSpace: space => {
            if (activeDriftSpace === space)
                activeDriftSpace = null;
        },
        stopActiveDrift,
        createFocusIcon: props => new Topbar.FocusIcon(props),
        topBarScrollAction: event => Topbar.topBarScrollAction(event),
        getPanelBoxHeight: () => Main.layoutManager.panelBox.height,
        fixTopBar: () => Topbar.fixTopBar(),
        fixTopbarStyle: () => Topbar.fixStyle(),
        getPanelMonitor: () => Topbar.panelMonitor(),
        updateWorkspaceIndicator: index => Topbar.updateWorkspaceIndicator(index),
        setTopbarTransparentStyle: () => Topbar.setTransparentStyle(),
        getTopbarMenuLabel: () => Topbar.menu.label,
        getTopbarFocusButton: () => Topbar.focusButton,
        getNavigator: () => Navigator.getNavigator(),
        isNavigating: () => Navigator.navigating,
        finishNavigation: () => Navigator.finishNavigation(),
        getActionDispatcher: mode => Navigator.getActionDispatcher(mode),
        isGliding: () => Gestures.gliding,
        gesturesHorizontalScroll: (space, actor, event) => Gestures.horizontalScroll(space, actor, event),
    });
    setSpacesHost({
        getGsettings: () => gsettings,
        getInPreview: () => inPreview,
        setInPreview: mode => { inPreview = mode; },
        getInGrab: () => inGrab,
        getBackgroundGroup: () => backgroundGroup,
        getDisplayConfig: () => displayConfig,
        getSaveState: () => saveState,
        getSignals: () => signals,
        createClickOverlay: (monitor, onlyOnPrimary) => new ClickOverlay(monitor, onlyOnPrimary),
        multimonitorSupport: () => Stackoverlay.multimonitorSupport(),
        refreshWorkspaceIndicator: () => Topbar.refreshWorkspaceIndicator(),
        fixTopBar: () => Topbar.fixTopBar(),
        getPanelMonitor: () => Topbar.panelMonitor(),
        updateWorkspaceIndicator: index => Topbar.updateWorkspaceIndicator(index),
        setTopbarNoBackgroundStyle: () => Topbar.setNoBackgroundStyle(),
        setTopbarTransparentStyle: () => Topbar.setTransparentStyle(),
        getNavigator: () => Navigator.getNavigator(),
        isGestureEnabled: () => Gestures.gestureEnabled(),
        setSwipeTrackersEnabled: enabled => Gestures.swipeTrackersEnable(enabled),
        getHorizontalTouchScroll: () => Gestures.horizontalTouchScroll,
    });
}

function clearSubmoduleHosts() {
    setSpacesHost(null);
    setSpaceHost(null);
    setSpaceNavigationHost(null);
    setSpaceFramesHost(null);
    setSpaceLayoutHost(null);
    setWindowInsertionHost(null);
    setWindowLifecycleHost(null);
    setWindowGeometryHost(null);
    setWindowCommandsHost(null);
    setResizeCommandsHost(null);
    setViewportHost(null);
    setWindowPredicatesHost(null);
}

function cancelPendingAsyncWork() {
    Utils.later_remove(initIdleLaterId);
    initIdleLaterId = 0;
    if (activeLaters) {
        for (const id of activeLaters)
            Utils.later_remove(id);
        activeLaters.clear();
    }
    Utils.timeout_remove(startupTimeoutId);
    startupTimeoutId = null;
    Utils.timeout_remove(timerId);
    timerId = null;
    Utils.timeout_remove(fullscreenStartTimeout);
    fullscreenStartTimeout = null;
    Utils.timeout_remove(stackSlurpTimeout);
    stackSlurpTimeout = null;
    workspaceChangeTimeouts?.forEach(t => Utils.timeout_remove(t));
    if (workspaceChangeTimeouts)
        workspaceChangeTimeouts.length = 0;
    stopActiveDrift();
    displayConfig?.cancelPending();
    if (spaces) {
        Utils.later_remove(spaces._monitorsRestoreLaterId);
        spaces._monitorsRestoreLaterId = 0;
        spaces.forEach(space => {
            space.stopDrift();
            Utils.later_remove(space._overviewHiddenLaterId);
            space._overviewHiddenLaterId = 0;
            Utils.later_remove(space._layoutLaterId);
            space._layoutLaterId = 0;
            space._layoutQueued = false;
        });
    }
}

function handleShellShutdown() {
    cancelPendingAsyncWork();
    grabSignals?.destroy();
    signals?.destroy();
    spaces?.onShellShutdown();
}

export function enable(extension) {
    inGrab = false;
    activeLaters = new Set();

    wireSubmoduleHosts();

    gsettings = extension.getSettings();
    backgroundSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.background' });
    interfaceSettings = new Gio.Settings({ schema_id: "org.gnome.desktop.interface" });

    displayConfig = new DisplayConfig();
    saveState = new SaveState(() => spaces);
    saveState.loadFromSerialized(gsettings.get_string(RESTORE_SESSION_LAYOUT_KEY), {
        nowMs: Date.now(),
        monotonicUs: GLib.get_monotonic_time(),
    });

    signals = new Utils.Signals();
    grabSignals = new Utils.Signals();
    signals.connect(Main.layoutManager.uiGroup, 'destroy', handleShellShutdown);

    workspaceChangeTimeouts = []; // init array to hold timeouts

    // setup actions on gap changes
    let marginsGapChanged = () => {
        Utils.timeout_remove(timerId);
        timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            spaces.mru().forEach(space => {
                space.layout(true, {
                    callback: () => {
                        const selected = spaces.activeSpace?.selectedWindow;
                        allocateClone(selected);
                    },
                });
            });
            timerId = null;
            return false; // on return false destroys timeout
        });
    };
    signals.connect(gsettings, 'changed::horizontal-margin', marginsGapChanged);
    signals.connect(gsettings, 'changed::vertical-margin', marginsGapChanged);
    signals.connect(gsettings, 'changed::vertical-margin-bottom', marginsGapChanged);
    signals.connect(gsettings, 'changed::window-gap', marginsGapChanged);
    const changedBorder = () => {
        spaces.forEach(s => {
            Settings.prefs.selection_border_size <= 0 ? s.hideSelection() : s.showSelection();
            if (s.selectedWindow) {
                allocateClone(s.selectedWindow);
            }
        });
    };
    signals.connect(gsettings, 'changed::selection-border-size', changedBorder);
    signals.connect(gsettings, 'changed::selection-border-radius-top', changedBorder);
    signals.connect(gsettings, 'changed::selection-border-radius-bottom', changedBorder);

    backgroundGroup = Main.layoutManager._backgroundGroup;

    workspaceSettings = new WorkspaceSettings(extension);
    spaces = new Spaces();
    const currentSpaces = spaces;
    const hasValidMonitor = () => Boolean(
        Main.layoutManager.primaryMonitor && Main.layoutManager.monitors.length > 0
    );
    let waitingForMonitorSignalId = 0;

    let initWorkspaces = () => {
        if (spaces !== currentSpaces)
            return;

        if (!hasValidMonitor()) {
            if (!waitingForMonitorSignalId) {
                waitingForMonitorSignalId = signals.connect(Main.layoutManager, 'monitors-changed', () => {
                    if (spaces === currentSpaces && hasValidMonitor())
                        displayConfig.upgradeGnomeMonitors(initWorkspaces);
                });
            }
            return;
        }

        if (waitingForMonitorSignalId) {
            signals.disconnect(Main.layoutManager, waitingForMonitorSignalId);
            waitingForMonitorSignalId = 0;
        }

        spaces.init();

        if (spaces.isInitialized && gsettings.get_string(RESTORE_SESSION_LAYOUT_KEY) !== '')
            gsettings.set_string(RESTORE_SESSION_LAYOUT_KEY, '');

        // Fix the stack overlay
        spaces.mru().reverse().forEach(s => {
            if (!s?.monitor)
                return;
            // if s.selectedWindow exists and is in view, then use option moveto: false
            if (s.selectedWindow) {
                const workArea = s.workArea();
                const restoredOverlaps = Boolean(
                    s._restoredTargetX &&
                    workArea.width > 0 &&
                    s.targetX < workArea.x + workArea.width &&
                    s.targetX + s.cloneContainer.width > workArea.x
                );
                let options = (restoredOverlaps || s.isFullyVisible(s.selectedWindow))
                    ? { moveto: false }
                    : { force: true };
                delete s._restoredTargetX;
                ensureViewport(s.selectedWindow, s, options);
                if (options.moveto === false)
                    s.moveDone();
            }
            s.monitor.clickOverlay?.show();
        });
        Topbar.fixTopBar();

        if (Main.overview.visible && !Main.overview.closing)
            spaces.syncExistingWindowsToOverview();

        // on idle update space topbar elements and name
        Utils.later_remove(initIdleLaterId);
        initIdleLaterId = Utils.later_add(Meta.LaterType.IDLE, () => {
            initIdleLaterId = 0;
            if (spaces !== currentSpaces || !hasValidMonitor())
                return GLib.SOURCE_REMOVE;
            spaces.forEach(s => {
                if (!s.monitor)
                    return;
                s.setSpaceTopbarElementsVisible();
                s.updateName();

                /**
                 * The below resolves https://github.com/paperwm/PaperWM/issues/758.
                 */
                if (!Main.overview.visible) {
                    const x = s.targetX;
                    s.viewportMoveToX(0, false);
                    s.viewportMoveToX(x, false);
                }
            });
            return GLib.SOURCE_REMOVE;
        });
    };

    if (Main.layoutManager._startingUp) {
        // Defer workspace initialization until existing windows are accessible.
        // Otherwise we're unable to restore the tiling-order. (when restarting
        // gnome-shell)
        signals.connectOneShot(Main.layoutManager, 'startup-complete',
            () => displayConfig.upgradeGnomeMonitors(initWorkspaces, { immediate: true }));
    } else {
        /**
         * Upgrade gnome monitor info objects by add "connector" information, and
         * when done (async) callback to initworkspaces.
         */
        // NOTE: this should happen after Patches.enable() have run, so we do
        // it in a timeout
        Utils.timeout_remove(startupTimeoutId);
        startupTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 0, () => {
            displayConfig.upgradeGnomeMonitors(initWorkspaces, { immediate: true });
            startupTimeoutId = null;
            return false; // on return false destroys timeout
        });
    }
}

export function disable() {
    // Cancel pending/in-flight D-Bus work first while keeping existing monitor.connector intact for snapshot.
    cancelPendingAsyncWork();
    activeLaters = null;
    workspaceChangeTimeouts = null;

    grabSignals.destroy();
    grabSignals = null;
    signals.destroy();
    signals = null;

    if (spaces.isInitialized) {
        saveState.update(true);
        const serialized = saveState.serialize({
            nowMs: Date.now(),
            monotonicUs: GLib.get_monotonic_time(),
        });
        gsettings.set_string(RESTORE_SESSION_LAYOUT_KEY, serialized);
    }

    saveState.prepare();
    saveState.clear();
    saveState = null;
    displayConfig.destroy();
    displayConfig = null;
    spaces.destroy();
    spaces = null;
    inPreview = PreviewMode.NONE;
    inGrab = null;
    gsettings = null;
    backgroundGroup = null;
    backgroundSettings = null;
    interfaceSettings = null;
    workspaceSettings = null;

    clearSubmoduleHosts();
}

/**
 * Exported inGrab is read-only from other modules.
 * This method allows other modules to change inGrab.
 */
export function setInGrab(value) {
    inGrab = value;
}
