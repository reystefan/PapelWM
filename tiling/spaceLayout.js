import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import * as Lib from '../shared/lib.js';
import * as Utils from '../core/utils.js';
import { Easer, getAuxAnimationTime } from '../core/easer.js';
import * as WindowState from '../core/windowState.js';
import {
    readSizeHint,
    clientSizeHintToFrameSize,
} from '../core/windowStabilizerGuards.js';
import * as BlurCompat from '../core/blurCompat.js';
import {
    normalizeWindowId,
    reconcileSpaceColumns,
} from '../core/sessionSnapshot.js';
import { driver as NiriDriver, NIRI_PRESETS } from '../niri/animator.js';
import * as NiriTransitions from '../niri/transitions.js';
import * as OverviewDnd from '../overview/overviewDnd.js';
import {
    stack_margin,
    getMonitorScaleFactor,
    snapToPhysicalPixel,
    fitProportionally,
    applyPreferredWidth,
    computeMonitorSafeResizeOrigin,
    computeClampedSpaceTargetX,
    reconcileColumnHeights,
} from './constants.js';
import {
    isMaximized,
    allocateDefault,
    allocateEqualHeight,
    sortWindows,
} from './windowPredicates.js';
import { focusMonitor, ensureViewport } from './viewport.js';
import { centerWindow } from './windowCommands.js';
import {
    addPositionHandler,
    addResizeHandler,
} from './windowGeometry.js';
import {
    registerWindow,
    allocateClone,
    removePaperWMFlags,
    showWindow,
    animateWindow,
} from './windowLifecycle.js';
import { add_filter } from './windowInsertion.js';

let host = null;

/**
 * Inject runtime host callbacks from `tiling/tiling.js`.
 * @param {{
 *   getSpaces: () => object | null,
 *   getInGrab: () => object | boolean | null,
 *   isResizeGrab: (grab: object | boolean | null) => boolean,
 *   getInPreview: () => number,
 *   isNavigating: () => boolean,
 *   getNavigator: () => object,
 *   finishNavigation: () => void,
 *   getPanelBoxHeight: () => number,
 *   makeScratch: (metaWindow: Meta.Window) => void,
 * } | null} newHost
 */
export function setHost(newHost) {
    host = newHost;
}

function getMinFrameHeight(metaWindow) {
    if (metaWindow.fullscreen || isMaximized(metaWindow))
        return 0;
    const frame = metaWindow.get_frame_rect();
    if (!metaWindow.allows_resize())
        return frame.height;
    const client = metaWindow.frame_rect_to_client_rect(frame);
    const [, minH] = clientSizeHintToFrameSize(
        readSizeHint(metaWindow.get_min_size()),
        frame.width - client.width,
        frame.height - client.height
    );
    return minH;
}

export function layoutGrabColumn(space, column, x, y0, targetWidth, availableHeight, time, grabWindow,
    preset = NIRI_PRESETS.windowMovement, scaleFactor = 1.0) {
    let needRelayout = false;

    function mosh(windows, height, yStart) {
        let targetHeights = fitProportionally(
            windows.map(mw => mw.get_frame_rect().height),
            height
        );
        let [, relayout, y] = space.layoutColumnSimple(
            windows, x, yStart, targetWidth, targetHeights, time, preset, scaleFactor, false
        );
        needRelayout = needRelayout || relayout;
        return y;
    }

    const k = column.indexOf(grabWindow);
    if (k < 0) {
        throw new Error(`Anchor doesn't exist in column ${grabWindow?.title}`);
    }

    const gap = Settings.prefs.window_gap;
    const f = grabWindow.get_frame_rect();
    let yGrabRel = f.y - space.monitor.y;
    targetWidth = f.width;

    const H1 = (yGrabRel - y0) - gap - (k - 1) * gap;
    const H2 = availableHeight - (yGrabRel + f.height - y0) - gap - (column.length - k - 2) * gap;
    k > 0 && mosh(column.slice(0, k), H1, y0);
    let y = mosh(column.slice(k, k + 1), f.height, yGrabRel);
    k + 1 < column.length && mosh(column.slice(k + 1), H2, y);

    return [targetWidth, needRelayout];
}

