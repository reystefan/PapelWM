export const COLUMN_PREVIEW_GAP_PX = 88;
export const STACK_PREVIEW_GAP_PX = 56;

export const COL_EDGE_FRACTION = 0.22;
export const COL_EDGE_MIN_PX = 48;
export const COL_EDGE_MAX_PX = 140;
export const ZONE_HYSTERESIS_PX = 12;

export const DROP_INDICATOR_MIN_THICKNESS_PX = 12;
export const DROP_INDICATOR_EMPTY_MIN_WIDTH_PX = 80;
export const DROP_INDICATOR_CORE_MIN_SPAN_PX = 64;

export const PENDING_INDICATOR_PULSE_PERIOD_SEC = 1.4;
export const PENDING_INDICATOR_MIN_OPACITY = 112;
export const PENDING_INDICATOR_MAX_OPACITY = 255;
export const PENDING_INDICATOR_STATIC_OPACITY = 215;

/**
 * Clamp @v into the closed interval [@min, @max].
 * @param {number} v
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
export function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
}

/**
 * Compute adaptive horizontal edge zone width for a column of width @columnWidth.
 * @param {number} columnWidth
 * @returns {number}
 */
export function computeAdaptiveEdge(columnWidth) {
    return clamp(columnWidth * COL_EDGE_FRACTION, COL_EDGE_MIN_PX, COL_EDGE_MAX_PX);
}

/**
 * Check structural equality between two drop targets.
 * @param {object|null|undefined} a
 * @param {object|null|undefined} b
 * @returns {boolean}
 */
export function sameDropTarget(a, b) {
    if (a === b)
        return true;
    if (!a || !b)
        return false;
    return a.kind === b.kind && a.col === b.col && a.row === b.row;
}

/**
 * Project Workspace-local coordinates into logical strip coordinates.
 * @param {object} state
 * @param {number} xWs
 * @param {number} yWs
 * @returns {[number, number]}
 */
export function workspaceToStrip(state, xWs, yWs) {
    const safeScale = Math.max(0.05, state.scale);
    return [
        (xWs - state.originX) / safeScale + state.scrollX,
        (yWs - state.originY) / safeScale,
    ];
}

/**
 * Project a logical strip rectangle back into Workspace-local actor coordinates.
 * @param {object} state
 * @param {{ x: number, y: number, width: number, height: number }} rect
 * @returns {{ x: number, y: number, width: number, height: number }}
 */
export function stripToWorkspaceRect(state, rect) {
    return {
        x: Math.round(state.originX + (rect.x - state.scrollX) * state.scale),
        y: Math.round(state.originY + rect.y * state.scale),
        width: Math.max(6, Math.round(rect.width * state.scale)),
        height: Math.max(6, Math.round(rect.height * state.scale)),
    };
}

function filterDraggedColumns(rawColumns, draggedWindow) {
    if (!Array.isArray(rawColumns) || rawColumns.length === 0)
        return [];
    if (!draggedWindow)
        return rawColumns;

    const filtered = [];
    for (const col of rawColumns) {
        const wins = col.windows.filter(w => w.metaWindow !== draggedWindow);
        if (wins.length > 0)
            filtered.push({ ...col, windows: wins });
    }
    return filtered;
}

function computeEmptyIndicatorRect(state, stripTop, stripHeight) {
    const slotW = Math.min(360, Math.max(180, (state.area.width / Math.max(0.2, state.scale)) * 0.4));
    return { x: 0, y: stripTop, width: slotW, height: stripHeight };
}

