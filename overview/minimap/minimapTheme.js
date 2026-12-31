/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors
 */

import Pango from 'gi://Pango';
import St from 'gi://St';

import {
    averageRgba,
    deriveMinimapThemePalette,
    detectUserMinimapOverrides,
    mergeMinimapOverrides,
    resolveTrackStyle,
    resolveWindowTileStyle,
} from './minimapThemeMath.js';

const TEXT_DECODER = new TextDecoder('utf-8');

let themeContext = null;
let themeChangedId = 0;
let stSettings = null;
let accentChangedId = 0;
let colorSchemeChangedId = 0;
let highContrastChangedId = 0;
let ownStylesheetFile = null;
let onThemeChangedCallback = null;
let cachedPalette = null;

function readSystemFont(ctx) {
    const fontDesc = ctx.get_font();
    if (!fontDesc)
        return null;
    const rawSize = fontDesc.get_size();
    const pangoStyle = fontDesc.get_style();
    let style = 'normal';
    if (pangoStyle === Pango.Style.ITALIC)
        style = 'italic';
    else if (pangoStyle === Pango.Style.OBLIQUE)
        style = 'oblique';
    return {
        family: fontDesc.get_family(),
        size: rawSize > 0 ? rawSize / Pango.SCALE : null,
        isAbsolute: fontDesc.get_size_is_absolute(),
        weight: fontDesc.get_weight(),
        style,
    };
}

function readNodeSurfaceColor(node) {
    const [gradType, gradStart, gradEnd] = node.get_background_gradient();
    if (gradType !== St.GradientType.NONE) {
        const avg = averageRgba(gradStart, gradEnd);
        if (avg && avg.a >= 20)
            return avg;
    }
    return node.get_background_color();
}

function readExternalMinimapOverrides(theme) {
    const candidates = [];
    const seenUris = new Set();
    const pushSheet = sheet => {
        if (!sheet)
            return;
        if (ownStylesheetFile && sheet.equal(ownStylesheetFile))
            return;
        const uri = sheet.get_uri();
        if (seenUris.has(uri))
            return;
        seenUris.add(uri);
        candidates.push(sheet);
    };

    pushSheet(theme.application_stylesheet);
    pushSheet(theme.theme_stylesheet);
    for (const sheet of theme.get_custom_stylesheets())
        pushSheet(sheet);

    const detected = [];
    for (const sheet of candidates) {
        try {
            const [ok, bytes] = sheet.load_contents(null);
            if (!ok || !bytes || bytes.length === 0)
                continue;
            const overrides = detectUserMinimapOverrides(TEXT_DECODER.decode(bytes));
            if (overrides.track || overrides.window || overrides.viewport ||
                overrides.tooltip || overrides.tooltipFont || overrides.edgeScroll) {
                detected.push(overrides);
            }
        } catch {
            continue;
        }
    }

    return detected.length > 0 ? mergeMinimapOverrides(detected) : null;
}

/**
 * Sample resolved Overview surface, tooltip, and accent colors directly from the active
 * GNOME Shell St.Theme via synthetic ThemeNodes (independent of third-party Dash actors).
 */
export function sampleMinimapThemePalette() {
    const ctx = themeContext ?? St.ThemeContext.get_for_stage(global.stage);
    const theme = ctx.get_theme();
    const root = ctx.get_root_node();

    const overviewGroupNode = St.ThemeNode.new(
        ctx, root, theme, St.Widget.$gtype, 'overviewGroup', '', '', ''
    );
    const overviewNode = St.ThemeNode.new(
        ctx, overviewGroupNode, theme, St.BoxLayout.$gtype, 'overview', '', '', ''
    );
    const dashNode = St.ThemeNode.new(
        ctx, overviewNode, theme, St.Widget.$gtype, 'dash', '', '', ''
    );
    const dashBgNode = St.ThemeNode.new(
        ctx, dashNode, theme, St.Widget.$gtype, '', 'dash-background', '', ''
    );
    const osdNode = St.ThemeNode.new(
        ctx, root, theme, St.BoxLayout.$gtype, '', 'osd-window', '', ''
    );
    const popupNode = St.ThemeNode.new(
        ctx, root, theme, St.BoxLayout.$gtype, '', 'popup-menu-content', '', ''
    );
    const dashLabelNode = St.ThemeNode.new(
        ctx, root, theme, St.Label.$gtype, '', 'dash-label', '', ''
    );
    const windowCaptionNode = St.ThemeNode.new(
        ctx, root, theme, St.Label.$gtype, '', 'window-caption', '', ''
    );
    const wsThumbIndicatorNode = St.ThemeNode.new(
        ctx, root, theme, St.Bin.$gtype, '', 'workspace-thumbnail-indicator', '', ''
    );
    const quickToggleNode = St.ThemeNode.new(
        ctx, root, theme, St.Button.$gtype, '', 'quick-toggle', 'checked', ''
    );

    const [systemAccent] = ctx.get_accent_color();
    const highContrast = (stSettings ?? St.Settings.get()).high_contrast;
    const dashBg = readNodeSurfaceColor(dashBgNode);
    const dashContainerBg = readNodeSurfaceColor(dashNode);

    return deriveMinimapThemePalette({
        overviewBg: readNodeSurfaceColor(overviewGroupNode),
        dashBg,
        dashFallbackBgs: [dashContainerBg],
        surfaceFallbackBgs: [
            dashBg,
            dashContainerBg,
            readNodeSurfaceColor(osdNode),
            readNodeSurfaceColor(popupNode),
        ],
        overviewFg: overviewGroupNode.get_foreground_color(),
        dashFg: dashBgNode.get_foreground_color(),
        popupFg: popupNode.get_foreground_color(),
        tooltipBg: readNodeSurfaceColor(dashLabelNode),
        tooltipFallbackBg: readNodeSurfaceColor(windowCaptionNode),
        tooltipFg: dashLabelNode.get_foreground_color(),
        tooltipFallbackFg: windowCaptionNode.get_foreground_color(),
        workspaceIndicatorBorder: wsThumbIndicatorNode.get_border_color(St.Side.TOP),
        quickToggleBg: readNodeSurfaceColor(quickToggleNode),
        systemAccent,
        systemFont: readSystemFont(ctx),
        highContrast,
        userOverrides: readExternalMinimapOverrides(theme),
    });
}

