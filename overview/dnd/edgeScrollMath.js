/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors
 */

import { clamp } from './dropTarget.js';

export const EDGE_SCROLL_SLIDE_SPRING = Object.freeze({
    kind: 'spring',
    dampingRatio: 1.0,
    stiffness: 520.0,
    epsilon: 0.001,
});

export const EDGE_SCROLL_SLIDE_SCALE = 100.0;
export const EDGE_SCROLL_DELAY_US = 60_000;      // 60 ms intentional hold outside wallpaper border
export const EDGE_SCROLL_MAX_SPEED = 1650;       // px/s in logical strip coordinates
export const EDGE_SCROLL_MIN_SPEED_FRAC = 0.08;
export const EDGE_SCROLL_SPEED_EXPONENT = 1.35;
export const EDGE_SCROLL_BOUNDS_EPSILON = 0.5;

const MIN_SIDE_SPACE_LOGICAL = 28;
const MIN_INDICATOR_WIDTH_LOGICAL = 24;
const OUTER_SCREEN_MARGIN_LOGICAL = 10;
const NEIGHBOR_MAX_ZONE_SHARE = 0.65;
const RAMP_SPAN_RATIO = 0.88;

/**
 * Resolve whether the Overview strip currently has room to scroll left and/or right.
 */
export function resolveAvailableScrollDirections({
    canScroll = false,
    scrollX = 0,
    minScrollX = 0,
    maxScrollX = 0,
    epsilon = EDGE_SCROLL_BOUNDS_EPSILON,
} = {}) {
    if (!canScroll || (maxScrollX - minScrollX) <= epsilon)
        return { canScrollLeft: false, canScrollRight: false };

    return {
        canScrollLeft: scrollX > minScrollX + epsilon,
        canScrollRight: scrollX < maxScrollX - epsilon,
    };
}

function computeSideLayout({
    side,
    avail,
    wallpaperRect,
    monitorRect,
    scaleFactor,
    desiredW,
    desiredGap,
    desiredSlide,
    height,
    y,
    hasNeighbor,
}) {
    const s = Math.max(0.5, scaleFactor);
    if (!Number.isFinite(avail) || avail < MIN_SIDE_SPACE_LOGICAL * s)
        return null;

    const outerMargin = Math.round(OUTER_SCREEN_MARGIN_LOGICAL * s);
    const gap = Math.round(Math.min(desiredGap, Math.max(4 * s, Math.floor(avail * 0.12))));
    const usable = Math.max(0, avail - gap - outerMargin);
    if (usable < MIN_INDICATOR_WIDTH_LOGICAL * s)
        return null;

    const width = Math.round(
        usable >= desiredW + desiredSlide
            ? desiredW
            : clamp(usable * 0.68, MIN_INDICATOR_WIDTH_LOGICAL * s, desiredW)
    );
    const maxSlide = Math.round(Math.max(0, Math.min(desiredSlide, usable - width)));

    const rawReach = gap + width + maxSlide;
    const neighborCap = Math.max(gap + width, Math.floor(avail * NEIGHBOR_MAX_ZONE_SHARE));
    const zoneReach = hasNeighbor
        ? Math.min(rawReach, neighborCap)
        : Math.max(rawReach, avail);
    const rampReach = hasNeighbor
        ? zoneReach
        : Math.min(avail, Math.max(rawReach, Math.round(avail * 0.55)));
    const rampSpan = Math.max(1, Math.round(rampReach * RAMP_SPAN_RATIO));

    const restX = side === 'left'
        ? Math.round(wallpaperRect.x - gap - width)
        : Math.round(wallpaperRect.x + wallpaperRect.width + gap);

    const iconLogicalSize = Math.round(clamp((width / s) * 0.54, 20, 42));
    const monitorEdgeX = side === 'left'
        ? monitorRect.x
        : monitorRect.x + monitorRect.width;

    return {
        side,
        restX,
        y,
        width,
        height,
        gap,
        maxSlide,
        zoneReach,
        rampSpan,
        iconLogicalSize,
        hasNeighbor: Boolean(hasNeighbor),
        monitorEdgeX,
    };
}

/**
 * Compute stage-space geometry for the left and right Overview edge auto-scroll indicators.
 * Guarantees neither indicator ever overlaps `wallpaperRect` or overflows `monitorRect`.
 */
