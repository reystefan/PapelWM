/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors
 */

import { clamp } from '../dnd/dropTarget.js';

export const MINIMAP_EXPAND_SPRING = Object.freeze({
    kind: 'spring',
    dampingRatio: 1.0,
    stiffness: 620.0,
    epsilon: 0.0005,
});

export const MINIMAP_MIN_ICON_SIZE = 12;
export const MINIMAP_BASE_ICON_SIZE = 28;
export const MINIMAP_EXPAND_SCALE = 100.0;

/**
 * Adjust a local point so that its stage position `(parentStage + local)` lands
 * exactly on the monitor's physical pixel grid (`1 / physicalScale` logical steps).
 */
export function alignLocalPointToPhysicalGrid({
    localX,
    localY,
    parentStageX,
    parentStageY,
    physicalScale = 1,
}) {
    if (!Number.isFinite(physicalScale) || physicalScale <= 0)
        return { x: localX, y: localY };

    const x = (Number.isFinite(localX) && Number.isFinite(parentStageX))
        ? Math.round((parentStageX + localX) * physicalScale) / physicalScale - parentStageX
        : localX;
    const y = (Number.isFinite(localY) && Number.isFinite(parentStageY))
        ? Math.round((parentStageY + localY) * physicalScale) / physicalScale - parentStageY
        : localY;
    return { x, y };
}

export function createEmptyMinimapLayout() {
    return {
        trackX: 0,
        trackY: 0,
        trackW: 0,
        trackH: 0,
        padX: 4,
        padTop: 4,
        padBottom: 4,
        innerW: 0,
        innerH: 0,
        expandedPad: 6,
        expandedInnerW: 0,
        expandedInnerH: 0,
        thumbInset: 1,
        thumbTrackW: 0,
        thumbLeft: 0,
        thumbTop: 1,
        thumbW: 0,
        thumbH: 0,
        thumbInnerLeft: 4,
        thumbInnerW: 0,
    };
}

/**
 * Compute exact column content bounds from virtualColumns so outer minimap tiles
 * sit flush with the uniform track padding regardless of strip scroll margins.
 */
export function computeMinimapContentBounds({
    virtualColumns,
    workAreaHeight = 600,
    fallbackStripTop = 0,
}) {
    let contentMin = Infinity;
    let contentMax = -Infinity;
    let minWinTop = Infinity;
    let maxWinBottom = -Infinity;

    for (const col of virtualColumns) {
        if (col.x < contentMin)
            contentMin = col.x;
        const colRight = col.x + col.width;
        if (colRight > contentMax)
            contentMax = colRight;
        for (const winEntry of col.windows) {
            if (winEntry.y < minWinTop)
                minWinTop = winEntry.y;
            const winBottom = winEntry.y + winEntry.height;
            if (winBottom > maxWinBottom)
                maxWinBottom = winBottom;
        }
    }

    const spanMin = Number.isFinite(contentMin) ? contentMin : 0;
    const contentSpan = Number.isFinite(contentMax) ? Math.max(1, contentMax - spanMin) : 1;
    const stripTop = Number.isFinite(minWinTop) ? minWinTop : fallbackStripTop;
    const contentH = Number.isFinite(minWinTop) && Number.isFinite(maxWinBottom)
        ? maxWinBottom - minWinTop
        : 0;
    const workH = Math.max(1, workAreaHeight || 600, contentH);

    return { spanMin, contentSpan, stripTop, workH };
}

/**
 * Build a deterministic topology cache key for minimap tile creation.
 * Independent of `scrollX` and `expandProgress` so animation frames never rebuild tiles.
 */
export function buildMinimapTopologyKey({
    scaleFactor,
    spanMin,
    totalSpan,
    stripTop,
    workH,
    virtualColumns,
    selectedWin,
}) {
    const colsKey = virtualColumns.map(c =>
        `${c.spaceColIndex}:${Math.round(c.x)}:${Math.round(c.width)}:${c.windows.map(w =>
            `${w.metaWindow.get_id()}:${w.metaWindow === selectedWin ? 1 : 0},` +
            `${Math.round(w.y)},${Math.round(w.height)}`
        ).join(';')}`
    ).join('|');
    return `${scaleFactor}:${Math.round(spanMin)}:${Math.round(totalSpan)}:` +
        `${Math.round(stripTop)}:${Math.round(workH)}:${colsKey}`;
}

/**
 * Compute full wallpaper-width concentric geometry for the expandable Overview
 * scrollbar/minimap. Outer horizontal bounds (`trackX`, `trackW`) remain invariant
 * across `expandProgress`, while inner padding stays uniform on all four sides.
 */
