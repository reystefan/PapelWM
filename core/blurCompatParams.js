/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

/**
 * Pure parameter validation, detection, and UV/Kawase geometry helpers for
 * Blur my Shell xray compatibility (zero GI or Shell imports).
 */

export const BLUR_CORNER_RADIUS_MIN = 0;
export const BLUR_CORNER_RADIUS_MAX = 32;
export const BLUR_BRIGHTNESS_MIN = 0.0;
export const BLUR_BRIGHTNESS_MAX = 1.0;
export const BLUR_RADIUS_MAX = 200;
export const XRAY_CACHE_SCALE = 0.25;
export const XRAY_MAX_KAWASE_PASSES = 4;
export const BMS_BLUR_ACTOR_NAME = 'bms-application-blurred-widget';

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
 * Validate and clamp a blur radius to (0, 200], returning 0 when disabled or invalid.
 * @param {number} value
 * @returns {number}
 */
export function clampBlurRadius(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
        return 0;
    return Math.min(BLUR_RADIUS_MAX, value);
}

/**
 * Clamp a blur brightness multiplier to [0, 1]. Non-finite values default to 1.0.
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

/**
 * Decode Blur my Shell v80's rounded-corners selection enum (0=all, 1=top, 2=bottom, 3=none).
 * @param {number|undefined|null} selection
 * @returns {{ cornersTop: boolean, cornersBottom: boolean }}
 */
export function decodeBmsCornerMask(selection) {
    if (typeof selection !== 'number' || !Number.isFinite(selection))
        return { cornersTop: true, cornersBottom: true };
    return {
        cornersTop: selection === 0 || selection === 1,
        cornersBottom: selection === 0 || selection === 2,
    };
}

/**
 * Resolve effective rounded corner radius and top/bottom corner mask from
 * auto-sync preference, manual fallback, and optional detected BMS corner metadata.
 * @param {{
 *   autoCornerRadius: boolean,
 *   manualCornerRadius: number,
 *   detectedCorners?: {
 *     radius: number,
 *     cornersTop?: boolean,
 *     cornersBottom?: boolean,
 *     straightCorners?: boolean,
 *   } | null,
 * }} config
 * @returns {{ radius: number, cornersTop: boolean, cornersBottom: boolean }}
 */
export function resolveCornerConfig({ autoCornerRadius, manualCornerRadius, detectedCorners = null }) {
    if (autoCornerRadius && detectedCorners) {
        if (detectedCorners.straightCorners)
            return { radius: 0, cornersTop: false, cornersBottom: false };
        const radius = clampCornerRadius(detectedCorners.radius);
        return {
            radius,
            cornersTop: radius > 0 && detectedCorners.cornersTop !== false,
            cornersBottom: radius > 0 && detectedCorners.cornersBottom !== false,
        };
    }

    const radius = clampCornerRadius(manualCornerRadius);
    return {
        radius,
        cornersTop: radius > 0,
        cornersBottom: radius > 0,
    };
}

/**
 * Extract blur parameters (and optional corner metadata) from an iterable of
 * actor effects without mutating them. Supports Blur my Shell v80
 * DualKawaseBlurEffect and legacy Shell.BlurEffect(BACKGROUND).
 * @param {Iterable<object>|null|undefined} effects
 * @param {{
 *   backgroundMode?: number,
 *   isShellBlurEffect?: (effect: object) => boolean,
 * }} [options]
 * @returns {{
 *   radius: number,
 *   brightness: number,
 *   corners: {
 *     radius: number,
 *     cornersTop: boolean,
 *     cornersBottom: boolean,
 *     straightCorners: boolean,
 *   } | null,
 * } | null}
 */
