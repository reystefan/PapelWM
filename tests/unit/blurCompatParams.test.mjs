import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    BLUR_CORNER_RADIUS_MIN,
    BLUR_CORNER_RADIUS_MAX,
    BLUR_BRIGHTNESS_MIN,
    BLUR_BRIGHTNESS_MAX,
    clampCornerRadius,
    clampBlurRadius,
    clampBlurBrightness,
    extractDynamicBlurParams,
    computeBlurBackdropSize,
    computeRoundedCornerRadii,
} from '../../core/blurCompatParams.js';

describe('core/blurCompatParams', () => {
    it('clamps corner radius to integer range [0, 32]', () => {
        assert.equal(BLUR_CORNER_RADIUS_MIN, 0);
        assert.equal(BLUR_CORNER_RADIUS_MAX, 32);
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

    it('validates blur radius and clamps brightness to [0, 1]', () => {
        assert.equal(BLUR_BRIGHTNESS_MIN, 0);
        assert.equal(BLUR_BRIGHTNESS_MAX, 1);
        assert.equal(clampBlurRadius(30), 30);
        assert.equal(clampBlurRadius(0.5), 0.5);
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

    it('extracts only enabled Shell.BlurMode.BACKGROUND effects with positive radius', () => {
        const MODE_ACTOR = 0;
        const MODE_BACKGROUND = 1;
        const isBlur = e => e?.kind === 'blur';

        assert.equal(extractDynamicBlurParams(null, MODE_BACKGROUND, isBlur), null);
        assert.equal(extractDynamicBlurParams([], MODE_BACKGROUND, isBlur), null);
        assert.equal(extractDynamicBlurParams([
            { kind: 'other', enabled: true, mode: MODE_BACKGROUND, radius: 30, brightness: 0.7 },
            { kind: 'blur', enabled: false, mode: MODE_BACKGROUND, radius: 30, brightness: 0.7 },
            { kind: 'blur', enabled: true, mode: MODE_ACTOR, radius: 30, brightness: 0.7 },
            { kind: 'blur', enabled: true, mode: MODE_BACKGROUND, radius: 0, brightness: 0.7 },
            { kind: 'blur', enabled: true, mode: MODE_BACKGROUND, radius: -4, brightness: 0.7 },
        ], MODE_BACKGROUND, isBlur), null);

        const found = extractDynamicBlurParams([
            { kind: 'blur', enabled: false, mode: MODE_BACKGROUND, radius: 10, brightness: 0.5 },
            { kind: 'blur', enabled: true, mode: MODE_BACKGROUND, radius: 28, brightness: 0.65 },
            { kind: 'blur', enabled: true, mode: MODE_BACKGROUND, radius: 50, brightness: 0.9 },
        ], MODE_BACKGROUND, isBlur);
        assert.deepEqual(found, { radius: 28, brightness: 0.65 });

        const clamped = extractDynamicBlurParams([
            { kind: 'blur', enabled: true, mode: MODE_BACKGROUND, radius: 15, brightness: 2.5 },
        ], MODE_BACKGROUND, isBlur);
        assert.deepEqual(clamped, { radius: 15, brightness: 1 });
    });

    it('validates backdrop sizes', () => {
        assert.deepEqual(computeBlurBackdropSize(800, 600), { width: 800, height: 600 });
        assert.equal(computeBlurBackdropSize(0, 600), null);
        assert.equal(computeBlurBackdropSize(800, -1), null);
        assert.equal(computeBlurBackdropSize(Number.NaN, 100), null);
        assert.equal(computeBlurBackdropSize(100, Number.POSITIVE_INFINITY), null);
    });

    it('computes rounded corner radius and HiDPI AA width', () => {
        assert.deepEqual(computeRoundedCornerRadii(400, 300, 12, 1.0), { radius: 12, aaWidth: 0.75 });
        assert.deepEqual(computeRoundedCornerRadii(400, 300, 12, 2.0), { radius: 12, aaWidth: 0.375 });
        assert.deepEqual(computeRoundedCornerRadii(20, 10, 16, 1.0), { radius: 5, aaWidth: 0.75 });
        assert.deepEqual(computeRoundedCornerRadii(0, 10, 12, 1.5), { radius: 0, aaWidth: 0.5 });
        assert.deepEqual(computeRoundedCornerRadii(200, 200, 12, 0), { radius: 12, aaWidth: 0.75 });
    });
});
