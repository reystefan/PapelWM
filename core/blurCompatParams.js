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
export const XRAY_DELEGATED_CACHE_SCALE = 1.0;
export const XRAY_MAX_KAWASE_PASSES = 4;
export const BMS_BLUR_ACTOR_NAME = 'bms-application-blurred-widget';
export const BMS_SURFACE_EFFECT_TYPES = Object.freeze(['refraction', 'wave']);
export const BMS_MAX_DELEGATED_SLOTS_PER_SPACE = 4;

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
 * Multiplies logical dimensions by `monitorScale` so HiDPI monitors keep
 * a true physical 1/4x cache rather than an over-downsampled texture.
 * @param {number} spaceWidth
 * @param {number} spaceHeight
 * @param {number} [scale=XRAY_CACHE_SCALE]
 * @param {number} [monitorScale=1.0]
 * @returns {{ width: number, height: number } | null}
 */
export function computeXrayCacheDimensions(
    spaceWidth,
    spaceHeight,
    scale = XRAY_CACHE_SCALE,
    monitorScale = 1.0
) {
    const size = computeBlurBackdropSize(spaceWidth, spaceHeight);
    if (!size)
        return null;
    const safeScale = (typeof scale === 'number' && Number.isFinite(scale) && scale > 0)
        ? Math.min(1.0, scale)
        : XRAY_CACHE_SCALE;
    const safeMonitorScale = (typeof monitorScale === 'number' &&
        Number.isFinite(monitorScale) &&
        monitorScale >= 1.0)
        ? monitorScale
        : 1.0;
    return {
        width: Math.max(2, Math.ceil(size.width * safeScale * safeMonitorScale)),
        height: Math.max(2, Math.ceil(size.height * safeScale * safeMonitorScale)),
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

/**
 * Classify a Blur my Shell v80 pipeline descriptor to decide whether it should
 * stay on the 1/4x Dual Kawase cache or be delegated at 1:1 resolution.
 * Window-space effects (`refraction`, `wave`) are excluded from the shared
 * space cache; `refraction` keeps its background blur as `refraction-blur`.
 * @param {{ effects?: Array<{ type?: string, id?: string, params?: object }> } | null | undefined} pipelineDescriptor
 * @returns {{
 *   delegableEffects: Array<{
 *     type: string,
 *     id: string,
 *     params: object,
 *     role?: string,
 *     sourceType?: string,
 *   }>,
 *   hasSurfaceEffects: boolean,
 *   shouldDelegate: boolean,
 *   cacheScale: number,
 *   hasAnyEffect: boolean,
 * }}
 */
export function classifyBmsPipeline(pipelineDescriptor) {
    const effects = Array.isArray(pipelineDescriptor?.effects)
        ? pipelineDescriptor.effects
        : [];
    const delegableEffects = [];
    let hasSurfaceEffects = false;

    for (const effect of effects) {
        if (!effect || typeof effect !== 'object' || typeof effect.type !== 'string')
            continue;

        if (effect.type === 'wave') {
            hasSurfaceEffects = true;
            continue;
        }

        if (effect.type === 'refraction') {
            hasSurfaceEffects = true;
            const blurRadius = clampBlurRadius(effect.params?.blur_radius ?? 0);
            if (blurRadius > 0) {
                delegableEffects.push({
                    type: 'dual_kawase_blur',
                    id: typeof effect.id === 'string' ? effect.id : '',
                    params: { unscaled_radius: blurRadius, brightness: 1 },
                    role: 'refraction-blur',
                    sourceType: 'refraction',
                });
            }
            continue;
        }

        delegableEffects.push({
            type: effect.type,
            id: typeof effect.id === 'string' ? effect.id : '',
            params: (effect.params && typeof effect.params === 'object') ? effect.params : {},
        });
    }

    const dualKawaseCount = delegableEffects.filter(e => e.type === 'dual_kawase_blur').length;
    const hasNonBlurEffects = delegableEffects.some(e => e.type !== 'dual_kawase_blur') ||
        dualKawaseCount > 1;
    const shouldDelegate = hasNonBlurEffects;

    return {
        delegableEffects,
        hasSurfaceEffects,
        shouldDelegate,
        cacheScale: shouldDelegate ? XRAY_DELEGATED_CACHE_SCALE : XRAY_CACHE_SCALE,
        hasAnyEffect: delegableEffects.length > 0,
    };
}

/**
 * Merge raw BMS effect params onto its default_params while dropping unknown
 * keys and forcing straight unrounded corners on `dual_kawase_blur`.
 * @param {string} effectType
 * @param {object|null|undefined} rawParams
 * @param {object|null|undefined} defaultParams
 * @returns {object}
 */
export function resolveBmsEffectParams(effectType, rawParams, defaultParams) {
    if (!defaultParams || typeof defaultParams !== 'object')
        return {};

    const filtered = {};
    if (rawParams && typeof rawParams === 'object') {
        for (const [key, value] of Object.entries(rawParams)) {
            if (Object.hasOwn(defaultParams, key))
                filtered[key] = value;
        }
    }

    const merged = { ...defaultParams, ...filtered };
    if (effectType === 'dual_kawase_blur') {
        if (Object.hasOwn(defaultParams, 'corner_radius'))
            merged.corner_radius = 0;
        if (Object.hasOwn(defaultParams, 'straight_corners'))
            merged.straight_corners = true;
    }
    return merged;
}

/**
 * Compute 1:1 HiDPI cache texture dimensions for a delegated BMS pipeline.
 * @param {number} spaceWidth
 * @param {number} spaceHeight
 * @param {number} [resourceScale=1.0]
 * @returns {{ width: number, height: number } | null}
 */
export function computeDelegatedCacheDimensions(spaceWidth, spaceHeight, resourceScale = 1.0) {
    const size = computeBlurBackdropSize(spaceWidth, spaceHeight);
    if (!size)
        return null;
    const safeScale = (typeof resourceScale === 'number' &&
        Number.isFinite(resourceScale) &&
        resourceScale >= 1.0)
        ? resourceScale
        : 1.0;
    return {
        width: Math.max(2, Math.ceil(size.width * safeScale)),
        height: Math.max(2, Math.ceil(size.height * safeScale)),
    };
}

/**
 * Normalize an error or reason value into a concise single-line string (max 200 chars).
 * @param {unknown} reason
 * @returns {string}
 */
export function formatFailureReason(reason) {
    let raw = '';
    if (reason instanceof Error) {
        raw = reason.message || reason.name || '';
    } else if (typeof reason === 'string') {
        raw = reason;
    } else if (reason && typeof reason === 'object' && typeof reason.message === 'string') {
        raw = reason.message;
    } else if (reason !== null && reason !== undefined) {
        raw = String(reason);
    }

    const normalized = raw.replace(/\s+/g, ' ').trim();
    if (normalized.length === 0)
        return 'unknown error';
    return normalized.length > 200 ? normalized.slice(0, 200) : normalized;
}

/**
 * Decide whether a failed BMS pipeline descriptor inspection represents a
 * non-default pipeline (as opposed to the standard single default blur).
 * @param {string|null|undefined} pipelineId
 * @param {Array<object>|null|undefined} effects
 * @param {object|null|undefined} extractedBlur
 * @returns {boolean}
 */
export function hasNonDefaultPipelineEffects(pipelineId, effects, extractedBlur) {
    if (!extractedBlur)
        return true;
    if (Array.isArray(effects) && effects.length > 1)
        return true;
    if (typeof pipelineId === 'string' && pipelineId.length > 0 && pipelineId !== 'pipeline_default')
        return true;
    return false;
}

/**
 * Create a pure state machine that deduplicates Level 1 fallback notifications
 * per pipeline ID and tracks Level 2 circuit-breaker tripping.
 */
export function createBlurFallbackTracker() {
    const notifiedLevel1 = new Set();
    let tripped = false;
    let level2Notified = false;
    let tripReason = null;

    const normalizeKey = pipelineId =>
        (typeof pipelineId === 'string' && pipelineId.length > 0) ? pipelineId : '__unknown__';

    return {
        recordLevel1Failure(pipelineId) {
            if (tripped)
                return false;
            const key = normalizeKey(pipelineId);
            if (notifiedLevel1.has(key))
                return false;
            notifiedLevel1.add(key);
            return true;
        },

        tripLevel2(reason) {
            if (tripped)
                return { newlyTripped: false, shouldNotify: false, reason: tripReason };
            tripped = true;
            tripReason = formatFailureReason(reason);
            const shouldNotify = !level2Notified;
            level2Notified = true;
            return { newlyTripped: true, shouldNotify, reason: tripReason };
        },

        isTripped() {
            return tripped;
        },

        getTripReason() {
            return tripReason;
        },

        hasNotifiedLevel1(pipelineId) {
            return notifiedLevel1.has(normalizeKey(pipelineId));
        },

        resetLevel1() {
            notifiedLevel1.clear();
        },

        resetForReenable() {
            tripped = false;
            level2Notified = false;
            tripReason = null;
            notifiedLevel1.clear();
        },

        resetAll() {
            tripped = false;
            level2Notified = false;
            tripReason = null;
            notifiedLevel1.clear();
        },
    };
}

/**
 * Compute the draw sub-rectangle and corner scale for an Overview WindowPreview
 * backdrop when attached dialogs expand the preview's bounding box beyond the
 * main window's frame rect.
 * @param {{ x: number, y: number, width: number, height: number } | null | undefined} frameRect
 * @param {{ x: number, y: number, width: number, height: number } | null | undefined} boundingBox
 * @param {number} width
 * @param {number} height
 * @returns {{ drawX: number, drawY: number, drawW: number, drawH: number, cornerScale: number } | null}
 */
export function computeOverviewBackdropBox(frameRect, boundingBox, width, height) {
    if (!computeBlurBackdropSize(width, height))
        return null;
    if (!frameRect ||
        !Number.isFinite(frameRect.x) ||
        !Number.isFinite(frameRect.y) ||
        !computeBlurBackdropSize(frameRect.width, frameRect.height))
        return null;

    let drawX = 0;
    let drawY = 0;
    let drawW = width;
    let drawH = height;

    const hasValidBbox = Boolean(
        boundingBox &&
        Number.isFinite(boundingBox.x) &&
        Number.isFinite(boundingBox.y) &&
        computeBlurBackdropSize(boundingBox.width, boundingBox.height)
    );
    if (hasValidBbox) {
        drawX = ((frameRect.x - boundingBox.x) / boundingBox.width) * width;
        drawY = ((frameRect.y - boundingBox.y) / boundingBox.height) * height;
        drawW = (frameRect.width / boundingBox.width) * width;
        drawH = (frameRect.height / boundingBox.height) * height;
    }

    if (!Number.isFinite(drawX) || !Number.isFinite(drawY) ||
        !Number.isFinite(drawW) || !Number.isFinite(drawH) ||
        drawW <= 0 || drawH <= 0)
        return null;

    const cornerScale = frameRect.width > 0 ? (drawW / frameRect.width) : 1.0;
    if (!Number.isFinite(cornerScale) || cornerScale <= 0)
        return null;

    return { drawX, drawY, drawW, drawH, cornerScale };
}

/**
 * Normalize optional horizontal edge-fade shader uniforms for Overview backdrops.
 * @param {{
 *   leftStart?: number,
 *   leftEnd?: number,
 *   rightStart?: number,
 *   rightEnd?: number,
 *   leftActive?: boolean,
 *   rightActive?: boolean,
 *   strength?: number,
 * } | null | undefined} fade
 * @returns {{
 *   leftStart: number,
 *   leftEnd: number,
 *   rightStart: number,
 *   rightEnd: number,
 *   leftActive: boolean,
 *   rightActive: boolean,
 *   strength: number,
 * }}
 */
export function normalizeEdgeFadeParams(fade) {
    if (!fade || typeof fade !== 'object' ||
        typeof fade.strength !== 'number' || !Number.isFinite(fade.strength) ||
        !(fade.strength > 0)) {
        return {
            leftStart: 0,
            leftEnd: 0,
            rightStart: 1,
            rightEnd: 1,
            leftActive: false,
            rightActive: false,
            strength: 0,
        };
    }

    const strength = Math.min(1, Math.max(0, fade.strength));
    const leftStart = Number.isFinite(fade.leftStart) ? fade.leftStart : 0;
    const leftEnd = Number.isFinite(fade.leftEnd) ? fade.leftEnd : 0;
    const rightStart = Number.isFinite(fade.rightStart) ? fade.rightStart : 1;
    const rightEnd = Number.isFinite(fade.rightEnd) ? fade.rightEnd : 1;
    return {
        leftStart,
        leftEnd,
        rightStart,
        rightEnd,
        leftActive: Boolean(fade.leftActive),
        rightActive: Boolean(fade.rightActive),
        strength,
    };
}

/**
 * Decide whether an Overview WindowPreview backdrop entry needs to be created
 * or resynchronized against the current workspace, cache, and BMS blur actor.
 * @param {{
 *   hasExisting: boolean,
 *   sameWorkspace: boolean,
 *   sameMonitor: boolean,
 *   sameSourceBackground?: boolean,
 *   samePipelineId: boolean,
 *   sameShouldDelegate: boolean,
 *   sameRadius: boolean,
 *   blurActorSuppressed: boolean,
 *   hasCache: boolean,
 *   cacheBgMismatch: boolean,
 * }} state
 * @returns {boolean}
 */
export function shouldResyncOverviewEntry(state) {
    if (!state || typeof state !== 'object')
        return true;
    return !state.hasExisting ||
        !state.sameWorkspace ||
        !state.sameMonitor ||
        state.sameSourceBackground === false ||
        !state.samePipelineId ||
        !state.sameShouldDelegate ||
        !state.sameRadius ||
        !state.blurActorSuppressed ||
        !state.hasCache ||
        Boolean(state.cacheBgMismatch) ||
        Boolean(state.cacheScaleMismatch);
}

/**
 * Decide whether a tiled Static Blur window at rest needs a Space-backed xray
 * backdrop because Mutter/BMS place it on a different monitor than its Space.
 */
export function needsRestStaticBackdrop(state) {
    if (!state || typeof state !== 'object' || state.isDynamic)
        return false;
    const spaceMon = state.spaceMonitorIndex;
    if (typeof spaceMon !== 'number' || !Number.isInteger(spaceMon) || spaceMon < 0)
        return false;
    const winMon = state.windowMonitorIndex;
    if (typeof winMon === 'number' && Number.isInteger(winMon) && winMon >= 0 && winMon !== spaceMon)
        return true;
    const blurMon = state.blurActorMonitorIndex;
    if (typeof blurMon === 'number' && Number.isInteger(blurMon) && blurMon >= 0 && blurMon !== spaceMon)
        return true;
    return Boolean(state.spaceUsesCustomBackground) && state.bmsStaticSynced === false;
}