function computeColumnIndicatorRect(cols, colIndex, { gap, stripTop, stripHeight }) {
    const barW = Math.max(14, gap + 12);
    if (colIndex <= 0) {
        const first = cols[0];
        return {
            x: first.x - barW - gap / 2,
            y: stripTop,
            width: barW,
            height: stripHeight,
        };
    }
    if (colIndex >= cols.length) {
        const last = cols[cols.length - 1];
        return {
            x: last.x + last.width + gap / 2,
            y: stripTop,
            width: barW,
            height: stripHeight,
        };
    }
    const prevCol = cols[colIndex - 1];
    const nextCol = cols[colIndex];
    const center = (prevCol.x + prevCol.width + nextCol.x) / 2;
    return {
        x: center - barW / 2,
        y: stripTop,
        width: barW,
        height: stripHeight,
    };
}

function computeStackIndicatorRect(col, insertRow, { stripTop, stripHeight }) {
    const wins = col.windows;
    let indY = stripTop + stripHeight - 16;
    if (wins.length > 0) {
        if (insertRow <= 0) {
            indY = Math.max(stripTop, wins[0].y - 6);
        } else if (insertRow >= wins.length) {
            const bottomWin = wins[wins.length - 1];
            indY = bottomWin.y + bottomWin.height - 8;
        } else {
            const prevWin = wins[insertRow - 1];
            const nextWin = wins[insertRow];
            indY = (prevWin.y + prevWin.height + nextWin.y) / 2 - 7;
        }
    }
    return {
        x: col.x + 4,
        y: indY,
        width: Math.max(24, col.width - 8),
        height: 14,
    };
}

/**
 * Resolve a pointer position inside workspace._container into an adaptive column-insert
 * or vertical-stack drop target with 12 px spatial hysteresis and anchor window references.
 * @param {object} state
 * @param {number} xWs
 * @param {number} yWs
 * @param {{ windowGap?: number, verticalMargin?: number, draggedWindow?: object|null }} [options]
 * @returns {object|null}
 */
export function resolveDropTarget(state, xWs, yWs, options = {}) {
    const {
        windowGap = 16,
        verticalMargin = 0,
        draggedWindow = null,
    } = options;

    const [sx, sy] = typeof state.workspaceToStrip === 'function'
        ? state.workspaceToStrip(xWs, yWs)
        : workspaceToStrip(state, xWs, yWs);

    const dragged = draggedWindow ?? state.draggedWindow ?? null;
    const cols = filterDraggedColumns(state.virtualColumns, dragged);
    const gap = windowGap;
    const stripHeight = Math.max(120, state.workAreaHeight || 600);
    const stripTop = state.stripTopY ?? verticalMargin;

    // Case 1: Empty Space (or only contained the dragged window)
    if (cols.length === 0) {
        return {
            kind: 'column',
            col: 0,
            row: 0,
            beforeWindow: null,
            anchorWindow: null,
            indicatorRect: computeEmptyIndicatorRect(state, stripTop, stripHeight),
        };
    }

    // Case 2: Left edge before the core of the first column
    const first = cols[0];
    const firstEdge = computeAdaptiveEdge(first.width);
    const prev = state.dropTarget;
    const firstThreshold = first.x + firstEdge +
        (prev?.kind === 'column' && prev.col === 0 ? ZONE_HYSTERESIS_PX : 0);

    if (sx <= firstThreshold) {
        return {
            kind: 'column',
            col: 0,
            row: 0,
            beforeWindow: first.windows[0]?.metaWindow ?? null,
            anchorWindow: null,
            indicatorRect: computeColumnIndicatorRect(cols, 0, { gap, stripTop, stripHeight }),
        };
    }

    // Case 3: Right edge after the core of the last column
    const last = cols[cols.length - 1];
    const lastEdge = computeAdaptiveEdge(last.width);
    const lastThreshold = last.x + last.width - lastEdge -
        (prev?.kind === 'column' && prev.col === cols.length ? ZONE_HYSTERESIS_PX : 0);

    if (sx >= lastThreshold) {
        return {
            kind: 'column',
            col: cols.length,
            row: 0,
            beforeWindow: null,
            anchorWindow: null,
            indicatorRect: computeColumnIndicatorRect(cols, cols.length, { gap, stripTop, stripHeight }),
        };
    }

    // Case 4: Gaps between columns and vertical cores within each column
    for (let j = 0; j < cols.length; j++) {
        const col = cols[j];
        const edge = computeAdaptiveEdge(col.width);
        const colLeft = col.x;
        const colRight = col.x + col.width;

        if (j > 0) {
            const prevCol = cols[j - 1];
            const prevRight = prevCol.x + prevCol.width;
            const prevEdge = computeAdaptiveEdge(prevCol.width);
            const hyst = prev?.kind === 'column' && prev.col === j ? ZONE_HYSTERESIS_PX : 0;
            if (sx >= prevRight - prevEdge - hyst && sx <= colLeft + edge + hyst) {
                return {
                    kind: 'column',
                    col: j,
                    row: 0,
                    beforeWindow: col.windows[0]?.metaWindow ?? null,
                    anchorWindow: null,
                    indicatorRect: computeColumnIndicatorRect(cols, j, { gap, stripTop, stripHeight }),
                };
            }
        }

        // Interior core of column j -> vertical stack
        if (sx >= colLeft + edge && sx <= colRight - edge) {
            const wins = col.windows;
            let insertRow = wins.length;

            for (let i = 0; i < wins.length; i++) {
                const wRect = wins[i];
                const midY = wRect.y + wRect.height / 2;
                const hyst = prev?.kind === 'stack' && prev.col === j && prev.row === i
                    ? ZONE_HYSTERESIS_PX
                    : 0;
                if (sy < midY + hyst) {
                    insertRow = i;
                    break;
                }
            }

            return {
                kind: 'stack',
                col: j,
                row: insertRow,
                beforeWindow: null,
                anchorWindow: wins[0]?.metaWindow ?? null,
                indicatorRect: computeStackIndicatorRect(col, insertRow, { stripTop, stripHeight }),
            };
        }
    }

    return null;
}