export function layoutColumnSimple(space, windows, x, y0, targetWidth, targetHeights, time,
    preset = NIRI_PRESETS.windowMovement, scaleFactor = 1.0, animateResizes = true,
    consumePreferredWidth = true) {
    const inGrab = host.getInGrab();
    let y = y0;

    let widthChanged = false;
    let heightChanged = false;

    for (let i = 0; i < windows.length; i++) {
        let mw = windows[i];
        let targetHeight = targetHeights[i];

        let f = mw.get_frame_rect();

        let resizable = !mw.fullscreen && !isMaximized(mw);
        const isResizing = WindowState.isResizing(mw);
        const targetCloneY = snapToPhysicalPixel(
            mw.maximized_vertically ? y - Settings.prefs.vertical_margin : y,
            scaleFactor
        );

        if (mw.preferredWidth) {
            const availableWidth =
                space.workArea().width - Settings.prefs.horizontal_margin * 2 - Settings.prefs.window_gap;
            targetWidth = applyPreferredWidth(mw, targetWidth, {
                availableWidth,
                isResizing,
                isStabilizing: WindowState.isStabilizing(mw),
                resizable,
                consume: consumePreferredWidth,
                onWarn: (...args) => console.warn(...args),
            });
        }

        if (resizable) {
            const hasNewTarget = mw._targetWidth !== targetWidth || mw._targetHeight !== targetHeight;
            const targetReached = f.width === targetWidth && f.height === targetHeight;
            const canResize = !WindowState.isStabilizing(mw) &&
                !WindowState.isEndingGrab(mw) &&
                !WindowState.isUnmanaging(mw) &&
                !(inGrab && inGrab.window === mw);

            if (canResize && (isResizing || (!targetReached && hasNewTarget))) {
                // Keep the frame inside space.monitor while resizing so Mutter 51
                // does not clamp height to a shorter adjacent monitor.
                const resizePos = computeMonitorSafeResizeOrigin({
                    frameX: f.x,
                    frameY: f.y,
                    targetW: targetWidth,
                    targetH: targetHeight,
                    monitor: space.monitor,
                    targetCloneY,
                });
                if (animateResizes && time > 0 && !Main.overview.visible) {
                    NiriTransitions.animateLayoutResize(
                        mw, space, targetWidth, targetHeight, {
                            targetX: resizePos.x,
                            targetY: resizePos.y,
                            cropOnGrow: true,
                        }
                    );
                } else if (animateResizes && Main.overview.visible &&
                    !Main.overview.closing && !Main.overview.animationInProgress) {
                    if (isResizing)
                        NiriTransitions.cancelWindowResize(mw, false);
                    const animated = OverviewDnd.animateOverviewLayoutResize(
                        mw, space, targetWidth, targetHeight, {
                            targetX: resizePos.x,
                            targetY: resizePos.y,
                        }
                    );
                    if (!animated) {
                        mw._targetWidth = targetWidth;
                        mw._targetHeight = targetHeight;
                        if (!targetReached || isResizing) {
                            if (space.monitor && mw.get_monitor() !== space.monitor.index)
                                mw.move_to_monitor(space.monitor.index);
                            mw.move_resize_frame(
                                true, resizePos.x, resizePos.y, targetWidth, targetHeight
                            );
                        }
                    }
                } else {
                    if (isResizing)
                        NiriTransitions.cancelWindowResize(mw, !Main.overview.visible);
                    mw._targetWidth = targetWidth;
                    mw._targetHeight = targetHeight;
                    if (!targetReached || isResizing) {
                        if (space.monitor && mw.get_monitor() !== space.monitor.index)
                            mw.move_to_monitor(space.monitor.index);
                        mw.move_resize_frame(
                            true, resizePos.x, resizePos.y, targetWidth, targetHeight
                        );
                    }
                }
            } else if (!isResizing) {
                mw._targetWidth = targetWidth;
                mw._targetHeight = targetHeight;
            }
        } else {
            mw.move_frame(true, space.monitor.x, space.monitor.y);
            targetWidth = f.width;
            targetHeight = f.height;
        }
        if (mw.maximized_vertically) {
            // NOTE: This should really be f.y - monitor.y, but eg. firefox
            // on wayland reports the wrong y coordinates at this point.
            y -= Settings.prefs.vertical_margin;
        }

        let effectiveHeight = targetHeight;
        if (resizable && Number.isFinite(mw._targetHeight) && mw._targetHeight > effectiveHeight)
            effectiveHeight = mw._targetHeight;

        // When resize is synchronous, ie. for X11 windows
        let nf = mw.get_frame_rect();
        if (nf.width !== targetWidth && nf.width !== f.width) {
            widthChanged = true;
        }
        if (nf.height !== effectiveHeight && nf.height !== f.height) {
            heightChanged = true;
            effectiveHeight = nf.height; // Use actual height for layout
        }

        const snappedX = snapToPhysicalPixel(x, scaleFactor);
        const snappedY = snapToPhysicalPixel(y, scaleFactor);
        let c = mw.clone;
        if (c.x !== snappedX || c.targetX !== snappedX ||
            c.y !== snappedY || c.targetY !== snappedY) {
            c.targetX = snappedX;
            c.targetY = snappedY;
            if (time === 0) {
                NiriDriver.cancelProperty(c, 'x');
                NiriDriver.cancelProperty(c, 'y');
                c.x = snappedX;
                c.y = snappedY;
            } else {
                Easer.springTo(c, {
                    x: snappedX,
                    y: snappedY,
                }, preset, {
                    snapToPixel: true,
                    scaleFactor,
                    onComplete: space.moveDone.bind(space),
                });
            }
        }

        y += effectiveHeight + Settings.prefs.window_gap;
    }
    return [targetWidth, widthChanged || heightChanged, y];
}

