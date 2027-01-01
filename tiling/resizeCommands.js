import * as Settings from '../shared/settings.js';
import * as Lib from '../shared/lib.js';
import * as ResizeTransitions from '../motion/transitions.js';
import { CycleWindowSizesDirection, sizeSlack } from './constants.js';
import { isMaximized, isScratch, unmaximize } from './windowPredicates.js';

let host = null;

/**
 * Inject runtime host callbacks from `tiling/tiling.js`.
 * @param {{
 *   getSpaces: () => object | null,
 * } | null} newHost
 */
export function setHost(newHost) {
    host = newHost;
}

function getEffectiveFrameSize(metaWindow, frame) {
    const target = ResizeTransitions.getResizeTarget(metaWindow);
    return target ?? { width: frame.width, height: frame.height };
}

export function toggleMaximizeHorizontally(metaWindow) {
    metaWindow = metaWindow || global.display.focus_window;

    if (isMaximized(metaWindow)) {
        // ASSUMPTION: MaximizeFlags.HORIZONTALLY is not used
        unmaximize(metaWindow);
        metaWindow.unmaximizedRect = null;
        return;
    }

    let maxWidthPrc = Settings.prefs.maximize_width_percent;
    // add some sane limits to width percents: 0.5 <= x <= 1.0
    maxWidthPrc = Math.max(0.5, maxWidthPrc);
    maxWidthPrc = Math.min(1.0, maxWidthPrc);

    let space = host.getSpaces().spaceOfWindow(metaWindow);
    let workArea = space.workArea();
    let frame = metaWindow.get_frame_rect();
    const { width: curWidth, height: curHeight } = getEffectiveFrameSize(metaWindow, frame);
    let reqWidth = Math.round(maxWidthPrc * workArea.width - Settings.prefs.horizontal_margin * 2);

    // Some windows only resize in increments > 1px so we can't rely on a precise width
    // Hopefully this heuristic is good enough
    let isFullWidth = (reqWidth - curWidth) < sizeSlack;

    if (isFullWidth && metaWindow.unmaximizedRect) {
        let unmaximizedRect = metaWindow.unmaximizedRect;
        metaWindow.unmaximizedRect = null;
        ResizeTransitions.animateManualResize(
            metaWindow, space, unmaximizedRect.width, curHeight, {
                targetX: unmaximizedRect.x,
                targetY: frame.y,
                cropOnGrow: true,
            }
        );
    } else {
        let x = workArea.x + space.monitor.x + Settings.prefs.horizontal_margin;
        if (!metaWindow.unmaximizedRect)
            metaWindow.unmaximizedRect = frame;
        ResizeTransitions.animateManualResize(metaWindow, space, reqWidth, curHeight, {
            targetX: x,
            targetY: frame.y,
            cropOnGrow: true,
        });
    }
}

export function resizeHInc(metaWindow) {
    metaWindow = metaWindow || global.display.focus_window;
    if (!metaWindow)
        return;

    const space = host.getSpaces().spaceOfWindow(metaWindow);
    const i = space ? space.indexOf(metaWindow) : -1;
    if (i > -1 && space[i].length === 1)
        return;

    const frame = metaWindow.get_frame_rect();
    const { width: curWidth, height: curHeight } = getEffectiveFrameSize(metaWindow, frame);
    const workArea = space
        ? space.workArea()
        : metaWindow.get_workspace().get_work_area_for_monitor(metaWindow.get_monitor());

    const maxHeight = workArea.height - Settings.prefs.horizontal_margin * 2 - Settings.prefs.window_gap;
    const step = Math.floor(maxHeight * 0.1);
    const currentHeight = Math.round(curHeight / step) * step;
    const targetHeight = Math.min(currentHeight + step, maxHeight);
    const targetY = frame.y;

    if (isMaximized(metaWindow))
        unmaximize(metaWindow);

    ResizeTransitions.animateManualResize(metaWindow, space, curWidth, targetHeight, {
        targetX: frame.x,
        targetY,
        cropOnGrow: true,
    });
}