/**
 * Re-resolve a stored pending app drop target against current strip columns using
 * the same anchor-window rules as `placeWindowAtDropTarget`, returning an updated
 * target with fresh `indicatorRect` coordinates.
 * @param {object} state
 * @param {object|null|undefined} pendingTarget
 * @param {{ windowGap?: number, verticalMargin?: number }} [options]
 * @returns {object|null}
 */
export function resolvePendingDropTarget(state, pendingTarget, options = {}) {
    if (!state || !pendingTarget)
        return null;

    const {
        windowGap = 16,
        verticalMargin = 0,
    } = options;

    const cols = Array.isArray(state.virtualColumns) ? state.virtualColumns : [];
    const gap = windowGap;
    const stripHeight = Math.max(120, state.workAreaHeight || 600);
    const stripTop = state.stripTopY ?? verticalMargin;

    if (cols.length === 0) {
        return {
            kind: 'column',
            col: 0,
            row: 0,
            beforeWindow: null,
            anchorWindow: null,
            indicatorRect: computeEmptyIndicatorRect(state, stripTop, stripHeight),
        };
    }

    if (pendingTarget.kind === 'stack') {
        let colIdx = -1;
        if (pendingTarget.anchorWindow) {
            colIdx = cols.findIndex(col =>
                col.windows.some(w => w.metaWindow === pendingTarget.anchorWindow)
            );
        }
        if (colIdx === -1)
            colIdx = clamp(pendingTarget.col ?? (cols.length - 1), 0, cols.length - 1);

        const col = cols[colIdx];
        const row = clamp(pendingTarget.row ?? col.windows.length, 0, col.windows.length);
        return {
            kind: 'stack',
            col: colIdx,
            row,
            beforeWindow: null,
            anchorWindow: col.windows[0]?.metaWindow ?? pendingTarget.anchorWindow ?? null,
            indicatorRect: computeStackIndicatorRect(col, row, { stripTop, stripHeight }),
        };
    }

    let colIdx = -1;
    if (pendingTarget.beforeWindow) {
        colIdx = cols.findIndex(col =>
            col.windows.some(w => w.metaWindow === pendingTarget.beforeWindow)
        );
    }
    if (colIdx === -1)
        colIdx = clamp(pendingTarget.col ?? cols.length, 0, cols.length);

    return {
        kind: 'column',
        col: colIdx,
        row: 0,
        beforeWindow: colIdx < cols.length ? (cols[colIdx].windows[0]?.metaWindow ?? null) : null,
        anchorWindow: null,
        indicatorRect: computeColumnIndicatorRect(cols, colIdx, { gap, stripTop, stripHeight }),
    };
}