export function layoutSpace(space, animate = true, options = {}) {
    // Guard against recursively calling layout or running without an attached monitor
    if (!space._populated || space._inLayout)
        return;
    if (!space.monitor || !Main.layoutManager.monitors.includes(space.monitor))
        return;

    // option properties
    const ensure = options?.ensure ?? true;
    const allocators = options?.customAllocators;
    const centerIfOne = options?.centerIfOne ?? true;
    const skipMoveDone = options?.skipMoveDone ?? false;
    const clampTargetX = options?.clampTargetX ?? true;
    const callback = options?.callback;
    const preset = options?.preset || NIRI_PRESETS.windowMovement;
    const viewPreset = options?.preset || NIRI_PRESETS.horizontalViewMovement;
    const scaleFactor = getMonitorScaleFactor(space.monitor, Main.layoutManager.monitors);

    space._inLayout = true;

    const inGrab = host.getInGrab();
    let time = (!animate || Main.overview.visible) ? 0 : getAuxAnimationTime();
    const allowOverviewResizes = Main.overview.visible &&
        !Main.overview.closing &&
        !Main.overview.animationInProgress;
    const animateResizes = (time > 0 || allowOverviewResizes) &&
        !host.isResizeGrab(inGrab) &&
        (options?.animateResizes ?? true);
    const consumePreferredWidth = options?.consumePreferredWidth ?? true;
    let gap = Settings.prefs.window_gap;
    let x = gap; // init (ensures autostart apps in particular start properly gapped)
    let selectedIndex = space.selectedIndex();
    let workArea = space.workArea();

    // Happens on monitors-changed
    if (workArea.width === 0) {
        space._inLayout = false;
        return;
    }

    /**
     * If current window is fullscreened, then treat workarea as fullscreen (y = 0).
     * This a "flash of topbar spacing") before consecutive layout call resolves.
     */
    const panelBoxHeight = host.getPanelBoxHeight();
    const primaryMonitor = Main.layoutManager.primaryMonitor;
    switch (true) {
    case space.selectedWindow?.fullscreen:
        workArea.y = 0;
        space.setSpaceTopbarElementsVisible(false);
        break;
    case space.monitor === primaryMonitor: {
        if (!space.showTopBar) {
            // remove panelbox height
            workArea.y -= panelBoxHeight;
            workArea.height += panelBoxHeight;

            if (space.showPositionBar) {
                // add panelbox height if need to show window position bar
                workArea.y += panelBoxHeight;
                workArea.height -= panelBoxHeight;
            }
        }
        break;
    }
    default:
        if (space.showPositionBar) {
            workArea.y += panelBoxHeight;
            workArea.height -= panelBoxHeight;
        }
        break;
    }

    let availableHeight = workArea.height;
    let y0 = workArea.y;
    let fixPointAttempCount = 0;

    for (let i = 0; i < space.length; i++) {
        let column = space[i];
        // Actorless windows are trouble. Layout could conceivable run while a window is dying or being born.
        column = column.filter(mw => mw.get_compositor_private());
        if (column.length === 0)
            continue;

        // selected window in column
        const selectedInColumn = i === selectedIndex ? space.selectedWindow : null;

        const effectiveWidthOf = w => {
            if (WindowState.isResizing(w) && w._targetWidth > 0)
                return w._targetWidth;
            return w?._fullscreen_frame?.tiledWidth ?? w.get_frame_rect().width;
        };
        let targetWidth = selectedInColumn
            ? effectiveWidthOf(selectedInColumn)
            : Math.max(...column.map(effectiveWidthOf));

        // enforce minimum
        targetWidth = Math.min(targetWidth, workArea.width - 2 * Settings.prefs.minimum_margin);

        let resultingWidth, relayout;
        let allocator = allocators && allocators[i];
        if (inGrab && inGrab.dnd && column.includes(inGrab.window) && !allocator) {
            [resultingWidth, relayout] =
                space.layoutGrabColumn(column, x, y0, targetWidth, availableHeight, time,
                    inGrab.window, preset, scaleFactor);
        } else {
            allocator = allocator || allocateDefault;
            let targetHeights = reconcileColumnHeights(
                allocator(column, availableHeight, selectedInColumn),
                column.map(getMinFrameHeight),
                availableHeight,
                gap
            );
            [resultingWidth, relayout] =
                space.layoutColumnSimple(column, x, y0, targetWidth, targetHeights, time,
                    preset, scaleFactor, animateResizes, consumePreferredWidth);
        }

        if (relayout) {
            if (fixPointAttempCount < 5) {
                i--;
                fixPointAttempCount++;
                continue;
            } else {
                console.warn("Bail at fixpoint, max tries reached");
            }
        }

        x += resultingWidth + gap;
    }
    const hasLaidOutColumns = x > gap;
    // final gap add - required to resolve https://github.com/paperwm/PaperWM/issues/684
    x += gap;

    space.startAnimate();
    const oldWidth = space.cloneContainer.width;

    // transforms break on width 1
    const width = Math.max(1, x - gap);
    space.cloneContainer.width = width;

    if (clampTargetX && hasLaidOutColumns && !inGrab && space.length > 0 && !space.selectedWindow?.fullscreen) {
        const clampedTargetX = snapToPhysicalPixel(
            computeClampedSpaceTargetX({
                targetX: space.targetX,
                oldWidth,
                width,
                workAreaX: workArea.x,
                workAreaWidth: workArea.width,
                focusMode: space.focusMode,
                horizontalMargin: Settings.prefs.horizontal_margin,
                windowGap: gap,
            }),
            scaleFactor
        );
        if (Math.abs(clampedTargetX - space.targetX) > 1e-3) {
            space.targetX = clampedTargetX;
            if (!animate || Main.overview.visible) {
                Easer.removeEase(space.cloneContainer);
                space.cloneContainer.x = space.targetX;
            } else {
                Easer.springTo(space.cloneContainer, { x: space.targetX }, viewPreset, {
                    snapToPixel: true,
                    scaleFactor,
                    onComplete: space.moveDone.bind(space),
                });
            }
        }
    }
    // Keep _inLayout true through the springTo above so a synchronous no-op
    // onComplete cannot trigger moveDone() before move_to()/skipMoveDone decides.
    space._inLayout = false;
    const canEnsureSelected = animate && ensure &&
        space.selectedWindow &&
        space.indexOf(space.selectedWindow) !== -1;
    if (canEnsureSelected) {
        ensureViewport(space.selectedWindow, space, { preset: options?.preset });
    } else if (!skipMoveDone) {
        space.moveDone();
    }

    // if only one column on space, then center it
    if (centerIfOne && space.length === 1) {
        const mw = space.getWindows()[0];
        centerWindow(mw, true, false, options?.preset, animate);
    }

    if (Main.overview.visible) {
        space.syncWindowFrames();
        if (!Main.overview.closing)
            OverviewDnd.notifySpaceTopologyChanged(space);
    }

    callback && callback();

    // save the last size frame (for use in restoring)
    space.getWindows().forEach(w => {
        w._last_layout_frame = w.get_frame_rect();
    });

    space.emit('layout', space);
}

