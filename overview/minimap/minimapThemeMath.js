/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors
 */

import { clamp } from '../dnd/dropTarget.js';

export const DEFAULT_DARK_SURFACE = Object.freeze({ r: 34, g: 34, b: 38, a: 255 });
export const DEFAULT_LIGHT_INK = Object.freeze({ r: 250, g: 250, b: 251, a: 255 });
export const DEFAULT_DARK_INK = Object.freeze({ r: 30, g: 30, b: 36, a: 255 });
export const DEFAULT_ACCENT_COLOR = Object.freeze({ r: 53, g: 132, b: 228, a: 255 });

const LIGHT_SURFACE_LUMINANCE_THRESHOLD = 0.28;
const MIN_VISIBLE_ALPHA = 20;
const MIN_ACCENT_ALPHA = 40;
const MIN_INK_ALPHA = 120;
const MIN_DOCK_SURFACE_DELTA = 8;
const CHROMATIC_THRESHOLD = 0.12;
const TEXT_MIN_CONTRAST = 4.5;
const ACCENT_MIN_CONTRAST = 2.6;

/**
 * Normalize a `{ r, g, b, a }` or `{ red, green, blue, alpha }` color into clamped 0..255 integers.
 */
export function normalizeRgba(color) {
    if (!color || typeof color !== 'object')
        return null;

    const r = color.r ?? color.red;
    const g = color.g ?? color.green;
    const b = color.b ?? color.blue;
    const a = color.a ?? color.alpha ?? 255;

    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a))
        return null;

    return {
        r: Math.round(clamp(r, 0, 255)),
        g: Math.round(clamp(g, 0, 255)),
        b: Math.round(clamp(b, 0, 255)),
        a: Math.round(clamp(a, 0, 255)),
    };
}

/**
 * Average two RGB colors (used when a Shell theme styles a sampled Overview surface with a gradient).
 */
export function averageRgba(start, end) {
    const c1 = normalizeRgba(start);
    const c2 = normalizeRgba(end);
    if (!c1 && !c2)
        return null;
    if (!c1)
        return c2;
    if (!c2)
        return c1;
    return {
        r: Math.round((c1.r + c2.r) / 2),
        g: Math.round((c1.g + c2.g) / 2),
        b: Math.round((c1.b + c2.b) / 2),
        a: Math.round((c1.a + c2.a) / 2),
    };
}

/**
 * Format an RGBA color as CSS `rgba(r, g, b, a)`.
 */
export function rgbaToCss(color, alphaOverride = null) {
    const c = normalizeRgba(color) ?? DEFAULT_DARK_SURFACE;
    const alpha = alphaOverride === null
        ? clamp(c.a / 255, 0, 1)
        : clamp(alphaOverride, 0, 1);
    const alphaStr = Number(alpha.toFixed(3)).toString();
    return `rgba(${c.r}, ${c.g}, ${c.b}, ${alphaStr})`;
}

/**
 * Linearly blend two RGB colors (`weight = 0` yields `base`, `weight = 1` yields `target`).
 */
export function mixRgb(base, target, weight) {
    const c1 = normalizeRgba(base) ?? DEFAULT_DARK_SURFACE;
    const c2 = normalizeRgba(target) ?? DEFAULT_LIGHT_INK;
    const t = clamp(weight, 0, 1);
    return {
        r: Math.round(c1.r + (c2.r - c1.r) * t),
        g: Math.round(c1.g + (c2.g - c1.g) * t),
        b: Math.round(c1.b + (c2.b - c1.b) * t),
        a: 255,
    };
}

/**
 * Composite `top` over `bottom` using Porter-Duff SRC_OVER alpha blending.
 * Preserves translucency when `bottom` is semi-transparent so subtle hover washes
 * work consistently on opaque, tinted, and frosted dock surfaces.
 */
export function blendOverRgba(top, bottom) {
    const fg = normalizeRgba(top);
    const bg = normalizeRgba(bottom);
    if (!fg)
        return bg;
    if (!bg)
        return fg;

    const aTop = fg.a / 255;
    const aBot = bg.a / 255;
    const aOut = aTop + aBot * (1 - aTop);
    if (aOut <= 0)
        return { r: 0, g: 0, b: 0, a: 0 };

    const inv = 1 / aOut;
    return {
        r: Math.round(clamp((fg.r * aTop + bg.r * aBot * (1 - aTop)) * inv, 0, 255)),
        g: Math.round(clamp((fg.g * aTop + bg.g * aBot * (1 - aTop)) * inv, 0, 255)),
        b: Math.round(clamp((fg.b * aTop + bg.b * aBot * (1 - aTop)) * inv, 0, 255)),
        a: Math.round(clamp(aOut * 255, 0, 255)),
    };
}

