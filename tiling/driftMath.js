import { FocusModes } from './constants.js';

export const MAX_DRIFT_DT_MS = 50;

const VISIBILITY_EPSILON = 1e-3;
const SCORE_EPSILON = 1e-6;

function normalizeZero(value) {
    return value === 0 ? 0 : value;
}

/**
 * Compute valid horizontal scroll bounds (`space.targetX`) for keyboard drift.
 * Returns `null` when there are no valid columns or the work area has no width.
 * @param {{
 *   columns: Array<{ targetX: number, width: number }>,
 *   workAreaX?: number,
 *   workAreaWidth: number,
 *   focusMode?: number,
 *   horizontalMargin?: number,
 * }} params
 * @returns {{ minTargetX: number, maxTargetX: number } | null}
 */
export function computeDriftBounds({
    columns,
    workAreaX = 0,
    workAreaWidth,
    focusMode = FocusModes.DEFAULT,
    horizontalMargin = 0,
}) {
    if (!Array.isArray(columns) || columns.length === 0 ||
        !Number.isFinite(workAreaWidth) || workAreaWidth <= 0) {
        return null;
    }

    const validColumns = columns.filter(
        col => col && Number.isFinite(col.targetX) && Number.isFinite(col.width) && col.width > 0
    );
    if (validColumns.length === 0)
        return null;

    const originX = Number.isFinite(workAreaX) ? workAreaX : 0;
    const workAreaEnd = originX + workAreaWidth;
    const first = validColumns[0];
    const last = validColumns[validColumns.length - 1];

    if (focusMode === FocusModes.CENTER) {
        const maxTargetX = originX + Math.round((workAreaWidth - first.width) / 2) - first.targetX;
        const minTargetX = originX + Math.round((workAreaWidth - last.width) / 2) - last.targetX;
        if (minTargetX > maxTargetX) {
            const mid = normalizeZero((minTargetX + maxTargetX) / 2);
            return { minTargetX: mid, maxTargetX: mid };
        }
        return {
            minTargetX: normalizeZero(minTargetX),
            maxTargetX: normalizeZero(maxTargetX),
        };
    }

    const margin = Math.max(0, Number.isFinite(horizontalMargin) ? horizontalMargin : 0);
    const leftInset = Math.max(0, Math.min(margin, Math.round((workAreaWidth - first.width) / 2)));
    const rightInset = Math.max(0, Math.min(margin, Math.round((workAreaWidth - last.width) / 2)));

    const leftEdgeTargetX = originX + leftInset - first.targetX;
    const rightEdgeTargetX = workAreaEnd - rightInset - (last.targetX + last.width);

    if (rightEdgeTargetX <= leftEdgeTargetX) {
        return {
            minTargetX: normalizeZero(rightEdgeTargetX),
            maxTargetX: normalizeZero(leftEdgeTargetX),
        };
    }

    // Entire strip fits inside the usable margins; pin to centered position.
    const stripWidth = (last.targetX + last.width) - first.targetX;
    const centeredTargetX = normalizeZero(
        originX + Math.round((workAreaWidth - stripWidth) / 2) - first.targetX
    );
    return {
        minTargetX: centeredTargetX,
        maxTargetX: centeredTargetX,
    };
}

/**
 * Advance continuous drift position (`targetX`) for a frame delta in ms.
 * Positive `speedPxPerMs` drifts right (decreasing `targetX`); negative drifts left.
 * Clamps monotonically against `bounds` so starting slightly past a bound never
 * jumps in the opposite direction.
 * @param {{
 *   currentX: number,
 *   speedPxPerMs: number,
 *   dtMs: number,
 *   bounds?: { minTargetX: number, maxTargetX: number } | null,
 *   maxDtMs?: number,
 * }} params
 * @returns {number}
 */
export function stepDriftPosition({
    currentX,
    speedPxPerMs,
    dtMs,
    bounds = null,
    maxDtMs = MAX_DRIFT_DT_MS,
}) {
    if (!Number.isFinite(currentX))
        return 0;

    const safeMaxDt = (Number.isFinite(maxDtMs) && maxDtMs > 0) ? maxDtMs : MAX_DRIFT_DT_MS;
    const dt = Number.isFinite(dtMs) ? Math.max(0, Math.min(dtMs, safeMaxDt)) : 0;

    if (!Number.isFinite(speedPxPerMs) || speedPxPerMs === 0 || dt === 0)
        return normalizeZero(currentX);

    const rawNextX = currentX - speedPxPerMs * dt;
    if (!bounds || !Number.isFinite(bounds.minTargetX) || !Number.isFinite(bounds.maxTargetX))
        return normalizeZero(rawNextX);

    if (speedPxPerMs > 0) {
        const floor = Math.min(currentX, bounds.minTargetX);
        return normalizeZero(Math.max(floor, rawNextX));
    }

    const ceiling = Math.max(currentX, bounds.maxTargetX);
    return normalizeZero(Math.min(ceiling, rawNextX));
}