function placeWindowAtDropTarget(space, metaWindow, target) {
    if (!metaWindow || !target)
        return null;

    if (space.isFloating(metaWindow))
        space.removeFloating(metaWindow);

    const srcCol = space.indexOf(metaWindow);
    let srcRow = -1;
    let remainingSourceSibling = null;

    if (srcCol !== -1) {
        srcRow = space[srcCol].indexOf(metaWindow);
        if (srcRow !== -1) {
            space[srcCol].splice(srcRow, 1);
            if (space[srcCol].length === 0)
                space.splice(srcCol, 1);
            else
                remainingSourceSibling = space[srcCol][0];
        }
    }

    const fromOutsideMatrix = srcCol === -1;
    if (fromOutsideMatrix && !metaWindow.clone)
        allocateClone(metaWindow);

    const customAllocators = {};
    let finalCol;

    if (target.kind === 'column') {
        const beforeIdx = target.beforeWindow ? space.indexOf(target.beforeWindow) : -1;
        finalCol = beforeIdx !== -1
            ? beforeIdx
            : Math.max(0, Math.min(target.col ?? space.length, space.length));
        if (fromOutsideMatrix)
            space.addWindow(metaWindow, finalCol);
        else
            space.splice(finalCol, 0, [metaWindow]);
    } else {
        const anchorIdx = target.anchorWindow ? space.indexOf(target.anchorWindow) : -1;
        finalCol = anchorIdx !== -1
            ? anchorIdx
            : Math.max(0, Math.min(target.col ?? (space.length - 1), space.length - 1));

        if (finalCol < 0 || !space[finalCol]) {
            if (fromOutsideMatrix) {
                space.addWindow(metaWindow, space.length);
                finalCol = space.length - 1;
            } else {
                finalCol = space.length;
                space.push([metaWindow]);
            }
        } else {
            const insertRow = Math.max(
                0,
                Math.min(target.row ?? space[finalCol].length, space[finalCol].length)
            );
            if (fromOutsideMatrix)
                space.addWindow(metaWindow, finalCol, insertRow);
            else
                space[finalCol].splice(insertRow, 0, metaWindow);
            customAllocators[finalCol] = allocateEqualHeight;
        }
    }

    if (remainingSourceSibling) {
        const updatedSrcCol = space.indexOf(remainingSourceSibling);
        if (updatedSrcCol !== -1)
            customAllocators[updatedSrcCol] = allocateEqualHeight;
    }

    if (metaWindow.clone && metaWindow.clone.get_parent() !== space.cloneContainer)
        Utils.actor_reparent(metaWindow.clone, space.cloneContainer);

    return { finalCol, customAllocators };
}