/**
 * Compute smooth cosine breathing opacity (0..255) for a pending app drop indicator.
 * Starts at `maxOpacity` at `elapsedSec = 0` with zero slope for seamless handoff from drag.
 * @param {number} elapsedSec
 * @param {{ periodSec?: number, minOpacity?: number, maxOpacity?: number }} [options]
 * @returns {number}
 */
export function computePendingIndicatorPulseOpacity(
    elapsedSec,
    {
        periodSec = PENDING_INDICATOR_PULSE_PERIOD_SEC,
        minOpacity = PENDING_INDICATOR_MIN_OPACITY,
        maxOpacity = PENDING_INDICATOR_MAX_OPACITY,
    } = {}
) {
    const safeMin = clamp(
        Number.isFinite(minOpacity) ? minOpacity : PENDING_INDICATOR_MIN_OPACITY,
        0,
        255
    );
    const safeMax = clamp(
        Number.isFinite(maxOpacity) ? maxOpacity : PENDING_INDICATOR_MAX_OPACITY,
        safeMin,
        255
    );
    const safePeriod = Number.isFinite(periodSec) && periodSec > 0.05
        ? periodSec
        : PENDING_INDICATOR_PULSE_PERIOD_SEC;
    const safeElapsed = Number.isFinite(elapsedSec) && elapsedSec >= 0 ? elapsedSec : 0;
    const wave = 0.5 * (1 + Math.cos((2 * Math.PI * safeElapsed) / safePeriod));
    return Math.round(safeMin + (safeMax - safeMin) * wave);
}

/**
 * Compute per-window neighbor separation offsets `{ x, y }` for a given drop target.
 * @param {Array<{ windows: Array<{ metaWindow: object }> }>} virtualColumns
 * @param {object|null} target
 * @param {{ columnGapPx?: number, stackGapPx?: number }} [options]
 * @returns {Map<object, { x: number, y: number }>}
 */
export function computeNeighborShifts(
    virtualColumns,
    target,
    { columnGapPx = COLUMN_PREVIEW_GAP_PX, stackGapPx = STACK_PREVIEW_GAP_PX } = {}
) {
    const shifts = new Map();
    if (!target || !Array.isArray(virtualColumns))
        return shifts;

    const halfColShift = columnGapPx / 2;
    const halfRowShift = stackGapPx / 2;

    if (target.kind === 'column') {
        for (let j = 0; j < virtualColumns.length; j++) {
            const dir = j < target.col ? -halfColShift : halfColShift;
            for (const item of virtualColumns[j].windows)
                shifts.set(item.metaWindow, { x: dir, y: 0 });
        }
    } else if (target.kind === 'stack') {
        const col = virtualColumns[target.col];
        if (col) {
            for (let i = 0; i < col.windows.length; i++) {
                const dy = i < target.row ? -halfRowShift : halfRowShift;
                shifts.set(col.windows[i].metaWindow, { x: 0, y: dy });
            }
        }
    }

    return shifts;
}

/**
 * Determine whether a drop on a PaperWM Overview Workspace card targets the
 * window's current workspace/monitor. Tiled and floating windows in `targetSpace`
 * trust Space ownership instead of Mutter's geometric `metaWindow.get_monitor()`,
 * which may report an adjacent monitor for off-edge strip windows.
 */
