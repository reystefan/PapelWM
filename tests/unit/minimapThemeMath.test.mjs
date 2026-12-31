import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    averageRgba,
    blendOverRgba,
    contrastRatio,
    deriveMinimapThemePalette,
    detectUserMinimapOverrides,
    ensureAccentContrast,
    formatSystemFontCss,
    mergeMinimapOverrides,
    pickContrastingColor,
    relativeLuminance,
    resolveAccentColor,
    resolveEdgeScrollStyle,
    resolveTrackStyle,
    resolveWindowTileStyle,
    stripCssComments,
} from '../../overview/minimap/minimapThemeMath.js';

describe('minimapThemeMath color helpers', () => {
    it('computes accurate relative luminance and WCAG contrast ratios', () => {
        const black = { r: 0, g: 0, b: 0, a: 255 };
        const white = { r: 255, g: 255, b: 255, a: 255 };
        assert.equal(relativeLuminance(black), 0);
        assert.ok(Math.abs(relativeLuminance(white) - 1) < 1e-6);
        assert.ok(Math.abs(contrastRatio(black, white) - 21) < 1e-6);
        assert.equal(contrastRatio(white, white), 1);
    });

    it('averages gradient endpoint colors and normalizes Cogl-style channel names', () => {
        const avg = averageRgba(
            { red: 20, green: 30, blue: 40, alpha: 200 },
            { red: 40, green: 50, blue: 60, alpha: 240 }
        );
        assert.deepEqual(avg, { r: 30, g: 40, b: 50, a: 220 });
        assert.deepEqual(averageRgba(null, { r: 10, g: 20, b: 30, a: 255 }), { r: 10, g: 20, b: 30, a: 255 });
        assert.equal(averageRgba(null, null), null);
    });

    it('falls back to high-contrast dark/light ink when theme foreground blends with surface', () => {
        const lightBg = { r: 240, g: 242, b: 246, a: 255 };
        const picked = pickContrastingColor(lightBg, [
            { r: 255, g: 255, b: 255, a: 255 }, // inherited white stage color -> low contrast
        ]);
        assert.ok(contrastRatio(lightBg, picked) >= 4.5);
        assert.ok(relativeLuminance(picked) < 0.1);

        const darkInk = { r: 76, g: 79, b: 105, a: 255 };
        assert.deepEqual(pickContrastingColor(lightBg, [darkInk]), darkInk);
    });

    it('composites translucent colors with Porter-Duff SRC_OVER blending', () => {
        assert.deepEqual(
            blendOverRgba({ r: 255, g: 255, b: 255, a: 11 }, { r: 56, g: 56, b: 59, a: 255 }),
            { r: 65, g: 65, b: 67, a: 255 }
        );
        assert.deepEqual(
            blendOverRgba({ r: 255, g: 255, b: 255, a: 11 }, { r: 255, g: 255, b: 255, a: 31 }),
            { r: 255, g: 255, b: 255, a: 41 }
        );
        assert.deepEqual(
            blendOverRgba({ r: 0, g: 0, b: 0, a: 0 }, { r: 0, g: 0, b: 0, a: 0 }),
            { r: 0, g: 0, b: 0, a: 0 }
        );
        assert.deepEqual(blendOverRgba(null, { r: 10, g: 20, b: 30, a: 200 }), { r: 10, g: 20, b: 30, a: 200 });
    });

    it('resolves chromatic accents and nudges low-contrast accents without altering high-contrast ones', () => {
        const darkBg = { r: 56, g: 56, b: 59, a: 255 };
        const adwaitaBlue = { r: 53, g: 132, b: 228, a: 255 };
        assert.deepEqual(ensureAccentContrast(adwaitaBlue, darkBg), adwaitaBlue);

        const veryDarkAccent = { r: 30, g: 40, b: 70, a: 255 };
        const adjusted = ensureAccentContrast(veryDarkAccent, darkBg);
        assert.ok(contrastRatio(adjusted, darkBg) >= 2.6);
        assert.ok(adjusted.b > adjusted.r);

        // Achromatic thumbnail border defers to chromatic quick-toggle:checked accent
        const resolved = resolveAccentColor({
            workspaceIndicatorBorder: { r: 255, g: 255, b: 255, a: 180 },
            quickToggleBg: { r: 233, g: 84, b: 32, a: 255 },
            systemAccent: adwaitaBlue,
            surfaceBg: darkBg,
        });
        assert.deepEqual(resolved, { r: 233, g: 84, b: 32, a: 255 });

        // Monochrome theme keeps achromatic thumbnail border when quick-toggle is also achromatic
        const mono = resolveAccentColor({
            workspaceIndicatorBorder: { r: 230, g: 230, b: 230, a: 255 },
            quickToggleBg: { r: 210, g: 210, b: 210, a: 255 },
            systemAccent: adwaitaBlue,
            surfaceBg: darkBg,
        });
        assert.deepEqual(mono, { r: 230, g: 230, b: 230, a: 255 });
    });
});