export function resizeHDec(metaWindow) {
    metaWindow = metaWindow || global.display.focus_window;
    if (!metaWindow)
        return;

    const space = host.getSpaces().spaceOfWindow(metaWindow);
    const i = space ? space.indexOf(metaWindow) : -1;
    if (i > -1 && space[i].length === 1)
        return;

    const frame = metaWindow.get_frame_rect();
    const { width: curWidth, height: curHeight } = getEffectiveFrameSize(metaWindow, frame);
    const workArea = space
        ? space.workArea()
        : metaWindow.get_workspace().get_work_area_for_monitor(metaWindow.get_monitor());

    const maxHeight = workArea.height - Settings.prefs.horizontal_margin * 2 - Settings.prefs.window_gap;
    const step = Math.floor(maxHeight * 0.1);
    const currentHeight = Math.round(curHeight / step) * step;
    const minHeight = step;
    const targetHeight = Math.max(currentHeight - step, minHeight);
    const targetY = frame.y;

    if (isMaximized(metaWindow))
        unmaximize(metaWindow);

    ResizeTransitions.animateManualResize(metaWindow, space, curWidth, targetHeight, {
        targetX: frame.x,
        targetY,
        cropOnGrow: true,
    });
}

export function resizeWInc(metaWindow) {
    metaWindow = metaWindow || global.display.focus_window;
    let frame = metaWindow.get_frame_rect();
    const { width: curWidth, height: curHeight } = getEffectiveFrameSize(metaWindow, frame);
    let space = host.getSpaces().spaceOfWindow(metaWindow);
    let workArea = space.workArea();

    let maxWidth = workArea.width - Settings.prefs.horizontal_margin * 2 - Settings.prefs.window_gap;
    let step = Math.floor(maxWidth * 0.1);
    let currentWidth = Math.round(curWidth / step) * step;
    let targetWidth = Math.min(currentWidth + step, maxWidth);
    let targetX = frame.x;

    if (isMaximized(metaWindow)) {
        unmaximize(metaWindow);
    }

    // Space.layout will ensure the window is moved if necessary
    ResizeTransitions.animateManualResize(metaWindow, space, targetWidth, curHeight, {
        targetX,
        targetY: frame.y,
        cropOnGrow: true,
    });
}

export function resizeWDec(metaWindow) {
    metaWindow = metaWindow || global.display.focus_window;
    let frame = metaWindow.get_frame_rect();
    const { width: curWidth, height: curHeight } = getEffectiveFrameSize(metaWindow, frame);
    let space = host.getSpaces().spaceOfWindow(metaWindow);
    let workArea = space.workArea();

    let maxWidth = workArea.width - Settings.prefs.horizontal_margin * 2 - Settings.prefs.window_gap;
    let step = Math.floor(maxWidth * 0.1);
    let currentWidth = Math.round(curWidth / step) * step;
    let minWidth = step;
    let targetWidth = Math.max(currentWidth - step, minWidth);
    let targetX = frame.x;

    if (isMaximized(metaWindow)) {
        unmaximize(metaWindow);
    }

    // Space.layout will ensure the window is moved if necessary
    ResizeTransitions.animateManualResize(metaWindow, space, targetWidth, curHeight, {
        targetX,
        targetY: frame.y,
        cropOnGrow: true,
    });
}

export function getCycleWindowWidths(metaWindow) {
    let steps = Settings.prefs.cycle_width_steps;
    let space = host.getSpaces().spaceOfWindow(metaWindow);
    let workArea = space.workArea();

    if (steps[0] <= 1) {
        // Steps are specified as ratios -> convert to pixels
        // Make sure two windows of "compatible" width will have room:
        let availableWidth = workArea.width - Settings.prefs.horizontal_margin * 2 - Settings.prefs.window_gap;
        steps = steps.map(x => Math.floor(x * availableWidth));
    }

    return steps;
}

export function cycleWindowWidth(metawindow) {
    return cycleWindowWidthDirection(metawindow, CycleWindowSizesDirection.FORWARD);
}

