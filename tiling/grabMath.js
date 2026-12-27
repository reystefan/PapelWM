import { computeMonitorSafeResizeOrigin } from './constants.js';

export const COLUMN_ZONE_MARGIN_PX = 100;
export const ROW_ZONE_MARGIN_PX = 250;

/**
 * Compare two DnD drop targets for structural equivalence.
 * @param {{ space?: unknown, position?: number[] } | null | undefined} a
 * @param {{ space?: unknown, position?: number[] } | null | undefined} b
 * @returns {boolean}
 */
export function sameDndTarget(a, b) {
    if (a === b)
        return true;
    if (!a || !b)
        return false;
    if (a.space !== b.space)
        return false;
    if (!Array.isArray(a.position) || !Array.isArray(b.position))
        return false;
    if (a.position.length !== b.position.length)
        return false;
    return a.position[0] === b.position[0] && a.position[1] === b.position[1];
}

/**
 * Resolve a desktop DnD drop zone in Space scroll coordinates.
 * Empty spaces cover 100% of usable width so dropping near edges succeeds.
 * @param {{
 *   columns: Array<Array<{ targetX?: number, x?: number, targetY?: number, y?: number, width: number, height: number }>>,
 *   x: number,
 *   y: number,
 *   gap: number,
 *   spaceWidth: number,
 *   spaceHeight: number,
 *   workArea?: { x?: number, width?: number } | null,
 *   scrollX?: number,
 *   topInset?: number,
 * }} params
 * @returns {object | null}
 */
export function computeDndZone({
    columns,
    x,
    y,
    gap,
    spaceWidth,
    spaceHeight,
    workArea = null,
    scrollX = 0,
    topInset = 0,
}) {
    const halfGap = gap / 2;
    const columnZoneMarginViz = COLUMN_ZONE_MARGIN_PX + halfGap;
    const rowZoneMargin = ROW_ZONE_MARGIN_PX + halfGap;
    const safeTopInset = Number.isFinite(topInset) ? topInset : 0;
    const tilingHeight = Math.max(0, spaceHeight - safeTopInset);

    if (!columns || columns.length === 0) {
        const usableWidth = workArea?.width > 0 ? workArea.width : spaceWidth;
        const usableLeft = (workArea?.x ?? 0) - scrollX;
        const usableRight = usableLeft + usableWidth;
        if (usableWidth > 0 && x >= usableLeft && x <= usableRight) {
            return {
                position: [0],
                center: usableLeft + usableWidth / 2,
                originProp: 'x',
                sizeProp: 'width',
                marginA: columnZoneMarginViz,
                marginB: columnZoneMarginViz,
                actorParams: {
                    y: safeTopInset,
                    height: tilingHeight,
                },
            };
        }
        return null;
    }

    const lastColumn = columns[columns.length - 1];
    const lastEntry = lastColumn[0];
    const lastX = lastEntry.targetX ?? lastEntry.x ?? 0;
    const fakeEntry = {
        targetX: lastX + lastEntry.width + gap,
        targetY: 0,
        width: columnZoneMarginViz,
        height: tilingHeight,
    };

    const allColumns = [...columns, [fakeEntry]];
    for (let j = 0; j < allColumns.length; j++) {
        const column = allColumns[j];
        const first = column[0];
        const colX = first.targetX ?? first.x ?? 0;
        const colW = first.width;

        if (x < colX - gap - columnZoneMarginViz)
            continue;
        if (colX + colW < x)
            continue;

        const cx = colX - halfGap;
        const left = cx - columnZoneMarginViz;
        const right = cx + columnZoneMarginViz;
        if (left <= x && x <= right) {
            return {
                position: [j],
                center: cx,
                originProp: 'x',
                sizeProp: 'width',
                marginA: columnZoneMarginViz,
                marginB: columnZoneMarginViz,
                actorParams: {
                    y: safeTopInset,
                    height: tilingHeight,
                },
            };
        }

        if (x < colX)
            continue;

        for (let i = 0; i < column.length + 1; i++) {
            let entry;
            if (i < column.length) {
                entry = column[i];
            } else {
                const tail = column[i - 1];
                entry = {
                    targetX: tail.targetX ?? tail.x ?? 0,
                    targetY: (tail.targetY ?? tail.y ?? 0) + tail.height + gap,
                    width: tail.width,
                    height: 0,
                };
            }
            const isFirst = i === 0;
            const isLast = i === column.length;
            const cy = (entry.targetY ?? entry.y ?? 0) - halfGap;
            const top = cy - rowZoneMargin;
            const bottom = cy + rowZoneMargin;
            if (top <= y && y <= bottom) {
                return {
                    position: [j, i],
                    center: cy,
                    originProp: 'y',
                    sizeProp: 'height',
                    marginA: isFirst ? 0 : rowZoneMargin,
                    marginB: isLast ? 0 : rowZoneMargin,
                    actorParams: {
                        x: entry.targetX ?? entry.x ?? 0,
                        width: entry.width,
                    },
                };
            }
        }
    }

    return null;
}