/**
 * Atomically moves or vertically stacks a MetaWindow within `space` from the Overview.
 * Uses anchor windows (beforeWindow / anchorWindow) so hidden/skip-taskbar columns never shift indices.
 * @param {object} space
 * @param {Meta.Window} metaWindow
 * @param {{ kind: 'column' | 'stack', col: number, row?: number,
 *           beforeWindow?: Meta.Window | null, anchorWindow?: Meta.Window | null }} target
 * @returns {boolean}
 */
export function moveWindowInOverview(space, metaWindow, target) {
    const placed = placeWindowAtDropTarget(space, metaWindow, target);
    if (!placed)
        return false;

    space.selectedWindow = metaWindow;
    WindowState.setOverviewFocusOverride(space, metaWindow);

    const hasCustom = Object.keys(placed.customAllocators).length > 0;
    space.layout(false, hasCustom ? { customAllocators: placed.customAllocators } : undefined);

    ensureViewport(metaWindow, space, { force: true, animate: false });
    space.syncWindowFrames();
    space.updateWindowPositionBar();

    return true;
}

/**
 * Inserts a newly opened window into a column or vertical stack chosen in Overview.
 * Populates `_targetWidth`, `_targetHeight`, and clone targets for WindowStabilizer.
 */
export function insertNewWindowAtDropTarget(space, metaWindow, target, {
    animate = false,
    skipMoveDone = false,
} = {}) {
    const placed = placeWindowAtDropTarget(space, metaWindow, target);
    if (!placed)
        return null;

    const layoutOptions = {
        consumePreferredWidth: false,
        clampTargetX: false,
        ensure: false,
        skipMoveDone,
    };
    if (Object.keys(placed.customAllocators).length > 0)
        layoutOptions.customAllocators = placed.customAllocators;

    space.layout(animate, layoutOptions);
    return placed;
}

