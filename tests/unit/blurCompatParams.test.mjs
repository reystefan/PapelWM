import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    BLUR_CORNER_RADIUS_MIN,
    BLUR_CORNER_RADIUS_MAX,
    BLUR_BRIGHTNESS_MIN,
    BLUR_BRIGHTNESS_MAX,
    BLUR_RADIUS_MAX,
    XRAY_CACHE_SCALE,
    XRAY_DELEGATED_CACHE_SCALE,
    XRAY_MAX_KAWASE_PASSES,
    BMS_BLUR_ACTOR_NAME,
    BMS_SURFACE_EFFECT_TYPES,
    BMS_MAX_DELEGATED_SLOTS_PER_SPACE,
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
    classifyBmsPipeline,
    resolveBmsEffectParams,
    computeDelegatedCacheDimensions,
    formatFailureReason,
    hasNonDefaultPipelineEffects,
    createBlurFallbackTracker,
    computeOverviewBackdropBox,
    normalizeEdgeFadeParams,
    shouldResyncOverviewEntry,
    needsRestStaticBackdrop,
} from '../../core/blur/blurCompatParams.js';

describe('core/blur/blurCompatParams', () => {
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

    it('classifies BMS v80 pipelines for delegation vs 1/4x Dual Kawase', () => {
        assert.deepEqual(BMS_SURFACE_EFFECT_TYPES, ['refraction', 'wave']);
        assert.equal(XRAY_DELEGATED_CACHE_SCALE, 1.0);
        assert.equal(BMS_MAX_DELEGATED_SLOTS_PER_SPACE, 4);

        // Empty / null
        assert.deepEqual(classifyBmsPipeline(null), {
            delegableEffects: [],
            hasSurfaceEffects: false,
            shouldDelegate: false,
            cacheScale: 0.25,
            hasAnyEffect: false,
        });
        assert.deepEqual(classifyBmsPipeline({ effects: [] }), {
            delegableEffects: [],
            hasSurfaceEffects: false,
            shouldDelegate: false,
            cacheScale: 0.25,
            hasAnyEffect: false,
        });

        // Default single dual_kawase_blur stays on 1/4x cache
        const singleBlur = classifyBmsPipeline({
            effects: [{ type: 'dual_kawase_blur', id: 'e0', params: { unscaled_radius: 30, brightness: 0.6 } }],
        });
        assert.equal(singleBlur.shouldDelegate, false);
        assert.equal(singleBlur.cacheScale, 0.25);
        assert.equal(singleBlur.hasSurfaceEffects, false);
        assert.equal(singleBlur.hasAnyEffect, true);
        assert.equal(singleBlur.delegableEffects.length, 1);

        // blur + color
        const blurColor = classifyBmsPipeline({
            effects: [
                { type: 'dual_kawase_blur', id: 'e0', params: { unscaled_radius: 30, brightness: 0.8 } },
                { type: 'color', id: 'e1', params: { color: [0.1, 0.2, 0.3, 0.4], blend_mode: 1 } },
            ],
        });
        assert.equal(blurColor.shouldDelegate, true);
        assert.equal(blurColor.cacheScale, 1.0);
        assert.equal(blurColor.delegableEffects.length, 2);

        // blur + luminosity
        const blurLum = classifyBmsPipeline({
            effects: [
                { type: 'dual_kawase_blur', id: 'e0', params: { unscaled_radius: 30, brightness: 1.0 } },
                { type: 'luminosity', id: 'e1', params: { brightness_multiplicator: 1.2, contrast: 1.1 } },
            ],
        });
        assert.equal(blurLum.shouldDelegate, true);
        assert.equal(blurLum.cacheScale, 1.0);

        // blur + noise + pixelize
        const blurNoisePix = classifyBmsPipeline({
            effects: [
                { type: 'dual_kawase_blur', id: 'e0', params: { unscaled_radius: 20 } },
                { type: 'noise', id: 'e1', params: { noise: 0.2, lightness: 0.4 } },
                { type: 'pixelize', id: 'e2', params: { factor: 8, downsampling_mode: 0 } },
            ],
        });
        assert.equal(blurNoisePix.shouldDelegate, true);
        assert.equal(blurNoisePix.delegableEffects.length, 3);

        // color + luminosity without blur
        const noBlur = classifyBmsPipeline({
            effects: [
                { type: 'color', id: 'e0', params: { color: [1, 0, 0, 0.2] } },
                { type: 'luminosity', id: 'e1', params: { saturation_multiplicator: 1.5 } },
            ],
        });
        assert.equal(noBlur.shouldDelegate, true);
        assert.equal(noBlur.hasAnyEffect, true);

        // multiple blurs
        const multiBlur = classifyBmsPipeline({
            effects: [
                { type: 'dual_kawase_blur', id: 'e0', params: { unscaled_radius: 15 } },
                { type: 'dual_kawase_blur', id: 'e1', params: { unscaled_radius: 30 } },
            ],
        });
        assert.equal(multiBlur.shouldDelegate, true);

        // refraction alone -> synthetic refraction-blur (stays on 1/4x fallback blur)
        const refOnly = classifyBmsPipeline({
            effects: [{ type: 'refraction', id: 'r0', params: { blur_radius: 18, tint: 0.1 } }],
        });
        assert.equal(refOnly.hasSurfaceEffects, true);
        assert.equal(refOnly.shouldDelegate, false);
        assert.equal(refOnly.cacheScale, 0.25);
        assert.equal(refOnly.hasAnyEffect, true);
        assert.deepEqual(refOnly.delegableEffects, [{
            type: 'dual_kawase_blur',
            id: 'r0',
            params: { unscaled_radius: 18, brightness: 1 },
            role: 'refraction-blur',
            sourceType: 'refraction',
        }]);

        // refraction with zero blur_radius -> no effect emitted
        const refZero = classifyBmsPipeline({
            effects: [{ type: 'refraction', id: 'r0', params: { blur_radius: 0 } }],
        });
        assert.equal(refZero.hasSurfaceEffects, true);
        assert.equal(refZero.hasAnyEffect, false);

        // refraction + color -> refraction-blur + color delegated
        const refColor = classifyBmsPipeline({
            effects: [
                { type: 'refraction', id: 'r0', params: { blur_radius: 20 } },
                { type: 'color', id: 'c0', params: { color: [0, 0.2, 0.8, 0.3] } },
            ],
        });
        assert.equal(refColor.hasSurfaceEffects, true);
        assert.equal(refColor.shouldDelegate, true);
        assert.equal(refColor.delegableEffects.length, 2);
        assert.equal(refColor.delegableEffects[0].role, 'refraction-blur');
        assert.equal(refColor.delegableEffects[1].type, 'color');

        // wave alone & blur + wave
        const waveOnly = classifyBmsPipeline({
            effects: [{ type: 'wave', id: 'w0', params: { amplitude: 5 } }],
        });
        assert.equal(waveOnly.hasSurfaceEffects, true);
        assert.equal(waveOnly.hasAnyEffect, false);
        assert.equal(waveOnly.shouldDelegate, false);

        const blurWave = classifyBmsPipeline({
            effects: [
                { type: 'dual_kawase_blur', id: 'b0', params: { unscaled_radius: 25 } },
                { type: 'wave', id: 'w0', params: { amplitude: 5 } },
            ],
        });
        assert.equal(blurWave.hasSurfaceEffects, true);
        assert.equal(blurWave.hasAnyEffect, true);
        assert.equal(blurWave.shouldDelegate, false);

        // future unknown screen-space effect triggers delegation attempt
        const futureEffect = classifyBmsPipeline({
            effects: [{ type: 'chromatic_aberration', id: 'x0', params: { amount: 2 } }],
        });
        assert.equal(futureEffect.shouldDelegate, true);
        assert.equal(futureEffect.hasAnyEffect, true);
        assert.equal(futureEffect.cacheScale, 1.0);
    });

    it('resolves BMS effect params and computes 1:1 HiDPI delegated cache dimensions', () => {
        assert.deepEqual(
            resolveBmsEffectParams(
                'dual_kawase_blur',
                { unscaled_radius: 40, brightness: 0.7, corner_radius: 16, straight_corners: false, obsolete_key: 123 },
                { unscaled_radius: 30, brightness: 0.6, opacity_factor: 1, corner_radius: 0, straight_corners: false }
            ),
            { unscaled_radius: 40, brightness: 0.7, opacity_factor: 1, corner_radius: 0, straight_corners: true }
        );
        assert.deepEqual(
            resolveBmsEffectParams(
                'color',
                { blend_mode: 3, unknown: true },
                { color: [0, 0, 0, 0], blend_mode: 0, opacity_factor: 1 }
            ),
            { color: [0, 0, 0, 0], blend_mode: 3, opacity_factor: 1 }
        );
        assert.deepEqual(resolveBmsEffectParams('color', { a: 1 }, null), {});

        assert.deepEqual(computeDelegatedCacheDimensions(1920, 1080, 1.0), { width: 1920, height: 1080 });
        assert.deepEqual(computeDelegatedCacheDimensions(1920, 1080, 1.25), { width: 2400, height: 1350 });
        assert.deepEqual(computeDelegatedCacheDimensions(1920, 1080, 1.5), { width: 2880, height: 1620 });
        assert.deepEqual(computeDelegatedCacheDimensions(1920, 1080, 2.0), { width: 3840, height: 2160 });
        assert.deepEqual(computeDelegatedCacheDimensions(1, 1, 0.5), { width: 2, height: 2 });
        assert.deepEqual(computeDelegatedCacheDimensions(100, 100, Number.NaN), { width: 100, height: 100 });
        assert.equal(computeDelegatedCacheDimensions(0, 1080, 1.0), null);
        assert.equal(computeDelegatedCacheDimensions(1920, -1, 1.0), null);
    });

    it('formats failure reasons cleanly and caps length at 200 chars', () => {
        assert.equal(formatFailureReason(new Error('  boom\n\tfailed  ')), 'boom failed');
        const emptyMsgErr = new TypeError('');
        assert.equal(formatFailureReason(emptyMsgErr), 'TypeError');
        assert.equal(formatFailureReason('  line1\nline2  '), 'line1 line2');
        assert.equal(formatFailureReason('   '), 'unknown error');
        assert.equal(formatFailureReason(null), 'unknown error');
        assert.equal(formatFailureReason(undefined), 'unknown error');
        assert.equal(formatFailureReason({ message: 'obj  msg' }), 'obj msg');
        assert.equal(formatFailureReason(42), '42');
        const longReason = 'x'.repeat(250);
        assert.equal(formatFailureReason(longReason).length, 200);
        assert.equal(formatFailureReason(longReason), 'x'.repeat(200));
    });

    it('detects non-default pipelines on inspection failure', () => {
        const blur = { radius: 30, brightness: 0.6 };
        // Default single blur -> not non-default
        assert.equal(hasNonDefaultPipelineEffects('pipeline_default', [{}], blur), false);
        assert.equal(hasNonDefaultPipelineEffects(null, [{}], blur), false);
        assert.equal(hasNonDefaultPipelineEffects('', [{}], blur), false);
        // No extracted blur -> non-default
        assert.equal(hasNonDefaultPipelineEffects('pipeline_default', [{}], null), true);
        // Multiple effects -> non-default
        assert.equal(hasNonDefaultPipelineEffects('pipeline_default', [{}, {}], blur), true);
        // Custom pipeline ID -> non-default
        assert.equal(hasNonDefaultPipelineEffects('pipeline_tinted', [{}], blur), true);
    });

    it('deduplicates Level 1 notifications and enforces Level 2 circuit breaker state', () => {
        const tracker = createBlurFallbackTracker();
        assert.equal(tracker.isTripped(), false);
        assert.equal(tracker.getTripReason(), null);
        assert.equal(tracker.hasNotifiedLevel1('pipeline_a'), false);

        // First failure per pipelineId notifies once
        assert.equal(tracker.recordLevel1Failure('pipeline_a'), true);
        assert.equal(tracker.hasNotifiedLevel1('pipeline_a'), true);
        assert.equal(tracker.recordLevel1Failure('pipeline_a'), false);

        // Separate pipelineId still notifies once
        assert.equal(tracker.recordLevel1Failure('pipeline_b'), true);
        assert.equal(tracker.recordLevel1Failure('pipeline_b'), false);

        // Null/empty normalize to '__unknown__'
        assert.equal(tracker.recordLevel1Failure(null), true);
        assert.equal(tracker.hasNotifiedLevel1(''), true);
        assert.equal(tracker.recordLevel1Failure(undefined), false);

        // resetLevel1 clears only Level 1 dedup
        tracker.resetLevel1();
        assert.equal(tracker.hasNotifiedLevel1('pipeline_a'), false);
        assert.equal(tracker.recordLevel1Failure('pipeline_a'), true);

        // Level 2 trip suppresses future Level 1 and Level 2 notifications
        const firstTrip = tracker.tripLevel2(new Error('FBO  failed\nnow'));
        assert.deepEqual(firstTrip, {
            newlyTripped: true,
            shouldNotify: true,
            reason: 'FBO failed now',
        });
        assert.equal(tracker.isTripped(), true);
        assert.equal(tracker.getTripReason(), 'FBO failed now');
        assert.equal(tracker.recordLevel1Failure('pipeline_c'), false);

        const secondTrip = tracker.tripLevel2('second error');
        assert.deepEqual(secondTrip, {
            newlyTripped: false,
            shouldNotify: false,
            reason: 'FBO failed now',
        });

        // resetForReenable restores clean state
        tracker.resetForReenable();
        assert.equal(tracker.isTripped(), false);
        assert.equal(tracker.getTripReason(), null);
        assert.equal(tracker.hasNotifiedLevel1('pipeline_a'), false);
        assert.equal(tracker.recordLevel1Failure('pipeline_a'), true);

        // resetAll restores clean state after trip
        tracker.tripLevel2('trip again');
        assert.equal(tracker.isTripped(), true);
        tracker.resetAll();
        assert.equal(tracker.isTripped(), false);
        assert.equal(tracker.getTripReason(), null);
        assert.equal(tracker.hasNotifiedLevel1('pipeline_a'), false);
    });

    it('computes Overview backdrop draw boxes and corner scales', () => {
        // Normal window: frame === boundingBox
        const normal = computeOverviewBackdropBox(
            { x: 100, y: 50, width: 1000, height: 800 },
            { x: 100, y: 50, width: 1000, height: 800 },
            500,
            400
        );
        assert.deepEqual(normal, {
            drawX: 0,
            drawY: 0,
            drawW: 500,
            drawH: 400,
            cornerScale: 0.5,
        });

        // Attached dialog expands boundingBox above and to the left of frame
        const withDialog = computeOverviewBackdropBox(
            { x: 200, y: 100, width: 800, height: 600 },
            { x: 100, y: 50, width: 1000, height: 700 },
            500,
            350
        );
        assert.deepEqual(withDialog, {
            drawX: 50,
            drawY: 25,
            drawW: 400,
            drawH: 300,
            cornerScale: 0.5,
        });

        // Missing/invalid boundingBox falls back to full actor box
        const noBbox = computeOverviewBackdropBox(
            { x: 10, y: 20, width: 1000, height: 500 },
            null,
            250,
            125
        );
        assert.deepEqual(noBbox, {
            drawX: 0,
            drawY: 0,
            drawW: 250,
            drawH: 125,
            cornerScale: 0.25,
        });

        // Invalid dimensions or non-finite frame return null
        assert.equal(computeOverviewBackdropBox(null, null, 200, 100), null);
        assert.equal(computeOverviewBackdropBox({ x: 0, y: 0, width: 0, height: 100 }, null, 200, 100), null);
        assert.equal(computeOverviewBackdropBox({ x: Number.NaN, y: 0, width: 100, height: 100 }, null, 200, 100), null);
        assert.equal(computeOverviewBackdropBox({ x: 0, y: 0, width: 100, height: 100 }, null, 0, 100), null);
        assert.equal(computeOverviewBackdropBox({ x: 0, y: 0, width: 100, height: 100 }, null, 200, -5), null);
    });

    it('normalizes Overview edge-fade uniforms safely', () => {
        const disabled = {
            leftStart: 0,
            leftEnd: 0,
            rightStart: 1,
            rightEnd: 1,
            leftActive: false,
            rightActive: false,
            strength: 0,
        };
        assert.deepEqual(normalizeEdgeFadeParams(null), disabled);
        assert.deepEqual(normalizeEdgeFadeParams(undefined), disabled);
        assert.deepEqual(normalizeEdgeFadeParams({ strength: 0, leftActive: true }), disabled);
        assert.deepEqual(normalizeEdgeFadeParams({ strength: -0.5, rightActive: true }), disabled);
        assert.deepEqual(normalizeEdgeFadeParams({ strength: Number.NaN, leftActive: true }), disabled);

        assert.deepEqual(
            normalizeEdgeFadeParams({
                leftStart: -0.1,
                leftEnd: 0.2,
                rightStart: 0.8,
                rightEnd: 1.1,
                leftActive: 1,
                rightActive: 0,
                strength: 1.8,
            }),
            {
                leftStart: -0.1,
                leftEnd: 0.2,
                rightStart: 0.8,
                rightEnd: 1.1,
                leftActive: true,
                rightActive: false,
                strength: 1,
            }
        );

        assert.deepEqual(
            normalizeEdgeFadeParams({
                leftStart: Number.NaN,
                leftEnd: Number.POSITIVE_INFINITY,
                rightStart: undefined,
                rightEnd: null,
                leftActive: false,
                rightActive: true,
                strength: 0.4,
            }),
            {
                leftStart: 0,
                leftEnd: 0,
                rightStart: 1,
                rightEnd: 1,
                leftActive: false,
                rightActive: true,
                strength: 0.4,
            }
        );
    });

    it('detects when an Overview backdrop entry requires resync', () => {
        const synced = {
            hasExisting: true,
            sameWorkspace: true,
            sameMonitor: true,
            sameSourceBackground: true,
            samePipelineId: true,
            sameShouldDelegate: true,
            sameRadius: true,
            blurActorSuppressed: true,
            hasCache: true,
            cacheBgMismatch: false,
        };
        assert.equal(shouldResyncOverviewEntry(synced), false);

        for (const key of [
            'hasExisting',
            'sameWorkspace',
            'sameMonitor',
            'sameSourceBackground',
            'samePipelineId',
            'sameShouldDelegate',
            'sameRadius',
            'blurActorSuppressed',
            'hasCache',
        ]) {
            assert.equal(
                shouldResyncOverviewEntry({ ...synced, [key]: false }),
                true,
                `expected ${key}=false to trigger resync`
            );
        }
        assert.equal(shouldResyncOverviewEntry({ ...synced, cacheBgMismatch: true }), true);
        assert.equal(shouldResyncOverviewEntry({ ...synced, cacheScaleMismatch: true }), true);
        assert.equal(shouldResyncOverviewEntry(null), true);
    });

    it('scales xray cache dimensions and Dual Kawase passes for mixed-HiDPI monitors', () => {
        // 1920x1080 @ 1.0x -> 480x270; 2560x1440 @ 2.0x (1280x720 logical) -> 640x360.
        assert.deepEqual(computeXrayCacheDimensions(1920, 1080, XRAY_CACHE_SCALE, 1.0), {
            width: 480,
            height: 270,
        });
        assert.deepEqual(computeXrayCacheDimensions(1280, 720, XRAY_CACHE_SCALE, 2.0), {
            width: 640,
            height: 360,
        });
        // 1920x1080 @ 1.5x (1280x720 logical) -> 480x270; 1920x1080 @ 1.25x (1536x864 logical) -> 480x270.
        assert.deepEqual(computeXrayCacheDimensions(1280, 720, XRAY_CACHE_SCALE, 1.5), {
            width: 480,
            height: 270,
        });
        assert.deepEqual(computeXrayCacheDimensions(1536, 864, XRAY_CACHE_SCALE, 1.25), {
            width: 480,
            height: 270,
        });
        for (const badScale of [0, -2, Number.NaN, Number.POSITIVE_INFINITY, '2']) {
            assert.deepEqual(computeXrayCacheDimensions(1280, 720, XRAY_CACHE_SCALE, badScale), {
                width: 320,
                height: 180,
            });
        }

        const p1 = computeDualKawasePasses(30, XRAY_CACHE_SCALE * 1.0);
        const p15 = computeDualKawasePasses(30, XRAY_CACHE_SCALE * 1.5);
        const p2 = computeDualKawasePasses(30, XRAY_CACHE_SCALE * 2.0);
        assert.ok(p1.passes >= 1 && p15.passes >= p1.passes && p2.passes >= p15.passes);
        assert.equal(p2.passes, computeDualKawasePasses(60, XRAY_CACHE_SCALE).passes);
        assert.equal(p2.blend, computeDualKawasePasses(60, XRAY_CACHE_SCALE).blend);
    });

    it('detects when a tiled Static Blur window needs a rest-mode backdrop', () => {
        // Dynamic Blur never uses a rest Static Blur backdrop
        assert.equal(needsRestStaticBackdrop({
            isDynamic: true,
            windowMonitorIndex: 1,
            blurActorMonitorIndex: 1,
            spaceMonitorIndex: 0,
        }), false);

        // Static Blur on the same monitor as its Space
        assert.equal(needsRestStaticBackdrop({
            isDynamic: false,
            windowMonitorIndex: 0,
            blurActorMonitorIndex: 0,
            spaceMonitorIndex: 0,
        }), false);
        assert.equal(needsRestStaticBackdrop({
            isDynamic: false,
            windowMonitorIndex: 0,
            blurActorMonitorIndex: null,
            spaceMonitorIndex: 0,
        }), false);

        // Divergent windowMonitorIndex (regardless of blurActorMonitorIndex)
        assert.equal(needsRestStaticBackdrop({
            isDynamic: false,
            windowMonitorIndex: 1,
            blurActorMonitorIndex: 0,
            spaceMonitorIndex: 0,
        }), true);
        assert.equal(needsRestStaticBackdrop({
            isDynamic: false,
            windowMonitorIndex: 1,
            blurActorMonitorIndex: 1,
            spaceMonitorIndex: 0,
        }), true);
        assert.equal(needsRestStaticBackdrop({
            isDynamic: false,
            windowMonitorIndex: 1,
            blurActorMonitorIndex: null,
            spaceMonitorIndex: 0,
        }), true);

        // Matching/unset windowMonitorIndex with divergent blurActorMonitorIndex
        assert.equal(needsRestStaticBackdrop({
            isDynamic: false,
            windowMonitorIndex: 0,
            blurActorMonitorIndex: 1,
            spaceMonitorIndex: 0,
        }), true);
        assert.equal(needsRestStaticBackdrop({
            isDynamic: false,
            windowMonitorIndex: -1,
            blurActorMonitorIndex: 1,
            spaceMonitorIndex: 0,
        }), true);
        assert.equal(needsRestStaticBackdrop({
            isDynamic: false,
            windowMonitorIndex: null,
            blurActorMonitorIndex: 1,
            spaceMonitorIndex: 0,
        }), true);

        // Same-monitor Static Blur on a custom Space background only falls back to restBackdrop
        // when BMS static sync does not cover the window's StaticBlur actor
        assert.equal(needsRestStaticBackdrop({
            isDynamic: false,
            windowMonitorIndex: 0,
            blurActorMonitorIndex: 0,
            spaceMonitorIndex: 0,
            spaceUsesCustomBackground: true,
            bmsStaticSynced: true,
        }), false);
        assert.equal(needsRestStaticBackdrop({
            isDynamic: false,
            windowMonitorIndex: 0,
            blurActorMonitorIndex: 0,
            spaceMonitorIndex: 0,
            spaceUsesCustomBackground: true,
            bmsStaticSynced: false,
        }), true);
        assert.equal(needsRestStaticBackdrop({
            isDynamic: false,
            windowMonitorIndex: 0,
            blurActorMonitorIndex: 0,
            spaceMonitorIndex: 0,
            spaceUsesCustomBackground: false,
            bmsStaticSynced: false,
        }), false);
        // Monitor mismatch always takes precedence even when bmsStaticSynced is true
        assert.equal(needsRestStaticBackdrop({
            isDynamic: false,
            windowMonitorIndex: 1,
            blurActorMonitorIndex: 1,
            spaceMonitorIndex: 0,
            spaceUsesCustomBackground: true,
            bmsStaticSynced: true,
        }), true);
        // Dynamic Blur never falls back to restBackdrop even with custom background
        assert.equal(needsRestStaticBackdrop({
            isDynamic: true,
            windowMonitorIndex: 0,
            blurActorMonitorIndex: 0,
            spaceMonitorIndex: 0,
            spaceUsesCustomBackground: true,
            bmsStaticSynced: false,
        }), false);

        // Invalid/missing/non-integer spaceMonitorIndex or negative window/blur indices
        assert.equal(needsRestStaticBackdrop(null), false);
        assert.equal(needsRestStaticBackdrop(undefined), false);
        for (const badSpace of [-1, 0.5, Number.NaN, null, undefined, '0']) {
            assert.equal(needsRestStaticBackdrop({
                isDynamic: false,
                windowMonitorIndex: 1,
                blurActorMonitorIndex: 1,
                spaceMonitorIndex: badSpace,
            }), false);
        }
        assert.equal(needsRestStaticBackdrop({
            isDynamic: false,
            windowMonitorIndex: -1,
            blurActorMonitorIndex: -1,
            spaceMonitorIndex: 0,
        }), false);
    });
});
