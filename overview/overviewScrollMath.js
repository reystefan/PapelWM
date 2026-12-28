/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors
 */

import { clamp } from './dropTarget.js';

export const USER_MIN_ZOOM = 0.35;
export const MAX_ZOOM = 1.0;
export const ZOOM_SCROLL_STEP = 0.10;
export const WHEEL_SCROLL_STEP_PX = 180;
export const TOUCHPAD_SCROLL_STEP_PX = 120;
export const SCROLL_AXIS_LOCK_TIMEOUT_MS = 300;

/**
 * Compute Overview strip scroll bounds continuously across zoom levels so neither
 * zooming out from 1.0 nor crossing the auto-zoom fit boundary produces a jump.
 */
export function computeStripScrollBounds({
    totalStripWidth,
    workAreaWidth,
    workAreaOffsetX,
    zoomFactor,
    currentSpaceScrollX,
    userScrolled,
    centerFocusMode,
    firstCol,
    lastCol,
}) {
    const visibleStripWidth = workAreaWidth / Math.max(0.1, zoomFactor);

    if (totalStripWidth <= visibleStripWidth) {
        if (totalStripWidth <= workAreaWidth) {
            const effectiveSpaceScrollX = centerFocusMode
                ? currentSpaceScrollX
                : clamp(
                    currentSpaceScrollX,
                    totalStripWidth - workAreaWidth - workAreaOffsetX,
                    -workAreaOffsetX
                ) || 0;
            const pinnedX = (effectiveSpaceScrollX - (visibleStripWidth - workAreaWidth) / 2) || 0;
            return { minScrollX: pinnedX, maxScrollX: pinnedX, visibleStripWidth };
        }
        const centeredX = (totalStripWidth - visibleStripWidth) / 2 - workAreaOffsetX;
        return { minScrollX: centeredX, maxScrollX: centeredX, visibleStripWidth };
    }

    let minScrollX = -workAreaOffsetX || 0;
    let maxScrollX = (totalStripWidth - visibleStripWidth - workAreaOffsetX) || 0;

    if (zoomFactor >= 0.999) {
        if (centerFocusMode && firstCol && lastCol) {
            const firstCentered = firstCol.x -
                Math.round((workAreaWidth - firstCol.width) / 2) -
                workAreaOffsetX;
            const lastCentered = lastCol.x -
                Math.round((workAreaWidth - lastCol.width) / 2) -
                workAreaOffsetX;
            minScrollX = Math.min(minScrollX, firstCentered);
            maxScrollX = Math.max(maxScrollX, lastCentered);
        }
        if (!userScrolled) {
            minScrollX = Math.min(minScrollX, currentSpaceScrollX);
            maxScrollX = Math.max(maxScrollX, currentSpaceScrollX);
        }
    }

    return { minScrollX, maxScrollX, visibleStripWidth };
}

/**
 * Compute target scrollX to bring a column span (with optional gap padding) into
 * the currently visible Overview strip viewport, clamped to `[minScrollX, maxScrollX]`.
 */
export function computeEnsureWindowScroll({
    span,
    gap = 0,
    currentScrollX,
    visibleStripWidth,
    workAreaOffsetX = 0,
    minScrollX,
    maxScrollX,
}) {
    const padding = Math.max(0, gap);
    const spanLeft = Math.max(0, span.x - padding);
    const spanRight = span.x + span.width + padding;
    const spanWidth = spanRight - spanLeft;
    const visibleMin = currentScrollX + workAreaOffsetX;
    const visibleMax = visibleMin + visibleStripWidth;

    let targetScroll = currentScrollX;
    if (span.width >= visibleStripWidth)
        targetScroll = span.x - workAreaOffsetX;
    else if (spanWidth >= visibleStripWidth)
        targetScroll = span.x + (span.width - visibleStripWidth) / 2 - workAreaOffsetX;
    else if (spanLeft < visibleMin)
        targetScroll = spanLeft - workAreaOffsetX;
    else if (spanRight > visibleMax)
        targetScroll = spanRight - visibleStripWidth - workAreaOffsetX;

    return clamp(targetScroll, minScrollX, maxScrollX) || 0;
}

/**
 * Compute vertical origin inside the Overview card with a smooth minimap bottom
 * reserve ramp so crossing the minimap visibility threshold never snaps vertically.
 */