/**
 * Determine horizontal edge-drift parameters for the monitor under the pointer.
 * The returned `isInEdge` predicate stops drift as soon as the pointer leaves
 * the edge band or crosses onto another monitor.
 * @param {{
 *   gx: number,
 *   monitor: { x: number, width: number } | null | undefined,
 *   dragDriftPx: number,
 *   driftSpeed: number,
 * }} params
 * @returns {{ direction: -1 | 1, dx: number, isInEdge: (px: number, currentMonitor: object | null) => boolean } | null}
 */
export function computeDragDrift({ gx, monitor, dragDriftPx, driftSpeed }) {
    if (!monitor || monitor.width <= dragDriftPx * 2)
        return null;

    if (gx >= monitor.x && gx <= monitor.x + dragDriftPx) {
        return {
            direction: -1,
            dx: -driftSpeed,
            isInEdge: (px, currentMonitor) =>
                currentMonitor === monitor &&
                px >= monitor.x &&
                px <= monitor.x + dragDriftPx,
        };
    }

    const rightEdge = monitor.x + monitor.width;
    if (gx <= rightEdge && gx >= rightEdge - dragDriftPx) {
        return {
            direction: 1,
            dx: driftSpeed,
            isInEdge: (px, currentMonitor) =>
                currentMonitor === monitor &&
                px <= rightEdge &&
                px >= rightEdge - dragDriftPx,
        };
    }

    return null;
}

/**
 * Compute post-grab target frame and Mutter-safe resize origin for a tiled drop.
 * @param {{
 *   visibleX: number,
 *   visibleY: number,
 *   targetWidth: number,
 *   targetHeight: number,
 *   spaceWidth: number,
 *   monitor: { x: number, y: number, width: number, height: number },
 *   stackMargin: number,
 *   targetCloneY?: number | null,
 * }} params
 * @returns {{ x: number, y: number, resizeX: number, resizeY: number, width: number, height: number }}
 */
export function resolveTiledDropFrame({
    visibleX,
    visibleY,
    targetWidth,
    targetHeight,
    spaceWidth,
    monitor,
    stackMargin,
    targetCloneY = null,
}) {
    const clampedRelX = Math.min(
        spaceWidth - stackMargin,
        Math.max(stackMargin - targetWidth, visibleX)
    );
    const x = Math.round(monitor.x + clampedRelX);
    const y = Math.round(visibleY);
    const safeOrigin = computeMonitorSafeResizeOrigin({
        frameX: x,
        frameY: y,
        targetW: targetWidth,
        targetH: targetHeight,
        monitor,
        targetCloneY,
    });

    return {
        x,
        y,
        resizeX: safeOrigin.x,
        resizeY: safeOrigin.y,
        width: targetWidth,
        height: targetHeight,
    };
}

/**
 * Compute the floating/Scratch drop coordinates while keeping the window's
 * horizontal center inside `monitor` so Mutter preserves monitor ownership.
 * @param {{
 *   cloneX: number,
 *   cloneY: number,
 *   frameWidth: number,
 *   frameHeight: number,
 *   monitor: { index: number, x: number, y: number, width: number, height: number } | null | undefined,
 * }} params
 * @returns {{ x: number, y: number, monitorIndex: number | null }}
 */
export function resolveFloatingDropFrame({
    cloneX,
    cloneY,
    frameWidth,
    frameHeight,
    monitor,
}) {
    if (!monitor) {
        return {
            x: Math.round(cloneX),
            y: Math.round(cloneY),
            monitorIndex: null,
        };
    }

    const minX = monitor.x - Math.floor(frameWidth / 2) + 1;
    const maxX = monitor.x + monitor.width - Math.ceil(frameWidth / 2) - 1;
    const x = minX > maxX
        ? monitor.x
        : Math.round(Math.max(minX, Math.min(cloneX, maxX)));

    const maxY = monitor.y + Math.max(0, monitor.height - Math.min(frameHeight, 64));
    const y = Math.round(Math.max(monitor.y, Math.min(cloneY, maxY)));

    return {
        x,
        y,
        monitorIndex: monitor.index,
    };
}
