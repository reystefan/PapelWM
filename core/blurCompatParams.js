/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

/**
 * Pure parameter validation and clamping helpers for Blur my Shell
 * dynamic blur compatibility (zero GI or Shell imports).
 */

export const BLUR_CORNER_RADIUS_MIN = 0;
export const BLUR_CORNER_RADIUS_MAX = 32;
export const BLUR_BRIGHTNESS_MIN = 0.0;
export const BLUR_BRIGHTNESS_MAX = 1.0;

/**
 * Clamp a corner radius value to an integer within [0, 32] px.
 * Non-finite or negative values fall back to 0 (rectangular).
 * @param {number} value
 * @returns {number}
 */
export function clampCornerRadius(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
        return BLUR_CORNER_RADIUS_MIN;
    return Math.min(BLUR_CORNER_RADIUS_MAX, Math.round(value));
}

/**
 * Validate a Shell.BlurEffect radius value.
 * Returns the finite positive radius, or 0 if invalid or disabled.
 * @param {number} value
 * @returns {number}
 */
export function clampBlurRadius(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
        return 0;
    return value;
}

/**
 * Clamp a Shell.BlurEffect brightness value to [0, 1].
 * Non-finite values default to 1.0.
 * @param {number} value
 * @returns {number}
 */
export function clampBlurBrightness(value) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return BLUR_BRIGHTNESS_MAX;
    if (value < BLUR_BRIGHTNESS_MIN)
        return BLUR_BRIGHTNESS_MIN;
    if (value > BLUR_BRIGHTNESS_MAX)
        return BLUR_BRIGHTNESS_MAX;
    return value;
}

/**
 * Extract the first active dynamic background blur configuration from an
 * iterable of actor effects without mutating any effect or actor.
 * @param {Iterable<object>|null|undefined} effects
 * @param {number} backgroundMode
 * @param {(effect: object) => boolean} isBlurEffect
 * @returns {{ radius: number, brightness: number } | null}
 */
export function extractDynamicBlurParams(effects, backgroundMode, isBlurEffect) {
    if (!effects || typeof isBlurEffect !== 'function')
        return null;

    for (const effect of effects) {
        if (!effect || !isBlurEffect(effect))
            continue;
        if (!effect.enabled || effect.mode !== backgroundMode)
            continue;
        const radius = clampBlurRadius(effect.radius);
        if (radius <= 0)
            continue;
        return {
            radius,
            brightness: clampBlurBrightness(effect.brightness),
        };
    }

    return null;
}

/**
 * Validate backdrop dimensions, returning null when either side is invalid.
 * @param {number} width
 * @param {number} height
 * @returns {{ width: number, height: number } | null}
 */
export function computeBlurBackdropSize(width, height) {
    if (typeof width !== 'number' || typeof height !== 'number')
        return null;
    if (!Number.isFinite(width) || !Number.isFinite(height))
        return null;
    if (width <= 0 || height <= 0)
        return null;
    return { width, height };
}

/**
 * Compute clamped corner radius and HiDPI-aware SDF anti-aliasing width.
 * @param {number} width
 * @param {number} height
 * @param {number} cornerRadius
 * @param {number} [scaleFactor=1.0]
 * @returns {{ radius: number, aaWidth: number }}
 */
export function computeRoundedCornerRadii(width, height, cornerRadius, scaleFactor = 1.0) {
    const safeScale = (typeof scaleFactor === 'number' && Number.isFinite(scaleFactor) && scaleFactor > 0)
        ? scaleFactor
        : 1.0;
    const size = computeBlurBackdropSize(width, height);
    if (!size)
        return { radius: 0, aaWidth: 0.75 / safeScale };

    const clamped = clampCornerRadius(cornerRadius);
    const maxRadius = Math.min(size.width, size.height) * 0.5;
    return {
        radius: Math.min(clamped, maxRadius),
        aaWidth: 0.75 / safeScale,
    };
}