export function extractBlurEffectParams(effects, options = {}) {
    if (!effects)
        return null;

    const { backgroundMode, isShellBlurEffect } = options;

    for (const effect of effects) {
        if (!effect || effect.enabled === false)
            continue;

        const isShellBlur = typeof isShellBlurEffect === 'function' && isShellBlurEffect(effect);
        if (isShellBlur) {
            if (effect.mode !== backgroundMode)
                continue;
            const radius = clampBlurRadius(effect.radius);
            if (radius <= 0)
                continue;
            return {
                radius,
                brightness: clampBlurBrightness(effect.brightness),
                corners: null,
            };
        }

        if (effect.opacity_factor === 0 || typeof effect.brightness !== 'number')
            continue;

        const rawRadius = typeof effect.unscaled_radius === 'number'
            ? effect.unscaled_radius
            : effect.radius;
        const radius = clampBlurRadius(rawRadius);
        if (radius <= 0)
            continue;

        const corners = typeof effect.corner_radius === 'number'
            ? {
                radius: clampCornerRadius(effect.corner_radius),
                cornersTop: effect.corners_top !== false,
                cornersBottom: effect.corners_bottom !== false,
                straightCorners: Boolean(effect.straight_corners),
            }
            : null;

        return {
            radius,
            brightness: clampBlurBrightness(effect.brightness),
            corners,
        };
    }

    return null;
}

/**
 * Compute downscaled cache texture dimensions for a Space monitor.
 * @param {number} spaceWidth
 * @param {number} spaceHeight
 * @param {number} [scale=XRAY_CACHE_SCALE]
 * @returns {{ width: number, height: number } | null}
 */
export function computeXrayCacheDimensions(spaceWidth, spaceHeight, scale = XRAY_CACHE_SCALE) {
    const size = computeBlurBackdropSize(spaceWidth, spaceHeight);
    if (!size)
        return null;
    const safeScale = (typeof scale === 'number' && Number.isFinite(scale) && scale > 0)
        ? Math.min(1.0, scale)
        : XRAY_CACHE_SCALE;
    return {
        width: Math.max(2, Math.ceil(size.width * safeScale)),
        height: Math.max(2, Math.ceil(size.height * safeScale)),
    };
}

/**
 * Compute Dual Kawase pass count and final level blend using Blur my Shell v80's
 * variance formula scaled to the downscaled cache resolution.
 * @param {number} radius
 * @param {number} [baseScale=XRAY_CACHE_SCALE]
 * @returns {{ passes: number, blend: number }}
 */
export function computeDualKawasePasses(radius, baseScale = XRAY_CACHE_SCALE) {
    const safeScale = (typeof baseScale === 'number' && Number.isFinite(baseScale) && baseScale > 0)
        ? baseScale
        : XRAY_CACHE_SCALE;
    const eff = clampBlurRadius(radius) * safeScale;
    if (eff <= 0)
        return { passes: 0, blend: 0 };

    const variance = (eff / 4) ** 2;
    const firstLevelVariance = 1.5;
    if (variance <= firstLevelVariance)
        return { passes: 1, blend: variance / firstLevelVariance };

    let accumulated = firstLevelVariance;
    let passes = 2;
    let levelVariance = 10;
    while (accumulated + levelVariance < variance && passes < XRAY_MAX_KAWASE_PASSES) {
        accumulated += levelVariance;
        levelVariance *= 4;
        passes++;
    }

    return {
        passes,
        blend: Math.min(1, (variance - accumulated) / levelVariance),
    };
}

/**
 * Compute unclamped UV coordinates for sampling a Space-sized blurred wallpaper
 * cache. Leaving UVs unclamped lets CLAMP_TO_EDGE handle windows crossing edges.
 * @param {number} winX
 * @param {number} winY
 * @param {number} winW
 * @param {number} winH
 * @param {number} spaceW
 * @param {number} spaceH
 * @returns {{ u1: number, v1: number, u2: number, v2: number } | null}
 */
export function computeXrayUvRect(winX, winY, winW, winH, spaceW, spaceH) {
    if (!Number.isFinite(winX) || !Number.isFinite(winY))
        return null;
    if (!computeBlurBackdropSize(winW, winH) || !computeBlurBackdropSize(spaceW, spaceH))
        return null;
    return {
        u1: winX / spaceW,
        v1: winY / spaceH,
        u2: (winX + winW) / spaceW,
        v2: (winY + winH) / spaceH,
    };
}