function pickBestOverlapCandidate(candidates, direction, currentColIndex) {
    let best = candidates[0];
    for (let i = 1; i < candidates.length; i++) {
        const candidate = candidates[i];
        const ratioDiff = candidate.ratio - best.ratio;
        if (ratioDiff > SCORE_EPSILON) {
            best = candidate;
            continue;
        }
        if (ratioDiff < -SCORE_EPSILON)
            continue;

        const overlapDiff = candidate.overlap - best.overlap;
        if (overlapDiff > SCORE_EPSILON) {
            best = candidate;
            continue;
        }
        if (overlapDiff < -SCORE_EPSILON)
            continue;

        const distDiff = best.centerDist - candidate.centerDist;
        if (distDiff > SCORE_EPSILON) {
            best = candidate;
            continue;
        }
        if (distDiff < -SCORE_EPSILON)
            continue;

        if (candidate.index === currentColIndex && best.index !== currentColIndex) {
            best = candidate;
            continue;
        }
        if (best.index === currentColIndex && candidate.index !== currentColIndex)
            continue;

        if (direction < 0 ? candidate.index > best.index : candidate.index < best.index)
            best = candidate;
    }
    return best.index;
}

/**
 * Select the active column index during keyboard drift without oscillating.
 * @param {{
 *   columns: Array<{ targetX: number, width: number }>,
 *   targetX: number,
 *   workAreaX?: number,
 *   workAreaWidth: number,
 *   direction?: number,
 *   currentColIndex?: number,
 *   focusMode?: number,
 * }} params
 * @returns {number}
 */
export function selectDriftColumn({
    columns,
    targetX,
    workAreaX = 0,
    workAreaWidth,
    direction = 0,
    currentColIndex = -1,
    focusMode = FocusModes.DEFAULT,
}) {
    if (!Array.isArray(columns) || columns.length === 0 ||
        !Number.isFinite(targetX) || !Number.isFinite(workAreaWidth) || workAreaWidth <= 0) {
        return -1;
    }

    const originX = Number.isFinite(workAreaX) ? workAreaX : 0;
    const workAreaEnd = originX + workAreaWidth;
    const workAreaCenter = originX + workAreaWidth / 2;

    const metrics = [];
    for (let i = 0; i < columns.length; i++) {
        const col = columns[i];
        if (!col || !Number.isFinite(col.targetX) || !Number.isFinite(col.width) || col.width <= 0)
            continue;
        const left = col.targetX + targetX;
        const right = left + col.width;
        const center = left + col.width / 2;
        const overlap = Math.max(0, Math.min(right, workAreaEnd) - Math.max(left, originX));
        const fullyVisible = left >= originX - VISIBILITY_EPSILON &&
            right <= workAreaEnd + VISIBILITY_EPSILON;
        metrics.push({
            index: i,
            left,
            right,
            overlap,
            ratio: overlap / col.width,
            centerDist: Math.abs(center - workAreaCenter),
            fullyVisible,
        });
    }

    if (metrics.length === 0)
        return -1;

    if (focusMode === FocusModes.CENTER) {
        let best = metrics[0];
        for (let i = 1; i < metrics.length; i++) {
            const candidate = metrics[i];
            const distDiff = best.centerDist - candidate.centerDist;
            if (distDiff > SCORE_EPSILON) {
                best = candidate;
            } else if (Math.abs(distDiff) <= SCORE_EPSILON) {
                if (candidate.index === currentColIndex)
                    best = candidate;
            }
        }
        return best.index;
    }

    const currentMetric = metrics.find(m => m.index === currentColIndex) ?? null;
    if (currentMetric?.fullyVisible)
        return currentMetric.index;

    // Prevent backward jumps against the active drift direction while the current
    // column still overlaps the viewport (e.g. an oversized column next to a narrow one).
    let pool = metrics;
    if (currentMetric && currentMetric.overlap > 0 && direction !== 0) {
        const directional = metrics.filter(
            m => (direction > 0 ? m.index >= currentColIndex : m.index <= currentColIndex)
        );
        if (directional.length > 0)
            pool = directional;
    }

    const fullyVisible = pool.filter(m => m.fullyVisible);
    if (fullyVisible.length > 0) {
        return direction < 0
            ? fullyVisible[fullyVisible.length - 1].index
            : fullyVisible[0].index;
    }

    const overlapping = pool.filter(m => m.overlap > 0);
    if (overlapping.length > 0)
        return pickBestOverlapCandidate(overlapping, direction, currentColIndex);

    // Fallback if all columns are off-screen: pick the nearest column to the viewport.
    let nearest = metrics[0];
    for (let i = 1; i < metrics.length; i++) {
        if (metrics[i].centerDist < nearest.centerDist)
            nearest = metrics[i];
    }
    return nearest.index;
}