export function computeEdgeScrollLayout({
    wallpaperRect,
    monitorRect,
    scaleFactor = 1,
    hasLeftNeighbor = false,
    hasRightNeighbor = false,
} = {}) {
    if (!wallpaperRect || !monitorRect ||
        wallpaperRect.width <= 80 || wallpaperRect.height <= 80 ||
        monitorRect.width <= 80 || monitorRect.height <= 80) {
        return { left: null, right: null };
    }

    const s = Math.max(0.5, scaleFactor);
    const verticalInset = Math.round(clamp(wallpaperRect.height * 0.04, 14 * s, 28 * s));
    const height = Math.max(48, Math.round(wallpaperRect.height - 2 * verticalInset));
    const y = Math.round(wallpaperRect.y + (wallpaperRect.height - height) / 2);

    const desiredW = Math.round(clamp(wallpaperRect.width * 0.058, 56 * s, 76 * s));
    const desiredGap = Math.round(clamp(wallpaperRect.width * 0.012, 10 * s, 16 * s));
    const desiredSlide = Math.round(clamp(wallpaperRect.width * 0.028, 24 * s, 36 * s));

    const leftAvail = Math.max(0, wallpaperRect.x - monitorRect.x);
    const rightAvail = Math.max(
        0,
        (monitorRect.x + monitorRect.width) - (wallpaperRect.x + wallpaperRect.width)
    );

    return {
        left: computeSideLayout({
            side: 'left',
            avail: leftAvail,
            wallpaperRect,
            monitorRect,
            scaleFactor: s,
            desiredW,
            desiredGap,
            desiredSlide,
            height,
            y,
            hasNeighbor: hasLeftNeighbor,
        }),
        right: computeSideLayout({
            side: 'right',
            avail: rightAvail,
            wallpaperRect,
            monitorRect,
            scaleFactor: s,
            desiredW,
            desiredGap,
            desiredSlide,
            height,
            y,
            hasNeighbor: hasRightNeighbor,
        }),
    };
}

/**
 * Evaluate whether stage pointer `(stageX, stageY)` lies inside the left or right external
 * edge auto-scroll zone. Preserves neighbor-workspace handoff beyond `zoneReach` when a
 * neighbor workspace peeks in on that side, and stops at monitor boundaries for multi-monitor DnD.
 */
export function evaluateEdgeScrollHit({
    stageX,
    stageY,
    wallpaperRect,
    layout,
    canScrollLeft = false,
    canScrollRight = false,
} = {}) {
    const none = { dir: 0, slideProgress: 0, speedFraction: 0 };
    if (!Number.isFinite(stageX) || !Number.isFinite(stageY) || !wallpaperRect || !layout)
        return none;

    const wsTop = wallpaperRect.y;
    const wsBottom = wallpaperRect.y + wallpaperRect.height;
    if (stageY < wsTop || stageY > wsBottom)
        return none;

    const wsLeft = wallpaperRect.x;
    const wsRight = wallpaperRect.x + wallpaperRect.width;

    if (canScrollLeft && layout.left && stageX < wsLeft && stageX >= layout.left.monitorEdgeX) {
        const dist = wsLeft - stageX;
        if (!layout.left.hasNeighbor || dist <= layout.left.zoneReach) {
            const slideProgress = clamp(dist / layout.left.rampSpan, 0, 1);
            const speedFraction = EDGE_SCROLL_MIN_SPEED_FRAC +
                (1 - EDGE_SCROLL_MIN_SPEED_FRAC) * Math.pow(slideProgress, EDGE_SCROLL_SPEED_EXPONENT);
            return { dir: -1, slideProgress, speedFraction };
        }
    }

    if (canScrollRight && layout.right && stageX > wsRight && stageX <= layout.right.monitorEdgeX) {
        const dist = stageX - wsRight;
        if (!layout.right.hasNeighbor || dist <= layout.right.zoneReach) {
            const slideProgress = clamp(dist / layout.right.rampSpan, 0, 1);
            const speedFraction = EDGE_SCROLL_MIN_SPEED_FRAC +
                (1 - EDGE_SCROLL_MIN_SPEED_FRAC) * Math.pow(slideProgress, EDGE_SCROLL_SPEED_EXPONENT);
            return { dir: 1, slideProgress, speedFraction };
        }
    }

    return none;
}

/**
 * Compute signed strip auto-scroll speed (logical px/s) from direction and normalized speed fraction.
 */
export function computeEdgeScrollVelocity(dir, speedFraction, maxSpeed = EDGE_SCROLL_MAX_SPEED) {
    if (dir === 0 || !Number.isFinite(speedFraction) || speedFraction <= 0)
        return 0;
    return Math.sign(dir) * clamp(speedFraction, 0, 1) * maxSpeed;
}

/**
 * Compute stage X coordinate for a side indicator given its layout and slide progress in [0, 1].
 */
export function computeIndicatorX(sideLayout, slideProgress = 0) {
    if (!sideLayout)
        return 0;
    const p = clamp(slideProgress, 0, 1);
    const delta = p * sideLayout.maxSlide;
    return Math.round(sideLayout.side === 'left' ? sideLayout.restX - delta : sideLayout.restX + delta);
}