export function computeOverviewOriginY({
    areaY,
    areaHeight,
    workAreaHeight,
    scale,
    zoomFactor,
    showMinimap,
    scrollSpan,
    scaleFactor,
}) {
    if (zoomFactor >= 0.999)
        return areaY;

    const minimapFactor = showMinimap ? clamp(scrollSpan / 40, 0, 1) : 0;
    const bottomReserve = minimapFactor * Math.min(areaHeight * 0.14, 30 * scaleFactor);
    return areaY + Math.max(0, (areaHeight - bottomReserve - workAreaHeight * scale) / 2);
}

/**
 * Compute initial strip geometry for an empty Overview Workspace card whose
 * WorkspaceLayout has not run computeWindowSlots() yet.
 */
export function computeEmptyStripGeometry({
    areaX = 0,
    areaY = 0,
    areaWidth,
    areaHeight,
    monitorX = 0,
    workAreaX = 0,
    workAreaWidth,
    workAreaHeight,
    verticalMargin = 0,
    verticalMarginBottom = 0,
    scaleFactor = 1,
    showMinimap = true,
}) {
    if (!(areaWidth > 0) || !(areaHeight > 0) || !(workAreaWidth > 0))
        return null;

    const baseScale = areaWidth / Math.max(1, workAreaWidth);
    const zoomFactor = MAX_ZOOM;
    const scale = baseScale;
    const workAreaOffsetX = workAreaX - monitorX;
    const originX = areaX + (monitorX - workAreaX) * scale;
    const originY = computeOverviewOriginY({
        areaY,
        areaHeight,
        workAreaHeight,
        scale,
        zoomFactor,
        showMinimap,
        scrollSpan: 0,
        scaleFactor,
    });
    const stripTopY = verticalMargin;
    const usableWorkAreaHeight = Math.max(200, workAreaHeight - verticalMargin - verticalMarginBottom);

    return {
        area: { x: areaX, y: areaY, width: areaWidth, height: areaHeight },
        baseScale,
        scale,
        zoomFactor,
        originX,
        originY,
        workAreaWidth,
        workAreaOffsetX,
        stripTopY,
        workAreaHeight: usableWorkAreaHeight,
    };
}

/**
 * Compute cursor-anchored scrollX so the strip coordinate under `fracX` stays pinned
 * while zooming between `currentZoom` and `nextZoom`.
 */
export function computeAnchoredZoomScroll({
    currentScrollX,
    workAreaWidth,
    workAreaOffsetX,
    currentZoom,
    nextZoom,
    fracX,
    anchorStripX = null,
}) {
    const resolvedAnchor = anchorStripX !== null
        ? anchorStripX
        : currentScrollX + workAreaOffsetX + fracX * (workAreaWidth / Math.max(0.1, currentZoom));
    const scrollX = resolvedAnchor - fracX * (workAreaWidth / Math.max(0.1, nextZoom)) - workAreaOffsetX;
    return { anchorStripX: resolvedAnchor, scrollX };
}

export function createScrollClassifierState() {
    return {
        touchpadMode: null,
        lastTouchpadTimeMs: 0,
        lastSmoothTimeMs: -1,
        lastSmoothAxis: null,
    };
}

export function resetScrollClassifierState(state) {
    if (!state)
        return;
    state.touchpadMode = null;
    state.lastTouchpadTimeMs = 0;
    state.lastSmoothTimeMs = -1;
    state.lastSmoothAxis = null;
}

/**
 * Classify a normalized Clutter scroll event into zoom, horizontal strip scroll,
 * stop (suppress companion/emulated event), or propagate (native workspace switch).
 */
