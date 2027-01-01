/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

export const OVERVIEW_CLOSE_DURATION_MS = 150;
export const OVERVIEW_CLOSE_TARGET_SCALE = 0.8;

function isValidRect(rect) {
    return Boolean(
        rect &&
        Number.isFinite(rect.x) &&
        Number.isFinite(rect.y) &&
        Number.isFinite(rect.width) &&
        Number.isFinite(rect.height) &&
        rect.width > 0 &&
        rect.height > 0
    );
}

/**
 * Determine whether a closing Overview preview should spawn a native-style
 * close animation ghost.
 * @param {{
 *   active?: boolean,
 *   overviewVisible?: boolean,
 *   overviewClosing?: boolean,
 *   overviewAnimating?: boolean,
 *   enableAnimations?: boolean,
 *   isClosingReason?: boolean,
 *   inDrag?: boolean,
 *   inContainer?: boolean,
 * }} [params]
 * @returns {boolean}
 */
export function shouldAnimateOverviewClose({
    active = false,
    overviewVisible = false,
    overviewClosing = false,
    overviewAnimating = false,
    enableAnimations = false,
    isClosingReason = false,
    inDrag = false,
    inContainer = false,
} = {}) {
    return Boolean(
        active &&
        overviewVisible &&
        !overviewClosing &&
        !overviewAnimating &&
        enableAnimations &&
        isClosingReason &&
        !inDrag &&
        inContainer
    );
}

/**
 * Return whether an allocated preview box intersects the visible Workspace
 * container bounds so off-strip windows skip unnecessary GPU snapshots.
 * @param {{ x1: number, y1: number, x2: number, y2: number } | null | undefined} alloc
 * @param {number} containerWidth
 * @param {number} containerHeight
 * @returns {boolean}
 */
export function isSlotVisibleInContainer(alloc, containerWidth, containerHeight) {
    if (!alloc ||
        !Number.isFinite(alloc.x1) || !Number.isFinite(alloc.y1) ||
        !Number.isFinite(alloc.x2) || !Number.isFinite(alloc.y2) ||
        !Number.isFinite(containerWidth) || !Number.isFinite(containerHeight) ||
        containerWidth <= 0 || containerHeight <= 0) {
        return false;
    }

    const width = alloc.x2 - alloc.x1;
    const height = alloc.y2 - alloc.y1;
    if (width <= 0 || height <= 0)
        return false;

    return alloc.x2 > 0 &&
        alloc.x1 < containerWidth &&
        alloc.y2 > 0 &&
        alloc.y1 < containerHeight;
}

/**
 * Compute Frame-0 and target transform parameters for a closing Overview window
 * ghost so it aligns pixel-for-pixel with the live WindowPreview (including
 * hover scale, slot-motion scale/opacity, and attached-dialog bounding boxes).
 * @param {{
 *   alloc?: { x1: number, y1: number, x2: number, y2: number } | null,
 *   frameRect?: { x: number, y: number, width: number, height: number } | null,
 *   boundingBox?: { x: number, y: number, width: number, height: number } | null,
 *   previewScaleX?: number,
 *   previewScaleY?: number,
 *   containerScaleX?: number,
 *   containerScaleY?: number,
 *   previewOpacity?: number,
 *   useMotion?: boolean,
 *   targetScale?: number,
 * }} [params]
 * @returns {{
 *   slotX: number,
 *   slotY: number,
 *   slotW: number,
 *   slotH: number,
 *   frameOffsetX: number,
 *   frameOffsetY: number,
 *   fitScaleX: number,
 *   fitScaleY: number,
 *   startScaleX: number,
 *   startScaleY: number,
 *   endScaleX: number,
 *   endScaleY: number,
 *   startOpacity: number,
 * } | null}
 */
export function computeCloseGhostGeometry({
    alloc = null,
    frameRect = null,
    boundingBox = null,
    previewScaleX = 1,
    previewScaleY = 1,
    containerScaleX = 1,
    containerScaleY = 1,
    previewOpacity = 255,
    useMotion = true,
    targetScale = OVERVIEW_CLOSE_TARGET_SCALE,
} = {}) {
    if (!alloc ||
        !Number.isFinite(alloc.x1) || !Number.isFinite(alloc.y1) ||
        !Number.isFinite(alloc.x2) || !Number.isFinite(alloc.y2)) {
        return null;
    }

    const slotW = alloc.x2 - alloc.x1;
    const slotH = alloc.y2 - alloc.y1;
    if (slotW <= 0 || slotH <= 0)
        return null;

    if (!isValidRect(frameRect))
        return null;

    if (!Number.isFinite(previewScaleX) || !Number.isFinite(previewScaleY) ||
        !Number.isFinite(containerScaleX) || !Number.isFinite(containerScaleY) ||
        previewScaleX <= 0 || previewScaleY <= 0 ||
        containerScaleX <= 0 || containerScaleY <= 0) {
        return null;
    }

    if (!Number.isFinite(targetScale) || targetScale <= 0)
        return null;

    if (!Number.isFinite(previewOpacity) || previewOpacity <= 0)
        return null;

    const startOpacity = Math.round(Math.min(255, previewOpacity));
    if (startOpacity <= 0)
        return null;

    const bbox = isValidRect(boundingBox) ? boundingBox : frameRect;
    const fitScaleX = slotW / bbox.width;
    const fitScaleY = slotH / bbox.height;
    const frameOffsetX = (frameRect.x - bbox.x) * fitScaleX;
    const frameOffsetY = (frameRect.y - bbox.y) * fitScaleY;

    const startScaleX = previewScaleX * containerScaleX;
    const startScaleY = previewScaleY * containerScaleY;
    const scaleMultiplier = useMotion ? targetScale : 1;
    const endScaleX = startScaleX * scaleMultiplier;
    const endScaleY = startScaleY * scaleMultiplier;

    if (!Number.isFinite(fitScaleX) || !Number.isFinite(fitScaleY) ||
        !Number.isFinite(frameOffsetX) || !Number.isFinite(frameOffsetY) ||
        !Number.isFinite(startScaleX) || !Number.isFinite(startScaleY) ||
        !Number.isFinite(endScaleX) || !Number.isFinite(endScaleY)) {
        return null;
    }

    return {
        slotX: alloc.x1,
        slotY: alloc.y1,
        slotW,
        slotH,
        frameOffsetX,
        frameOffsetY,
        fitScaleX,
        fitScaleY,
        startScaleX,
        startScaleY,
        endScaleX,
        endScaleY,
        startOpacity,
    };
}