export function isSameWorkspaceDrop({
    isScratch,
    sameWorkspace,
    inTargetSpace,
    targetSpaceMonitorMatches,
    windowMonitorMatches,
    sameSourceWorkspace,
    isActiveWorkspace,
}) {
    if (!targetSpaceMonitorMatches)
        return false;
    if (isScratch)
        return Boolean(sameSourceWorkspace || (windowMonitorMatches && isActiveWorkspace));
    return Boolean(sameWorkspace && inTargetSpace);
}

/**
 * Returns true when an Overview Workspace card belongs to a workspace owned by
 * a Space on a different monitor, where native acceptDrop would conflict with
 * PaperWM's `_isMyWindow()` Space-monitor ownership.
 */
export function isMismatchedMonitorWorkspaceCard({
    hasTargetSpace,
    targetSpaceMonitorIndex,
    cardMonitorIndex,
    onlyScratchInOverview = false,
}) {
    if (onlyScratchInOverview || !hasTargetSpace)
        return false;
    if (typeof targetSpaceMonitorIndex !== 'number' || typeof cardMonitorIndex !== 'number')
        return false;
    return targetSpaceMonitorIndex !== cardMonitorIndex;
}

/**
 * Compute clamped display geometry, style classes, and inner-core visibility for
 * the Overview drop indicator across column, empty-slot, and stack targets.
 */
export function resolveDropIndicatorPresentation({
    kind,
    rect,
    area,
    scaleFactor = 1,
    useAltStackTone = false,
    isPending = false,
}) {
    const sf = Math.max(1, Number.isFinite(scaleFactor) ? scaleFactor : 1);
    const pad = Math.round(2 * sf);
    const minThickness = Math.round(DROP_INDICATOR_MIN_THICKNESS_PX * sf);
    const maxW = Math.max(1, Math.round(area.width - pad * 2));
    const maxH = Math.max(1, Math.round(area.height - pad * 2));

    let x = rect.x;
    let y = rect.y;
    let width = Math.max(1, rect.width);
    let height = Math.max(1, rect.height);

    if (kind === 'stack' && height < minThickness) {
        y = Math.round(y - (minThickness - height) / 2);
        height = minThickness;
    } else if (kind !== 'stack' && width < minThickness) {
        x = Math.round(x - (minThickness - width) / 2);
        width = minThickness;
    }

    width = Math.min(width, maxW);
    height = Math.min(height, maxH);

    const minX = area.x + pad;
    const maxX = Math.max(minX, area.x + area.width - width - pad);
    const minY = area.y + pad;
    const maxY = Math.max(minY, area.y + area.height - height - pad);
    x = clamp(x, minX, maxX);
    y = clamp(y, minY, maxY);

    const pendingSuffix = isPending ? ' papelwm-overview-drop-pending' : '';

    if (kind === 'stack') {
        const baseStyle = useAltStackTone
            ? 'papelwm-overview-drop-indicator papelwm-overview-drop-stack papelwm-overview-drop-stack-alt'
            : 'papelwm-overview-drop-indicator papelwm-overview-drop-stack';
        return {
            x,
            y,
            width,
            height,
            isEmptySlot: false,
            showCore: width >= Math.round(DROP_INDICATOR_CORE_MIN_SPAN_PX * sf),
            styleClass: `${baseStyle}${pendingSuffix}`,
        };
    }

    const isEmptySlot = width >= Math.round(DROP_INDICATOR_EMPTY_MIN_WIDTH_PX * sf);
    const baseStyle = isEmptySlot
        ? 'papelwm-overview-drop-indicator papelwm-overview-drop-column papelwm-overview-drop-empty'
        : 'papelwm-overview-drop-indicator papelwm-overview-drop-column';
    return {
        x,
        y,
        width,
        height,
        isEmptySlot,
        showCore: !isEmptySlot && height >= Math.round(DROP_INDICATOR_CORE_MIN_SPAN_PX * sf),
        styleClass: `${baseStyle}${pendingSuffix}`,
    };
}
