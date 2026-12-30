import * as Lib from '../shared/lib.js';

// Mutter prevents windows from being placed further off the screen than 75 pixels.
export const stack_margin = 75;

// Some features use this to determine if two sizes are considered equal,
// i.e. `abs(w1 - w2) < sizeSlack`.
export const sizeSlack = 30;

export const PreviewMode = Object.freeze({ NONE: 0, STACK: 1, SEQUENTIAL: 2 });

// DEFAULT mode is normal/original PaperWM window focus behaviour.
export const FocusModes = Object.freeze({ DEFAULT: 0, CENTER: 1, EDGE: 2 });

export const CycleWindowSizesDirection = Object.freeze({ FORWARD: 0, BACKWARDS: 1 });

export const SlurpInsertPosition = Object.freeze({ BOTTOM: 0, TOP: 1, ABOVE: 2, BELOW: 3 });

export const StackPositions = Object.freeze({
    top: 0.01,
    up: 0.035,
    selected: 0.1,
    down: 0.95,
    bottom: 1.1,
});

export { getMonitorScaleFactor } from '../shared/lib.js';

/**
 * Snap a logical coordinate to the nearest physical pixel grid point.
 * @param {number} value
 * @param {number} scaleFactor
 * @returns {number}
 */
export function snapToPhysicalPixel(value, scaleFactor) {
    return Math.round(value * scaleFactor) / scaleFactor;
}

/**
 * "Fit" values proportionally such that the rounded integers sum to `targetSum`.
 * @param {number[]} values
 * @param {number} targetSum
 * @returns {number[]}
 */
export function fitProportionally(values, targetSum) {
    if (values.length === 0)
        return [];

    const sum = Lib.sum(values);
    const weights = values.map(v => v / sum);

    const fitted = Lib.zip(values, weights).map(
        ([_h, w]) => Math.round(targetSum * w)
    );
    const r = targetSum - Lib.sum(fitted);
    fitted[0] += r;
    return fitted;
}

/**
 * Return a rotated shallow copy of `list` shifted left by `dir` positions.
 * @template T
 * @param {T[]} list
 * @param {number} [dir]
 * @returns {T[]}
 */
export function rotated(list, dir = 1) {
    return [].concat(
        list.slice(dir),
        list.slice(0, dir)
    );
}

/**
 * Apply and optionally consume a window's one-shot `preferredWidth` winprop.
 * Preserves the property while resizing, stabilizing, non-resizable, or when
 * `consume` is false (e.g. during a preliminary layout pass).
 * @param {{ preferredWidth?: { value: number | Number, unit: string } } | null | undefined} mw
 * @param {number} fallbackWidth
 * @param {{
 *   availableWidth: number,
 *   isResizing?: boolean,
 *   isStabilizing?: boolean,
 *   resizable?: boolean,
 *   consume?: boolean,
 *   onWarn?: ((...args: unknown[]) => void) | null,
 * }} options
 * @returns {number}
 */
export function applyPreferredWidth(mw, fallbackWidth, {
    availableWidth,
    isResizing = false,
    isStabilizing = false,
    resizable = true,
    consume = true,
    onWarn = null,
}) {
    if (!mw?.preferredWidth || isResizing)
        return fallbackWidth;

    const prop = mw.preferredWidth;
    let targetWidth = fallbackWidth;

    if (prop.value <= 0) {
        onWarn?.('invalid preferredWidth value');
    } else if (prop.unit === 'px') {
        targetWidth = Number(prop.value);
    } else if (prop.unit === '%') {
        targetWidth = Math.floor(availableWidth * Math.min(prop.value / 100.0, 1.0));
    } else {
        onWarn?.('invalid preferredWidth unit:', `'${prop.unit}'`, "(should be 'px' or '%')");
    }

    if (resizable && !isStabilizing && consume)
        delete mw.preferredWidth;

    return targetWidth;
}

/**
 * Clamp a window resize origin so the target frame lies within `monitor`.
 * Prevents Mutter 51 from clamping height to a shorter adjacent monitor when
 * a window is off-edge or still positioned on its previous monitor.
 * @param {{
 *   frameX: number,
 *   frameY: number,
 *   targetW: number,
 *   targetH: number,
 *   monitor: { x: number, y: number, width: number, height: number } | null | undefined,
 *   targetCloneY?: number | null,
 * }} params
 * @returns {{ x: number, y: number }}
 */
