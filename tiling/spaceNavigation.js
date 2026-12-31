import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Lib from '../shared/lib.js';
import { sortWindows } from './windowPredicates.js';
import { focusMonitor, ensureViewport } from './viewport.js';

let host = null;

/**
 * Inject runtime host callbacks from `tiling/tiling.js`.
 * @param {{
 *   getSpaces: () => object | null,
 *   getNavigator: () => object,
 *   finishNavigation: () => void,
 * } | null} newHost
 */
export function setHost(newHost) {
    host = newHost;
}

export function swapWindow(space, direction, metaWindow) {
    metaWindow = metaWindow || space.selectedWindow;

    let [index, row] = space.positionOf(metaWindow);
    let targetIndex = index;
    let targetRow = row;
    switch (direction) {
    case Meta.MotionDirection.LEFT:
        targetIndex--;
        break;
    case Meta.MotionDirection.RIGHT:
        targetIndex++;
        break;
    case Meta.MotionDirection.DOWN:
        targetRow++;
        break;
    case Meta.MotionDirection.UP:
        targetRow--;
        break;
    }
    let column = space[index];
    if (targetIndex < 0 || targetIndex >= space.length ||
        targetRow < 0 || targetRow >= column.length)
        return;

    Lib.swap(space[index], row, targetRow);
    Lib.swap(space, index, targetIndex);

    space.layout();
    space.emit('swapped', index, targetIndex, row, targetRow);
    ensureViewport(space.selectedWindow, space, { force: true });
}

export function switchLinear(space, dir, loop) {
    let index = space.selectedIndex();
    let column = space[index];
    if (!column)
        return false;
    let row = column.indexOf(space.selectedWindow);
    if (Lib.in_bounds(column, row + dir) === false) {
        index += dir;
        if (loop) {
            if (index >= space.length) {
                index = 0;
            } else if (index < 0) {
                index = space.length - 1;
            }
        }
        if (dir === 1) {
            if (index < space.length)
                row = 0;
        } else if (index >= 0)
            row = space[index].length - 1;
    } else {
        row += dir;
    }

    let metaWindow = space.getWindow(index, row);
    ensureViewport(metaWindow, space);
    return true;
}

export function switchWindow(space, direction, loop) {
    let index = space.selectedIndex();
    if (index === -1) {
        return false;
    }
    let row = space[index].indexOf(space.selectedWindow);
    switch (direction) {
    case Meta.MotionDirection.RIGHT:
        index++;
        row = -1;
        break;
    case Meta.MotionDirection.LEFT:
        index--;
        row = -1;
    }
    if (loop) {
        if (index < 0) {
            index = space.length - 1;
        } else if (index >= space.length) {
            index = 0;
        }
    } else if (index < 0 || index >= space.length) {
        return false;
    }

    let column = space[index];

    if (row === -1) {
        let selected =
            sortWindows(space, column)[column.length - 1];
        row = column.indexOf(selected);
    }

    switch (direction) {
    case Meta.MotionDirection.UP:
        row--;
        break;
    case Meta.MotionDirection.DOWN:
        row++;
    }
    if (loop) {
        if (row < 0) {
            row = column.length - 1;
        } else if (row >= column.length) {
            row = 0;
        }
    } else if (row < 0 || row >= column.length) {
        return false;
    }

    let metaWindow = space.getWindow(index, row);
    ensureViewport(metaWindow, space);

    return true;
}

export function switchGlobal(space, direction) {
    const display = global.display;
    const spaces = host.getSpaces();
    let index = space.selectedIndex();
    if (index === -1) {
        return;
    }
    let row = space[index].indexOf(space.selectedWindow);

    switch (direction) {
    case Meta.MotionDirection.RIGHT:
        index++;
        break;
    case Meta.MotionDirection.LEFT:
        index--;
    }
    if (index < 0 || index >= space.length) {
        let monitor = focusMonitor();
        let dir = index < 0
            ? Meta.DisplayDirection.LEFT : Meta.DisplayDirection.RIGHT;
        let i = display.get_monitor_neighbor_index(monitor.index, dir);
        if (i === -1)
            return;

        let newMonitor = Main.layoutManager.monitors[i];
        space = spaces.monitors.get(newMonitor);
        if (dir === Meta.DisplayDirection.LEFT) {
            index = space.length - 1;
        } else {
            index = 0;
        }
        if (space[index].length <= row)
            row = space[index].length - 1;
        space.activate(false, false);
        host.finishNavigation();
        host.getNavigator().showMinimap(space);
    }

    let column = space[index];
    if (column.length <= row)
        row = column.length - 1;

    switch (direction) {
    case Meta.MotionDirection.UP:
        row--;
        break;
    case Meta.MotionDirection.DOWN:
        row++;
    }
    if (row < 0 || row >= column.length) {
        let monitor = focusMonitor();
        let dir = row < 0
            ? Meta.DisplayDirection.UP : Meta.DisplayDirection.DOWN;
        let i = display.get_monitor_neighbor_index(monitor.index, dir);
        if (i === -1)
            return;

        let newMonitor = Main.layoutManager.monitors[i];
        space = spaces.monitors.get(newMonitor);
        if (space.length <= index)
            index = space.length - 1;
        if (dir === Meta.DisplayDirection.UP) {
            row = space[index].length - 1;
        } else {
            row = 0;
        }
        space.activate(false, false);
        host.finishNavigation();
        host.getNavigator().showMinimap(space);
    }

    let metaWindow = space.getWindow(index, row);
    ensureViewport(metaWindow, space);
}