export function findBestVisibleWindow(space) {
    const workArea = space.workArea();
    const viewMin = workArea.x;
    const viewMax = workArea.x + workArea.width;
    const viewCenter = (viewMin + viewMax) / 2;

    let bestOverlapWin = null;
    let bestOverlap = 0;
    let bestOverlapDist = Infinity;

    let closestWin = null;
    let closestDist = Infinity;

    for (const w of space.getWindows()) {
        if (!w.get_compositor_private() || !w.clone)
            continue;
        const left = space.visibleX(w);
        const right = left + w.clone.width;
        const center = (left + right) / 2;
        const dist = Math.abs(center - viewCenter);
        const overlap = Math.max(0, Math.min(right, viewMax) - Math.max(left, viewMin));

        if (overlap > 0) {
            const betterOverlap = overlap > bestOverlap + 1e-3;
            const tiedOverlapCloser = Math.abs(overlap - bestOverlap) <= 1e-3 &&
                (dist < bestOverlapDist - 1e-3 ||
                 (Math.abs(dist - bestOverlapDist) <= 1e-3 && w === space.selectedWindow));
            if (betterOverlap || tiedOverlapCloser) {
                bestOverlapWin = w;
                bestOverlap = overlap;
                bestOverlapDist = dist;
            }
        }

        if (dist < closestDist - 1e-3 ||
            (Math.abs(dist - closestDist) <= 1e-3 && w === space.selectedWindow)) {
            closestWin = w;
            closestDist = dist;
        }
    }

    return bestOverlapWin ?? closestWin;
}

/**
 * Synchronizes real Mutter MetaWindow frame coordinates with the PaperWM Space strip
 * without toggling actor/clone visibility or chrome tracking (safe inside Overview).
 */
export function syncWindowFrames(space) {
    const monitor = space.monitor;
    if (!monitor)
        return;

    space.getWindows().forEach(w => {
        const actor = w.get_compositor_private();
        if (!actor)
            return;

        if (WindowState.isBusy(w) || OverviewDnd.isWindowResizingInOverview(w))
            return;

        if (!w.clone || w.fullscreen || isMaximized(w))
            return;

        const f = w.get_frame_rect();
        let x = space.visibleX(w);
        const y = space.visibleY(w);
        x = Math.max(stack_margin - f.width, x);
        x = Math.min(space.width - stack_margin, x);
        x += monitor.x;

        const hasPendingResize = w.allows_resize() &&
            w._targetWidth > 0 && w._targetHeight > 0 &&
            (f.width !== w._targetWidth || f.height !== w._targetHeight);

        if (hasPendingResize) {
            const resizePos = computeMonitorSafeResizeOrigin({
                frameX: x,
                frameY: y,
                targetW: w._targetWidth,
                targetH: w._targetHeight,
                monitor,
                targetCloneY: w.clone.targetY,
            });
            if (f.x !== resizePos.x || f.y !== resizePos.y) {
                if (w.get_monitor() !== monitor.index)
                    w.move_to_monitor(monitor.index);
                w.move_resize_frame(
                    true, resizePos.x, resizePos.y, w._targetWidth, w._targetHeight
                );
            }
        } else if (f.x !== x || f.y !== y) {
            w.move_frame(true, x, y);
        }
    });
}

