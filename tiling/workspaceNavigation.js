/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2017-2026 PaperWM contributors (https://github.com/paperwm/PaperWM)
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import * as Utils from '../core/utils.js';
import { Easer, getAuxAnimationTime } from '../core/easer.js';
import { SPRING_PRESETS } from '../motion/animator.js';
import {
    PreviewMode,
    StackPositions,
    getMonitorScaleFactor,
    snapToPhysicalPixel,
} from './constants.js';
import { isScratch } from './windowPredicates.js';
import { ensureViewport } from './viewport.js';
import { takeWindow } from './windowCommands.js';

function updateMonitorSpaces(spaces) {
    if (!spaces.selectedSpace?.monitor)
        return;
    const monitorSpaces = getOrderedSpaces(spaces, spaces.selectedSpace.monitor);
    const currentMonitor = spaces.selectedSpace.monitor;
    monitorSpaces.forEach(space => {
        space.setMonitor(currentMonitor);
    });
}

export function getOrderedSpaces(spaces, monitor) {
    const workspaceManager = global.workspace_manager;
    const nWorkspaces = workspaceManager.n_workspaces;
    const out = [];
    for (let i = 0; i < nWorkspaces; i++) {
        const space = spaces.spaceOf(workspaceManager.get_workspace_by_index(i));

        if (space.monitor === monitor) {
            out.push(space);
            continue;
        }

        // Include workspace if it is empty and not active on another monitor
        if (space.length === 0 &&
            spaces.monitors.get(space.monitor) !== space) {
            out.push(space);
            continue;
        }
    }
    return out;
}

export function getOrderedSpacesFromAllMonitors(spaces, monitor) {
    const workspaceManager = global.workspace_manager;
    const nWorkspaces = workspaceManager.n_workspaces;
    const out = [];
    for (let i = 0; i < nWorkspaces; i++) {
        const space = spaces.spaceOf(workspaceManager.get_workspace_by_index(i));
        if (spaces.monitors.get(space.monitor) !== space || space.monitor === monitor) {
            // Include workspace if it is on the current monitor or not active elsewhere
            out.push(space);
        }
    }
    return out;
}

export function animateToSpaceOrdered(spaces, host, toSpace, animate = true, onComplete = null) {
    // Always show the topbar when using the workspace carousel
    host.fixTopBar();

    toSpace = toSpace || spaces.selectedSpace;
    const monitorSpaces = getOrderedSpaces(spaces, toSpace.monitor);

    const currentMonitor = toSpace.monitor;
    spaces.selectedSpace = toSpace;

    const scale = 1;
    const paddingPercentage = 4;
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

        const padding = (space.height * scale / 100) * paddingPercentage;
        const y = snapToPhysicalPixel(((space.height + padding) * (i - to)) * scale, scaleFactor);
        if (animate) {
            const isTarget = space === toSpace && Boolean(onComplete);
            if (isTarget)
                completionAttached = true;
            Easer.springTo(space.actor, {
                y, scale_y: scale, scale_x: scale,
            }, SPRING_PRESETS.workspaceSwitch, {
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

        const selected = space.selectedWindow;
        if (selected && selected.fullscreen && space !== toSpace)
            selected.clone.y = Main.panel.height + Settings.prefs.vertical_margin;
    });

    if (!completionAttached && onComplete)
        onComplete();
}

export function switchSpace(spaces, host, fromSpace, toSpace, animate = false) {
    if (!fromSpace || !toSpace)
        return;
    switchWorkspace(spaces, host, null, fromSpace.index, toSpace.index, animate);
}

export function switchWorkspace(spaces, host, wm, fromIndex, toIndex, animate = false) {
    const workspaceManager = global.workspace_manager;
    // Disable swipetrackers on workspace switch to avoid gesture confusion
    // (see https://github.com/paperwm/PaperWM/issues/682).
    if (host.isGestureEnabled() && !Main.overview.visible)
        host.setSwipeTrackersEnabled(false);

    const to = workspaceManager.get_workspace_by_index(toIndex);
    const from = workspaceManager.get_workspace_by_index(fromIndex);
    const toSpace = spaces.spaceOf(to);
    const fromSpace = spaces.spaceOf(from);
    if (!toSpace?.monitor || !fromSpace)
        return;

    const inGrab = host.getInGrab();
    if (inGrab && inGrab.window) {
        if (inGrab.dispatcher && !inGrab.dnd)
            inGrab.beginDnD();
        if (!isScratch(inGrab.window) && !inGrab.window.is_on_all_workspaces())
            inGrab.window.change_workspace(toSpace.workspace);
    }

    for (const metaWindow of toSpace.getWindows()) {
        // The 'switch-workspace' signal runs before Mutter picks a focus window;
        // syncing membership here keeps deferred DnD window focus intact.
        metaWindow.change_workspace(toSpace.workspace);
    }

    if (host.getInPreview() === PreviewMode.NONE &&
        toSpace.monitor === fromSpace.monitor) {
        initWorkspaceSequence(spaces, host);
    } else {
        spaces.selectedSpace.setMonitor(spaces.selectedSpace.monitor);
    }

    spaces.stack = spaces.stack.filter(s => s !== toSpace);
    spaces.stack = [toSpace, ...spaces.stack];

    const monitor = toSpace.monitor;
    spaces.setMonitors(monitor, toSpace, true);

    spaces.forEach(s => s.setSpaceTopbarElementsVisible());
    const doAnimate = animate || spaces.space_paperwmAnimation;
    animateToSpace(spaces, host, toSpace, fromSpace, doAnimate);

    // Rebind panel touch-event handler to the newly active space
    const signals = host.getSignals();
    signals.disconnect(Main.panel, spaces.touchSignal);
    spaces.touchSignal = signals.connect(
        Main.panel,
        'touch-event',
        host.getHorizontalTouchScroll().bind(toSpace)
    );

    host.setInPreview(PreviewMode.NONE);
}

export function initWorkspaceSequence(spaces, host) {
    if (host.getInPreview() || !spaces.activeSpace?.monitor)
        return;
    host.setInPreview(PreviewMode.SEQUENTIAL);

    if (Main.panel.statusArea.appMenu)
        Main.panel.statusArea.appMenu.container.hide();

    spaces.forEach(s => s.setSpaceTopbarElementsVisible(true));
    animateToSpaceOrdered(spaces, host, spaces.selectedSpace, false);

    const selected = spaces.selectedSpace.selectedWindow;
    if (selected && selected.fullscreen) {
        Easer.addEase(selected.clone, {
            y: Main.panel.height + Settings.prefs.vertical_margin,
            time: getAuxAnimationTime(),
        });
    }
}

export function selectSequenceSpace(spaces, host, direction, move, fromAllMonitors = false) {
    if (host.getInPreview() === PreviewMode.STACK)
        return;

    const currentSpace = spaces.activeSpace;
    if (!currentSpace?.monitor)
        return;

    const monitorSpaces = fromAllMonitors
        ? getOrderedSpacesFromAllMonitors(spaces, currentSpace.monitor)
        : getOrderedSpaces(spaces, currentSpace.monitor);

    const from = monitorSpaces.indexOf(spaces.selectedSpace);
    let newSpace = spaces.selectedSpace;
    let to = from;

    if (move && spaces.selectedSpace.selectedWindow) {
        const navigator = host.getNavigator();
        if (!navigator._moving ||
            (Array.isArray(navigator._moving) && navigator._moving.length === 0)) {
            takeWindow(spaces.selectedSpace.selectedWindow,
                spaces.selectedSpace,
                { navigator });
        }
    }

    if (direction === Meta.MotionDirection.DOWN)
        to = from + 1;
    else
        to = from - 1;

    if (to < 0 || to >= monitorSpaces.length)
        return;

    if (to === from && Easer.isEasing(newSpace.actor))
        return;

    if (!host.getInPreview())
        initWorkspaceSequence(spaces, host);

    newSpace = monitorSpaces[to];
    spaces.selectedSpace = newSpace;

    if (currentSpace.monitor === host.getPanelMonitor())
        host.updateWorkspaceIndicator(newSpace.index);

    const scale = 0.825;
    const paddingPercentage = 4;
    const last = monitorSpaces.length - 1;
    monitorSpaces.forEach((space, i) => {
        // Assign target monitor transiently so spaces from other monitors render during selection
        space.setMonitor(currentSpace.monitor, false, { commit: false });

        const padding = (space.height * scale / 100) * paddingPercentage;
        const center = (space.height - (space.height * scale)) / 2;
        let spaceY;
        if (to === 0)
            spaceY = padding + (space.height + padding) * (i - to) * scale;
        else if (to === last)
            spaceY = (center * 2 - padding) + (space.height + padding) * (i - to) * scale;
        else
            spaceY = center + (space.height + padding) * (i - to) * scale;

        space.show();
        Easer.addEase(space.actor, {
            y: spaceY,
            time: getAuxAnimationTime(),
            scale_x: scale,
            scale_y: scale,
            springPreset: SPRING_PRESETS.workspaceSwitch,
        });
    });
}

export function initWorkspaceStack(spaces, host) {
    if (host.getInPreview() || !spaces.activeSpace?.monitor)
        return;

    host.setInPreview(PreviewMode.STACK);

    // Always show the topbar when using the workspace stack
    host.fixTopBar();
    const scale = 0.9;
    const space = spaces.activeSpace;
    let mru = [...spaces.stack];
    spaces.monitors.forEach(s => mru.splice(mru.indexOf(s), 1));
    mru = [space, ...mru];

    if (Main.panel.statusArea.appMenu)
        Main.panel.statusArea.appMenu.container.hide();
    const monitor = space.monitor;
    spaces.selectedSpace = space;

    spaces.forEach(s => s.setSpaceTopbarElementsVisible(true));
    const cloneParent = space.clip.get_parent();
    mru.forEach((s, i) => {
        s.startAnimate();

        if (s.length !== 0) {
            const scaleX = monitor.width / s.width;
            const scaleY = monitor.height / s.height;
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

        if (mru[i - 1] === undefined)
            return;

        const child = s.clip;
        const sibling = mru[i - 1].clip;
        if (child !== sibling &&
            child.get_parent() === cloneParent &&
            sibling.get_parent() === cloneParent) {
            cloneParent.set_child_below_sibling(child, sibling);
        }
        const selected = s.selectedWindow;
        if (selected && selected.fullscreen)
            selected.clone.y = Main.panel.height + Settings.prefs.vertical_margin;
    });

    space.actor.scale_y = 1;
    space.actor.scale_x = 1;

    const selected = space.selectedWindow;
    if (selected && selected.fullscreen) {
        Easer.addEase(selected.clone, {
            y: Main.panel.height + Settings.prefs.vertical_margin,
            time: getAuxAnimationTime(),
        });
    }
}

export function selectStackSpace(spaces, host, direction, move) {
    if (host.getInPreview() === PreviewMode.SEQUENTIAL)
        return;

    const scale = 0.9;
    const space = spaces.activeSpace;
    if (!space?.monitor)
        return;

    let mru = [...spaces.stack];
    spaces.monitors.forEach(s => mru.splice(mru.indexOf(s), 1));
    mru = [space, ...mru];

    if (!host.getInPreview())
        initWorkspaceStack(spaces, host);

    const from = mru.indexOf(spaces.selectedSpace);
    let newSpace = spaces.selectedSpace;
    let to = from;
    if (move && spaces.selectedSpace.selectedWindow) {
        takeWindow(spaces.selectedSpace.selectedWindow,
            spaces.selectedSpace,
            { navigator: host.getNavigator() });
    }

    if (direction === Meta.MotionDirection.DOWN)
        to = from + 1;
    else
        to = from - 1;

    if (to < 0)
        to = mru.length - 1;
    else if (to >= mru.length)
        to = 0;

    if (to === from && Easer.isEasing(newSpace.actor))
        return;

    newSpace = mru[to];
    spaces.selectedSpace = newSpace;

    if (space.monitor === host.getPanelMonitor())
        host.updateWorkspaceIndicator(newSpace.index);

    mru.forEach((s, i) => {
        const actor = s.actor;
        let h;
        let onComplete = () => {};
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
        Easer.addEase(actor, {
            y: h * s.height,
            time: getAuxAnimationTime(),
            scale_x: scale + (to - i) * 0.01,
            scale_y: scale + (to - i) * 0.01,
            springPreset: SPRING_PRESETS.workspaceSwitch,
            onComplete,
        });
    });
}

export function animateToSpace(spaces, host, to, from, animate = true, callback) {
    if (!to?.monitor)
        return;
    const currentPreviewMode = host.getInPreview();
    host.setInPreview(PreviewMode.NONE);

    host.updateWorkspaceIndicator(to.index);
    if (to.hasTopBar) {
        if (to.showPositionBar)
            host.setTopbarNoBackgroundStyle();
        else
            host.setTopbarTransparentStyle();
    }

    spaces.selectedSpace = to;
    to.show();
    const selected = to.selectedWindow;
    if (selected)
        ensureViewport(selected, to);

    if (from)
        from.startAnimate();

    const visible = new Map();
    for (const [, space] of spaces.monitors)
        visible.set(space, true);

    const time = animate ? getAuxAnimationTime() : 0;
    const onComplete = () => {
        // Hide non-visible spaces to avoid unnecessary compositor work
        for (const space of spaces.values()) {
            if (!visible.get(space))
                space.hide();
        }

        to.border.hide();
        to.border.opacity = 255;
        Utils.actor_raise(to.clip);

        // Ensures window clones remain clickable after monitor/space switches on Wayland
        to.startAnimate();

        to.moveDone();
        if (callback)
            callback();
    };

    if (currentPreviewMode === PreviewMode.SEQUENTIAL) {
        animateToSpaceOrdered(spaces, host, to, animate, onComplete);
        return;
    }

    updateMonitorSpaces(spaces);
    Easer.addEase(to.actor, {
        x: 0,
        y: 0,
        scale_x: 1,
        scale_y: 1,
        time,
        springPreset: SPRING_PRESETS.workspaceSwitch,
        onComplete,
    });

    // Animate spaces stacked above `to` down below the monitor;
    // clip sibling order is used because `spaces.stack` is already updated.
    let above = to.clip.get_next_sibling();
    while (above) {
        const space = above.space;
        if (!visible.get(space)) {
            Easer.addEase(space.actor, {
                x: 0,
                y: space.height + 20,
                time,
                springPreset: SPRING_PRESETS.workspaceSwitch,
            });
        }
        above = above.get_next_sibling();
    }
}