function maxChannelDelta(colorA, colorB) {
    const a = normalizeRgba(colorA) ?? DEFAULT_DARK_SURFACE;
    const b = normalizeRgba(colorB) ?? DEFAULT_DARK_SURFACE;
    return Math.max(
        Math.abs(a.r - b.r),
        Math.abs(a.g - b.g),
        Math.abs(a.b - b.b)
    );
}

function srgbToLinear(channel) {
    const v = clamp(channel / 255, 0, 1);
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

/**
 * Compute WCAG 2.1 relative luminance (`0` = black, `1` = white).
 */
export function relativeLuminance(color) {
    const c = normalizeRgba(color) ?? DEFAULT_DARK_SURFACE;
    return 0.2126 * srgbToLinear(c.r) +
        0.7152 * srgbToLinear(c.g) +
        0.0722 * srgbToLinear(c.b);
}

/**
 * Compute WCAG 2.1 contrast ratio (`1..21`) between two opaque RGB colors.
 */
export function contrastRatio(colorA, colorB) {
    const l1 = relativeLuminance(colorA);
    const l2 = relativeLuminance(colorB);
    const lighter = Math.max(l1, l2);
    const darker = Math.min(l1, l2);
    return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Return normalized RGB chroma (`0` = neutral gray, `1` = pure saturated hue).
 */
export function colorChroma(color) {
    const c = normalizeRgba(color);
    if (!c)
        return 0;
    return (Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b)) / 255;
}

/**
 * Pick the first normalized candidate whose alpha meets `minAlpha`.
 */
export function pickFirstVisibleColor(candidates, minAlpha = MIN_VISIBLE_ALPHA) {
    if (!Array.isArray(candidates))
        return null;
    for (const raw of candidates) {
        const c = normalizeRgba(raw);
        if (c && c.a >= minAlpha)
            return c;
    }
    return null;
}

/**
 * Pick the first opaque candidate that achieves `minContrast` against `bgColor`,
 * falling back to crisp dark/light ink matching the background luminance.
 */
export function pickContrastingColor(bgColor, candidates, minContrast = TEXT_MIN_CONTRAST) {
    const bg = normalizeRgba(bgColor) ?? DEFAULT_DARK_SURFACE;
    const isLight = relativeLuminance(bg) > LIGHT_SURFACE_LUMINANCE_THRESHOLD;

    if (Array.isArray(candidates)) {
        for (const raw of candidates) {
            const c = normalizeRgba(raw);
            if (!c || c.a < MIN_INK_ALPHA)
                continue;
            if (contrastRatio(bg, c) >= minContrast)
                return { r: c.r, g: c.g, b: c.b, a: 255 };
        }
    }

    return isLight ? { ...DEFAULT_DARK_INK } : { ...DEFAULT_LIGHT_INK };
}

/**
 * Gently nudge an accent color toward high-contrast ink only when it would blend
 * into `surfaceBg`, keeping standard theme accents untouched.
 */
export function ensureAccentContrast(accentColor, surfaceBg, minContrast = ACCENT_MIN_CONTRAST) {
    const accent = normalizeRgba(accentColor) ?? DEFAULT_ACCENT_COLOR;
    const bg = normalizeRgba(surfaceBg) ?? DEFAULT_DARK_SURFACE;
    const opaqueAccent = { r: accent.r, g: accent.g, b: accent.b, a: 255 };

    if (contrastRatio(opaqueAccent, bg) >= minContrast)
        return opaqueAccent;

    const isLight = relativeLuminance(bg) > LIGHT_SURFACE_LUMINANCE_THRESHOLD;
    const target = isLight ? DEFAULT_DARK_INK : DEFAULT_LIGHT_INK;

    let best = opaqueAccent;
    for (let step = 1; step <= 12; step++) {
        const candidate = mixRgb(opaqueAccent, target, step * 0.06);
        best = candidate;
        if (contrastRatio(candidate, bg) >= minContrast)
            return candidate;
    }
    return best;
}

/**
 * Resolve the effective Overview accent color from the active Shell theme.
 * Prefers `.workspace-thumbnail-indicator` unless it is achromatic while
 * `.quick-toggle:checked` provides a chromatic theme accent.
 */
export function resolveAccentColor({
    workspaceIndicatorBorder = null,
    quickToggleBg = null,
    systemAccent = null,
    surfaceBg = DEFAULT_DARK_SURFACE,
}) {
    const ind = pickFirstVisibleColor([workspaceIndicatorBorder], MIN_ACCENT_ALPHA);
    const qt = pickFirstVisibleColor([quickToggleBg], MIN_ACCENT_ALPHA);
    const sys = pickFirstVisibleColor([systemAccent], MIN_ACCENT_ALPHA);

    let chosen = null;
    if (ind) {
        if (colorChroma(ind) >= CHROMATIC_THRESHOLD)
            chosen = ind;
        else if (qt && colorChroma(qt) >= CHROMATIC_THRESHOLD)
            chosen = qt;
        else
            chosen = ind;
    } else if (qt) {
        chosen = qt;
    } else if (sys) {
        chosen = sys;
    } else {
        chosen = DEFAULT_ACCENT_COLOR;
    }

    return ensureAccentContrast(chosen, surfaceBg, ACCENT_MIN_CONTRAST);
}

/**
 * Strip CSS block comments while keeping quoted string contents intact.
 */
export function stripCssComments(cssText) {
    if (typeof cssText !== 'string' || cssText.length === 0)
        return '';

    let out = '';
    let i = 0;
    const n = cssText.length;
    while (i < n) {
        const ch = cssText[i];
        if (ch === '"' || ch === "'") {
            const quote = ch;
            out += ch;
            i++;
            while (i < n && cssText[i] !== quote) {
                if (cssText[i] === '\\' && i + 1 < n) {
                    out += cssText[i] + cssText[i + 1];
                    i += 2;
                } else {
                    out += cssText[i++];
                }
            }
            if (i < n)
                out += cssText[i++];
            continue;
        }
        if (ch === '/' && cssText[i + 1] === '*') {
            i += 2;
            while (i < n && !(cssText[i] === '*' && cssText[i + 1] === '/'))
                i++;
            if (i < n)
                i += 2;
            out += ' ';
            continue;
        }
        out += ch;
        i++;
    }
    return out;
}

const BACKGROUND_COLOR_PROP_RE = /(?:^|;)\s*background(?:-color|-gradient-(?:start|end))?\s*:/i;
const BORDER_COLOR_PROP_RE = /(?:^|;)\s*border(?:-(?:top|right|bottom|left))?(?:-color)?\s*:/i;
const FOREGROUND_COLOR_PROP_RE = /(?:^|;)\s*color\s*:/i;
const FONT_PROP_RE = /(?:^|;)\s*font(?:-(?:family|size|weight|style))?\s*:/i;
const GENERIC_FONT_FAMILIES = new Set([
    'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui',
]);

/**
 * Format a normalized system font descriptor into inline St CSS font declarations.
 */
export function formatSystemFontCss(systemFont) {
    if (!systemFont || typeof systemFont !== 'object')
        return null;

    const parts = [];
    if (typeof systemFont.family === 'string') {
        const families = systemFont.family
            .split(',')
            .map(part => part.trim().replace(/^["']|["']$/g, '').trim())
            .filter(Boolean)
            .map(name => {
                const lower = name.toLowerCase();
                if (GENERIC_FONT_FAMILIES.has(lower))
                    return lower;
                const escaped = name.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
                return `"${escaped}"`;
            });
        if (families.length > 0)
            parts.push(`font-family: ${families.join(', ')};`);
    }

    if (Number.isFinite(systemFont.size) && systemFont.size > 0) {
        const unit = systemFont.isAbsolute ? 'px' : 'pt';
        const sizeStr = Number(systemFont.size.toFixed(2)).toString();
        parts.push(`font-size: ${sizeStr}${unit};`);
    }

    if (Number.isFinite(systemFont.weight) && systemFont.weight > 0) {
        const weight = Math.round(clamp(systemFont.weight, 100, 900) / 100) * 100;
        parts.push(`font-weight: ${weight};`);
    }

    if (systemFont.style === 'italic' || systemFont.style === 'oblique' || systemFont.style === 'normal')
        parts.push(`font-style: ${systemFont.style};`);

    return parts.length > 0 ? parts.join(' ') : null;
}

/**
 * Detect uncommented CSS color and tooltip font overrides for individual minimap
 * components by inspecting the subject (rightmost compound selector) and declaration
 * block of each CSS rule so ancestor selectors only flag their target component.
 */
export function detectUserMinimapOverrides(cssText) {
    const overrides = {
        track: false,
        window: false,
        viewport: false,
        tooltip: false,
        tooltipFont: false,
        edgeScroll: false,
    };
    const activeCss = stripCssComments(cssText);
    if (!activeCss.includes('.papelwm-overview-minimap') &&
        !activeCss.includes('.papelwm-overview-edge-scroll')) {
        return overrides;
    }

    const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
    let match;
    while ((match = ruleRe.exec(activeCss)) !== null) {
        const body = match[2];
        const hasBg = BACKGROUND_COLOR_PROP_RE.test(body);
        const hasBorderColor = BORDER_COLOR_PROP_RE.test(body);
        const hasFg = FOREGROUND_COLOR_PROP_RE.test(body);
        const hasFont = FONT_PROP_RE.test(body);
        if (!hasBg && !hasBorderColor && !hasFg && !hasFont)
            continue;

        const selectors = match[1].split(',');
        for (const rawSelector of selectors) {
            const trimmed = rawSelector.trim();
            if (!trimmed || trimmed.startsWith('@'))
                continue;
            const parts = trimmed.split(/[\s>+~]+/);
            const subject = parts[parts.length - 1];
            if (hasBg && /\.papelwm-overview-minimap(?![-a-zA-Z0-9_])/.test(subject))
                overrides.track = true;
            if (hasBg && /\.papelwm-overview-minimap-window(?![a-zA-Z0-9_])/.test(subject))
                overrides.window = true;
            if (hasBorderColor && /\.papelwm-overview-minimap-viewport(?![-a-zA-Z0-9_])/.test(subject))
                overrides.viewport = true;
            if ((hasBg || hasFg) && /\.papelwm-overview-minimap-tooltip(?![a-zA-Z0-9_])/.test(subject))
                overrides.tooltip = true;
            if (hasFont && /\.papelwm-overview-minimap-tooltip(?![a-zA-Z0-9_])/.test(subject))
                overrides.tooltipFont = true;
            if ((hasBg || hasBorderColor || hasFg) && /\.papelwm-overview-edge-scroll(?![a-zA-Z0-9_])/.test(subject))
                overrides.edgeScroll = true;
        }
    }
    return overrides;
}

/**
 * Combine component-level minimap CSS override flags collected across multiple stylesheets.
 */
export function mergeMinimapOverrides(overrideList) {
    const merged = {
        track: false,
        window: false,
        viewport: false,
        tooltip: false,
        tooltipFont: false,
        edgeScroll: false,
    };
    if (!Array.isArray(overrideList))
        return merged;
    for (const item of overrideList) {
        if (!item)
            continue;
        if (item.track)
            merged.track = true;
        if (item.window)
            merged.window = true;
        if (item.viewport)
            merged.viewport = true;
        if (item.tooltip)
            merged.tooltip = true;
        if (item.tooltipFont)
            merged.tooltipFont = true;
        if (item.edgeScroll)
            merged.edgeScroll = true;
    }
    return merged;
}

/**
 * Derive the complete scrollbar/minimap and tooltip color palette and preformatted
 * inline CSS strings from sampled GNOME Shell theme colors.
 */
export function deriveMinimapThemePalette({
    overviewBg = null,
    surfaceFallbackBgs = [],
    dashBg = null,
    dashFallbackBgs = [],
    overviewFg = null,
    dashFg = null,
    popupFg = null,
    tooltipBg = null,
    tooltipFallbackBg = null,
    tooltipFg = null,
    tooltipFallbackFg = null,
    workspaceIndicatorBorder = null,
    quickToggleBg = null,
    systemAccent = null,
    systemFont = null,
    highContrast = false,
    userOverrides = null,
} = {}) {
    const overrides = {
        track: Boolean(userOverrides?.track),
        window: Boolean(userOverrides?.window),
        viewport: Boolean(userOverrides?.viewport),
        tooltip: Boolean(userOverrides?.tooltip),
        tooltipFont: Boolean(userOverrides?.tooltipFont),
        edgeScroll: Boolean(userOverrides?.edgeScroll),
    };

    const rawSurface = pickFirstVisibleColor(
        [overviewBg, ...surfaceFallbackBgs, dashBg, ...dashFallbackBgs],
        MIN_VISIBLE_ALPHA
    ) ?? { ...DEFAULT_DARK_SURFACE };
    const opaqueSurface = { r: rawSurface.r, g: rawSurface.g, b: rawSurface.b, a: 255 };
    const isLightSurface = relativeLuminance(opaqueSurface) > LIGHT_SURFACE_LUMINANCE_THRESHOLD;
    const surfaceFg = pickContrastingColor(
        opaqueSurface,
        [overviewFg, dashFg, popupFg, tooltipFg, tooltipFallbackFg],
        TEXT_MIN_CONTRAST
    );

    const accent = resolveAccentColor({
        workspaceIndicatorBorder,
        quickToggleBg,
        systemAccent,
        surfaceBg: opaqueSurface,
    });

    const baseAlpha = rawSurface.a / 255;
    const trackAlpha = highContrast
        ? clamp(Math.max(baseAlpha, 0.94), 0.94, 0.98)
        : clamp(baseAlpha, 0.78, 0.92);
    const trackColor = rgbaToCss(rawSurface, trackAlpha);

    const hcBoost = highContrast ? 0.10 : 0;
    const colBaseA = clamp((isLightSurface ? 0.07 : 0.06) + hcBoost, 0, 0.45);
    const colVisA = clamp((isLightSurface ? 0.13 : 0.11) + hcBoost, 0, 0.55);
    const colHovA = clamp((isLightSurface ? 0.12 : 0.10) + hcBoost, 0, 0.55);
    const colSelA = clamp(0.42 + hcBoost, 0, 0.85);

    const expBaseA = clamp((isLightSurface ? 0.06 : 0.05) + hcBoost, 0, 0.40);
    const expVisA = clamp((isLightSurface ? 0.11 : 0.09) + hcBoost, 0, 0.48);
    const expHovA = clamp((isLightSurface ? 0.11 : 0.09) + hcBoost, 0, 0.48);
    const expSelA = clamp(0.30 + hcBoost, 0, 0.75);
    const expSelHovA = clamp(0.36 + hcBoost, 0, 0.85);

    const rawDashSurface = pickFirstVisibleColor([dashBg, ...dashFallbackBgs], MIN_VISIBLE_ALPHA);
    const effectiveDashRgb = rawDashSurface
        ? blendOverRgba(rawDashSurface, opaqueSurface)
        : null;
    const hasDistinctDockSurface = Boolean(
        rawDashSurface && maxChannelDelta(effectiveDashRgb, opaqueSurface) >= MIN_DOCK_SURFACE_DELTA
    );

    let colVisCss;
    let expVisCss;
    let colVisHovCss;
    let expVisHovCss;

    if (hasDistinctDockSurface) {
        const isLightVisible = relativeLuminance(effectiveDashRgb) > LIGHT_SURFACE_LUMINANCE_THRESHOLD;
        const visibleHoverInk = pickContrastingColor(
            effectiveDashRgb,
            [dashFg, overviewFg, popupFg, tooltipFg, tooltipFallbackFg],
            TEXT_MIN_CONTRAST
        );
        const dockTile = highContrast
            ? blendOverRgba({ ...visibleHoverInk, a: Math.round(hcBoost * 255) }, rawDashSurface)
            : rawDashSurface;
        const visibleHoverWashA = clamp(
            (isLightVisible ? 0.055 : 0.045) + (highContrast ? 0.035 : 0),
            0,
            0.35
        );
        const visibleHoverWash = { ...visibleHoverInk, a: Math.round(visibleHoverWashA * 255) };
        colVisCss = rgbaToCss(dockTile);
        expVisCss = colVisCss;
        colVisHovCss = rgbaToCss(blendOverRgba(visibleHoverWash, dockTile));
        expVisHovCss = colVisHovCss;
    } else {
        const visibleHoverWashA = clamp(
            (isLightSurface ? 0.055 : 0.045) + (highContrast ? 0.035 : 0),
            0,
            0.35
        );
        colVisCss = rgbaToCss(surfaceFg, colVisA);
        expVisCss = rgbaToCss(surfaceFg, expVisA);
        colVisHovCss = rgbaToCss(
            surfaceFg,
            clamp(visibleHoverWashA + colVisA * (1 - visibleHoverWashA), 0, 0.60)
        );
        expVisHovCss = rgbaToCss(
            surfaceFg,
            clamp(visibleHoverWashA + expVisA * (1 - visibleHoverWashA), 0, 0.55)
        );
    }

    const rawTooltipBg = pickFirstVisibleColor([tooltipBg, tooltipFallbackBg], MIN_VISIBLE_ALPHA)
        ?? { ...rawSurface, a: 240 };
    const tooltipAlpha = clamp(Math.max(rawTooltipBg.a / 255, 0.92), 0.92, 0.98);
    const resolvedTooltipFg = pickContrastingColor(
        rawTooltipBg,
        [tooltipFg, tooltipFallbackFg, surfaceFg, popupFg],
        TEXT_MIN_CONTRAST
    );
    const tooltipAccent = ensureAccentContrast(accent, rawTooltipBg, ACCENT_MIN_CONTRAST);

    const rawEdgeDock = pickFirstVisibleColor(
        [dashBg, ...dashFallbackBgs, ...surfaceFallbackBgs, overviewBg],
        MIN_VISIBLE_ALPHA
    ) ?? rawSurface;
    const edgeDockAlpha = rawEdgeDock.a / 255;
    const edgeRestAlpha = highContrast
        ? clamp(Math.max(edgeDockAlpha * 0.80, 0.76), 0.76, 0.88)
        : clamp(edgeDockAlpha * 0.56, 0.10, 0.56);
    const edgeActiveAlpha = highContrast
        ? clamp(Math.max(edgeDockAlpha * 0.92, 0.88), 0.88, 0.96)
        : clamp(edgeDockAlpha * 0.74, 0.16, 0.74);
    const effectiveEdgeRgb = blendOverRgba(
        { ...rawEdgeDock, a: Math.round(edgeRestAlpha * 255) },
        opaqueSurface
    );
    const edgeInk = pickContrastingColor(
        effectiveEdgeRgb,
        [dashFg, overviewFg, popupFg, tooltipFg, tooltipFallbackFg],
        TEXT_MIN_CONTRAST
    );
    const edgeBorderRestA = highContrast ? 0.42 : 0.12;
    const edgeBorderActiveA = highContrast ? 0.68 : 0.24;
    const edgeIconRestA = highContrast ? 0.95 : 0.80;
    const edgeIconActiveA = 0.98;
    const edgeScrollRestBg = rgbaToCss(rawEdgeDock, edgeRestAlpha);
    const edgeScrollActiveBg = rgbaToCss(rawEdgeDock, edgeActiveAlpha);
    const edgeScrollRestBorder = rgbaToCss(edgeInk, edgeBorderRestA);
    const edgeScrollActiveBorder = rgbaToCss(edgeInk, edgeBorderActiveA);
    const edgeScrollRestIcon = rgbaToCss(edgeInk, edgeIconRestA);
    const edgeScrollActiveIcon = rgbaToCss(edgeInk, edgeIconActiveA);

    const colors = {
        trackRest: trackColor,
        trackExpanded: trackColor,
        trackActive: trackColor,
        accent: rgbaToCss(accent, 1),
        tileInk: rgbaToCss(surfaceFg, 1),
        tileVisible: expVisCss,
        tileVisibleHovered: expVisHovCss,
        tooltipBg: rgbaToCss(rawTooltipBg, tooltipAlpha),
        tooltipFg: rgbaToCss(resolvedTooltipFg, 1),
        tooltipDot: rgbaToCss(tooltipAccent, 1),
        edgeScrollRest: edgeScrollRestBg,
        edgeScrollActive: edgeScrollActiveBg,
        edgeScrollIconRest: edgeScrollRestIcon,
        edgeScrollIconActive: edgeScrollActiveIcon,
    };

    const labelFont = overrides.tooltipFont ? null : formatSystemFontCss(systemFont);
    const tooltipStyle = (overrides.tooltip && !labelFont)
        ? null
        : {
            box: overrides.tooltip ? null : `background-color: ${colors.tooltipBg};`,
            dot: overrides.tooltip ? null : `background-color: ${colors.tooltipDot};`,
            labelColor: overrides.tooltip ? null : colors.tooltipFg,
            labelFont,
        };

    const styles = {
        track: overrides.track ? null : {
            rest: `background-color: ${colors.trackRest};`,
            expanded: `background-color: ${colors.trackExpanded};`,
            active: `background-color: ${colors.trackActive};`,
        },
        window: overrides.window ? null : {
            collapsed: {
                base: `background-color: ${rgbaToCss(surfaceFg, colBaseA)};`,
                visible: `background-color: ${colVisCss};`,
                hovered: `background-color: ${rgbaToCss(surfaceFg, colHovA)};`,
                visibleHovered: `background-color: ${colVisHovCss};`,
                selected: `background-color: ${rgbaToCss(accent, colSelA)};`,
            },
            expanded: {
                base: `background-color: ${rgbaToCss(surfaceFg, expBaseA)};`,
                visible: `background-color: ${expVisCss};`,
                hovered: `background-color: ${rgbaToCss(surfaceFg, expHovA)};`,
                visibleHovered: `background-color: ${expVisHovCss};`,
                selected: `background-color: ${rgbaToCss(accent, expSelA)};`,
                selectedHovered: `background-color: ${rgbaToCss(accent, expSelHovA)};`,
            },
        },
        viewport: overrides.viewport ? null : `border-color: ${colors.accent};`,
        tooltip: tooltipStyle,
        edgeScroll: overrides.edgeScroll ? null : {
            rest: {
                container: `background-color: ${edgeScrollRestBg}; border-color: ${edgeScrollRestBorder};`,
                icon: `color: ${edgeScrollRestIcon};`,
            },
            active: {
                container: `background-color: ${edgeScrollActiveBg}; border-color: ${edgeScrollActiveBorder};`,
                icon: `color: ${edgeScrollActiveIcon};`,
            },
        },
    };

    const signature = [
        colors.trackRest,
        colors.trackExpanded,
        colors.trackActive,
        colors.accent,
        colors.tileInk,
        colors.tileVisible,
        colors.tileVisibleHovered,
        colors.tooltipBg,
        colors.tooltipFg,
        colors.tooltipDot,
        colors.edgeScrollRest,
        colors.edgeScrollActive,
        colors.edgeScrollIconRest,
        labelFont ?? '',
        highContrast ? 'hc1' : 'hc0',
        `${overrides.track ? 1 : 0}${overrides.window ? 1 : 0}`,
        `${overrides.viewport ? 1 : 0}${overrides.tooltip ? 1 : 0}${overrides.tooltipFont ? 1 : 0}${overrides.edgeScroll ? 1 : 0}`,
    ].join('|');

    return {
        isLightSurface,
        highContrast: Boolean(highContrast),
        overrides,
        colors,
        styles,
        signature,
    };
}

/**
 * Resolve the inline CSS string for the minimap track container given interaction state.
 */
export function resolveTrackStyle(palette, { isExpanded = false, isActive = false } = {}) {
    const track = palette?.styles?.track;
    if (!track)
        return null;
    if (isActive)
        return track.active;
    if (isExpanded)
        return track.expanded;
    return track.rest;
}

/**
 * Resolve the inline CSS string for a minimap window tile given expansion and selection state.
 */
export function resolveWindowTileStyle(palette, {
    isExpanded = false,
    isSelected = false,
    isHovered = false,
    isVisibleInViewport = false,
} = {}) {
    const win = palette?.styles?.window;
    if (!win)
        return null;
    const set = isExpanded ? win.expanded : win.collapsed;
    if (isSelected)
        return (isExpanded && isHovered) ? set.selectedHovered : set.selected;
    if (isHovered)
        return isVisibleInViewport ? set.visibleHovered : set.hovered;
    if (isVisibleInViewport)
        return set.visible;
    return set.base;
}

/**
 * Resolve inline CSS strings for the Overview edge auto-scroll indicator container and icon.
 */
export function resolveEdgeScrollStyle(palette, { isActive = false } = {}) {
    const edge = palette?.styles?.edgeScroll;
    if (!edge)
        return null;
    return isActive ? edge.active : edge.rest;
}
