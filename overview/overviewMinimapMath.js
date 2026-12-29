/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors
 */

import { clamp } from './dropTarget.js';

export const MINIMAP_EXPAND_SPRING = Object.freeze({
    kind: 'spring',
    dampingRatio: 1.0,
    stiffness: 620.0,
    epsilon: 0.0005,
});

export const MINIMAP_BASE_ICON_SIZE = 28;
export const MINIMAP_EXPAND_SCALE = 100.0;

export function createEmptyMinimapLayout() {
    return {
        trackX: 0,
        trackY: 0,
        trackW: 0,
        trackH: 0,
        padX: 6,
        padTop: 3,
        innerW: 0,
        innerH: 0,
        thumbLeft: 0,
        thumbW: 0,
    };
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
 * scrollbar/minimap. Horizontal dimensions remain invariant across `expandProgress`
 * so pointer-to-scroll mapping never drifts while expanding on hover.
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
    dragging = false,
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
        Math.round(clamp(area.height * 0.090, 52 * s, 68 * s))
    );
    const trackH = Math.round(collapsedH + (expandedH - collapsedH) * t);
    const trackY = Math.round(area.y + area.height - bottomMargin - trackH);

    const padX = Math.round(6 * s);
    const padTop = Math.round((3 + 10 * t) * s);
    const padBottom = Math.round((3 + 3 * t) * s);
    const innerW = Math.max(8, trackW - 2 * padX);
    const innerH = Math.max(4, trackH - padTop - padBottom);

    const safeTotalSpan = Math.max(1, totalSpan);
    const minThumbW = Math.min(innerW, Math.round(28 * s));
    const thumbW = clamp((visibleStripWidth / safeTotalSpan) * innerW, minThumbW, innerW);
    const scrollFrac = clamp(
        (scrollX - minScrollX) / Math.max(0.001, maxScrollX - minScrollX),
        0,
        1
    );
    const thumbLeft = padX + scrollFrac * Math.max(0, innerW - thumbW);
    const thumbTop = Math.max(1, Math.round((1.5 + 1.5 * t) * s));
    const thumbH = Math.max(6, trackH - 2 * thumbTop);

    const handleFade = clamp((t - 0.25) / 0.55, 0, 1);
    const handleFrac = dragging ? 0.28 : 0.22;
    const handleMaxW = dragging ? 52 * s : 44 * s;
    const minHandleW = Math.max(0, Math.min(thumbW - 8 * s, 18 * s));
    const handleW = Math.round(clamp(thumbW * handleFrac, minHandleW, handleMaxW));
    const handleH = Math.max(2, Math.round(3 * s));
    const handleX = Math.round((thumbW - handleW) / 2);
    const handleY = Math.round(4.5 * s);
    const handleOpacity = handleW >= 10 * s
        ? Math.round(handleFade * (dragging ? 255 : 220))
        : 0;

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
        thumbLeft,
        thumbTop,
        thumbW,
        thumbH,
        handleX,
        handleY,
        handleW,
        handleH,
        handleOpacity,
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

    const rawLeft = clamp(normX, 0, 1) * innerW;
    const rawW = clamp(normW, 0, 1) * innerW;
    const insetX = rawW >= 8 * s ? Math.round(1 * s) : 0;
    const minW = Math.max(3, Math.round(3 * s));
    const x = Math.round(padX + rawLeft + insetX);
    const maxW = Math.max(minW, padX + innerW - x);
    const width = Math.min(maxW, Math.max(minW, Math.round(rawW - 2 * insetX)));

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
 * Compute centered app-icon transform and fade state inside a minimap window tile.
 */
export function computeMinimapIconState({
    tileW,
    tileH,
    expandProgress = 0,
    scaleFactor = 1,
    baseIconPx = MINIMAP_BASE_ICON_SIZE,
}) {
    const s = Math.max(0.5, scaleFactor);
    const t = clamp(expandProgress, 0, 1);
    const fade = clamp((t - 0.25) / 0.60, 0, 1);

    if (fade <= 0 || baseIconPx <= 0 || tileW < 16 * s || tileH < 14 * s) {
        return {
            visible: false,
            x: 0,
            y: 0,
            scale: 0,
            opacity: 0,
        };
    }

    const avail = Math.min(tileW - 4 * s, tileH - 4 * s);
    const targetPx = clamp(avail * 0.68, 12 * s, 28 * s);
    const popScale = 0.78 + 0.22 * fade;
    const scale = (targetPx / baseIconPx) * popScale;

    return {
        visible: true,
        x: Math.round((tileW - baseIconPx) / 2),
        y: Math.round((tileH - baseIconPx) / 2),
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