export function computeMonitorSafeResizeOrigin({
    frameX,
    frameY,
    targetW,
    targetH,
    monitor,
    targetCloneY = null,
}) {
    if (!monitor) {
        return {
            x: Math.round(frameX),
            y: Math.round(frameY),
        };
    }

    const maxX = monitor.x + Math.max(0, monitor.width - targetW);
    const x = Math.round(Math.max(monitor.x, Math.min(frameX, maxX)));

    const preferredY = Number.isFinite(targetCloneY)
        ? monitor.y + targetCloneY
        : frameY;
    const maxY = monitor.y + Math.max(0, monitor.height - targetH);
    const y = Math.round(Math.max(monitor.y, Math.min(preferredY, maxY)));
    return { x, y };
}

const MIN_RECONCILED_SIBLING_HEIGHT = 50;

/**
 * Raise column target heights that fall below each window's real `frame_rect`
 * minimum and redistribute the excess proportionally across siblings with slack,
 * never shrinking any sibling below its own minimum (or 50 px when unset).
 * Returns a copy of `targetHeights` unchanged when no window is below minimum.
 * @param {number[]} targetHeights
 * @param {number[]} minHeights
 * @param {number} availableHeight
 * @param {number} gap
 * @returns {number[]}
 */
export function reconcileColumnHeights(targetHeights, minHeights, availableHeight, gap) {
    const count = targetHeights.length;
    if (count === 0)
        return [];

    let hasConstraintViolation = false;
    for (let i = 0; i < count; i++) {
        const minH = minHeights[i] ?? 0;
        if (minH > 0 && targetHeights[i] < minH) {
            hasConstraintViolation = true;
            break;
        }
    }
    if (!hasConstraintViolation)
        return targetHeights.slice();

    const heights = targetHeights.slice();
    for (let i = 0; i < count; i++) {
        const minH = minHeights[i] ?? 0;
        if (minH > 0 && heights[i] < minH)
            heights[i] = minH;
    }

    const usableHeight = Math.max(0, Math.round(availableHeight - (count - 1) * gap));
    const excess = Lib.sum(heights) - usableHeight;
    if (excess <= 0)
        return heights;

    const flexible = [];
    let totalSlack = 0;
    for (let i = 0; i < count; i++) {
        const minH = minHeights[i] ?? 0;
        const floor = minH > 0 ? minH : Math.min(heights[i], MIN_RECONCILED_SIBLING_HEIGHT);
        const slack = heights[i] - floor;
        if (slack > 0) {
            flexible.push({ index: i, floor, slack });
            totalSlack += slack;
        }
    }

    if (totalSlack <= 0)
        return heights;

    if (totalSlack <= excess) {
        for (const entry of flexible)
            heights[entry.index] = entry.floor;
        return heights;
    }

    const allocations = flexible.map(entry => {
        const exactCut = (excess * entry.slack) / totalSlack;
        const cut = Math.floor(exactCut);
        return {
            index: entry.index,
            cut,
            fraction: exactCut - cut,
        };
    });

    let remaining = excess - allocations.reduce((sum, a) => sum + a.cut, 0);
    allocations.sort((a, b) => b.fraction - a.fraction || a.index - b.index);
    for (let i = 0; i < remaining; i++)
        allocations[i].cut += 1;

    for (const a of allocations)
        heights[a.index] -= a.cut;

    return heights;
}

/**
 * Compute the clamped horizontal offset (`space.targetX`) for a strip after layout.
 * Preserves the `auto` heuristic in `FocusModes.CENTER`, and eliminates lateral
 * voids in `DEFAULT`/`EDGE` modes even when layout runs with `animate = false`.
 * @param {{
 *   targetX: number,
 *   oldWidth?: number,
 *   width: number,
 *   workAreaX?: number,
 *   workAreaWidth: number,
 *   focusMode?: number,
 *   horizontalMargin?: number,
 *   windowGap?: number,
 * }} params
 * @returns {number}
 */
