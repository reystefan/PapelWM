import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    averageRgba,
    contrastRatio,
    deriveMinimapThemePalette,
    detectUserMinimapOverrides,
    ensureAccentContrast,
    mergeMinimapOverrides,
    pickContrastingColor,
    relativeLuminance,
    resolveAccentColor,
    resolveTrackStyle,
    resolveWindowTileStyle,
    stripCssComments,
} from '../../overview/minimapThemeMath.js';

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
    it('uses #overviewGroup as primary track surface with constant rest/expanded/active background', () => {
        const palette = deriveMinimapThemePalette({
            overviewBg: { red: 34, green: 34, blue: 38, alpha: 255 },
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
        const colVis = extractAlpha(resolveWindowTileStyle(palette, { isExpanded: false, isVisibleInViewport: true }));
        const colHov = extractAlpha(resolveWindowTileStyle(palette, { isExpanded: false, isHovered: true }));
        const colSel = extractAlpha(resolveWindowTileStyle(palette, { isExpanded: false, isSelected: true }));
        assert.equal(colBase, 0.06);
        assert.equal(colVis, 0.11);
        assert.equal(colHov, 0.18);
        assert.equal(colSel, 0.42);
        assert.ok(colBase < colVis && colVis < colHov);

        const expBase = extractAlpha(resolveWindowTileStyle(palette, { isExpanded: true }));
        const expVis = extractAlpha(resolveWindowTileStyle(palette, { isExpanded: true, isVisibleInViewport: true }));
        const expHov = extractAlpha(resolveWindowTileStyle(palette, { isExpanded: true, isHovered: true }));
        const expSel = extractAlpha(resolveWindowTileStyle(palette, { isExpanded: true, isSelected: true }));
        const expSelHov = extractAlpha(
            resolveWindowTileStyle(palette, { isExpanded: true, isSelected: true, isHovered: true })
        );
        assert.equal(expBase, 0.05);
        assert.equal(expVis, 0.09);
        assert.equal(expHov, 0.17);
        assert.equal(expSel, 0.30);
        assert.equal(expSelHov, 0.44);
        assert.ok(expBase < expVis && expVis < expHov);
        assert.ok(expSel < expSelHov);
    });

    it('preserves tinted dark Overview surfaces verbatim across collapsed and expanded states', () => {
        const palette = deriveMinimapThemePalette({
            overviewBg: { r: 13, g: 14, b: 18, a: 255 },
            surfaceFallbackBgs: [{ r: 30, g: 31, b: 40, a: 255 }],
            overviewFg: { r: 245, g: 246, b: 250, a: 255 },
            workspaceIndicatorBorder: { r: 255, g: 59, b: 48, a: 255 },
        });

        assert.equal(palette.isLightSurface, false);
        assert.equal(palette.colors.trackRest, 'rgba(13, 14, 18, 0.92)');
        assert.equal(palette.colors.trackExpanded, 'rgba(13, 14, 18, 0.92)');
        assert.equal(palette.colors.trackActive, 'rgba(13, 14, 18, 0.92)');
        assert.equal(palette.colors.accent, 'rgba(255, 59, 48, 1)');
    });

    it('adapts automatically to custom light Shell themes (e.g. ChromaLeon Light Full / Catppuccin Latte)', () => {
        const palette = deriveMinimapThemePalette({
            overviewBg: { r: 239, g: 241, b: 245, a: 225 },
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
            'background-color: rgba(76, 79, 105, 0.11);'
        );
        assert.equal(
            resolveWindowTileStyle(palette, { isExpanded: true, isHovered: true }),
            'background-color: rgba(76, 79, 105, 0.19);'
        );
        assert.equal(
            resolveWindowTileStyle(palette, { isExpanded: true, isSelected: true, isHovered: true }),
            'background-color: rgba(136, 57, 239, 0.44);'
        );
    });

    it('falls back cleanly to dash/osd/popup surfaces when #overviewGroup is transparent', () => {
        const palette = deriveMinimapThemePalette({
            overviewBg: { r: 0, g: 0, b: 0, a: 0 },
            surfaceFallbackBgs: [
                { r: 0, g: 0, b: 0, a: 0 },
                { r: 46, g: 52, b: 64, a: 240 },
            ],
            dashFg: { r: 236, g: 239, b: 244, a: 255 },
            workspaceIndicatorBorder: { r: 136, g: 192, b: 208, a: 255 },
        });

        assert.equal(palette.isLightSurface, false);
        assert.equal(palette.colors.trackRest, 'rgba(46, 52, 64, 0.92)');
        assert.equal(palette.colors.trackExpanded, palette.colors.trackRest);
        assert.equal(palette.colors.accent, 'rgba(136, 192, 208, 1)');
    });

    it('boosts uniform track and tile opacity in high-contrast mode and updates signature', () => {
        const base = deriveMinimapThemePalette({
            overviewBg: { r: 34, g: 34, b: 38, a: 210 },
            overviewFg: { r: 255, g: 255, b: 255, a: 255 },
            workspaceIndicatorBorder: { r: 53, g: 132, b: 228, a: 255 },
            highContrast: false,
        });
        const hc = deriveMinimapThemePalette({
            overviewBg: { r: 34, g: 34, b: 38, a: 210 },
            overviewFg: { r: 255, g: 255, b: 255, a: 255 },
            workspaceIndicatorBorder: { r: 53, g: 132, b: 228, a: 255 },
            highContrast: true,
        });

        assert.notEqual(base.signature, hc.signature);
        assert.equal(hc.colors.trackRest, 'rgba(34, 34, 38, 0.94)');
        assert.equal(hc.colors.trackExpanded, hc.colors.trackRest);
        assert.equal(hc.colors.trackActive, hc.colors.trackRest);
        assert.ok(extractAlpha(hc.colors.trackRest) >= 0.94);
        assert.equal(extractAlpha(hc.styles.window.collapsed.base), 0.16);
        assert.equal(extractAlpha(hc.styles.window.expanded.base), 0.15);
        assert.equal(extractAlpha(hc.styles.window.expanded.selected), 0.40);
        assert.equal(extractAlpha(hc.styles.window.expanded.selectedHovered), 0.54);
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
        });
        assert.deepEqual(mergeMinimapOverrides(null), {
            track: false,
            window: false,
            viewport: false,
            tooltip: false,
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
        });
    });
});