export function moveDoneSpace(space, focusedWindowCallback = _focusedWindow => { }) {
    const inGrab = host.getInGrab();
    if (space._inLayout ||
        Math.abs(space.cloneContainer.x - space.targetX) > 1e-3 ||
        Math.abs(space.actor.y) > 1e-3 ||
        host.isNavigating() || host.getInPreview() ||
        Main.overview.visible ||
        // Block when we're carrying a window in dnd
        (inGrab && inGrab.window)
    ) {
        return;
    }

    const display = global.display;
    space.visible = [];
    const monitor = space.monitor;
    if (!monitor || !Main.layoutManager.monitors.includes(monitor))
        return;
    space.getWindows().forEach(w => {
        let actor = w.get_compositor_private();
        if (!actor)
            return;

        // Guard against races with window teardown: an unmanaging window
        // can crash mutter in meta_window_update_monitor().
        if (WindowState.isBusy(w) || OverviewDnd.isWindowResizingInOverview(w))
            return;

        let placeable = space.isPlaceable(w);
        if (placeable)
            space.visible.push(w);

        // Guard against races between move_to and layout
        // eg. moving can kill ongoing resize on wayland
        if (Easer.isEasing(w.clone))
            return;

        let unMovable = w.fullscreen || isMaximized(w);
        if (unMovable)
            return;

        let f = w.get_frame_rect();
        let x = space.visibleX(w);
        let y = space.visibleY(w);
        x = Math.max(stack_margin - f.width, x);
        x = Math.min(space.width - stack_margin, x);
        x += monitor.x;
        if (f.x !== x || f.y !== y) {
            w.move_frame(true, x, y);
        }
    });

    space.visible.forEach(w => {
        if (WindowState.isTransitioning(w) || Easer.isEasing(w.clone))
            return;
        space.applyClipToClone(w);
        showWindow(w);
    });

    space._floating.forEach(w => {
        if (!WindowState.isTransitioning(w))
            showWindow(w);
    });

    space.fixOverlays();

    const hasPendingTransition = space.getWindows().some(
        w => WindowState.isResizing(w) || WindowState.isEndingGrab(w)
    );
    if (!hasPendingTransition && BlurCompat.hasAnyBackdrops()) {
        const visibleSet = new Set(space.visible);
        space.getWindows().forEach(w => {
            if (!visibleSet.has(w))
                BlurCompat.deactivateBackdrop(w);
        });
    }
    if (!hasPendingTransition) {
        // See startAnimate
        Main.layoutManager.untrackChrome(space.background);
        space._isAnimating = false;
    }

    if (space.selectedWindow && space.selectedWindow === display.focus_window) {
        let index = space.indexOf(space.selectedWindow);
        // eslint-disable-next-line no-return-assign
        space[index].forEach(w => w.lastFrame = w.get_frame_rect());

        // callback on display.focusWindow window
        focusedWindowCallback(display.focus_window);
    }

    if (!hasPendingTransition)
        space.emit('move-done');
}

/**
 * Applies clipping to metaWindow's clone.
 * @param {object} space
 * @param {Meta.Window} metaWindow
 */
export function applyClipToClone(space, metaWindow) {
    if (!metaWindow || !space.monitor) {
        return;
    }

    let actor = metaWindow.get_compositor_private();
    if (!actor) {
        return;
    }

    // The actor's width/height is not correct right after resize
    const b = metaWindow.get_buffer_rect();
    const x = space.monitor.x - b.x;
    const y = space.monitor.y - b.y;
    const cw = space.monitor.width;
    const ch = space.monitor.height;
    actor.set_clip(x, y, cw, ch);
}

export function startAnimateSpace(space) {
    if (!space.monitor || !space.background)
        return;
    const inGrab = host.getInGrab();
    if (!space._isAnimating) {
        // Tracking the background fixes issue #80
        // It also let us activate window clones clicked during animation
        // Untracked in moveDone
        Main.layoutManager.trackChrome(space.background);
    }

    space.visible.forEach(w => {
        let actor = w.get_compositor_private();
        if (!actor)
            return;
        actor.remove_clip();
        if (inGrab && inGrab.window === w)
            return;
        animateWindow(w);
    });

    space._floating.forEach(w => {
        if (WindowState.isResizing(w))
            return;
        let f = w.get_frame_rect();
        if (!animateWindow(w))
            return;
        w.clone.x = f.x - space.monitor.x;
        w.clone.y = f.y - space.monitor.y;
    });

    if (BlurCompat.isEnabled()) {
        const visibleSet = new Set(space.visible);
        space.getWindows().forEach(w => {
            if (visibleSet.has(w) || WindowState.isStabilizing(w))
                return;
            if (w.clone?.cloneActor?.visible)
                BlurCompat.activateBackdrop(w);
        });
    }

    space._isAnimating = true;
}

export function fixOverlays(space, metaWindow) {
    const clickOverlay = space.monitor?.clickOverlay;
    if (!clickOverlay)
        return;
    metaWindow = metaWindow || space.selectedWindow;
    let index = space.indexOf(metaWindow);
    let target = space.targetX;
    clickOverlay.reset();
    for (let overlay = clickOverlay.right,
        n = index + 1; n < space.length; n++) {
        const mw = space[n].find(w => !WindowState.isUnmanaging(w));
        if (!mw)
            continue;
        let clone = mw.clone;
        let x = clone.targetX + target;
        if (!overlay.target && x + clone.width > space.width) {
            overlay.setTarget(space, n);
            break;
        }
    }

    for (let overlay = clickOverlay.left,
        n = index - 1; n >= 0; n--) {
        const mw = space[n].find(w => !WindowState.isUnmanaging(w));
        if (!mw)
            continue;
        let clone = mw.clone;
        let x = clone.targetX + target;
        if (!overlay.target && x < 0) {
            overlay.setTarget(space, n);
            break;
        }
    }
}

