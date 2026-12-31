/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors
 */

import { clamp } from '../dnd/dropTarget.js';

export const USER_MIN_ZOOM = 0.35;
export const MAX_ZOOM = 1.0;
export const ZOOM_SCROLL_STEP = 0.10;
export const WHEEL_SCROLL_STEP_PX = 180;
export const TOUCHPAD_SCROLL_STEP_PX = 120;
export const SCROLL_AXIS_LOCK_TIMEOUT_MS = 300;
export const MINIMAP_RAMP_SPAN_PX = 40;

/**
 * Compute smooth bottom reserve for the Overview minimap so crossing the scroll
 * threshold never snaps vertically.
 */
export function computeMinimapBottomReserve({
    areaHeight,
    showMinimap = true,
    scrollSpan = 0,
    scaleFactor = 1,
}) {
    if (!showMinimap || !(areaHeight > 0) || !(scrollSpan > 0))
        return 0;
    const minimapFactor = clamp(scrollSpan / MINIMAP_RAMP_SPAN_PX, 0, 1);
    return minimapFactor * Math.min(areaHeight * 0.14, 30 * Math.max(0, scaleFactor));
}

/**
 * Compute the safe effective maximum zoom inside an Overview Workspace card so
 * WindowPreview chrome (close button, app icon, title tooltip) and the optional
 * minimap fit without clipping or colliding with the Dash.
 *
 * When `scrollSpan` is omitted, overflow is evaluated at the static no-minimap
 * ceiling to avoid feedback oscillation between `zoomFactor` and `scrollSpan`.
 */
export function computeEffectiveMaxZoom({
    areaHeight,
    workAreaHeight,
    baseScale,
    topOversize = 0,
    bottomOversize = 0,
    bottomOverlap = 0,
    showMinimap = true,
    scaleFactor = 1,
    scrollSpan = null,
    totalStripWidth = 0,
    workAreaWidth = 0,
    leftChromeInset = 0,
    rightChromeInset = 0,
}) {
    const baseHeight = workAreaHeight * baseScale;
    if (!(areaHeight > 0) || !(baseHeight > 0))
        return MAX_ZOOM;

    const topInset = Math.max(0, topOversize);
    const baseBottomInset = Math.max(0, bottomOversize) + Math.max(0, bottomOverlap);
    const noMinimapMaxZoom = clamp(
        (areaHeight - topInset - baseBottomInset) / baseHeight,
        USER_MIN_ZOOM,
        MAX_ZOOM
    );
    if (!showMinimap)
        return noMinimapMaxZoom;

    let effectiveScrollSpan = 0;
    if (Number.isFinite(scrollSpan)) {
        effectiveScrollSpan = Math.max(0, scrollSpan);
    } else if (totalStripWidth > 0 && workAreaWidth > 0) {
        const refScale = baseScale * noMinimapMaxZoom;
        const leftPadStrip = refScale > 0 ? Math.max(0, leftChromeInset) / refScale : 0;
        const rightPadStrip = refScale > 0 ? Math.max(0, rightChromeInset) / refScale : 0;
        const visibleAtCeiling = workAreaWidth / Math.max(0.1, noMinimapMaxZoom);
        effectiveScrollSpan = Math.max(
            0,
            totalStripWidth + leftPadStrip + rightPadStrip - visibleAtCeiling
        );
    }

    const minimapReserve = computeMinimapBottomReserve({
        areaHeight,
        showMinimap,
        scrollSpan: effectiveScrollSpan,
        scaleFactor,
    });
    return clamp(
        (areaHeight - topInset - baseBottomInset - minimapReserve) / baseHeight,
        USER_MIN_ZOOM,
        MAX_ZOOM
    );
}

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
    scale = 0,
    leftChromeInset = 0,
    rightChromeInset = 0,
}) {
    const visibleStripWidth = workAreaWidth / Math.max(0.1, zoomFactor);
    const hasChromePad = totalStripWidth > 0 && scale > 0;
    const leftPadStrip = hasChromePad ? Math.max(0, leftChromeInset) / scale : 0;
    const rightPadStrip = hasChromePad ? Math.max(0, rightChromeInset) / scale : 0;
    const paddedStripWidth = totalStripWidth + leftPadStrip + rightPadStrip;

    if (paddedStripWidth <= visibleStripWidth) {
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
        const centeredX =
            (totalStripWidth + rightPadStrip - leftPadStrip - visibleStripWidth) / 2 -
            workAreaOffsetX;
        return { minScrollX: centeredX, maxScrollX: centeredX, visibleStripWidth };
    }

    let minScrollX = (-workAreaOffsetX - leftPadStrip) || 0;
    let maxScrollX = (totalStripWidth + rightPadStrip - visibleStripWidth - workAreaOffsetX) || 0;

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
    leftChromeStrip = 0,
    rightChromeStrip = 0,
}) {
    const padding = Math.max(0, gap);
    const leftPad = Math.max(0, leftChromeStrip);
    const rightPad = Math.max(0, rightChromeStrip);
    const spanLeft = Math.max(-leftPad, span.x - padding - leftPad);
    const spanRight = span.x + span.width + padding + rightPad;
    const spanWidth = spanRight - spanLeft;
    const visibleMin = currentScrollX + workAreaOffsetX;
    const visibleMax = visibleMin + visibleStripWidth;

    let targetScroll = currentScrollX;
    if (span.width >= visibleStripWidth)
        targetScroll = span.x - workAreaOffsetX;
    else if (spanWidth >= visibleStripWidth)
        targetScroll =
            span.x + (span.width + rightPad - leftPad - visibleStripWidth) / 2 - workAreaOffsetX;
    else if (spanLeft < visibleMin)
        targetScroll = spanLeft - workAreaOffsetX;
    else if (spanRight > visibleMax)
        targetScroll = spanRight - visibleStripWidth - workAreaOffsetX;

    return clamp(targetScroll, minScrollX, maxScrollX) || 0;
}

/**
 * Compute vertical origin centered inside the asymmetric usable card band
 * `[areaY + topInset, areaY + areaHeight - bottomInset]` with a smooth minimap
 * reserve ramp so crossing the scroll threshold never snaps vertically.
 */
export function computeOverviewOriginY({
    areaY,
    areaHeight,
    workAreaHeight,
    scale,
    topOversize = 0,
    bottomOversize = 0,
    bottomOverlap = 0,
    showMinimap = true,
    scrollSpan = 0,
    scaleFactor = 1,
}) {
    const topInset = Math.max(0, topOversize);
    const minimapReserve = computeMinimapBottomReserve({
        areaHeight,
        showMinimap,
        scrollSpan,
        scaleFactor,
    });
    const bottomInset = Math.max(0, bottomOversize) + Math.max(0, bottomOverlap) + minimapReserve;
    const stripHeight = workAreaHeight * scale;
    const usableHeight = areaHeight - topInset - bottomInset;

    if (usableHeight >= stripHeight)
        return areaY + topInset + (usableHeight - stripHeight) / 2;
    return areaY + Math.min(topInset, Math.max(0, areaHeight - stripHeight));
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
        topOversize: 0,
        bottomOversize: 0,
        bottomOverlap: 0,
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
 * Return true when an empty card's cached strip area still matches the current
 * container allocation box (avoiding stale geometry across WINDOW_PICKER <-> APP_GRID).
 */
export function isEmptyStripAreaCurrent(area, areaX, areaY, areaWidth, areaHeight) {
    return Boolean(
        area &&
        area.width > 0 &&
        area.height > 0 &&
        area.x === areaX &&
        area.y === areaY &&
        area.width === areaWidth &&
        area.height === areaHeight
    );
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