export function computeMinimapLayout({
    area,
    scaleFactor = 1,
    expandProgress = 0,
    scrollX = 0,
    minScrollX = 0,
    maxScrollX = 0,
    visibleStripWidth = 1,
    totalSpan = 1,
}) {
    const s = Math.max(0.5, scaleFactor);
    const t = clamp(expandProgress, 0, 1);

    const marginX = Math.round(clamp(area.width * 0.012, 10 * s, 14 * s));
    const trackW = Math.max(48, Math.round(area.width - 2 * marginX));
    const trackX = Math.round(area.x + (area.width - trackW) / 2);

    const bottomMargin = Math.round(clamp(area.height * 0.016, 10 * s, 12 * s));
    const collapsedH = Math.round(clamp(area.height * 0.021, 13 * s, 16 * s));
    const maxCardExpandedH = Math.max(collapsedH, Math.round(area.height * 0.24));
    const expandedH = Math.min(
        maxCardExpandedH,
        Math.round(clamp(area.height * 0.078, 46 * s, 60 * s))
    );
    const trackH = Math.round(collapsedH + (expandedH - collapsedH) * t);
    const trackY = Math.round(area.y + area.height - bottomMargin - trackH);

    const pad = Math.round((4 + 2 * t) * s);
    const padX = pad;
    const padTop = pad;
    const padBottom = pad;
    const innerW = Math.max(8, trackW - 2 * padX);
    const innerH = Math.max(4, trackH - padTop - padBottom);
    const expandedPad = Math.round(6 * s);
    const expandedInnerW = Math.max(8, trackW - 2 * expandedPad);
    const expandedInnerH = Math.max(4, expandedH - 2 * expandedPad);

    const thumbInset = Math.max(1, Math.round((1 + 1 * t) * s));
    const thumbTop = thumbInset;
    const thumbH = Math.max(6, trackH - 2 * thumbTop);
    const thumbFramePad = Math.max(0, padX - thumbInset);
    const thumbTrackW = Math.max(8, trackW - 2 * thumbInset);

    const safeTotalSpan = Math.max(1, totalSpan);
    const minThumbContentW = Math.min(innerW, Math.round(24 * s));
    const thumbContentW = clamp(
        (visibleStripWidth / safeTotalSpan) * innerW,
        minThumbContentW,
        innerW
    );
    const minThumbW = Math.min(thumbTrackW, Math.round(8 * s));
    const thumbW = Math.max(
        minThumbW,
        Math.min(thumbTrackW, Math.round(thumbContentW + 2 * thumbFramePad))
    );
    const scrollFrac = clamp(
        (scrollX - minScrollX) / Math.max(0.001, maxScrollX - minScrollX),
        0,
        1
    );
    const thumbLeft = thumbInset + scrollFrac * Math.max(0, thumbTrackW - thumbW);
    const thumbInnerLeft = thumbLeft + thumbFramePad;
    const thumbInnerW = Math.max(0, thumbW - 2 * thumbFramePad);

    return {
        trackX,
        trackY,
        trackW,
        trackH,
        collapsedH,
        expandedH,
        marginX,
        bottomMargin,
        padX,
        padTop,
        padBottom,
        innerW,
        innerH,
        expandedPad,
        expandedInnerW,
        expandedInnerH,
        thumbInset,
        thumbTrackW,
        thumbLeft,
        thumbTop,
        thumbW,
        thumbH,
        thumbInnerLeft,
        thumbInnerW,
    };
}

/**
 * Compute tile position and size inside the minimap track from normalized strip coordinates.
 */
export function computeMinimapTileRect({
    normX,
    normW,
    normY,
    normH,
    colIndex = 0,
    colCount = 1,
    isStacked = false,
    rowIndex = 0,
    rowCount = 1,
    padX,
    padTop,
    innerW,
    innerH,
    scaleFactor = 1,
    expandProgress = 0,
}) {
    const s = Math.max(0.5, scaleFactor);
    const t = clamp(expandProgress, 0, 1);

    const clampedNormX = clamp(normX, 0, 1);
    const clampedNormW = clamp(normW, 0, 1);
    const rawW = clampedNormW * innerW;
    const minW = Math.max(3, Math.round(3 * s));
    let relLeft = Math.round(clampedNormX * innerW);
    let relRight = Math.round(Math.min(1, clampedNormX + clampedNormW) * innerW);

    if (colCount > 1 && rawW >= 8 * s) {
        const colInset = Math.round(1 * s);
        if (colIndex > 0)
            relLeft += colInset;
        if (colIndex < colCount - 1)
            relRight -= colInset;
    }

    relLeft = clamp(relLeft, 0, Math.max(0, innerW - minW));
    const width = Math.max(minW, Math.min(innerW - relLeft, relRight - relLeft));
    const x = padX + relLeft;

    const minH = Math.max(2, Math.round(2 * s));
    const clampedNormY = clamp(normY, 0, 1);
    const clampedNormH = clamp(normH, 0, 1);
    let relTop = Math.round(clampedNormY * innerH);
    let relBottom = Math.round(Math.min(1, clampedNormY + clampedNormH) * innerH);

    if (isStacked && rowCount > 1) {
        const stackGap = Math.max(1, Math.round((1 + 1.5 * t) * s));
        if (rowIndex > 0)
            relTop += Math.floor(stackGap / 2);
        if (rowIndex < rowCount - 1)
            relBottom -= Math.ceil(stackGap / 2);
    }

    relTop = clamp(relTop, 0, Math.max(0, innerH - minH));
    const height = Math.max(minH, Math.min(innerH - relTop, relBottom - relTop));

    return {
        x,
        y: padTop + relTop,
        width,
        height,
    };
}

