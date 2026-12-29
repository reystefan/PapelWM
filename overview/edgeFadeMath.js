/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors
 */

export const CARD_INTERSECT_EPSILON = 0.5;
export const MIN_FADE_ACTOR_WIDTH = 1;
export const MIN_FADE_STRENGTH = 0.01;

/**
 * Resolve the horizontal width Clutter will allocate to a WindowPreview chrome
 * actor via `clutter_actor_allocate_available_size`: clamped to `[minW, natW]`.
 */
export function resolveAllocatedChromeWidth(minWidth, naturalWidth, slotWidth) {
    const minW = Number.isFinite(minWidth) ? Math.max(0, minWidth) : 0;
    const natW = Number.isFinite(naturalWidth) ? Math.max(minW, naturalWidth) : minW;
    if (!(slotWidth > 0) || !Number.isFinite(slotWidth))
        return natW;
    return Math.max(minW, Math.min(natW, slotWidth));
}

/**
 * Compute normalized horizontal edge-fade shader uniforms for an actor span
 * `[left, left + width]` against the card edges `[cardLeft, cardRight]`.
 * Returns `null` when the actor does not intersect an active fade band.
 */
export function computeHorizontalEdgeFadeParams({
    left,
    width,
    cardLeft,
    cardRight,
    fadePx,
    hasLeftOverflow = false,
    hasRightOverflow = false,
    strength = 1.0,
}) {
    if (!Number.isFinite(left) || !Number.isFinite(width) || width <= MIN_FADE_ACTOR_WIDTH)
        return null;
    if (!Number.isFinite(cardLeft) || !Number.isFinite(cardRight) || cardRight <= cardLeft)
        return null;
    if (!Number.isFinite(fadePx) || fadePx <= 0)
        return null;
    if (!Number.isFinite(strength) || strength <= MIN_FADE_STRENGTH)
        return null;
    if (!hasLeftOverflow && !hasRightOverflow)
        return null;

    const right = left + width;
    const intersectsCard =
        right > cardLeft + CARD_INTERSECT_EPSILON &&
        left < cardRight - CARD_INTERSECT_EPSILON;
    if (!intersectsCard)
        return null;

    const inLeftFade = Boolean(hasLeftOverflow && left < cardLeft + fadePx);
    const inRightFade = Boolean(hasRightOverflow && right > cardRight - fadePx);
    if (!inLeftFade && !inRightFade)
        return null;

    return {
        leftStart: (cardLeft - left) / width,
        leftEnd: (cardLeft + fadePx - left) / width,
        rightStart: (cardRight - fadePx - left) / width,
        rightEnd: (cardRight - left) / width,
        leftActive: inLeftFade,
        rightActive: inRightFade,
        strength: Math.max(0, Math.min(1, strength)),
    };
}

/**
 * Derive the current-frame horizontal span `{ left, width }` of a WindowPreview
 * chrome actor from its slot coordinates, matching GNOME Shell's constraints.
 */
export function computeChromeHorizontalRect({
    kind,
    slotLeft,
    slotWidth,
    actorWidth,
    closeButtonSide = 'right',
    translationX = 0,
    scaleX = 1,
}) {
    if (!Number.isFinite(slotLeft) || !Number.isFinite(slotWidth) || slotWidth <= 0)
        return null;
    if (!Number.isFinite(actorWidth) || actorWidth <= 0)
        return null;
    if (!Number.isFinite(scaleX) || scaleX <= 0)
        return null;

    const tx = Number.isFinite(translationX) ? translationX : 0;

    if (kind === 'icon') {
        const effectiveWidth = actorWidth * scaleX;
        if (!(effectiveWidth > 0))
            return null;
        return {
            left: slotLeft + (slotWidth - effectiveWidth) / 2 + tx,
            width: effectiveWidth,
        };
    }

    if (kind === 'title') {
        return {
            left: slotLeft + (slotWidth - actorWidth) / 2 + tx,
            width: actorWidth,
        };
    }

    if (kind === 'closeButton') {
        const anchorX = closeButtonSide === 'left' ? slotLeft : slotLeft + slotWidth;
        return {
            left: anchorX - actorWidth / 2 + tx,
            width: actorWidth,
        };
    }

    return null;
}

/**
 * Compute normalized horizontal edge-fade shader uniforms for a WindowPreview
 * chrome actor derived from the current frame's slot coordinates.
 */
export function computeChromeEdgeFadeParams({
    kind,
    slotLeft,
    slotWidth,
    actorWidth,
    closeButtonSide = 'right',
    translationX = 0,
    scaleX = 1,
    cardLeft,
    cardRight,
    fadePx,
    hasLeftOverflow = false,
    hasRightOverflow = false,
    strength = 1.0,
}) {
    const rect = computeChromeHorizontalRect({
        kind,
        slotLeft,
        slotWidth,
        actorWidth,
        closeButtonSide,
        translationX,
        scaleX,
    });
    if (!rect)
        return null;

    return computeHorizontalEdgeFadeParams({
        left: rect.left,
        width: rect.width,
        cardLeft,
        cardRight,
        fadePx,
        hasLeftOverflow,
        hasRightOverflow,
        strength,
    });
}