export function getPalette() {
    if (!cachedPalette)
        cachedPalette = sampleMinimapThemePalette();
    return cachedPalette;
}

export function refreshPalette() {
    const next = sampleMinimapThemePalette();
    if (cachedPalette && cachedPalette.signature === next.signature)
        return false;
    cachedPalette = next;
    if (onThemeChangedCallback)
        onThemeChangedCallback(next);
    return true;
}

export class MinimapThemeApplier {
    constructor() {
        this._trackStyle = null;
        this._viewportStyle = null;
    }

    reset() {
        this._trackStyle = null;
        this._viewportStyle = null;
    }

    syncTrack(track, palette, state) {
        if (!track)
            return;
        const nextStyle = resolveTrackStyle(palette, state);
        if (nextStyle !== this._trackStyle) {
            this._trackStyle = nextStyle;
            track.set_style(nextStyle);
        }
    }

    syncViewport(viewport, palette) {
        if (!viewport)
            return;
        const nextStyle = palette?.styles?.viewport ?? null;
        if (nextStyle !== this._viewportStyle) {
            this._viewportStyle = nextStyle;
            viewport.set_style(nextStyle);
        }
    }

    syncTile(item, palette, isExpanded) {
        const nextStyle = resolveWindowTileStyle(palette, {
            isExpanded,
            isSelected: item.isSelected,
            isHovered: item.isHovered,
            isVisibleInViewport: item.isVisibleInViewport,
        });
        if (nextStyle !== item.appliedStyle) {
            item.appliedStyle = nextStyle;
            item.widget.set_style(nextStyle);
        }
    }

    applyAll({ track, viewport, items, tooltip, isExpanded, isActive }, palette) {
        this.syncTrack(track, palette, { isExpanded, isActive });
        this.syncViewport(viewport, palette);
        for (const item of items)
            this.syncTile(item, palette, isExpanded);
        if (tooltip)
            tooltip.applyTheme(palette);
    }
}

export function enable(onThemeChanged = null, stylesheetFile = null) {
    disable();
    onThemeChangedCallback = onThemeChanged;
    ownStylesheetFile = stylesheetFile;
    themeContext = St.ThemeContext.get_for_stage(global.stage);
    stSettings = St.Settings.get();

    themeChangedId = themeContext.connect('changed', () => refreshPalette());
    accentChangedId = stSettings.connect('notify::accent-color', () => refreshPalette());
    colorSchemeChangedId = stSettings.connect('notify::color-scheme', () => refreshPalette());
    highContrastChangedId = stSettings.connect('notify::high-contrast', () => refreshPalette());
    cachedPalette = sampleMinimapThemePalette();
}

export function disable() {
    if (themeContext && themeChangedId !== 0) {
        themeContext.disconnect(themeChangedId);
        themeChangedId = 0;
    }
    themeContext = null;

    if (stSettings) {
        if (accentChangedId !== 0) {
            stSettings.disconnect(accentChangedId);
            accentChangedId = 0;
        }
        if (colorSchemeChangedId !== 0) {
            stSettings.disconnect(colorSchemeChangedId);
            colorSchemeChangedId = 0;
        }
        if (highContrastChangedId !== 0) {
            stSettings.disconnect(highContrastChangedId);
            highContrastChangedId = 0;
        }
        stSettings = null;
    }

    ownStylesheetFile = null;
    onThemeChangedCallback = null;
    cachedPalette = null;
}
