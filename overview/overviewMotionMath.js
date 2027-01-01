export const MIN_SLOT_OFFSET_PX = 1.0;
export const MIN_INITIAL_DROP_SCALE = 0.05;
export const MAX_INITIAL_DROP_SCALE = 0.99;

function normalizeScale(scale) {
    return Number.isFinite(scale) && scale > 0.01 ? scale : 1.0;
}

/**
 * Compute the target top-left visual origin in Workspace-container coordinates
 * from a captured pre-layout allocation or drag-thumbnail box.
 * @param {{ x: number, y: number, width: number, height: number, anchorCenter?: boolean } | null | undefined} box
 * @param {number} slotW
 * @param {number} slotH
 * @returns {{ visX: number, visY: number } | null}
 */
export function computeVisualOriginFromBox(box, slotW, slotH) {
    if (!box ||
        !Number.isFinite(box.x) || !Number.isFinite(box.y) ||
        !Number.isFinite(box.width) || !Number.isFinite(box.height)) {
        return null;
    }

    if (box.anchorCenter) {
        const safeW = Number.isFinite(slotW) ? slotW : box.width;
        const safeH = Number.isFinite(slotH) ? slotH : box.height;
        return {
            visX: box.x + (box.width - safeW) / 2,
            visY: box.y + (box.height - safeH) / 2,
        };
    }

    return { visX: box.x, visY: box.y };
}

/**
 * Compute the uniform initial scale factor for a center-anchored dropped preview
 * so Frame 0 matches the dragged miniature's visual size before springing to 1.0.
 * Returns `null` when the box is not a dropped thumbnail or is already near full size.
 * @param {{ width: number, height: number, anchorCenter?: boolean } | null | undefined} box
 * @param {number} slotW
 * @param {number} slotH
 * @returns {number | null}
 */
export function computeInitialDropScale(box, slotW, slotH) {
    if (!box?.anchorCenter ||
        !Number.isFinite(box.width) || !Number.isFinite(box.height) ||
        !Number.isFinite(slotW) || !Number.isFinite(slotH) ||
        box.width <= 0 || box.height <= 0 || slotW <= 0 || slotH <= 0) {
        return null;
    }

    const ratio = Math.min(box.width / slotW, box.height / slotH);
    if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= MAX_INITIAL_DROP_SCALE)
        return null;

    return Math.max(MIN_INITIAL_DROP_SCALE, ratio);
}

/**
 * Normalize an optional starting opacity captured from a dropped drag thumbnail.
 * Returns a clamped integer in `[0, 254]` when a fade-in is needed, or `null`.
 * @param {{ anchorCenter?: boolean, startOpacity?: number } | null | undefined} box
 * @returns {number | null}
 */
export function resolveInitialDropOpacity(box) {
    if (!box?.anchorCenter || !Number.isFinite(box.startOpacity))
        return null;
    const clamped = Math.round(Math.max(0, Math.min(255, box.startOpacity)));
    return clamped < 255 ? clamped : null;
}

/**
 * Project a visual top-left origin into a strip-space offset relative to the
 * new target slot position so Frame 0 stays pinned at `(visX, visY)`.
 * @param {{ visX: number, visY: number, targetX: number, targetY: number, scale: number }} params
 * @returns {{ offsetX: number, offsetY: number }}
 */
export function projectVisualOriginToStripOffset({ visX, visY, targetX, targetY, scale }) {
    const safeScale = normalizeScale(scale);
    const offsetX = (visX - targetX) / safeScale;
    const offsetY = (visY - targetY) / safeScale;
    return {
        offsetX: Number.isFinite(offsetX) ? offsetX : 0,
        offsetY: Number.isFinite(offsetY) ? offsetY : 0,
    };
}

/**
 * Decide whether a strip-space offset is large enough in screen pixels to animate.
 * @param {number} offsetX
 * @param {number} offsetY
 * @param {number} scale
 * @param {number} [thresholdPx]
 * @returns {boolean}
 */
export function shouldAnimateOffset(offsetX, offsetY, scale, thresholdPx = MIN_SLOT_OFFSET_PX) {
    const safeScale = normalizeScale(scale);
    return Math.abs(offsetX * safeScale) > thresholdPx ||
        Math.abs(offsetY * safeScale) > thresholdPx;
}

/**
 * Apply a strip-space offset to a target slot origin in container coordinates.
 * @param {number} targetX
 * @param {number} targetY
 * @param {number} offsetX
 * @param {number} offsetY
 * @param {number} scale
 * @returns {{ x: number, y: number }}
 */
export function applySlotOffset(targetX, targetY, offsetX, offsetY, scale) {
    const safeScale = normalizeScale(scale);
    return {
        x: targetX + offsetX * safeScale,
        y: targetY + offsetY * safeScale,
    };
}

/**
 * Return only slots whose WindowPreview is still registered in `liveWindows`
 * and, when `container` is provided, still parented inside `container`.
 * Preserves the original array instance when all slots pass.
 * @param {Array<Array<unknown>>} slots
 * @param {{ has: (key: unknown) => boolean } | null | undefined} liveWindows
 * @param {unknown} [container]
 * @returns {Array<Array<unknown>>}
 */
export function filterLiveWindowSlots(slots, liveWindows, container = null) {
    if (!Array.isArray(slots) || !liveWindows)
        return slots;

    let filtered = null;
    for (let i = 0; i < slots.length; i++) {
        const slot = slots[i];
        const preview = slot ? slot[4] : null;
        if (preview && liveWindows.has(preview) &&
            (!container || preview.get_parent() === container)) {
            if (filtered)
                filtered.push(slot);
        } else if (!filtered) {
            filtered = slots.slice(0, i);
        }
    }
    return filtered ?? slots;
}

/**
 * Relink surviving WindowPreviews whose `_stackAbove` points to a preview being
 * removed so subsequent `_restack()` calls never dereference a disposed actor.
 */
export function unlinkRemovedPreviewFromStack(windowsMap, removedPreview) {
    if (!windowsMap || !removedPreview)
        return;
    const replacement = removedPreview._stackAbove ?? null;
    for (const preview of windowsMap.keys()) {
        if (preview !== removedPreview && preview._stackAbove === removedPreview)
            preview._stackAbove = replacement === preview ? null : replacement;
    }
}