function ensureExistingWindowRegistered(metaWindow) {
    if (metaWindow.clone)
        return true;
    if (!metaWindow.get_compositor_private())
        return false;
    removePaperWMFlags(metaWindow);
    if (!registerWindow(metaWindow))
        return false;
    allocateClone(metaWindow);
    addResizeHandler(metaWindow);
    addPositionHandler(metaWindow);
    return Boolean(metaWindow.clone);
}

/**
   Add existing windows on workspace to the space. Restore the
   layout of prevSpace if present.
*/
export function addAllWindows(space, prevSpace) {
    const display = global.display;
    // On gnome-shell-restarts the windows are moved into the viewport, but
    // they're moved minimally and the stacking is not changed, so the tiling
    // order is preserved (sans full-width windows..)
    let xz_comparator = windows => {
        // Seems to be the only documented way to get stacking order?
        // Could also rely on the MetaWindowActor's index in it's parent
        // children array: That seem to correspond to clutters z-index (note:
        // z_position is something else)
        let z_sorted = display.sort_windows_by_stacking(windows);
        let xkey = mw => {
            let frame = mw.get_frame_rect();
            if (frame.x <= 0)
                return 0;
            if (frame.x + frame.width === space.width) {
                return space.width;
            }
            return frame.x;
        };
        // xorder: a|b c|d
        // zorder: a d b c
        return (a, b) => {
            let ax = xkey(a);
            let bx = xkey(b);
            // Yes, this is not efficient
            let az = z_sorted.indexOf(a);
            let bz = z_sorted.indexOf(b);
            let xcmp = ax - bx;
            if (xcmp !== 0)
                return xcmp;

            if (ax === 0) {
                // Left side: lower stacking first
                return az - bz;
            } else {
                // Right side: higher stacking first
                return bz - az;
            }
        };
    };

    const workspace = space.workspace;
    const rawWindows = workspace.list_windows();
    const windows = rawWindows.sort(xz_comparator(rawWindows));
    const eligibleLive = [];
    const scratchCandidates = [];

    for (const metaWindow of windows) {
        if (!metaWindow.get_compositor_private())
            continue;
        if (metaWindow.above || metaWindow.minimized) {
            scratchCandidates.push(metaWindow);
            continue;
        }
        if (add_filter(metaWindow)) {
            eligibleLive.push({
                id: metaWindow.get_id(),
                window: metaWindow,
            });
        }
    }

    let restoredIds = new Set();
    if (Array.isArray(prevSpace?.columns)) {
        const reconciled = reconcileSpaceColumns(prevSpace.columns, eligibleLive);
        restoredIds = reconciled.restoredIds;
        for (const col of reconciled.columns) {
            const targetColIndex = space.length;
            let rowIdx = 0;
            for (const metaWindow of col) {
                if (!ensureExistingWindowRegistered(metaWindow))
                    continue;
                if (rowIdx === 0)
                    space.addWindow(metaWindow, targetColIndex);
                else
                    space.addWindow(metaWindow, targetColIndex, rowIdx);
                rowIdx += 1;
            }
        }
    }

    for (const metaWindow of scratchCandidates) {
        // Rough heuristic to figure out if a window should float
        ensureExistingWindowRegistered(metaWindow);
        host.makeScratch(metaWindow);
    }

    for (const { id, window: metaWindow } of eligibleLive) {
        const normalizedId = normalizeWindowId(id);
        if (normalizedId !== null && restoredIds.has(normalizedId))
            continue;
        if (space.indexOf(metaWindow) < 0 && ensureExistingWindowRegistered(metaWindow))
            space.addWindow(metaWindow, space.length);
    }

    const savedSelectedId = normalizeWindowId(prevSpace?.selectedWindowId);
    const restoredSelected = savedSelectedId !== null
        ? space.getWindows().find(w => normalizeWindowId(w.get_id()) === savedSelectedId)
        : null;
    if (restoredSelected) {
        space.selectedWindow = restoredSelected;
    } else {
        let tabList = display.get_tab_list(Meta.TabList.NORMAL, workspace)
            .filter(metaWindow => space.indexOf(metaWindow) !== -1);
        if (tabList[0])
            space.selectedWindow = tabList[0];
    }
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
