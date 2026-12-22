import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    BLUR_CORNER_RADIUS_MIN,
    BLUR_CORNER_RADIUS_MAX,
    BLUR_BRIGHTNESS_MIN,
    BLUR_BRIGHTNESS_MAX,
    BLUR_RADIUS_MAX,
    XRAY_CACHE_SCALE,
    XRAY_MAX_KAWASE_PASSES,
    BMS_BLUR_ACTOR_NAME,
    clampCornerRadius,
    clampBlurRadius,
    clampBlurBrightness,
    computeBlurBackdropSize,
    computeRoundedCornerRadii,
    decodeBmsCornerMask,
    resolveCornerConfig,
    extractBlurEffectParams,
    computeXrayCacheDimensions,
    computeDualKawasePasses,
    computeXrayUvRect,
} from '../../core/blurCompatParams.js';

describe('core/blurCompatParams', () => {
    it('exports expected constants and clamps corner radius to [0, 32]', () => {
        assert.equal(BLUR_CORNER_RADIUS_MIN, 0);
        assert.equal(BLUR_CORNER_RADIUS_MAX, 32);
        assert.equal(BLUR_RADIUS_MAX, 200);
        assert.equal(XRAY_CACHE_SCALE, 0.25);
        assert.equal(XRAY_MAX_KAWASE_PASSES, 4);
        assert.equal(BMS_BLUR_ACTOR_NAME, 'bms-application-blurred-widget');

        assert.equal(clampCornerRadius(0), 0);
        assert.equal(clampCornerRadius(12), 12);
        assert.equal(clampCornerRadius(12.6), 13);
        assert.equal(clampCornerRadius(32), 32);
        assert.equal(clampCornerRadius(100), 32);
        assert.equal(clampCornerRadius(-5), 0);
        assert.equal(clampCornerRadius(Number.NaN), 0);
        assert.equal(clampCornerRadius(Number.POSITIVE_INFINITY), 0);
        assert.equal(clampCornerRadius(undefined), 0);
        assert.equal(clampCornerRadius('12'), 0);
    });

    it('clamps blur radius to (0, 200] and brightness to [0, 1]', () => {
        assert.equal(BLUR_BRIGHTNESS_MIN, 0);
        assert.equal(BLUR_BRIGHTNESS_MAX, 1);
        assert.equal(clampBlurRadius(30), 30);
        assert.equal(clampBlurRadius(0.5), 0.5);
        assert.equal(clampBlurRadius(500), 200);
        assert.equal(clampBlurRadius(0), 0);
        assert.equal(clampBlurRadius(-10), 0);
        assert.equal(clampBlurRadius(Number.NaN), 0);
        assert.equal(clampBlurRadius(Number.POSITIVE_INFINITY), 0);

        assert.equal(clampBlurBrightness(0.6), 0.6);
        assert.equal(clampBlurBrightness(0), 0);
        assert.equal(clampBlurBrightness(1), 1);
        assert.equal(clampBlurBrightness(-0.2), 0);
        assert.equal(clampBlurBrightness(1.8), 1);
        assert.equal(clampBlurBrightness(Number.NaN), 1);
        assert.equal(clampBlurBrightness(null), 1);
    });

    it('decodes BMS v80 rounded-corners enum and resolves auto vs manual config', () => {
        assert.deepEqual(decodeBmsCornerMask(0), { cornersTop: true, cornersBottom: true });
        assert.deepEqual(decodeBmsCornerMask(1), { cornersTop: true, cornersBottom: false });
        assert.deepEqual(decodeBmsCornerMask(2), { cornersTop: false, cornersBottom: true });
        assert.deepEqual(decodeBmsCornerMask(3), { cornersTop: false, cornersBottom: false });
        assert.deepEqual(decodeBmsCornerMask(undefined), { cornersTop: true, cornersBottom: true });

        assert.deepEqual(resolveCornerConfig({
            autoCornerRadius: true,
            manualCornerRadius: 20,
            detectedCorners: { radius: 14, cornersTop: true, cornersBottom: false, straightCorners: false },
        }), { radius: 14, cornersTop: true, cornersBottom: false });

        assert.deepEqual(resolveCornerConfig({
            autoCornerRadius: true,
            manualCornerRadius: 20,
            detectedCorners: { radius: 14, cornersTop: true, cornersBottom: true, straightCorners: true },
        }), { radius: 0, cornersTop: false, cornersBottom: false });

        assert.deepEqual(resolveCornerConfig({
            autoCornerRadius: true,
            manualCornerRadius: 10,
            detectedCorners: null,
        }), { radius: 10, cornersTop: true, cornersBottom: true });

        assert.deepEqual(resolveCornerConfig({
            autoCornerRadius: false,
            manualCornerRadius: 16,
            detectedCorners: { radius: 8, cornersTop: true, cornersBottom: false, straightCorners: false },
        }), { radius: 16, cornersTop: true, cornersBottom: true });

        assert.deepEqual(resolveCornerConfig({
            autoCornerRadius: false,
            manualCornerRadius: 0,
            detectedCorners: { radius: 12, cornersTop: true, cornersBottom: true, straightCorners: false },
        }), { radius: 0, cornersTop: false, cornersBottom: false });
    });

    it('extracts BMS v80 DualKawaseBlurEffect and legacy Shell.BlurEffect(BACKGROUND)', () => {
        const MODE_ACTOR = 0;
        const MODE_BACKGROUND = 1;
        const isShellBlurEffect = e => e?.kind === 'shell-blur';

        assert.equal(extractBlurEffectParams(null, { backgroundMode: MODE_BACKGROUND, isShellBlurEffect }), null);
        assert.equal(extractBlurEffectParams([], { backgroundMode: MODE_BACKGROUND, isShellBlurEffect }), null);

        // Ignores disabled, zero opacity_factor, non-background Shell.BlurEffect, and zero radius
        assert.equal(extractBlurEffectParams([
            { kind: 'shell-blur', enabled: true, mode: MODE_ACTOR, radius: 30, brightness: 0.7 },
            { kind: 'shell-blur', enabled: false, mode: MODE_BACKGROUND, radius: 30, brightness: 0.7 },
            { enabled: true, unscaled_radius: 30, brightness: 0.6, opacity_factor: 0 },
            { enabled: true, unscaled_radius: 0, brightness: 0.6, opacity_factor: 1 },
            { enabled: false, unscaled_radius: 30, brightness: 0.6, opacity_factor: 1 },
        ], { backgroundMode: MODE_BACKGROUND, isShellBlurEffect }), null);

        // BMS v80 DualKawaseBlurEffect with corner properties
        assert.deepEqual(extractBlurEffectParams([
            {
                enabled: true,
                unscaled_radius: 30,
                brightness: 0.65,
                opacity_factor: 1,
                corner_radius: 12,
                corners_top: true,
                corners_bottom: false,
                straight_corners: false,
            },
        ], { backgroundMode: MODE_BACKGROUND, isShellBlurEffect }), {
            radius: 30,
            brightness: 0.65,
            corners: {
                radius: 12,
                cornersTop: true,
                cornersBottom: false,
                straightCorners: false,
            },
        });

        // BMS v80 DualKawaseBlurEffect without corner properties (e.g. Static shared pipeline)
        assert.deepEqual(extractBlurEffectParams([
            { enabled: true, unscaled_radius: 40, brightness: 1.5, opacity_factor: 1 },
        ], { backgroundMode: MODE_BACKGROUND, isShellBlurEffect }), {
            radius: 40,
            brightness: 1,
            corners: null,
        });

        // Legacy Shell.BlurEffect(BACKGROUND) fallback
        assert.deepEqual(extractBlurEffectParams([
            { kind: 'shell-blur', enabled: true, mode: MODE_BACKGROUND, radius: 28, brightness: 0.72 },
        ], { backgroundMode: MODE_BACKGROUND, isShellBlurEffect }), {
            radius: 28,
            brightness: 0.72,
            corners: null,
        });
    });

    it('validates backdrop sizes and HiDPI corner AA widths', () => {
        assert.deepEqual(computeBlurBackdropSize(800, 600), { width: 800, height: 600 });
        assert.equal(computeBlurBackdropSize(0, 600), null);
        assert.equal(computeBlurBackdropSize(800, -1), null);
        assert.equal(computeBlurBackdropSize(Number.NaN, 100), null);
        assert.equal(computeBlurBackdropSize(100, Number.POSITIVE_INFINITY), null);

        assert.deepEqual(computeRoundedCornerRadii(400, 300, 12, 1.0), { radius: 12, aaWidth: 0.75 });
        assert.deepEqual(computeRoundedCornerRadii(400, 300, 12, 2.0), { radius: 12, aaWidth: 0.375 });
        assert.deepEqual(computeRoundedCornerRadii(20, 10, 16, 1.0), { radius: 5, aaWidth: 0.75 });
        assert.deepEqual(computeRoundedCornerRadii(0, 10, 12, 1.5), { radius: 0, aaWidth: 0.5 });
        assert.deepEqual(computeRoundedCornerRadii(200, 200, 12, 0), { radius: 12, aaWidth: 0.75 });
    });

    it('computes 1/4x cache dimensions, Dual Kawase passes, and unclamped UVs', () => {
        assert.deepEqual(computeXrayCacheDimensions(1920, 1080), { width: 480, height: 270 });
        assert.deepEqual(computeXrayCacheDimensions(1366, 768, 0.25), { width: 342, height: 192 });
        assert.deepEqual(computeXrayCacheDimensions(1, 1, 0.25), { width: 2, height: 2 });
        assert.equal(computeXrayCacheDimensions(0, 1080), null);
        assert.equal(computeXrayCacheDimensions(1920, -5), null);

        assert.deepEqual(computeDualKawasePasses(0), { passes: 0, blend: 0 });
        const small = computeDualKawasePasses(12, 0.25);
        assert.equal(small.passes, 1);
        assert.ok(small.blend > 0 && small.blend <= 1);

        const medium = computeDualKawasePasses(30, 0.25);
        assert.ok(medium.passes >= 1 && medium.passes <= XRAY_MAX_KAWASE_PASSES);
        assert.ok(medium.blend >= 0 && medium.blend <= 1);

        const huge = computeDualKawasePasses(200, 0.25);
        assert.equal(huge.passes, XRAY_MAX_KAWASE_PASSES);
        assert.ok(Math.abs(huge.blend - 0.6546875) < 1e-6);

        assert.deepEqual(computeXrayUvRect(-100, 50, 960, 540, 1920, 1080), {
            u1: -100 / 1920,
            v1: 50 / 1080,
            u2: 860 / 1920,
            v2: 590 / 1080,
        });
        assert.equal(computeXrayUvRect(Number.NaN, 0, 100, 100, 1920, 1080), null);
        assert.equal(computeXrayUvRect(0, 0, 0, 100, 1920, 1080), null);
        assert.equal(computeXrayUvRect(0, 0, 100, 100, 0, 1080), null);
    });
});
