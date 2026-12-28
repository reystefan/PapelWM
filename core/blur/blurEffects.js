/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';

import {
    XRAY_CACHE_SCALE,
    clampCornerRadius,
    computeDelegatedCacheDimensions,
    computeDualKawasePasses,
    computeXrayCacheDimensions,
    computeXrayUvRect,
    normalizeEdgeFadeParams,
} from '../blurCompatParams.js';
import {
    DOWNSAMPLE_CODE,
    DOWNSAMPLE_DECLARATIONS,
    UPSAMPLE_CODE,
    UPSAMPLE_DECLARATIONS,
    XRAY_CODE,
    XRAY_DECLARATIONS,
    addPassNode,
    configurePassTarget,
    createPassPipeline,
    createRenderTarget,
    getFragmentSnippet,
    getSharedBox,
    levelSize,
} from './blurShaders.js';

/**
 * Captures a Space's wallpaper once into a 1/4x Cogl.Texture2D and runs Dual Kawase
 * blur passes offscreen without painting onto the stage. Clean frames return early.
 */
export const XrayCacheEffect = GObject.registerClass({
    GTypeName: 'PapelWMXrayCacheEffect',
}, class XrayCacheEffect extends Clutter.Effect {
    constructor(params = {}) {
        const { isTripped = null, onTrip = null, ...effectParams } = params;
        super(effectParams);
        this._isTripped = isTripped;
        this._onTrip = onTrip;
        this._radius = 0;
        this._monitorScale = 1.0;
        this._passes = 0;
        this._blend = 0;
        this._ctx = null;
        this._baseW = 0;
        this._baseH = 0;
        this._valid = false;

        this._baseTarget = null;
        this._downTargets = [];
        this._upTargets = [];
        this._outputTarget = null;
        this._downPipelines = [];
        this._upPipelines = [];
        this._outputPipeline = null;
    }

    _recomputeBlurParams() {
        const { passes, blend } = computeDualKawasePasses(
            this._radius,
            XRAY_CACHE_SCALE * this._monitorScale
        );
        if (this._passes === passes && this._blend === blend)
            return false;
        this._passes = passes;
        this._blend = blend;
        return true;
    }

    setRadius(radius) {
        if (this._radius === radius)
            return;
        this._radius = radius;
        if (this._recomputeBlurParams()) {
            this._valid = false;
            this.queue_repaint();
        }
    }

    setMonitorScale(scale) {
        const nextScale = (typeof scale === 'number' && Number.isFinite(scale) && scale >= 1.0)
            ? scale
            : 1.0;
        if (this._monitorScale === nextScale)
            return;
        this._monitorScale = nextScale;
        this._recomputeBlurParams();
        this._valid = false;
        this.queue_repaint();
    }

    invalidate() {
        this._valid = false;
        this.queue_repaint();
    }

    getOutputTexture() {
        if (!this._valid)
            return null;
        if (this._passes === 0)
            return this._baseTarget ? this._baseTarget.tex : null;
        return this._outputTarget ? this._outputTarget.tex : null;
    }

    releaseTargets() {
        this._ctx = null;
        this._baseW = 0;
        this._baseH = 0;
        this._valid = false;
        this._baseTarget = null;
        this._downTargets = [];
        this._upTargets = [];
        this._outputTarget = null;
        this._downPipelines = [];
        this._upPipelines = [];
        this._outputPipeline = null;
    }

    disposeResources() {
        this.releaseTargets();
        this._isTripped = null;
        this._onTrip = null;
    }

    _ensureTargets(ctx, baseW, baseH, passes) {
        const dimsMatch = this._ctx === ctx && this._baseW === baseW && this._baseH === baseH;
        const passCountMatch = this._downTargets.length === passes + 1;
        if (dimsMatch && passCountMatch && this._baseTarget)
            return true;

        this.releaseTargets();
        const baseTarget = createRenderTarget(ctx, baseW, baseH);
        if (!baseTarget)
            return false;

        const downTargets = [baseTarget];
        const downPipelines = [];
        const upTargets = [];
        const upPipelines = [];
        let outputTarget = null;
        let outputPipeline = null;

        if (passes > 0) {
            for (let level = 1; level <= passes; level++) {
                const target = createRenderTarget(
                    ctx,
                    levelSize(baseW, level),
                    levelSize(baseH, level)
                );
                if (!target)
                    return false;
                downTargets.push(target);

                const src = downTargets[level - 1];
                const pipeline = createPassPipeline(
                    ctx, src.tex, 'downsample', DOWNSAMPLE_DECLARATIONS, DOWNSAMPLE_CODE
                );
                pipeline.set_uniform_1f(
                    pipeline.get_uniform_location('u_halfpixel_x'),
                    0.5 / src.width
                );
                pipeline.set_uniform_1f(
                    pipeline.get_uniform_location('u_halfpixel_y'),
                    0.5 / src.height
                );
                downPipelines[level] = pipeline;
            }

            for (let level = passes - 1; level >= 1; level--) {
                const target = createRenderTarget(
                    ctx,
                    levelSize(baseW, level),
                    levelSize(baseH, level)
                );
                if (!target)
                    return false;
                upTargets[level] = target;

                const src = level === passes - 1 ? downTargets[level + 1] : upTargets[level + 1];
                const original = downTargets[level];
                const pipeline = createPassPipeline(
                    ctx, src.tex, 'upsample', UPSAMPLE_DECLARATIONS, UPSAMPLE_CODE, original.tex
                );
                pipeline.set_uniform_1f(
                    pipeline.get_uniform_location('u_halfpixel_x'),
                    0.5 / src.width
                );
                pipeline.set_uniform_1f(
                    pipeline.get_uniform_location('u_halfpixel_y'),
                    0.5 / src.height
                );
                upPipelines[level] = pipeline;
            }

            outputTarget = createRenderTarget(ctx, baseW, baseH);
            if (!outputTarget)
                return false;

            const finalSrc = passes === 1 ? downTargets[1] : upTargets[1];
            outputPipeline = createPassPipeline(
                ctx, finalSrc.tex, 'upsample', UPSAMPLE_DECLARATIONS, UPSAMPLE_CODE, baseTarget.tex
            );
            outputPipeline.set_uniform_1f(
                outputPipeline.get_uniform_location('u_halfpixel_x'),
                0.5 / finalSrc.width
            );
            outputPipeline.set_uniform_1f(
                outputPipeline.get_uniform_location('u_halfpixel_y'),
                0.5 / finalSrc.height
            );
        }

        this._ctx = ctx;
        this._baseW = baseW;
        this._baseH = baseH;
        this._baseTarget = baseTarget;
        this._downTargets = downTargets;
        this._upTargets = upTargets;
        this._outputTarget = outputTarget;
        this._downPipelines = downPipelines;
        this._upPipelines = upPipelines;
        this._outputPipeline = outputPipeline;
        this._valid = false;
        return true;
    }

    vfunc_paint_node(node, paintContext, flags) {
        if (this._isTripped && this._isTripped())
            return;

        // Defer Level 2 circuit breaker out of paint_node so actors are never destroyed mid-paint.
        try {
            const actor = this.get_actor();
            if (!actor || actor.width <= 0 || actor.height <= 0)
                return;

            const dims = computeXrayCacheDimensions(
                actor.width,
                actor.height,
                XRAY_CACHE_SCALE,
                this._monitorScale
            );
            if (!dims)
                return;

            const ctx = paintContext.get_framebuffer().get_context();
            if (!this._ensureTargets(ctx, dims.width, dims.height, this._passes)) {
                if (this._onTrip)
                    this._onTrip('xray-cache-allocation-failed', { deferred: true });
                return;
            }

            if (this._valid && !(flags & Clutter.EffectPaintFlags.ACTOR_DIRTY))
                return;

            configurePassTarget(this._baseTarget, actor.width, actor.height);
            const captureLayer = Clutter.LayerNode.new_to_framebuffer(
                this._baseTarget.fb,
                this._baseTarget.layerPipeline
            );
            captureLayer.set_name('PapelWMXray capture');
            captureLayer.add_child(new Clutter.ActorNode(actor, 255));
            node.add_child(captureLayer);

            const passes = this._passes;
            if (passes > 0) {
                for (let level = 1; level <= passes; level++) {
                    addPassNode(
                        node,
                        this._downTargets[level],
                        this._downPipelines[level],
                        `PapelWMXray downsample ${level}`
                    );
                }

                for (let level = passes - 1; level >= 1; level--) {
                    const pipeline = this._upPipelines[level];
                    const blend = level === passes - 1 ? this._blend : 1.0;
                    pipeline.set_uniform_1f(pipeline.get_uniform_location('u_blend'), blend);
                    addPassNode(
                        node,
                        this._upTargets[level],
                        pipeline,
                        `PapelWMXray upsample ${level}`
                    );
                }

                const finalBlend = passes === 1 ? this._blend : 1.0;
                this._outputPipeline.set_uniform_1f(
                    this._outputPipeline.get_uniform_location('u_blend'),
                    finalBlend
                );
                addPassNode(
                    node,
                    this._outputTarget,
                    this._outputPipeline,
                    'PapelWMXray output'
                );
            }

            this._valid = true;
        } catch (error) {
            if (this._onTrip)
                this._onTrip(error, { deferred: true });
        }
    }
});