export function classifyOverviewScrollEvent(state, info) {
    const {
        direction,
        source,
        dx,
        dy,
        ctrlHeld,
        shiftHeld,
        pointerEmulated,
        finishFlags,
        timeMs,
        canScroll,
    } = info;

    if (source === 'finger' && state.lastTouchpadTimeMs > 0 &&
        (timeMs - state.lastTouchpadTimeMs > SCROLL_AXIS_LOCK_TIMEOUT_MS ||
         timeMs < state.lastTouchpadTimeMs)) {
        state.touchpadMode = null;
    }

    if (direction === 'smooth') {
        if (Math.abs(dx) > 0.001 || Math.abs(dy) > 0.001) {
            state.lastSmoothTimeMs = timeMs;
            state.lastSmoothAxis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
        }

        if (source === 'finger') {
            state.lastTouchpadTimeMs = timeMs;

            if ((dx === 0 && dy === 0) || finishFlags !== 0) {
                const owned = state.touchpadMode === 'horizontal' || state.touchpadMode === 'zoom';
                state.touchpadMode = null;
                return { action: owned ? 'stop' : 'propagate', delta: 0 };
            }

            if (state.touchpadMode === null) {
                if (ctrlHeld && Math.abs(dy) > 0.001)
                    state.touchpadMode = 'zoom';
                else if (shiftHeld && (Math.abs(dy) > 0.001 || Math.abs(dx) > 0.001))
                    state.touchpadMode = 'horizontal';
                else if (Math.abs(dx) > Math.abs(dy) && canScroll)
                    state.touchpadMode = 'horizontal';
                else
                    state.touchpadMode = 'vertical';
            }

            if (state.touchpadMode === 'zoom') {
                if (Math.abs(dy) > 0.001)
                    return { action: 'zoom', delta: -dy * ZOOM_SCROLL_STEP };
                return { action: 'stop', delta: 0 };
            }

            if (state.touchpadMode === 'horizontal') {
                const raw = shiftHeld ? (Math.abs(dy) >= Math.abs(dx) ? dy : dx) : dx;
                if (canScroll && Math.abs(raw) > 0.001)
                    return { action: 'scroll', delta: raw * TOUCHPAD_SCROLL_STEP_PX };
                return { action: 'stop', delta: 0 };
            }

            return { action: 'propagate', delta: 0 };
        }

        const stepPx = source === 'continuous' ? TOUCHPAD_SCROLL_STEP_PX : WHEEL_SCROLL_STEP_PX;

        if (ctrlHeld) {
            if (Math.abs(dy) > 0.001)
                return { action: 'zoom', delta: -dy * ZOOM_SCROLL_STEP };
            return { action: 'stop', delta: 0 };
        }

        if (shiftHeld) {
            const raw = Math.abs(dy) >= Math.abs(dx) ? dy : dx;
            if (canScroll && Math.abs(raw) > 0.001)
                return { action: 'scroll', delta: raw * stepPx };
            return { action: 'stop', delta: 0 };
        }

        if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 0.001) {
            if (!canScroll)
                return { action: 'propagate', delta: 0 };
            return { action: 'scroll', delta: dx * stepPx };
        }

        return { action: 'propagate', delta: 0 };
    }

    const isVertical = direction === 'up' || direction === 'down';
    const isHorizontal = direction === 'left' || direction === 'right';
    if (!isVertical && !isHorizontal)
        return { action: 'propagate', delta: 0 };

    const sign = (direction === 'up' || direction === 'left') ? -1 : 1;
    const axis = isHorizontal ? 'x' : 'y';
    // Mutter 51 emits a companion discrete event with matching timestamp (wheel) or FLAG_POINTER_EMULATED (finger).
    const alreadyHandledBySmooth =
        pointerEmulated || (timeMs === state.lastSmoothTimeMs && state.lastSmoothAxis === axis);

    if (ctrlHeld && isVertical) {
        return alreadyHandledBySmooth
            ? { action: 'stop', delta: 0 }
            : { action: 'zoom', delta: -sign * ZOOM_SCROLL_STEP };
    }

    if (shiftHeld && isVertical) {
        return (alreadyHandledBySmooth || !canScroll)
            ? { action: 'stop', delta: 0 }
            : { action: 'scroll', delta: sign * WHEEL_SCROLL_STEP_PX };
    }

    if (isHorizontal) {
        if (state.touchpadMode === 'horizontal')
            return { action: 'stop', delta: 0 };
        if (!canScroll)
            return { action: 'propagate', delta: 0 };
        return alreadyHandledBySmooth
            ? { action: 'stop', delta: 0 }
            : { action: 'scroll', delta: sign * WHEEL_SCROLL_STEP_PX };
    }

    if (state.touchpadMode === 'zoom' || state.touchpadMode === 'horizontal')
        return { action: 'stop', delta: 0 };

    return { action: 'propagate', delta: 0 };
}