/**
 * Compute a clean even logical icon size (in unscaled theme px, clamped to [12, 28])
 * that fits comfortably inside a settled expanded tile so icons render 1:1 at rest.
 */
export function computeMinimapSettledIconLogicalSize({
    tileW,
    tileH,
    scaleFactor = 1,
}) {
    const s = Math.max(0.5, scaleFactor);
    const availLogical = Math.min(tileW / s - 4, tileH / s - 4);
    const rawLogical = clamp(availLogical * 0.68, MINIMAP_MIN_ICON_SIZE, MINIMAP_BASE_ICON_SIZE);
    const snapped = Math.round(rawLogical / 2) * 2;
    return clamp(snapped, MINIMAP_MIN_ICON_SIZE, MINIMAP_BASE_ICON_SIZE);
}

/**
 * Compute centered app-icon transform and fade state inside a minimap window tile.
 * Returns exact `scale = 1` once settled (`expandProgress >= 0.999`) so icons stay sharp.
 */
export function computeMinimapIconState({
    tileW,
    tileH,
    expandProgress = 0,
    scaleFactor = 1,
    iconPx = null,
    baseIconPx = MINIMAP_BASE_ICON_SIZE,
}) {
    const s = Math.max(0.5, scaleFactor);
    const nativeIconPx = (Number.isFinite(iconPx) && iconPx > 0) ? iconPx : baseIconPx;
    const t = clamp(expandProgress, 0, 1);
    const fade = clamp((t - 0.25) / 0.60, 0, 1);

    if (fade <= 0 || nativeIconPx <= 0 || tileW < 16 * s || tileH < 14 * s) {
        return {
            visible: false,
            x: 0,
            y: 0,
            scale: 0,
            opacity: 0,
        };
    }

    let scale = 1;
    if (t < 0.999) {
        const fitAvail = Math.max(0, Math.min(tileW, tileH) - 2 * s);
        const fitScale = Math.min(1, fitAvail / nativeIconPx);
        const popScale = 0.78 + 0.22 * fade;
        scale = fitScale * popScale;
    }

    return {
        visible: true,
        x: Math.round((tileW - nativeIconPx) / 2),
        y: Math.round((tileH - nativeIconPx) / 2),
        scale,
        opacity: Math.round(fade * 255),
    };
}

/**
 * Return true when a minimap window tile meaningfully overlaps the active viewport lens.
 */
export function isTileVisibleInViewport({ tileLeft, tileWidth, thumbLeft, thumbWidth }) {
    const overlap = Math.min(tileLeft + tileWidth, thumbLeft + thumbWidth) - Math.max(tileLeft, thumbLeft);
    return overlap >= Math.min(tileWidth * 0.35, 6);
}

/**
 * Resolve the minimap window item under track-local coordinates `(localX, localY)`.
 */
export function findHoveredMinimapItem(items, localX, localY) {
    if (!Array.isArray(items) || items.length === 0)
        return null;

    for (const item of items) {
        if (localX >= item.rectX && localX <= item.rectX + item.rectW &&
            localY >= item.rectY && localY <= item.rectY + item.rectH) {
            return item;
        }
    }

    let bestItem = null;
    let bestDistY = Infinity;
    for (const item of items) {
        if (localX < item.rectX - 2 || localX > item.rectX + item.rectW + 2)
            continue;
        const centerY = item.rectY + item.rectH / 2;
        const distY = Math.abs(localY - centerY);
        if (distY < bestDistY) {
            bestDistY = distY;
            bestItem = item;
        }
    }
    return bestItem;
}

/**
 * Compute workspace-local coordinates for the floating Libadwaita window title pill,
 * clamped horizontally within the minimap track bounds and positioned above the bar.
 */
export function computeTooltipPosition({
    anchorCenterX,
    trackX,
    trackY,
    trackW,
    tooltipW,
    tooltipH,
    scaleFactor = 1,
    areaY = 0,
}) {
    const s = Math.max(0.5, scaleFactor);
    const edgePad = Math.round(4 * s);
    const gapY = Math.round(6 * s);

    const minX = trackX + edgePad;
    const maxX = Math.max(minX, trackX + trackW - tooltipW - edgePad);
    const x = Math.round(clamp(anchorCenterX - tooltipW / 2, minX, maxX));
    const y = Math.round(Math.max(areaY + edgePad, trackY - tooltipH - gapY));

    return { x, y };
}

/**
 * Convert a track-local pointer X coordinate into a clamped strip scrollX target.
 */
export function computePointerScrollTarget({
    localX,
    dragOffsetX,
    padX,
    innerW,
    thumbW,
    minScrollX,
    maxScrollX,
}) {
    const travelW = Math.max(1, innerW - thumbW);
    const desiredThumbLeft = clamp(localX - dragOffsetX, padX, padX + travelW);
    const frac = clamp((desiredThumbLeft - padX) / travelW, 0, 1);
    return minScrollX + frac * (maxScrollX - minScrollX);
}