/**
 * Captures an actor carrying a delegated Blur my Shell pipeline into a 1:1
 * HiDPI Cogl.Texture2D without painting onto the stage. Clean frames return early.
 */
export const PipelineCaptureEffect = GObject.registerClass({
    GTypeName: 'PapelWMPipelineCaptureEffect',
}, class PipelineCaptureEffect extends Clutter.Effect {
    constructor(params = {}) {
        const { isTripped = null, ...effectParams } = params;
        super(effectParams);
        this._isTripped = isTripped;
        this._ctx = null;
        this._width = 0;
        this._height = 0;
        this._monitorScale = null;
        this._valid = false;
        this._target = null;
        this._failed = false;
        this._onFailure = null;
    }

    setOnFailure(callback) {
        this._onFailure = callback;
    }

    hasFailed() {
        return this._failed;
    }

    _markFailed(reason) {
        if (this._failed)
            return;
        this._failed = true;
        this._valid = false;
        if (this._onFailure)
            this._onFailure(reason);
    }

    setMonitorScale(scale) {
        const nextScale = (typeof scale === 'number' && Number.isFinite(scale) && scale >= 1.0)
            ? scale
            : null;
        if (this._monitorScale === nextScale)
            return;
        this._monitorScale = nextScale;
        this._valid = false;
        this.queue_repaint();
    }

    invalidate() {
        this._valid = false;
        this.queue_repaint();
    }

    getOutputTexture() {
        if (!this._valid || !this._target || this._failed)
            return null;
        return this._target.tex;
    }

    releaseTargets() {
        this._ctx = null;
        this._width = 0;
        this._height = 0;
        this._valid = false;
        this._target = null;
    }

    disposeResources() {
        this.releaseTargets();
        this._failed = false;
        this._isTripped = null;
        this._onFailure = null;
    }

    _ensureTarget(ctx, width, height) {
        if (this._ctx === ctx && this._width === width && this._height === height && this._target)
            return true;

        this.releaseTargets();
        const target = createRenderTarget(ctx, width, height);
        if (!target)
            return false;

        this._ctx = ctx;
        this._width = width;
        this._height = height;
        this._target = target;
        this._valid = false;
        return true;
    }

    vfunc_paint_node(node, paintContext, flags) {
        if (this._failed || (this._isTripped && this._isTripped()))
            return;

        // Capture failures trigger Level 1 fallback to the 1/4x Dual Kawase cache.
        try {
            const actor = this.get_actor();
            if (!actor || actor.width <= 0 || actor.height <= 0)
                return;

            const captureScale = this._monitorScale ?? actor.get_resource_scale();
            const dims = computeDelegatedCacheDimensions(
                actor.width,
                actor.height,
                captureScale
            );
            if (!dims)
                return;

            const ctx = paintContext.get_framebuffer().get_context();
            if (!this._ensureTarget(ctx, dims.width, dims.height)) {
                this._markFailed('delegated-cache-allocation-failed');
                return;
            }

            if (this._valid && !(flags & Clutter.EffectPaintFlags.ACTOR_DIRTY))
                return;

            configurePassTarget(this._target, actor.width, actor.height);
            const captureLayer = Clutter.LayerNode.new_to_framebuffer(
                this._target.fb,
                this._target.layerPipeline
            );
            captureLayer.set_name('PapelWMPipelineCapture');
            captureLayer.add_child(new Clutter.ActorNode(actor, 255));
            node.add_child(captureLayer);
            this._valid = true;
        } catch (error) {
            this._markFailed(error);
        }
    }
});