export function cycleWindowWidthBackwards(metawindow) {
    return cycleWindowWidthDirection(metawindow, CycleWindowSizesDirection.BACKWARDS);
}

export function cycleWindowWidthDirection(metaWindow, direction) {
    let frame = metaWindow.get_frame_rect();
    const { width: curWidth, height: curHeight } = getEffectiveFrameSize(metaWindow, frame);
    let space = host.getSpaces().spaceOfWindow(metaWindow);
    let workArea = space.workArea();
    workArea.x += space.monitor.x;

    let findFn = direction === CycleWindowSizesDirection.FORWARD ? Lib.findNext : Lib.findPrev;

    // 10px slack to avoid locking up windows that only resize in increments > 1px
    let targetWidth = Math.min(
        findFn(curWidth, getCycleWindowWidths(metaWindow), sizeSlack),
        workArea.width
    );

    let targetX = frame.x;

    if (isScratch(metaWindow)) {
        if (targetX + targetWidth > workArea.x + workArea.width - Settings.prefs.minimum_margin) {
            // Move the window so it remains fully visible
            targetX = workArea.x + workArea.width - Settings.prefs.minimum_margin - targetWidth;
        }
    }

    if (isMaximized(metaWindow)) {
        unmaximize(metaWindow);
    }

    // Space.layout will ensure the window is moved if necessary
    ResizeTransitions.animateManualResize(metaWindow, space, targetWidth, curHeight, {
        targetX,
        targetY: frame.y,
        cropOnGrow: true,
    });
}

export function cycleWindowHeight(metawindow) {
    return cycleWindowHeightDirection(metawindow, CycleWindowSizesDirection.FORWARD);
}

export function cycleWindowHeightBackwards(metawindow) {
    return cycleWindowHeightDirection(metawindow, CycleWindowSizesDirection.BACKWARDS);
}

export function cycleWindowHeightDirection(metaWindow, direction) {
    let steps = Settings.prefs.cycle_height_steps;
    let frame = metaWindow.get_frame_rect();
    const { width: curWidth, height: curHeight } = getEffectiveFrameSize(metaWindow, frame);

    let space = host.getSpaces().spaceOfWindow(metaWindow);
    let i = space ? space.indexOf(metaWindow) : -1;

    let findFn = direction === CycleWindowSizesDirection.FORWARD ? Lib.findNext : Lib.findPrev;

    function calcTargetHeight(available) {
        let targetHeight;
        if (steps[0] <= 1) { // ratio steps
            let targetR = findFn(curHeight / available, steps, sizeSlack / available);
            targetHeight = Math.floor(targetR * available);
        } else { // pixel steps
            targetHeight = findFn(curHeight, steps, sizeSlack);
        }
        return Math.min(targetHeight, available);
    }

    if (i > -1) {
        if (space[i].length > 1) {
            const available = space.workArea().height - (space[i].length - 1) * Settings.prefs.window_gap;
            const targetHeight = calcTargetHeight(available);
            const allocate = (column, avail) => {
                avail -= (column.length - 1) * Settings.prefs.window_gap;
                return column.map(mw => {
                    if (mw === metaWindow) {
                        return targetHeight;
                    } else {
                        return Math.floor((avail - targetHeight) / (column.length - 1));
                    }
                });
            };
            ResizeTransitions.animateManualResize(metaWindow, space, curWidth, targetHeight, {
                targetX: frame.x,
                targetY: frame.y,
                cropOnGrow: true,
                customAllocators: { [i]: allocate },
            });
        }
    } else {
        // Not in tiling
        const workspace = metaWindow.get_workspace();
        const available = workspace.get_work_area_for_monitor(metaWindow.get_monitor()).height;
        const targetHeight = calcTargetHeight(available);
        if (isMaximized(metaWindow))
            unmaximize(metaWindow);
        ResizeTransitions.animateManualResize(metaWindow, space, curWidth, targetHeight, {
            targetX: frame.x,
            targetY: frame.y,
            cropOnGrow: true,
        });
    }
}