function extractAlpha(cssRule) {
    const match = /rgba\(\s*\d+,\s*\d+,\s*\d+,\s*([0-9.]+)\s*\)/.exec(cssRule);
    assert.ok(match, `expected rgba() in: ${cssRule}`);
    return Number(match[1]);
}

describe('deriveMinimapThemePalette', () => {
    it('uses #overviewGroup for track, #dash .dash-background for visible tiles, and subtle hover opacities', () => {
        const palette = deriveMinimapThemePalette({
            overviewBg: { red: 34, green: 34, blue: 38, alpha: 255 },
            dashBg: { red: 56, green: 56, blue: 59, alpha: 255 },
            surfaceFallbackBgs: [{ red: 56, green: 56, blue: 59, alpha: 255 }],
            overviewFg: { red: 255, green: 255, blue: 255, alpha: 255 },
            dashFg: { red: 255, green: 255, blue: 255, alpha: 255 },
            tooltipBg: { red: 0, green: 0, blue: 0, alpha: 230 },
            tooltipFg: { red: 255, green: 255, blue: 255, alpha: 255 },
            workspaceIndicatorBorder: { red: 53, green: 132, blue: 228, alpha: 255 },
            systemAccent: { red: 53, green: 132, blue: 228, alpha: 255 },
        });

        assert.equal(palette.isLightSurface, false);
        assert.equal(palette.colors.trackRest, 'rgba(34, 34, 38, 0.92)');
        assert.equal(palette.colors.trackExpanded, palette.colors.trackRest);
        assert.equal(palette.colors.trackActive, palette.colors.trackRest);
        assert.equal(palette.colors.accent, 'rgba(53, 132, 228, 1)');
        assert.equal(palette.colors.tileInk, 'rgba(255, 255, 255, 1)');
        assert.equal(palette.colors.tileVisible, 'rgba(56, 56, 59, 1)');
        assert.equal(palette.colors.tileVisibleHovered, 'rgba(65, 65, 67, 1)');
        assert.equal(palette.styles.viewport, 'border-color: rgba(53, 132, 228, 1);');
        assert.equal(palette.styles.tooltip.box, 'background-color: rgba(0, 0, 0, 0.92);');
        assert.equal(palette.styles.tooltip.labelColor, 'rgba(255, 255, 255, 1)');

        const restStyle = resolveTrackStyle(palette, { isExpanded: false });
        const expStyle = resolveTrackStyle(palette, { isExpanded: true });
        const activeStyle = resolveTrackStyle(palette, { isExpanded: true, isActive: true });
        assert.equal(restStyle, 'background-color: rgba(34, 34, 38, 0.92);');
        assert.equal(expStyle, restStyle);
        assert.equal(activeStyle, restStyle);

        const colBase = extractAlpha(resolveWindowTileStyle(palette, { isExpanded: false }));
        const colHov = extractAlpha(resolveWindowTileStyle(palette, { isExpanded: false, isHovered: true }));
        const colSel = extractAlpha(resolveWindowTileStyle(palette, { isExpanded: false, isSelected: true }));
        assert.equal(colBase, 0.06);
        assert.equal(colHov, 0.10);
        assert.equal(colSel, 0.42);
        assert.equal(
            resolveWindowTileStyle(palette, { isExpanded: false, isVisibleInViewport: true }),
            'background-color: rgba(56, 56, 59, 1);'
        );
        assert.equal(
            resolveWindowTileStyle(palette, { isExpanded: false, isVisibleInViewport: true, isHovered: true }),
            'background-color: rgba(65, 65, 67, 1);'
        );

        const expBase = extractAlpha(resolveWindowTileStyle(palette, { isExpanded: true }));
        const expHov = extractAlpha(resolveWindowTileStyle(palette, { isExpanded: true, isHovered: true }));
        const expSel = extractAlpha(resolveWindowTileStyle(palette, { isExpanded: true, isSelected: true }));
        const expSelHov = extractAlpha(
            resolveWindowTileStyle(palette, { isExpanded: true, isSelected: true, isHovered: true })
        );
        assert.equal(expBase, 0.05);
        assert.equal(expHov, 0.09);
        assert.equal(expSel, 0.30);
        assert.equal(expSelHov, 0.36);
        assert.ok(expBase < expHov);
        assert.ok(expSel < expSelHov);
        assert.equal(
            resolveWindowTileStyle(palette, { isExpanded: true, isVisibleInViewport: true }),
            'background-color: rgba(56, 56, 59, 1);'
        );
        assert.equal(
            resolveWindowTileStyle(palette, { isExpanded: true, isVisibleInViewport: true, isHovered: true }),
            'background-color: rgba(65, 65, 67, 1);'
        );
    });

    it('preserves tinted dark Overview and dock surfaces and updates signature on dock-only changes', () => {
        const base = deriveMinimapThemePalette({
            overviewBg: { r: 13, g: 14, b: 18, a: 255 },
            dashBg: { r: 34, g: 22, b: 46, a: 255 },
            overviewFg: { r: 245, g: 246, b: 250, a: 255 },
            dashFg: { r: 245, g: 246, b: 250, a: 255 },
            workspaceIndicatorBorder: { r: 255, g: 59, b: 48, a: 255 },
        });
        const altDock = deriveMinimapThemePalette({
            overviewBg: { r: 13, g: 14, b: 18, a: 255 },
            dashBg: { r: 24, g: 40, b: 58, a: 255 },
            overviewFg: { r: 245, g: 246, b: 250, a: 255 },
            dashFg: { r: 245, g: 246, b: 250, a: 255 },
            workspaceIndicatorBorder: { r: 255, g: 59, b: 48, a: 255 },
        });

        assert.equal(base.isLightSurface, false);
        assert.equal(base.colors.trackRest, 'rgba(13, 14, 18, 0.92)');
        assert.equal(base.colors.trackExpanded, 'rgba(13, 14, 18, 0.92)');
        assert.equal(base.colors.trackActive, 'rgba(13, 14, 18, 0.92)');
        assert.equal(base.colors.accent, 'rgba(255, 59, 48, 1)');
        assert.equal(base.colors.tileVisible, 'rgba(34, 22, 46, 1)');
        assert.equal(base.colors.tileVisibleHovered, 'rgba(43, 32, 55, 1)');
        assert.notEqual(base.signature, altDock.signature);
    });

    it('preserves translucent frosted dock surfaces and composites subtle hover washes over them', () => {
        const frosted = deriveMinimapThemePalette({
            overviewBg: { r: 30, g: 30, b: 46, a: 255 },
            dashBg: { r: 255, g: 255, b: 255, a: 31 },
            overviewFg: { r: 255, g: 255, b: 255, a: 255 },
            dashFg: { r: 255, g: 255, b: 255, a: 255 },
        });

        const visStyle = resolveWindowTileStyle(frosted, { isExpanded: true, isVisibleInViewport: true });
        const visHovStyle = resolveWindowTileStyle(frosted, {
            isExpanded: true, isVisibleInViewport: true, isHovered: true,
        });
        assert.equal(visStyle, 'background-color: rgba(255, 255, 255, 0.122);');
        assert.equal(visHovStyle, 'background-color: rgba(255, 255, 255, 0.161);');
        assert.ok(extractAlpha(visHovStyle) > extractAlpha(visStyle));
    });

    it('adapts automatically to custom light Shell themes including light dock and dark-ink hover wash', () => {
        const palette = deriveMinimapThemePalette({
            overviewBg: { r: 239, g: 241, b: 245, a: 225 },
            dashBg: { r: 220, g: 224, b: 232, a: 245 },
            overviewFg: { r: 255, g: 255, b: 255, a: 255 }, // low contrast -> rejected
            dashFg: { r: 76, g: 79, b: 105, a: 255 },
            tooltipBg: { r: 230, g: 233, b: 239, a: 245 },
            tooltipFg: { r: 76, g: 79, b: 105, a: 255 },
            workspaceIndicatorBorder: { r: 136, g: 57, b: 239, a: 255 },
            systemAccent: { r: 53, g: 132, b: 228, a: 255 },
        });

        assert.equal(palette.isLightSurface, true);
        assert.equal(palette.colors.trackRest, 'rgba(239, 241, 245, 0.882)');
        assert.equal(palette.colors.trackExpanded, palette.colors.trackRest);
        assert.equal(palette.colors.trackActive, palette.colors.trackRest);
        assert.equal(palette.colors.tileInk, 'rgba(76, 79, 105, 1)');
        assert.equal(palette.colors.accent, 'rgba(136, 57, 239, 1)');
        assert.equal(palette.styles.tooltip.labelColor, 'rgba(76, 79, 105, 1)');
        assert.equal(
            resolveWindowTileStyle(palette, { isExpanded: false }),
            'background-color: rgba(76, 79, 105, 0.07);'
        );
        assert.equal(
            resolveWindowTileStyle(palette, { isExpanded: true, isVisibleInViewport: true }),
            'background-color: rgba(220, 224, 232, 0.961);'
        );
        assert.equal(
            resolveWindowTileStyle(palette, { isExpanded: true, isVisibleInViewport: true, isHovered: true }),
            'background-color: rgba(212, 216, 225, 0.965);'
        );
        assert.equal(
            resolveWindowTileStyle(palette, { isExpanded: true, isHovered: true }),
            'background-color: rgba(76, 79, 105, 0.11);'
        );
        assert.equal(
            resolveWindowTileStyle(palette, { isExpanded: true, isSelected: true, isHovered: true }),
            'background-color: rgba(136, 57, 239, 0.36);'
        );
    });

    it('falls back cleanly when #overviewGroup is transparent or matches #dash .dash-background', () => {
        const transparentOverview = deriveMinimapThemePalette({
            overviewBg: { r: 0, g: 0, b: 0, a: 0 },
            dashBg: { r: 46, g: 52, b: 64, a: 240 },
            surfaceFallbackBgs: [
                { r: 46, g: 52, b: 64, a: 240 },
            ],
            dashFg: { r: 236, g: 239, b: 244, a: 255 },
            workspaceIndicatorBorder: { r: 136, g: 192, b: 208, a: 255 },
        });

        assert.equal(transparentOverview.isLightSurface, false);
        assert.equal(transparentOverview.colors.trackRest, 'rgba(46, 52, 64, 0.92)');
        assert.equal(transparentOverview.colors.trackExpanded, transparentOverview.colors.trackRest);
        assert.equal(transparentOverview.colors.accent, 'rgba(136, 192, 208, 1)');
        assert.equal(
            resolveWindowTileStyle(transparentOverview, { isExpanded: true, isVisibleInViewport: true }),
            'background-color: rgba(236, 239, 244, 0.09);'
        );
        const visHovA = extractAlpha(resolveWindowTileStyle(transparentOverview, {
            isExpanded: true, isVisibleInViewport: true, isHovered: true,
        }));
        assert.ok(visHovA > 0.09 && visHovA < 0.15);

        const identicalDock = deriveMinimapThemePalette({
            overviewBg: { r: 34, g: 34, b: 38, a: 255 },
            dashBg: { r: 35, g: 35, b: 39, a: 255 },
            overviewFg: { r: 255, g: 255, b: 255, a: 255 },
        });
        assert.equal(
            resolveWindowTileStyle(identicalDock, { isExpanded: true, isVisibleInViewport: true }),
            'background-color: rgba(255, 255, 255, 0.09);'
        );
    });

    it('boosts uniform track, dock visible tile, and hover contrast in high-contrast mode', () => {
        const base = deriveMinimapThemePalette({
            overviewBg: { r: 0, g: 0, b: 0, a: 255 },
            dashBg: { r: 37, g: 37, b: 37, a: 255 },
            overviewFg: { r: 255, g: 255, b: 255, a: 255 },
            dashFg: { r: 255, g: 255, b: 255, a: 255 },
            workspaceIndicatorBorder: { r: 53, g: 132, b: 228, a: 255 },
            highContrast: false,
        });
        const hc = deriveMinimapThemePalette({
            overviewBg: { r: 0, g: 0, b: 0, a: 255 },
            dashBg: { r: 37, g: 37, b: 37, a: 255 },
            overviewFg: { r: 255, g: 255, b: 255, a: 255 },
            dashFg: { r: 255, g: 255, b: 255, a: 255 },
            workspaceIndicatorBorder: { r: 53, g: 132, b: 228, a: 255 },
            highContrast: true,
        });

        assert.notEqual(base.signature, hc.signature);
        assert.equal(hc.colors.trackRest, 'rgba(0, 0, 0, 0.98)');
        assert.equal(hc.colors.trackExpanded, hc.colors.trackRest);
        assert.equal(hc.colors.trackActive, hc.colors.trackRest);
        assert.ok(extractAlpha(hc.colors.trackRest) >= 0.94);
        assert.equal(extractAlpha(hc.styles.window.collapsed.base), 0.16);
        assert.equal(extractAlpha(hc.styles.window.expanded.base), 0.15);
        assert.equal(extractAlpha(hc.styles.window.expanded.hovered), 0.19);
        assert.equal(hc.styles.window.expanded.visible, 'background-color: rgba(59, 59, 59, 1);');
        assert.equal(hc.styles.window.expanded.visibleHovered, 'background-color: rgba(74, 74, 74, 1);');
        assert.equal(extractAlpha(hc.styles.window.expanded.selected), 0.40);
        assert.equal(extractAlpha(hc.styles.window.expanded.selectedHovered), 0.46);
    });

    it('disables inline styles selectively and merges overrides across multiple stylesheets', () => {
        const themeOverrides = detectUserMinimapOverrides(`
            #overviewGroup { background-color: #101014; }
            .papelwm-overview-minimap { background-color: #112233; }
        `);
        const userOverrides = detectUserMinimapOverrides(`
            /* .papelwm-overview-minimap-window { background-color: red; } */
            .papelwm-overview-minimap.expanded .papelwm-overview-minimap-viewport { border-color: #ff00ff; }
        `);
        const customOverrides = detectUserMinimapOverrides(`
            .papelwm-overview-minimap-tooltip-label { color: #111; }
        `);
        const merged = mergeMinimapOverrides([themeOverrides, userOverrides, customOverrides, null]);
        assert.deepEqual(merged, {
            track: true,
            window: false,
            viewport: true,
            tooltip: true,
            tooltipFont: false,
            edgeScroll: false,
        });
        assert.deepEqual(mergeMinimapOverrides(null), {
            track: false,
            window: false,
            viewport: false,
            tooltip: false,
            tooltipFont: false,
            edgeScroll: false,
        });

        const palette = deriveMinimapThemePalette({
            overviewBg: { r: 34, g: 34, b: 38, a: 255 },
            userOverrides: merged,
        });
        assert.equal(palette.styles.track, null);
        assert.notEqual(palette.styles.window, null);
        assert.equal(palette.styles.viewport, null);
        assert.equal(palette.styles.tooltip, null);
        assert.equal(resolveTrackStyle(palette, { isExpanded: false }), null);
        assert.notEqual(resolveWindowTileStyle(palette, { isExpanded: false }), null);
    });

    it('ignores commented-out default user.css template completely', () => {
        const stripped = stripCssComments('/* .papelwm-overview-minimap { color: red; } */ .other { content: "/* keep */"; }');
        assert.ok(!stripped.includes('.papelwm-overview-minimap'));
        assert.ok(stripped.includes('/* keep */'));

        const overrides = detectUserMinimapOverrides(`
            /*
            .papelwm-overview-minimap { background-color: rgba(34, 34, 38, 0.92); }
            .papelwm-overview-minimap-window { background-color: rgba(255, 255, 255, 0.06); }
            .papelwm-overview-minimap-viewport { border: 2px solid -st-accent-color; }
            .papelwm-overview-minimap-tooltip { background-color: rgba(28, 28, 32, 0.94); }
            */
            .papelwm-overview-minimap { border-radius: 8px; box-shadow: none; }
            .papelwm-overview-minimap-viewport { border-width: 2px; }
        `);
        assert.deepEqual(overrides, {
            track: false,
            window: false,
            viewport: false,
            tooltip: false,
            tooltipFont: false,
            edgeScroll: false,
        });
    });

    it('formats system font CSS, includes it in palette signature, and respects tooltipFont overrides', () => {
        const adwaitaCss = formatSystemFontCss({
            family: 'Adwaita Sans',
            size: 11,
            isAbsolute: false,
            weight: 400,
            style: 'normal',
        });
        assert.equal(
            adwaitaCss,
            'font-family: "Adwaita Sans"; font-size: 11pt; font-weight: 400; font-style: normal;'
        );

        const absoluteMultiCss = formatSystemFontCss({
            family: 'Inter, sans-serif',
            size: 14,
            isAbsolute: true,
            weight: 600,
            style: 'italic',
        });
        assert.equal(
            absoluteMultiCss,
            'font-family: "Inter", sans-serif; font-size: 14px; font-weight: 600; font-style: italic;'
        );
        assert.equal(formatSystemFontCss(null), null);

        const p1 = deriveMinimapThemePalette({
            overviewBg: { r: 34, g: 34, b: 38, a: 255 },
            systemFont: { family: 'Adwaita Sans', size: 11, isAbsolute: false, weight: 400, style: 'normal' },
        });
        const p2 = deriveMinimapThemePalette({
            overviewBg: { r: 34, g: 34, b: 38, a: 255 },
            systemFont: { family: 'Cantarell', size: 11, isAbsolute: false, weight: 400, style: 'normal' },
        });
        assert.equal(p1.styles.tooltip.labelFont, adwaitaCss);
        assert.notEqual(p1.signature, p2.signature);

        // External tooltip font override clears labelFont while keeping dynamic tooltip colors
        const fontOnlyOverrides = detectUserMinimapOverrides(`
            .papelwm-overview-minimap-tooltip-label { font-family: "Inter"; font-size: 12px; }
        `);
        assert.deepEqual(fontOnlyOverrides, {
            track: false,
            window: false,
            viewport: false,
            tooltip: false,
            tooltipFont: true,
            edgeScroll: false,
        });
        const pFontOverride = deriveMinimapThemePalette({
            overviewBg: { r: 34, g: 34, b: 38, a: 255 },
            systemFont: { family: 'Adwaita Sans', size: 11, isAbsolute: false, weight: 400, style: 'normal' },
            userOverrides: fontOnlyOverrides,
        });
        assert.equal(pFontOverride.styles.tooltip.labelFont, null);
        assert.notEqual(pFontOverride.styles.tooltip.box, null);
        assert.notEqual(pFontOverride.styles.tooltip.labelColor, null);
        assert.notEqual(p1.signature, pFontOverride.signature);

        // Color-only tooltip override keeps system font when systemFont is provided
        const colorOnlyOverrides = detectUserMinimapOverrides(`
            .papelwm-overview-minimap-tooltip { background-color: #202020; }
        `);
        const pColorOverride = deriveMinimapThemePalette({
            overviewBg: { r: 34, g: 34, b: 38, a: 255 },
            systemFont: { family: 'Adwaita Sans', size: 11, isAbsolute: false, weight: 400, style: 'normal' },
            userOverrides: colorOnlyOverrides,
        });
        assert.equal(pColorOverride.styles.tooltip.box, null);
        assert.equal(pColorOverride.styles.tooltip.dot, null);
        assert.equal(pColorOverride.styles.tooltip.labelColor, null);
        assert.equal(pColorOverride.styles.tooltip.labelFont, adwaitaCss);

        // Both tooltip color and font overridden -> tooltip style is completely null
        const bothOverrides = detectUserMinimapOverrides(`
            .papelwm-overview-minimap-tooltip-label { color: #fff; font-weight: 700; }
        `);
        assert.equal(bothOverrides.tooltip, true);
        assert.equal(bothOverrides.tooltipFont, true);
        const pBoth = deriveMinimapThemePalette({
            overviewBg: { r: 34, g: 34, b: 38, a: 255 },
            systemFont: { family: 'Adwaita Sans', size: 11, isAbsolute: false, weight: 400, style: 'normal' },
            userOverrides: bothOverrides,
        });
        assert.equal(pBoth.styles.tooltip, null);
    });

    it('derives translucent dock-matched edge scroll indicator styles and respects overrides', () => {
        const darkPalette = deriveMinimapThemePalette({
            overviewBg: { r: 34, g: 34, b: 38, a: 255 },
            dashBg: { r: 56, g: 56, b: 59, a: 255 },
            overviewFg: { r: 255, g: 255, b: 255, a: 255 },
            dashFg: { r: 255, g: 255, b: 255, a: 255 },
        });
        const rest = resolveEdgeScrollStyle(darkPalette, { isActive: false });
        const active = resolveEdgeScrollStyle(darkPalette, { isActive: true });
        assert.ok(rest && active);
        assert.ok(rest.container.includes('background-color: rgba(56, 56, 59, 0.56);'));
        assert.ok(active.container.includes('background-color: rgba(56, 56, 59, 0.74);'));
        assert.ok(extractAlpha(rest.container) < extractAlpha(active.container));
        assert.ok(extractAlpha(rest.container) < 1);
        assert.equal(rest.icon, 'color: rgba(255, 255, 255, 0.8);');
        assert.equal(active.icon, 'color: rgba(255, 255, 255, 0.98);');

        // Translucent frosted dock stays strictly more translucent at rest with a visibility floor
        const frosted = deriveMinimapThemePalette({
            overviewBg: { r: 30, g: 30, b: 46, a: 255 },
            dashBg: { r: 255, g: 255, b: 255, a: 128 },
            dashFg: { r: 255, g: 255, b: 255, a: 255 },
        });
        const frostedRestA = extractAlpha(resolveEdgeScrollStyle(frosted, { isActive: false }).container);
        const frostedActiveA = extractAlpha(resolveEdgeScrollStyle(frosted, { isActive: true }).container);
        assert.ok(frostedRestA >= 0.10 && frostedRestA < 128 / 255);
        assert.ok(frostedActiveA > frostedRestA && frostedActiveA < 128 / 255);

        // Light theme inherits light dock color and picks dark icon ink
        const lightPalette = deriveMinimapThemePalette({
            overviewBg: { r: 239, g: 241, b: 245, a: 255 },
            dashBg: { r: 220, g: 224, b: 232, a: 245 },
            dashFg: { r: 76, g: 79, b: 105, a: 255 },
        });
        const lightRest = resolveEdgeScrollStyle(lightPalette, { isActive: false });
        assert.ok(lightRest.container.includes('rgba(220, 224, 232,'));
        assert.equal(lightRest.icon, 'color: rgba(76, 79, 105, 0.8);');

        // High contrast boosts indicator opacity and border/icon legibility
        const hc = deriveMinimapThemePalette({
            overviewBg: { r: 0, g: 0, b: 0, a: 255 },
            dashBg: { r: 37, g: 37, b: 37, a: 255 },
            dashFg: { r: 255, g: 255, b: 255, a: 255 },
            highContrast: true,
        });
        assert.ok(extractAlpha(resolveEdgeScrollStyle(hc, { isActive: false }).container) >= 0.76);

        // User CSS override on .papelwm-overview-edge-scroll disables inline colors
        const edgeOverrides = detectUserMinimapOverrides(`
            .papelwm-overview-edge-scroll { background-color: rgba(10, 20, 30, 0.5); }
        `);
        assert.equal(edgeOverrides.edgeScroll, true);
        const overridden = deriveMinimapThemePalette({
            overviewBg: { r: 34, g: 34, b: 38, a: 255 },
            dashBg: { r: 56, g: 56, b: 59, a: 255 },
            userOverrides: edgeOverrides,
        });
        assert.equal(resolveEdgeScrollStyle(overridden, { isActive: false }), null);
    });
});