export function computeClampedSpaceTargetX({
    targetX,
    oldWidth = 0,
    width,
    workAreaX = 0,
    workAreaWidth,
    focusMode = FocusModes.DEFAULT,
    horizontalMargin = 0,
    windowGap = 0,
}) {
    if (!(width > 0) || !(workAreaWidth > 0))
        return targetX;

    const workAreaEnd = workAreaX + workAreaWidth;

    if (focusMode === FocusModes.CENTER) {
        const auto = (targetX + oldWidth >= workAreaEnd && targetX <= workAreaX) ||
            targetX === workAreaX + Math.round((workAreaWidth - oldWidth) / 2);
        if (!auto)
            return targetX;
        if (width <= workAreaWidth)
            return workAreaX + Math.round((workAreaWidth - width) / 2);
        if (targetX + width < workAreaEnd)
            return workAreaEnd - width;
        if (targetX > workAreaX)
            return workAreaX;
        return targetX;
    }

    if (width <= workAreaWidth) {
        if (focusMode === FocusModes.EDGE)
            return Math.max(workAreaX, Math.min(targetX, workAreaEnd - width));
        return workAreaX + Math.round((workAreaWidth - width) / 2);
    }

    const extraMargin = Math.max(0, horizontalMargin - windowGap);
    const minTargetX = workAreaEnd - width - extraMargin;
    const maxTargetX = workAreaX + extraMargin;
    return Math.max(minTargetX, Math.min(targetX, maxTargetX));
}

function nonEmptyBackgroundPath(value) {
    return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/**
 * Resolve the effective background path/URI for a workspace, or `null` when
 * the workspace should fall back to its solid color.
 * @param {{
 *   workspaceBackground?: string | null,
 *   defaultBackground?: string | null,
 *   useGnomeDefault?: boolean,
 *   gnomePictureUri?: string | null,
 *   gnomePictureUriDark?: string | null,
 *   colorScheme?: string | null,
 *   gnomePictureOptions?: string | null,
 * }} [params]
 * @returns {string | null}
 */
export function resolveSpaceBackgroundPath({
    workspaceBackground = '',
    defaultBackground = '',
    useGnomeDefault = true,
    gnomePictureUri = '',
    gnomePictureUriDark = '',
    colorScheme = 'default',
    gnomePictureOptions = 'zoom',
} = {}) {
    const customWorkspacePath = nonEmptyBackgroundPath(workspaceBackground);
    if (customWorkspacePath)
        return customWorkspacePath;

    if (useGnomeDefault) {
        if (gnomePictureOptions === 'none')
            return null;
        if (colorScheme === 'prefer-dark') {
            return nonEmptyBackgroundPath(gnomePictureUriDark) ??
                nonEmptyBackgroundPath(gnomePictureUri);
        }
        return nonEmptyBackgroundPath(gnomePictureUri);
    }

    return nonEmptyBackgroundPath(defaultBackground);
}

/**
 * Return whether a workspace's effective background diverges from GNOME's global
 * desktop wallpaper (custom workspace image, PapelWM default image, solid
 * workspace color, or GNOME picture-options='none'/empty URI).
 * @param {{
 *   workspaceBackground?: string | null,
 *   defaultBackground?: string | null,
 *   useGnomeDefault?: boolean,
 *   gnomePictureUri?: string | null,
 *   gnomePictureUriDark?: string | null,
 *   colorScheme?: string | null,
 *   gnomePictureOptions?: string | null,
 * }} [params]
 * @returns {boolean}
 */
export function isCustomSpaceBackground({
    workspaceBackground = '',
    useGnomeDefault = true,
    gnomePictureUri = '',
    gnomePictureUriDark = '',
    colorScheme = 'default',
    gnomePictureOptions = 'zoom',
} = {}) {
    if (nonEmptyBackgroundPath(workspaceBackground))
        return true;

    if (!useGnomeDefault)
        return true;

    if (gnomePictureOptions === 'none')
        return true;

    const gnomePath = colorScheme === 'prefer-dark'
        ? (nonEmptyBackgroundPath(gnomePictureUriDark) ?? nonEmptyBackgroundPath(gnomePictureUri))
        : nonEmptyBackgroundPath(gnomePictureUri);
    return gnomePath === null;
}