/**
 * Draws a single textured quad sampling the Space's cached blurred wallpaper
 * with brightness adjustment, IGN dithering, and rounded-box SDF masking.
 */
export const XrayBackdrop = GObject.registerClass({
    GTypeName: 'PapelWMXrayBackdrop',
}, class XrayBackdrop extends Clutter.Actor {
    constructor(params = {}) {
        const {
            getSampleSource = null,
            getSampleRect = null,
            isTripped = null,
            onTrip = null,
            ...actorParams
        } = params;
        super(actorParams);
        this._getSampleSource = getSampleSource;
        this._getSampleRect = getSampleRect;
        this._isTripped = isTripped;
        this._onTrip = onTrip;
        this._brightness = 1.0;
        this._cornerRadius = 0;
        this._cornersTop = false;
        this._cornersBottom = false;
        this._edgeFade = normalizeEdgeFadeParams(null);

        this._pipeline = null;
        this._pipelineCtx = null;
        this._boundTex = null;
        this._resetUniformLocations();
    }

    _resetUniformLocations() {
        this._uBrightness = -1;
        this._uDither = -1;
        this._uOpacity = -1;
        this._uRadius = -1;
        this._uAa = -1;
        this._uCornersTop = -1;
        this._uCornersBottom = -1;
        this._uSizeX = -1;
        this._uSizeY = -1;
        this._uUvX = -1;
        this._uUvY = -1;
        this._uUvW = -1;
        this._uUvH = -1;
        this._uFadeStrength = -1;
        this._uFadeLeftActive = -1;
        this._uFadeRightActive = -1;
        this._uFadeLeftStart = -1;
        this._uFadeLeftEnd = -1;
        this._uFadeRightStart = -1;
        this._uFadeRightEnd = -1;
    }

    setBrightness(brightness) {
        if (this._brightness === brightness)
            return;
        this._brightness = brightness;
        this.queue_redraw();
    }

    setCorners({ radius, cornersTop, cornersBottom }) {
        const clamped = clampCornerRadius(radius);
        const top = clamped > 0 && Boolean(cornersTop);
        const bottom = clamped > 0 && Boolean(cornersBottom);
        if (this._cornerRadius === clamped &&
            this._cornersTop === top &&
            this._cornersBottom === bottom)
            return;
        this._cornerRadius = clamped;
        this._cornersTop = top;
        this._cornersBottom = bottom;
        this.queue_redraw();
    }

    setEdgeFade(fade) {
        const next = normalizeEdgeFadeParams(fade);
        const prev = this._edgeFade;
        if (prev.strength === next.strength &&
            prev.leftActive === next.leftActive &&
            prev.rightActive === next.rightActive &&
            prev.leftStart === next.leftStart &&
            prev.leftEnd === next.leftEnd &&
            prev.rightStart === next.rightStart &&
            prev.rightEnd === next.rightEnd)
            return;
        this._edgeFade = next;
        this.queue_redraw();
    }

    disposeResources() {
        this._pipeline = null;
        this._pipelineCtx = null;
        this._boundTex = null;
        this._getSampleSource = null;
        this._getSampleRect = null;
        this._isTripped = null;
        this._onTrip = null;
        this._resetUniformLocations();
    }

    _ensurePipeline(ctx) {
        if (this._pipeline && this._pipelineCtx === ctx)
            return this._pipeline;

        const pipeline = Cogl.Pipeline.new(ctx);
        pipeline.set_layer_filters(0, Cogl.PipelineFilter.LINEAR, Cogl.PipelineFilter.LINEAR);
        pipeline.set_layer_wrap_mode_s(0, Cogl.PipelineWrapMode.CLAMP_TO_EDGE);
        pipeline.set_layer_wrap_mode_t(0, Cogl.PipelineWrapMode.CLAMP_TO_EDGE);
        pipeline.add_snippet(getFragmentSnippet('xray', XRAY_DECLARATIONS, XRAY_CODE));

        this._pipeline = pipeline;
        this._pipelineCtx = ctx;
        this._boundTex = null;
        this._uBrightness = pipeline.get_uniform_location('u_brightness');
        this._uDither = pipeline.get_uniform_location('u_dither');
        this._uOpacity = pipeline.get_uniform_location('u_opacity');
        this._uRadius = pipeline.get_uniform_location('u_radius');
        this._uAa = pipeline.get_uniform_location('u_aa');
        this._uCornersTop = pipeline.get_uniform_location('u_corners_top');
        this._uCornersBottom = pipeline.get_uniform_location('u_corners_bottom');
        this._uSizeX = pipeline.get_uniform_location('u_size_x');
        this._uSizeY = pipeline.get_uniform_location('u_size_y');
        this._uUvX = pipeline.get_uniform_location('u_uv_x');
        this._uUvY = pipeline.get_uniform_location('u_uv_y');
        this._uUvW = pipeline.get_uniform_location('u_uv_w');
        this._uUvH = pipeline.get_uniform_location('u_uv_h');
        this._uFadeStrength = pipeline.get_uniform_location('u_fade_strength');
        this._uFadeLeftActive = pipeline.get_uniform_location('u_fade_left_active');
        this._uFadeRightActive = pipeline.get_uniform_location('u_fade_right_active');
        this._uFadeLeftStart = pipeline.get_uniform_location('u_fade_left_start');
        this._uFadeLeftEnd = pipeline.get_uniform_location('u_fade_left_end');
        this._uFadeRightStart = pipeline.get_uniform_location('u_fade_right_start');
        this._uFadeRightEnd = pipeline.get_uniform_location('u_fade_right_end');
        return pipeline;
    }

    vfunc_paint_node(node, paintContext) {
        if (this._isTripped && this._isTripped())
            return;

        // Defer Level 2 circuit breaker out of paint_node so actors are never destroyed mid-paint.
        try {
            const opacity = this.get_paint_opacity() / 255.0;
            if (opacity <= 0.0 || !this._getSampleSource || !this._getSampleRect)
                return;

            const w = this.width;
            const h = this.height;
            if (w <= 0 || h <= 0)
                return;

            const sample = this._getSampleSource();
            if (!sample || !sample.texture)
                return;
            const tex = sample.texture;
            const isDelegated = Boolean(sample.delegated);

            const rect = this._getSampleRect(this, w, h);
            if (!rect)
                return;

            const drawX = rect.drawX ?? 0;
            const drawY = rect.drawY ?? 0;
            const drawW = rect.drawW ?? w;
            const drawH = rect.drawH ?? h;
            const sampleW = rect.winW ?? drawW;
            const sampleH = rect.winH ?? drawH;
            const cornerScale = rect.cornerScale ?? 1.0;

            const uv = computeXrayUvRect(rect.winX, rect.winY, sampleW, sampleH, rect.spaceW, rect.spaceH);
            if (!uv)
                return;

            const ctx = paintContext.get_framebuffer().get_context();
            const pipeline = this._ensurePipeline(ctx);
            if (this._boundTex !== tex) {
                pipeline.set_layer_texture(0, tex);
                this._boundTex = tex;
            }

            // Radius stays in logical stage pixels; ClutterStageView applies per-monitor scale.
            const pixelScale = Math.max(1.0, rect.monitorScale ?? this.get_resource_scale());
            const scaledRadius = (this._cornersTop || this._cornersBottom)
                ? Math.min(this._cornerRadius * cornerScale, drawW * 0.5, drawH * 0.5)
                : 0.0;
            const fade = this._edgeFade;

            pipeline.set_uniform_1f(this._uBrightness, isDelegated ? 1.0 : this._brightness);
            pipeline.set_uniform_1f(this._uDither, isDelegated ? 0.0 : 1.0);
            pipeline.set_uniform_1f(this._uOpacity, opacity);
            pipeline.set_uniform_1f(this._uRadius, scaledRadius);
            pipeline.set_uniform_1f(this._uAa, 0.75 / pixelScale);
            pipeline.set_uniform_1i(this._uCornersTop, this._cornersTop ? 1 : 0);
            pipeline.set_uniform_1i(this._uCornersBottom, this._cornersBottom ? 1 : 0);
            pipeline.set_uniform_1f(this._uSizeX, drawW);
            pipeline.set_uniform_1f(this._uSizeY, drawH);
            pipeline.set_uniform_1f(this._uUvX, uv.u1);
            pipeline.set_uniform_1f(this._uUvY, uv.v1);
            pipeline.set_uniform_1f(this._uUvW, uv.u2 - uv.u1);
            pipeline.set_uniform_1f(this._uUvH, uv.v2 - uv.v1);
            pipeline.set_uniform_1f(this._uFadeStrength, fade.strength);
            pipeline.set_uniform_1i(this._uFadeLeftActive, fade.leftActive ? 1 : 0);
            pipeline.set_uniform_1i(this._uFadeRightActive, fade.rightActive ? 1 : 0);
            pipeline.set_uniform_1f(this._uFadeLeftStart, fade.leftStart);
            pipeline.set_uniform_1f(this._uFadeLeftEnd, fade.leftEnd);
            pipeline.set_uniform_1f(this._uFadeRightStart, fade.rightStart);
            pipeline.set_uniform_1f(this._uFadeRightEnd, fade.rightEnd);

            const pipelineNode = new Clutter.PipelineNode(pipeline);
            pipelineNode.set_name('PapelWMXrayBackdrop');
            pipelineNode.add_texture_rectangle(
                getSharedBox(drawX, drawY, drawX + drawW, drawY + drawH),
                uv.u1, uv.v1, uv.u2, uv.v2
            );
            node.add_child(pipelineNode);
        } catch (error) {
            if (this._onTrip)
                this._onTrip(error, { deferred: true });
        }
    }
});

export function destroyBackdropActor(backdrop) {
    if (!backdrop)
        return;
    backdrop.disposeResources();
    const parent = backdrop.get_parent();
    if (parent)
        parent.remove_child(backdrop);
    backdrop.destroy();
}
