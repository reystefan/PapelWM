/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import {
    BMS_BLUR_ACTOR_NAME,
    BMS_MAX_DELEGATED_SLOTS_PER_SPACE,
    XRAY_CACHE_SCALE,
    clampCornerRadius,
    computeBlurBackdropSize,
    computeDelegatedCacheDimensions,
    computeDualKawasePasses,
    computeOverviewBackdropBox,
    computeXrayCacheDimensions,
    computeXrayUvRect,
    createBlurFallbackTracker,
    decodeBmsCornerMask,
    extractBlurEffectParams,
    formatFailureReason,
    hasNonDefaultPipelineEffects,
    normalizeEdgeFadeParams,
    resolveCornerConfig,
    shouldResyncOverviewEntry,
} from './blurCompatParams.js';
import {
    BMS_EXTENSION_UUID,
    BmsPipelineDelegate,
    inspectBmsPipelineDescriptor,
} from './bmsPipelineDelegate.js';

const BACKDROP_NAME = 'papelwm-blur-backdrop';
const CACHE_HOLDER_NAME = 'papelwm-xray-cache-holder';
const OVERVIEW_CACHE_HOLDER_NAME = 'papelwm-overview-xray-cache-holder';
const CACHE_CLONE_NAME = 'papelwm-xray-cache-clone';
const CACHE_EFFECT_NAME = 'papelwm-xray-cache-effect';
const PIPELINE_CAPTURE_ACTOR_NAME = 'papelwm-xray-pipeline-capture';
const PIPELINE_CLONE_NAME = 'papelwm-xray-pipeline-clone';
const PIPELINE_CAPTURE_EFFECT_NAME = 'papelwm-xray-pipeline-capture-effect';

const LEVEL1_NOTIFY_TITLE = 'PapelWM — Blur my Shell Fallback';
const LEVEL1_NOTIFY_BODY =
    'Advanced Blur my Shell pipeline effects could not be applied during animations. ' +
    'Switched to simplified mode (Dual Kawase blur and brightness) to avoid errors.';
const LEVEL2_NOTIFY_TITLE = 'PapelWM — Blur my Shell Disabled';
const LEVEL2_NOTIFY_BODY =
    'Blur my Shell compatibility was automatically disabled due to an error ' +
    'so PapelWM can continue working safely.';

const DOWNSAMPLE_DECLARATIONS = [
    'uniform float u_halfpixel_x;',
    'uniform float u_halfpixel_y;',
].join('\n');

const DOWNSAMPLE_CODE = [
    'vec2 uv = cogl_tex_coord_in[0].xy;',
    'vec2 hp = vec2(u_halfpixel_x, u_halfpixel_y);',
    'vec4 sum = texture2D(cogl_sampler0, uv) * 4.0;',
    'sum += texture2D(cogl_sampler0, uv - hp * 2.0);',
    'sum += texture2D(cogl_sampler0, uv + hp * 2.0);',
    'sum += texture2D(cogl_sampler0, uv + vec2(hp.x, -hp.y) * 2.0);',
    'sum += texture2D(cogl_sampler0, uv - vec2(hp.x, -hp.y) * 2.0);',
    'cogl_color_out = sum / 8.0;',
].join('\n');

const UPSAMPLE_DECLARATIONS = [
    'uniform float u_halfpixel_x;',
    'uniform float u_halfpixel_y;',
    'uniform float u_blend;',
].join('\n');

const UPSAMPLE_CODE = [
    'vec2 uv = cogl_tex_coord_in[0].xy;',
    'vec2 hp = vec2(u_halfpixel_x, u_halfpixel_y);',
    'vec4 sum = texture2D(cogl_sampler0, uv - hp);',
    'sum += texture2D(cogl_sampler0, uv + hp);',
    'sum += texture2D(cogl_sampler0, uv + vec2(hp.x, -hp.y));',
    'sum += texture2D(cogl_sampler0, uv - vec2(hp.x, -hp.y));',
    'vec4 color = sum / 4.0;',
    'if (u_blend < 1.0)',
    '    color = mix(texture2D(cogl_sampler1, uv), color, u_blend);',
    'cogl_color_out = color;',
].join('\n');

const XRAY_DECLARATIONS = [
    'uniform float u_brightness;',
    'uniform float u_dither;',
    'uniform float u_opacity;',
    'uniform float u_radius;',
    'uniform float u_aa;',
    'uniform int u_corners_top;',
    'uniform int u_corners_bottom;',
    'uniform float u_size_x;',
    'uniform float u_size_y;',
    'uniform float u_uv_x;',
    'uniform float u_uv_y;',
    'uniform float u_uv_w;',
    'uniform float u_uv_h;',
    'uniform float u_fade_strength;',
    'uniform int u_fade_left_active;',
    'uniform int u_fade_right_active;',
    'uniform float u_fade_left_start;',
    'uniform float u_fade_left_end;',
    'uniform float u_fade_right_start;',
    'uniform float u_fade_right_end;',
    'float papelwm_rounded_box_sdf(vec2 p, vec2 b, float r) {',
    '    vec2 q = abs(p) - b + vec2(r);',
    '    return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;',
    '}',
    'float papelwm_ign_dither(vec2 p) {',
    '    return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))) - 0.5;',
    '}',
].join('\n');

const XRAY_CODE = [
    'vec2 bg_uv = cogl_tex_coord_in[0].xy;',
    'vec2 local_uv = (bg_uv - vec2(u_uv_x, u_uv_y)) / vec2(u_uv_w, u_uv_h);',
    'vec2 pos = local_uv * vec2(u_size_x, u_size_y);',
    'vec4 color = texture2D(cogl_sampler0, bg_uv);',
    'color.rgb *= u_brightness;',
    'if (u_dither > 0.0)',
    '    color.rgb = clamp(color.rgb + papelwm_ign_dither(pos) * (1.5 / 255.0), 0.0, 1.0);',
    'float alpha = u_opacity;',
    'if (u_radius > 0.0 && (u_corners_top != 0 || u_corners_bottom != 0)) {',
    '    vec2 half_size = vec2(u_size_x, u_size_y) * 0.5;',
    '    vec2 point = pos - half_size;',
    '    int use_round = (point.y < 0.0) ? u_corners_top : u_corners_bottom;',
    '    float r = (use_round != 0) ? min(u_radius, min(half_size.x, half_size.y)) : 0.0;',
    '    float d = papelwm_rounded_box_sdf(point, half_size, r);',
    '    alpha *= 1.0 - smoothstep(-u_aa, u_aa, d);',
    '}',
    'if (u_fade_strength > 0.001) {',
    '    float ef = 1.0;',
    '    if (u_fade_left_active != 0) {',
    '        float span = max(u_fade_left_end - u_fade_left_start, 0.0001);',
    '        float t = clamp((local_uv.x - u_fade_left_start) / span, 0.0, 1.0);',
    '        ef = min(ef, t * t * (3.0 - 2.0 * t));',
    '    }',
    '    if (u_fade_right_active != 0) {',
    '        float span = max(u_fade_right_end - u_fade_right_start, 0.0001);',
    '        float t = clamp((u_fade_right_end - local_uv.x) / span, 0.0, 1.0);',
    '        ef = min(ef, t * t * (3.0 - 2.0 * t));',
    '    }',
    '    alpha *= mix(1.0, ef, u_fade_strength);',
    '}',
    'cogl_color_out = vec4(color.rgb * alpha, color.a * alpha);',
].join('\n');

let identityMatrix = null;
let sharedBox = null;
let sharedPoint1 = null;
let sharedPoint2 = null;
let downsampleSnippet = null;
let upsampleSnippet = null;
let xraySnippet = null;

function getIdentityMatrix() {
    if (!identityMatrix) {
        identityMatrix = new Graphene.Matrix();
        identityMatrix.init_identity();
    }
    return identityMatrix;
}

function getSharedBox(x1, y1, x2, y2) {
    if (!sharedBox)
        sharedBox = new Clutter.ActorBox();
    sharedBox.init(x1, y1, x2, y2);
    return sharedBox;
}

function getSharedPoint(slot, x, y) {
    if (slot === 1) {
        if (!sharedPoint1)
            sharedPoint1 = new Graphene.Point3D();
        sharedPoint1.init(x, y, 0);
        return sharedPoint1;
    }
    if (!sharedPoint2)
        sharedPoint2 = new Graphene.Point3D();
    sharedPoint2.init(x, y, 0);
    return sharedPoint2;
}

function getFragmentSnippet(key, declarations, code) {
    if (key === 'downsample' && downsampleSnippet)
        return downsampleSnippet;
    if (key === 'upsample' && upsampleSnippet)
        return upsampleSnippet;
    if (key === 'xray' && xraySnippet)
        return xraySnippet;

    const snippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, declarations, null);
    snippet.set_replace(code);

    if (key === 'downsample')
        downsampleSnippet = snippet;
    else if (key === 'upsample')
        upsampleSnippet = snippet;
    else
        xraySnippet = snippet;
    return snippet;
}

function clearSnippets() {
    downsampleSnippet = null;
    upsampleSnippet = null;
    xraySnippet = null;
}

function levelSize(size, level) {
    return Math.max(1, Math.ceil(size / 2 ** level));
}

function createRenderTarget(ctx, width, height) {
    const tex = Cogl.Texture2D.new_with_size(ctx, width, height);
    tex.set_components(Cogl.TextureComponents.RGBA);
    const fb = Cogl.Offscreen.new_with_texture(tex);
    try {
        tex.allocate();
        fb.allocate();
    } catch {
        return null;
    }

    const layerPipeline = Cogl.Pipeline.new(ctx);
    layerPipeline.set_layer_texture(0, tex);
    return { tex, fb, layerPipeline, width, height };
}

function configurePassTarget(target, logicalW, logicalH) {
    target.fb.set_viewport(0, 0, target.width, target.height);
    target.fb.orthographic(0, 0, logicalW, logicalH, -1, 1);
    target.fb.set_modelview_matrix(getIdentityMatrix());
}

function createPassPipeline(ctx, sourceTex, snippetKey, declarations, code, originalTex = null) {
    const pipeline = Cogl.Pipeline.new(ctx);
    pipeline.set_layer_texture(0, sourceTex);
    pipeline.set_layer_filters(0, Cogl.PipelineFilter.LINEAR, Cogl.PipelineFilter.LINEAR);
    pipeline.set_layer_wrap_mode_s(0, Cogl.PipelineWrapMode.CLAMP_TO_EDGE);
    pipeline.set_layer_wrap_mode_t(0, Cogl.PipelineWrapMode.CLAMP_TO_EDGE);

    if (originalTex) {
        pipeline.set_layer_texture(1, originalTex);
        pipeline.set_layer_filters(1, Cogl.PipelineFilter.LINEAR, Cogl.PipelineFilter.LINEAR);
        pipeline.set_layer_wrap_mode_s(1, Cogl.PipelineWrapMode.CLAMP_TO_EDGE);
        pipeline.set_layer_wrap_mode_t(1, Cogl.PipelineWrapMode.CLAMP_TO_EDGE);
    }

    pipeline.add_snippet(getFragmentSnippet(snippetKey, declarations, code));
    return pipeline;
}

function addPassNode(parent, target, pipeline, name) {
    configurePassTarget(target, target.width, target.height);
    const layerNode = Clutter.LayerNode.new_to_framebuffer(target.fb, target.layerPipeline);
    layerNode.set_name(name);
    parent.add_child(layerNode);

    const pipelineNode = new Clutter.PipelineNode(pipeline);
    pipelineNode.set_name(`${name} quad`);
    pipelineNode.add_texture_rectangle(
        getSharedBox(0, 0, target.width, target.height),
        0, 0, 1, 1
    );
    layerNode.add_child(pipelineNode);
}

/**
 * Captures a Space's wallpaper once into a 1/4x Cogl.Texture2D and runs Dual Kawase
 * blur passes offscreen without painting onto the stage. Clean frames return early.
 */
const XrayCacheEffect = GObject.registerClass({
    GTypeName: 'PapelWMXrayCacheEffect',
}, class XrayCacheEffect extends Clutter.Effect {
    constructor() {
        super();
        this._radius = 0;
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

    setRadius(radius) {
        const { passes, blend } = computeDualKawasePasses(radius, XRAY_CACHE_SCALE);
        if (this._radius === radius && this._passes === passes && this._blend === blend)
            return;
        this._radius = radius;
        this._passes = passes;
        this._blend = blend;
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
        if (fallbackTracker.isTripped())
            return;

        try {
            const actor = this.get_actor();
            if (!actor || actor.width <= 0 || actor.height <= 0)
                return;

            const dims = computeXrayCacheDimensions(actor.width, actor.height, XRAY_CACHE_SCALE);
            if (!dims)
                return;

            const ctx = paintContext.get_framebuffer().get_context();
            if (!this._ensureTargets(ctx, dims.width, dims.height, this._passes)) {
                tripBlurCompat('xray-cache-allocation-failed', { deferred: true });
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
            tripBlurCompat(error, { deferred: true });
        }
    }
});

/**
 * Captures an actor carrying a delegated Blur my Shell pipeline into a 1:1
 * HiDPI Cogl.Texture2D without painting onto the stage. Clean frames return early.
 */
const PipelineCaptureEffect = GObject.registerClass({
    GTypeName: 'PapelWMPipelineCaptureEffect',
}, class PipelineCaptureEffect extends Clutter.Effect {
    constructor() {
        super();
        this._ctx = null;
        this._width = 0;
        this._height = 0;
        this._valid = false;
        this._target = null;
        this._failed = false;
        this._onFailure = null;
    }

    setOnFailure(callback) {
        this._onFailure = typeof callback === 'function' ? callback : null;
    }

    hasFailed() {
        return this._failed;
    }

    _markFailed(reason) {
        if (this._failed)
            return;
        this._failed = true;
        this._valid = false;
        this._onFailure?.(reason);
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
        if (this._failed || fallbackTracker.isTripped())
            return;

        try {
            const actor = this.get_actor();
            if (!actor || actor.width <= 0 || actor.height <= 0)
                return;

            const dims = computeDelegatedCacheDimensions(
                actor.width,
                actor.height,
                actor.get_resource_scale()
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
const XrayBackdrop = GObject.registerClass({
    GTypeName: 'PapelWMXrayBackdrop',
}, class XrayBackdrop extends Clutter.Actor {
    constructor(params = {}) {
        const { getSampleSource = null, getSampleRect = null, ...actorParams } = params;
        super(actorParams);
        this._getSampleSource = getSampleSource;
        this._getSampleRect = getSampleRect;
        this._brightness = 1.0;
        this._cornerRadius = 0;
        this._cornersTop = false;
        this._cornersBottom = false;
        this._edgeFade = normalizeEdgeFadeParams(null);

        this._pipeline = null;
        this._pipelineCtx = null;
        this._boundTex = null;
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
        if (fallbackTracker.isTripped())
            return;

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

            const stage = this.get_stage();
            const themeScale = stage ? St.ThemeContext.get_for_stage(stage).scale_factor : 1.0;
            const resourceScale = Math.max(1.0, this.get_resource_scale());
            const scaledRadius = (this._cornersTop || this._cornersBottom)
                ? Math.min(this._cornerRadius * themeScale * cornerScale, drawW * 0.5, drawH * 0.5)
                : 0.0;
            const fade = this._edgeFade;

            pipeline.set_uniform_1f(this._uBrightness, isDelegated ? 1.0 : this._brightness);
            pipeline.set_uniform_1f(this._uDither, isDelegated ? 0.0 : 1.0);
            pipeline.set_uniform_1f(this._uOpacity, opacity);
            pipeline.set_uniform_1f(this._uRadius, scaledRadius);
            pipeline.set_uniform_1f(this._uAa, 0.75 / resourceScale);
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
            tripBlurCompat(error, { deferred: true });
        }
    }
});

const fallbackTracker = createBlurFallbackTracker();
let host = null;
let enabled = false;
let gsettings = null;
let gsettingsSignalIds = [];
let tiledBackdrops = null;
let floatingBackdrops = null;
let overviewBackdrops = null;
let overviewEdgeFades = null;
let spaceCaches = null;
let overviewCaches = null;
let suppressedBlurActors = null;
let overviewShowingId = 0;
let overviewHiddenId = 0;
let extensionStateChangedId = 0;
let pendingTripLaterId = 0;
let pendingLevel1LaterId = 0;
let pendingLevel1Fallbacks = null;
let pendingOverviewSyncLaterId = 0;
let pendingOverviewWorkspaces = null;
let pendingOverviewScanAll = false;
let settingCompatFromTrip = false;

function sendNotification(title, body) {
    try {
        Main.notify(title, body);
    } catch (error) {
        console.warn(`PapelWM: failed to show Blur my Shell notification: ${formatFailureReason(error)}`);
    }
}

function notifyLevel1Fallback(pipelineId, _reason) {
    if (!enabled || fallbackTracker.isTripped())
        return;
    if (fallbackTracker.recordLevel1Failure(pipelineId))
        sendNotification(LEVEL1_NOTIFY_TITLE, LEVEL1_NOTIFY_BODY);
}

function cancelDeferredWork() {
    if (pendingTripLaterId) {
        global.compositor.get_laters().remove(pendingTripLaterId);
        pendingTripLaterId = 0;
    }
    if (pendingLevel1LaterId) {
        global.compositor.get_laters().remove(pendingLevel1LaterId);
        pendingLevel1LaterId = 0;
    }
    if (pendingOverviewSyncLaterId) {
        global.compositor.get_laters().remove(pendingOverviewSyncLaterId);
        pendingOverviewSyncLaterId = 0;
    }
    pendingLevel1Fallbacks?.clear();
    pendingOverviewWorkspaces?.clear();
    pendingOverviewScanAll = false;
}

function getCacheMapForOwner(cacheOwner) {
    if (!cacheOwner)
        return null;
    return cacheOwner.kind === 'overview' ? overviewCaches : spaceCaches;
}

function redrawBackdropsForSpace(space) {
    if (tiledBackdrops) {
        for (const entry of tiledBackdrops.values()) {
            if (entry.space === space && entry.backdrop)
                entry.backdrop.queue_redraw();
        }
    }
    if (floatingBackdrops) {
        for (const entry of floatingBackdrops) {
            if (entry.space === space && entry.backdrop)
                entry.backdrop.queue_redraw();
        }
    }
}

function redrawBackdropsForOwner(cacheOwner) {
    if (!cacheOwner)
        return;
    if (cacheOwner.kind === 'overview') {
        if (overviewBackdrops) {
            for (const entry of overviewBackdrops.values()) {
                if (entry.monitorIndex === cacheOwner.key && entry.backdrop)
                    entry.backdrop.queue_redraw();
            }
        }
        return;
    }
    redrawBackdropsForSpace(cacheOwner.key);
}

function flushPendingLevel1Fallbacks() {
    pendingLevel1LaterId = 0;
    if (!enabled || fallbackTracker.isTripped() || !pendingLevel1Fallbacks) {
        pendingLevel1Fallbacks?.clear();
        return GLib.SOURCE_REMOVE;
    }

    const batches = [...pendingLevel1Fallbacks.values()];
    pendingLevel1Fallbacks.clear();
    for (const byPipeline of batches) {
        for (const { cacheOwner, cache, pipelineId, descriptor, reason } of byPipeline.values()) {
            const cacheMap = getCacheMapForOwner(cacheOwner);
            if (cacheMap?.get(cacheOwner.key) !== cache)
                continue;
            const slot = cache.delegatedSlots.get(pipelineId);
            const fallbackRadius = slot?.fallbackRadius ?? 0;
            cache.failedPipelineIds.set(pipelineId, descriptor ?? null);
            destroyDelegatedSlot(cache, pipelineId);
            ensureFallbackCache(cache, fallbackRadius);
            redrawBackdropsForOwner(cacheOwner);
            notifyLevel1Fallback(pipelineId, reason);
        }
    }

    return GLib.SOURCE_REMOVE;
}

function scheduleLevel1SlotFallback(cacheOwner, cache, pipelineId, descriptor, reason) {
    if (!enabled || fallbackTracker.isTripped() || !pendingLevel1Fallbacks)
        return;

    let byPipeline = pendingLevel1Fallbacks.get(cache);
    if (!byPipeline) {
        byPipeline = new Map();
        pendingLevel1Fallbacks.set(cache, byPipeline);
    }
    byPipeline.set(pipelineId, {
        cacheOwner,
        cache,
        pipelineId,
        descriptor,
        reason,
    });
    if (!pendingLevel1LaterId) {
        pendingLevel1LaterId = global.compositor.get_laters().add(
            Meta.LaterType.IDLE,
            () => flushPendingLevel1Fallbacks()
        );
    }
}

function executeTripTeardown(shouldNotify) {
    if (!enabled)
        return;

    cancelDeferredWork();

    destroyAllBackdrops();
    overviewEdgeFades?.clear();
    destroyAllSpaceCaches();
    destroyAllOverviewCaches();

    if (gsettings) {
        settingCompatFromTrip = true;
        try {
            gsettings.set_boolean('blur-my-shell-compat-failed', true);
            if (gsettings.get_boolean('blur-my-shell-compat'))
                gsettings.set_boolean('blur-my-shell-compat', false);
        } finally {
            settingCompatFromTrip = false;
        }
    }

    if (shouldNotify)
        sendNotification(LEVEL2_NOTIFY_TITLE, LEVEL2_NOTIFY_BODY);
}

function tripBlurCompat(reason, { deferred = false } = {}) {
    if (!enabled)
        return;

    const trip = fallbackTracker.tripLevel2(reason);
    if (!trip.newlyTripped)
        return;

    console.warn(`PapelWM: disabling Blur my Shell compatibility after error: ${trip.reason}`);
    if (deferred) {
        if (!pendingTripLaterId) {
            pendingTripLaterId = global.compositor.get_laters().add(
                Meta.LaterType.IDLE,
                () => {
                    pendingTripLaterId = 0;
                    executeTripTeardown(trip.shouldNotify);
                    return GLib.SOURCE_REMOVE;
                }
            );
        }
        return;
    }

    executeTripTeardown(trip.shouldNotify);
}

/**
 * Inject runtime host lookups from `extension.js` to keep `core/` acyclic.
 * @param {{
 *   getSpaceForWindow: (metaWindow: Meta.Window) => object | null,
 *   getActiveSpaceForMonitor: (monitorIndex: number) => object | null,
 * } | null} newHost
 */
export function setHost(newHost) {
    host = newHost;
}

function getEffectiveCornerConfig(detectedCorners) {
    return resolveCornerConfig({
        autoCornerRadius: Boolean(Settings.prefs?.blur_my_shell_auto_corner_radius ?? true),
        manualCornerRadius: Settings.prefs?.blur_my_shell_corner_radius ?? 0,
        detectedCorners,
    });
}

function extractBmsCornerMetadata(source) {
    if (!source)
        return null;

    const rawRadius = typeof source.cornerRadius === 'number'
        ? source.cornerRadius
        : (typeof source.getRadius === 'function' ? source.getRadius() : null);
    if (typeof rawRadius !== 'number')
        return null;

    const rawMask = typeof source.getCorners === 'function' ? source.getCorners() : undefined;
    const { cornersTop, cornersBottom } = decodeBmsCornerMask(rawMask);
    return {
        radius: clampCornerRadius(rawRadius),
        cornersTop,
        cornersBottom,
        straightCorners: Boolean(source.straightCorners),
    };
}

function inspectWindowBlur(metaWindow) {
    if (!isEnabled() || !metaWindow)
        return null;

    try {
        const actor = metaWindow.get_compositor_private();
        if (!actor || actor.is_destroyed())
            return null;

        const suppressed = suppressedBlurActors?.get(metaWindow)?.blurActor ?? null;
        const extractOpts = {
            backgroundMode: Shell.BlurMode.BACKGROUND,
            isShellBlurEffect: effect => effect instanceof Shell.BlurEffect,
        };

        const children = actor.get_children();
        for (const child of children) {
            const isSuppressed = child === suppressed;
            if (!isSuppressed && (!child.visible || (child.opacity <= 0 && !child.get_transition('opacity'))))
                continue;

            if (child.name === BMS_BLUR_ACTOR_NAME || child === metaWindow.blur_actor) {
                const bmsPipeline = metaWindow.bg_manager?._bms_pipeline ?? null;
                if (bmsPipeline?.pipeline) {
                    const rawId = bmsPipeline.pipeline.pipeline_id ?? bmsPipeline.pipelineId ?? null;
                    const effects = bmsPipeline.pipeline.effects;
                    const pipelineResult = inspectBmsPipelineDescriptor(rawId);
                    const found = extractBlurEffectParams(effects, extractOpts);
                    let delegationFailureReason = null;
                    let shouldDelegate = false;
                    let resolvedPipelineId = rawId ?? null;
                    if (pipelineResult.ok) {
                        resolvedPipelineId = pipelineResult.pipelineId;
                        shouldDelegate = Boolean(pipelineResult.classification.shouldDelegate);
                    } else if (pipelineResult.reason !== 'invalid-pipeline-id' &&
                        hasNonDefaultPipelineEffects(rawId, effects, found)) {
                        delegationFailureReason = pipelineResult.reason;
                    }
                    const hasAnyPipelineEffect = pipelineResult.ok && pipelineResult.classification.hasAnyEffect;
                    if (found || hasAnyPipelineEffect ||
                        (delegationFailureReason && Array.isArray(effects) && effects.length > 0)) {
                        return {
                            radius: found?.radius ?? 0,
                            brightness: found?.brightness ?? 1.0,
                            corners: extractBmsCornerMetadata(bmsPipeline) ?? found?.corners ?? null,
                            blurActor: child,
                            isDynamic: true,
                            pipelineId: resolvedPipelineId,
                            shouldDelegate,
                            delegationFailureReason,
                        };
                    }
                }

                const staticPipeline = child.background?.pipeline ?? child.own?.pipeline ?? null;
                const staticRawId = child.pipelineId ?? staticPipeline?.pipeline_id ?? null;
                if (staticPipeline || staticRawId) {
                    const effects = staticPipeline?.effects ?? null;
                    const pipelineResult = inspectBmsPipelineDescriptor(staticRawId);
                    const found = staticPipeline
                        ? extractBlurEffectParams(effects, extractOpts)
                        : null;
                    let delegationFailureReason = null;
                    let shouldDelegate = false;
                    let resolvedPipelineId = staticRawId ?? null;
                    if (pipelineResult.ok) {
                        resolvedPipelineId = pipelineResult.pipelineId;
                        shouldDelegate = Boolean(pipelineResult.classification.shouldDelegate);
                    } else if (pipelineResult.reason !== 'invalid-pipeline-id' &&
                        hasNonDefaultPipelineEffects(staticRawId, effects, found)) {
                        delegationFailureReason = pipelineResult.reason;
                    }
                    const hasAnyPipelineEffect = pipelineResult.ok && pipelineResult.classification.hasAnyEffect;
                    if (found || hasAnyPipelineEffect ||
                        (delegationFailureReason && Array.isArray(effects) && effects.length > 0)) {
                        return {
                            radius: found?.radius ?? 0,
                            brightness: found?.brightness ?? 1.0,
                            corners: extractBmsCornerMetadata(child) ?? found?.corners ?? null,
                            blurActor: child,
                            isDynamic: false,
                            pipelineId: resolvedPipelineId,
                            shouldDelegate,
                            delegationFailureReason,
                        };
                    }
                }

                const contentEffects = child.first_child?.get_effects();
                const foundNested = extractBlurEffectParams(contentEffects, extractOpts);
                if (foundNested) {
                    return {
                        radius: foundNested.radius,
                        brightness: foundNested.brightness,
                        corners: foundNested.corners ?? extractBmsCornerMetadata(child),
                        blurActor: child,
                        isDynamic: true,
                        pipelineId: null,
                        shouldDelegate: false,
                        delegationFailureReason: null,
                    };
                }
            }

            const foundLegacy = extractBlurEffectParams(child.get_effects(), extractOpts);
            if (foundLegacy) {
                return {
                    radius: foundLegacy.radius,
                    brightness: foundLegacy.brightness,
                    corners: foundLegacy.corners,
                    blurActor: child,
                    isDynamic: true,
                    pipelineId: null,
                    shouldDelegate: false,
                    delegationFailureReason: null,
                };
            }
        }

        return null;
    } catch (error) {
        tripBlurCompat(error);
        return null;
    }
}

function suppressBmsBlurActor(metaWindow, blurActor) {
    if (!suppressedBlurActors || !metaWindow || !blurActor)
        return false;

    try {
        const existing = suppressedBlurActors.get(metaWindow);
        if (existing) {
            if (existing.blurActor === blurActor) {
                if (blurActor.visible)
                    blurActor.hide();
                return true;
            }
            restoreBmsBlurActor(metaWindow);
        }

        const entry = { blurActor, visibleId: 0, destroyId: 0 };
        // Keep BMS blur hidden if reconcile_window_visibility() runs on focus change mid-animation.
        entry.visibleId = blurActor.connect('notify::visible', () => {
            if (fallbackTracker.isTripped())
                return;
            try {
                if (blurActor.visible && suppressedBlurActors?.get(metaWindow) === entry)
                    blurActor.hide();
            } catch (error) {
                tripBlurCompat(error);
            }
        });
        entry.destroyId = blurActor.connect('destroy', () => {
            entry.visibleId = 0;
            entry.destroyId = 0;
            if (suppressedBlurActors?.get(metaWindow) === entry)
                suppressedBlurActors.delete(metaWindow);
        });
        suppressedBlurActors.set(metaWindow, entry);
        blurActor.hide();
        return true;
    } catch (error) {
        tripBlurCompat(error);
        return false;
    }
}

function restoreBmsBlurActor(metaWindow) {
    const entry = suppressedBlurActors?.get(metaWindow);
    if (!entry)
        return;

    suppressedBlurActors.delete(metaWindow);
    try {
        if (entry.visibleId)
            entry.blurActor.disconnect(entry.visibleId);
        if (entry.destroyId)
            entry.blurActor.disconnect(entry.destroyId);
        if (!entry.blurActor.get_parent())
            return;

        const bmsApps = global.blur_my_shell?._applications_blur;
        if (bmsApps?.enabled &&
            metaWindow.blur_actor === entry.blurActor &&
            typeof bmsApps.reconcile_window_visibility === 'function') {
            try {
                bmsApps.reconcile_window_visibility(metaWindow);
            } catch (reconcileError) {
                try {
                    entry.blurActor.show();
                } catch {
                    // Best-effort fallback if the actor was already disposed.
                }
                tripBlurCompat(reconcileError);
            }
        } else {
            entry.blurActor.show();
        }
    } catch (error) {
        tripBlurCompat(error);
    }
}

function restoreAllSuppressedBlurActors() {
    if (!suppressedBlurActors)
        return;
    for (const metaWindow of [...suppressedBlurActors.keys()])
        restoreBmsBlurActor(metaWindow);
    suppressedBlurActors.clear();
}

function ensureFallbackCache(cache, radius) {
    if (!cache || !cache.holder || !cache.sourceBg)
        return null;

    if (!cache.fallback) {
        const w = Math.max(1, cache.holder.width);
        const h = Math.max(1, cache.holder.height);
        const effect = new XrayCacheEffect();
        effect.setRadius(radius);

        const clone = new Clutter.Clone({
            name: CACHE_CLONE_NAME,
            source: cache.sourceBg,
            x: 0,
            y: 0,
            width: w,
            height: h,
            reactive: false,
        });
        clone.add_effect_with_name(CACHE_EFFECT_NAME, effect);
        cache.holder.add_child(clone);
        cache.fallback = { clone, effect };
    } else {
        cache.fallback.effect.setRadius(radius);
        if (!cache.fallback.effect.getOutputTexture()) {
            cache.fallback.effect.invalidate();
            cache.fallback.clone.queue_redraw();
        }
    }

    return cache.fallback;
}

function destroyDelegatedSlot(cache, pipelineId) {
    const slot = cache?.delegatedSlots?.get(pipelineId);
    if (!slot)
        return;

    cache.delegatedSlots.delete(pipelineId);
    slot.delegate.destroy();
    slot.captureEffect.disposeResources();
    const parent = slot.captureActor.get_parent();
    if (parent)
        parent.remove_child(slot.captureActor);
    slot.captureActor.destroy();
}

function destroyAllDelegatedSlots(cache) {
    if (!cache?.delegatedSlots)
        return;
    for (const pipelineId of [...cache.delegatedSlots.keys()])
        destroyDelegatedSlot(cache, pipelineId);
    cache.delegatedSlots.clear();
    cache.failedPipelineIds.clear();
}

function teardownAllDelegatedSlots() {
    if (spaceCaches) {
        for (const cache of spaceCaches.values())
            destroyAllDelegatedSlots(cache);
    }
    if (overviewCaches) {
        for (const cache of overviewCaches.values())
            destroyAllDelegatedSlots(cache);
    }
}

function ensureDelegatedSlot(cacheOwner, cache, pipelineId, fallbackRadius) {
    if (!cache || !cache.holder || !cache.sourceBg || !pipelineId)
        return null;

    const existing = cache.delegatedSlots.get(pipelineId);
    if (existing) {
        existing.fallbackRadius = fallbackRadius;
        cache.delegatedSlots.delete(pipelineId);
        cache.delegatedSlots.set(pipelineId, existing);
        if (!existing.captureEffect.getOutputTexture()) {
            existing.captureEffect.invalidate();
            existing.captureActor.queue_redraw();
        }
        return existing;
    }

    const inspected = inspectBmsPipelineDescriptor(pipelineId);
    if (!inspected.ok) {
        cache.failedPipelineIds.set(pipelineId, null);
        notifyLevel1Fallback(pipelineId, inspected.reason);
        return null;
    }
    if (!inspected.classification.shouldDelegate)
        return null;

    if (cache.failedPipelineIds.has(pipelineId)) {
        const failedDesc = cache.failedPipelineIds.get(pipelineId);
        if (failedDesc === inspected.descriptor)
            return null;
        cache.failedPipelineIds.delete(pipelineId);
    }

    if (cache.delegatedSlots.size >= BMS_MAX_DELEGATED_SLOTS_PER_SPACE) {
        const oldestId = cache.delegatedSlots.keys().next().value;
        if (oldestId !== undefined)
            destroyDelegatedSlot(cache, oldestId);
    }

    const w = Math.max(1, cache.holder.width);
    const h = Math.max(1, cache.holder.height);
    const captureActor = new Clutter.Actor({
        name: PIPELINE_CAPTURE_ACTOR_NAME,
        x: 0,
        y: 0,
        width: w,
        height: h,
        reactive: false,
    });
    const pipelineClone = new Clutter.Clone({
        name: PIPELINE_CLONE_NAME,
        source: cache.sourceBg,
        x: 0,
        y: 0,
        width: w,
        height: h,
        reactive: false,
    });
    const captureEffect = new PipelineCaptureEffect();
    captureEffect.setOnFailure(reason => {
        scheduleLevel1SlotFallback(cacheOwner, cache, pipelineId, inspected.descriptor, reason);
    });
    captureActor.add_child(pipelineClone);
    captureActor.add_effect_with_name(PIPELINE_CAPTURE_EFFECT_NAME, captureEffect);
    cache.holder.add_child(captureActor);

    let slot = null;
    const delegate = new BmsPipelineDelegate(
        inspected.pipelineId,
        pipelineClone,
        ({ fallbackToDualKawase, isFailure, reason }) => {
            if (!slot)
                return;
            if (fallbackToDualKawase) {
                if (cache.delegatedSlots.get(pipelineId) === slot) {
                    const radius = slot.fallbackRadius ?? 0;
                    if (isFailure) {
                        const currentInspected = inspectBmsPipelineDescriptor(pipelineId);
                        const currentDesc = currentInspected.ok ? currentInspected.descriptor : null;
                        cache.failedPipelineIds.set(pipelineId, currentDesc);
                    }
                    destroyDelegatedSlot(cache, pipelineId);
                    ensureFallbackCache(cache, radius);
                    redrawBackdropsForOwner(cacheOwner);
                    if (isFailure)
                        notifyLevel1Fallback(pipelineId, reason);
                }
                return;
            }
            slot.captureEffect.invalidate();
            slot.captureActor.queue_redraw();
        }
    );

    if (!delegate.isActive || delegate.needsFallback) {
        const failureReason = delegate.failureReason;
        delegate.destroy();
        captureEffect.disposeResources();
        cache.holder.remove_child(captureActor);
        captureActor.destroy();
        cache.failedPipelineIds.set(pipelineId, inspected.descriptor);
        if (failureReason)
            notifyLevel1Fallback(pipelineId, failureReason);
        return null;
    }

    slot = {
        pipelineId,
        fallbackRadius,
        captureActor,
        pipelineClone,
        captureEffect,
        delegate,
    };
    cache.delegatedSlots.set(pipelineId, slot);
    captureEffect.invalidate();
    captureActor.queue_redraw();
    return slot;
}

function ensureSpaceCache(
    space,
    radius,
    pipelineId = null,
    shouldDelegate = false,
    delegationFailureReason = null
) {
    if (!spaceCaches || !space || !space.actor || !space.metaBackground || !space.monitor)
        return null;

    let cache = spaceCaches.get(space);
    if (!cache) {
        const holder = new Clutter.Actor({
            name: CACHE_HOLDER_NAME,
            x: 0,
            y: 0,
            width: Math.max(1, space.width || space.monitor.width),
            height: Math.max(1, space.height || space.monitor.height),
            reactive: false,
        });

        const sourceBg = new Meta.BackgroundActor({
            monitor: space.monitor.index,
            meta_display: global.display,
            opacity: 0,
            reactive: false,
        });
        sourceBg.set_size(holder.width, holder.height);
        sourceBg.content.set({ background: space.metaBackground });
        holder.add_child(sourceBg);

        if (space.background && space.background.get_parent() === space.actor)
            space.actor.insert_child_above(holder, space.background);
        else
            space.actor.insert_child_at_index(holder, 0);

        cache = {
            holder,
            sourceBg,
            fallback: null,
            delegatedSlots: new Map(),
            failedPipelineIds: new Map(),
            monitorIndex: space.monitor.index,
            destroyId: 0,
        };
        cache.destroyId = holder.connect('destroy', () => {
            cache.destroyId = 0;
            destroyAllDelegatedSlots(cache);
            cache.fallback?.effect.disposeResources();
            if (spaceCaches?.get(space) === cache)
                spaceCaches.delete(space);
        });
        spaceCaches.set(space, cache);
    }

    if (delegationFailureReason) {
        notifyLevel1Fallback(pipelineId, delegationFailureReason);
        ensureFallbackCache(cache, radius);
        return cache;
    }

    if (shouldDelegate && pipelineId) {
        const slot = ensureDelegatedSlot({ kind: 'space', key: space }, cache, pipelineId, radius);
        if (slot)
            return cache;
    }

    ensureFallbackCache(cache, radius);
    return cache;
}

function getCacheSample(cache, entry) {
    if (!cache || !entry)
        return null;

    if (entry.shouldDelegate && entry.pipelineId) {
        const slot = cache.delegatedSlots.get(entry.pipelineId);
        if (slot && slot.delegate.isActive && !slot.captureEffect.hasFailed()) {
            const tex = slot.captureEffect.getOutputTexture();
            return tex ? { texture: tex, delegated: true } : null;
        }
    }

    const tex = cache.fallback ? cache.fallback.effect.getOutputTexture() : null;
    return tex ? { texture: tex, delegated: false } : null;
}

function getSpaceCacheSample(space, entry) {
    if (!space || !entry)
        return null;
    return getCacheSample(spaceCaches?.get(space), entry);
}

function invalidateCacheActors(cache) {
    if (cache.fallback) {
        cache.fallback.effect.invalidate();
        cache.fallback.clone.queue_redraw();
    }
    for (const slot of cache.delegatedSlots.values()) {
        slot.captureEffect.invalidate();
        slot.captureActor.queue_redraw();
    }
}

function ensureOverviewCache(
    monitorIndex,
    sourceMetaBackground,
    radius,
    pipelineId = null,
    shouldDelegate = false,
    delegationFailureReason = null
) {
    if (!overviewCaches || !sourceMetaBackground)
        return null;

    const monitor = Main.layoutManager.monitors[monitorIndex];
    if (!monitor)
        return null;

    const w = Math.max(1, monitor.width);
    const h = Math.max(1, monitor.height);
    let cache = overviewCaches.get(monitorIndex);

    if (!cache) {
        const overviewGroup = Main.layoutManager.overviewGroup;
        if (!overviewGroup)
            return null;

        const holder = new Clutter.Actor({
            name: OVERVIEW_CACHE_HOLDER_NAME,
            x: monitor.x,
            y: monitor.y,
            width: w,
            height: h,
            reactive: false,
        });
        Shell.util_set_hidden_from_pick(holder, true);

        const sourceBg = new Meta.BackgroundActor({
            monitor: monitorIndex,
            meta_display: global.display,
            opacity: 0,
            reactive: false,
        });
        sourceBg.set_size(w, h);
        sourceBg.content.set({ background: sourceMetaBackground });
        holder.add_child(sourceBg);

        const overviewActor = Main.overview._overview;
        if (overviewActor && overviewActor.get_parent() === overviewGroup)
            overviewGroup.insert_child_below(holder, overviewActor);
        else
            overviewGroup.insert_child_at_index(holder, 0);

        cache = {
            holder,
            sourceBg,
            fallback: null,
            delegatedSlots: new Map(),
            failedPipelineIds: new Map(),
            monitorIndex,
            destroyId: 0,
        };
        cache.destroyId = holder.connect('destroy', () => {
            cache.destroyId = 0;
            destroyAllDelegatedSlots(cache);
            cache.fallback?.effect.disposeResources();
            if (overviewCaches?.get(monitorIndex) === cache)
                overviewCaches.delete(monitorIndex);
        });
        overviewCaches.set(monitorIndex, cache);
    } else {
        let changed = false;
        if (cache.holder.x !== monitor.x || cache.holder.y !== monitor.y)
            cache.holder.set_position(monitor.x, monitor.y);
        if (cache.holder.width !== w || cache.holder.height !== h) {
            cache.holder.set_size(w, h);
            cache.sourceBg.set_size(w, h);
            if (cache.fallback)
                cache.fallback.clone.set_size(w, h);
            for (const slot of cache.delegatedSlots.values()) {
                slot.captureActor.set_size(w, h);
                slot.pipelineClone.set_size(w, h);
            }
            changed = true;
        }
        if (cache.sourceBg.content.background !== sourceMetaBackground) {
            cache.sourceBg.content.set({ background: sourceMetaBackground });
            changed = true;
        }
        if (changed)
            invalidateCacheActors(cache);
    }

    if (delegationFailureReason) {
        notifyLevel1Fallback(pipelineId, delegationFailureReason);
        ensureFallbackCache(cache, radius);
        return cache;
    }

    if (shouldDelegate && pipelineId) {
        const slot = ensureDelegatedSlot({ kind: 'overview', key: monitorIndex }, cache, pipelineId, radius);
        if (slot)
            return cache;
    }

    ensureFallbackCache(cache, radius);
    return cache;
}

function destroyOverviewCache(monitorIndex) {
    const cache = overviewCaches?.get(monitorIndex);
    if (!cache)
        return;
    overviewCaches.delete(monitorIndex);
    if (cache.destroyId) {
        cache.holder.disconnect(cache.destroyId);
        cache.destroyId = 0;
    }
    destroyAllDelegatedSlots(cache);
    cache.fallback?.effect.disposeResources();
    const parent = cache.holder.get_parent();
    if (parent)
        parent.remove_child(cache.holder);
    cache.holder.destroy();
}

function destroyAllOverviewCaches() {
    if (!overviewCaches)
        return;
    for (const monitorIndex of [...overviewCaches.keys()])
        destroyOverviewCache(monitorIndex);
    overviewCaches.clear();
}

function isBmsBlurOnOverviewDisabled() {
    const bmsApps = global.blur_my_shell?._applications_blur;
    return Boolean(bmsApps?.enabled && bmsApps.settings?.applications?.BLUR_ON_OVERVIEW === false);
}

function hasOtherOverviewBackdropForWindow(metaWindow, excludePreview) {
    if (!overviewBackdrops)
        return false;
    for (const [preview, entry] of overviewBackdrops) {
        if (preview !== excludePreview && entry.metaWindow === metaWindow)
            return true;
    }
    return false;
}

function destroyOverviewBackdrop(preview, { restoreBms = true } = {}) {
    const entry = overviewBackdrops?.get(preview);
    if (!entry)
        return;
    overviewBackdrops.delete(preview);

    if (entry.previewDestroyId && preview) {
        preview.disconnect(entry.previewDestroyId);
        entry.previewDestroyId = 0;
    }
    entry.scaleXBinding?.unbind();
    entry.scaleXBinding = null;
    entry.scaleYBinding?.unbind();
    entry.scaleYBinding = null;

    const backdrop = entry.backdrop;
    entry.backdrop = null;
    if (backdrop) {
        backdrop.disposeResources();
        const parent = backdrop.get_parent();
        if (parent)
            parent.remove_child(backdrop);
        backdrop.destroy();
    }

    if (restoreBms && entry.metaWindow && !hasOtherOverviewBackdropForWindow(entry.metaWindow, preview))
        restoreBmsBlurActor(entry.metaWindow);
}

function destroyAllOverviewBackdrops({ restoreBms = true } = {}) {
    if (!overviewBackdrops)
        return;
    for (const preview of [...overviewBackdrops.keys()])
        destroyOverviewBackdrop(preview, { restoreBms });
    overviewBackdrops.clear();
}

function destroyOverviewBackdropsForWorkspace(workspace) {
    if (!overviewBackdrops)
        return;
    for (const [preview, entry] of [...overviewBackdrops]) {
        if (entry.workspace === workspace)
            destroyOverviewBackdrop(preview);
    }
}

function computeOverviewSampleRect(entry, backdrop, w, h) {
    const bgActor = entry.workspace?._background?._bgManager?.backgroundActor ?? null;
    if (!bgActor || bgActor.width <= 0 || bgActor.height <= 0)
        return null;

    const frame = entry.metaWindow.get_frame_rect();
    const layoutWins = entry.preview.window_container.layout_manager.get_windows();
    const bbox = layoutWins.length > 1 ? entry.preview.boundingBox : null;
    const box = computeOverviewBackdropBox(frame, bbox, w, h);
    if (!box)
        return null;

    const stagePt1 = backdrop.apply_transform_to_point(getSharedPoint(1, box.drawX, box.drawY));
    const stagePt2 = backdrop.apply_transform_to_point(
        getSharedPoint(2, box.drawX + box.drawW, box.drawY + box.drawH)
    );
    const [ok1, bx1, by1] = bgActor.transform_stage_point(stagePt1.x, stagePt1.y);
    const [ok2, bx2, by2] = bgActor.transform_stage_point(stagePt2.x, stagePt2.y);
    if (!ok1 || !ok2 || bx2 <= bx1 || by2 <= by1)
        return null;

    return {
        drawX: box.drawX,
        drawY: box.drawY,
        drawW: box.drawW,
        drawH: box.drawH,
        winX: bx1,
        winY: by1,
        winW: bx2 - bx1,
        winH: by2 - by1,
        spaceW: bgActor.width,
        spaceH: bgActor.height,
        cornerScale: box.cornerScale,
    };
}

function getWorkspaceMetaBackground(workspace) {
    return workspace?._background?._bgManager?.backgroundActor?.content?.background ??
        host?.getActiveSpaceForMonitor(workspace?.monitorIndex)?.metaBackground ??
        null;
}

function syncOverviewPreview(workspace, preview) {
    if (!isEnabled() || !overviewBackdrops || !workspace || !preview)
        return false;

    const windowContainer = preview.window_container;
    const metaWindow = preview.metaWindow;
    if (!windowContainer || !metaWindow) {
        destroyOverviewBackdrop(preview);
        return false;
    }

    const blurInfo = inspectWindowBlur(metaWindow);
    if (!blurInfo) {
        destroyOverviewBackdrop(preview);
        if (suppressedBlurActors?.has(metaWindow) && !hasOtherOverviewBackdropForWindow(metaWindow, preview))
            restoreBmsBlurActor(metaWindow);
        return false;
    }

    const sourceMetaBackground = getWorkspaceMetaBackground(workspace);
    if (!sourceMetaBackground) {
        destroyOverviewBackdrop(preview);
        if (suppressedBlurActors?.has(metaWindow) && !hasOtherOverviewBackdropForWindow(metaWindow, preview))
            restoreBmsBlurActor(metaWindow);
        return false;
    }

    const cache = ensureOverviewCache(
        workspace.monitorIndex,
        sourceMetaBackground,
        blurInfo.radius,
        blurInfo.pipelineId,
        blurInfo.shouldDelegate,
        blurInfo.delegationFailureReason
    );
    if (!cache || !isEnabled())
        return false;
    if (!suppressBmsBlurActor(metaWindow, blurInfo.blurActor) || !isEnabled())
        return false;

    const cornerConfig = getEffectiveCornerConfig(blurInfo.corners);
    let entry = overviewBackdrops.get(preview);

    if (!entry) {
        entry = {
            preview,
            metaWindow,
            workspace,
            monitorIndex: workspace.monitorIndex,
            backdrop: null,
            radius: blurInfo.radius,
            pipelineId: blurInfo.pipelineId,
            shouldDelegate: blurInfo.shouldDelegate,
            detectedCorners: blurInfo.corners,
            scaleXBinding: null,
            scaleYBinding: null,
            previewDestroyId: 0,
        };
        const backdrop = new XrayBackdrop({
            name: BACKDROP_NAME,
            x: 0,
            y: 0,
            opacity: 255,
            reactive: false,
            pivot_point: new Graphene.Point({ x: 0.5, y: 0.5 }),
            getSampleSource: () => getCacheSample(overviewCaches?.get(entry.monitorIndex), entry),
            getSampleRect: (bd, w, h) => computeOverviewSampleRect(entry, bd, w, h),
        });
        Shell.util_set_hidden_from_pick(backdrop, true);
        backdrop.add_constraint(new Clutter.BindConstraint({
            source: preview,
            coordinate: Clutter.BindCoordinate.SIZE,
        }));
        entry.scaleXBinding = windowContainer.bind_property(
            'scale-x', backdrop, 'scale-x', GObject.BindingFlags.SYNC_CREATE
        );
        entry.scaleYBinding = windowContainer.bind_property(
            'scale-y', backdrop, 'scale-y', GObject.BindingFlags.SYNC_CREATE
        );
        backdrop.setBrightness(blurInfo.brightness);
        backdrop.setCorners(cornerConfig);
        const savedFade = overviewEdgeFades?.get(preview);
        if (savedFade)
            backdrop.setEdgeFade(savedFade);
        preview.insert_child_below(backdrop, windowContainer);

        entry.backdrop = backdrop;
        entry.previewDestroyId = preview.connect('destroy', () => {
            entry.previewDestroyId = 0;
            overviewEdgeFades?.delete(preview);
            destroyOverviewBackdrop(preview);
        });
        overviewBackdrops.set(preview, entry);
    } else {
        entry.metaWindow = metaWindow;
        entry.workspace = workspace;
        entry.monitorIndex = workspace.monitorIndex;
        entry.radius = blurInfo.radius;
        entry.pipelineId = blurInfo.pipelineId;
        entry.shouldDelegate = blurInfo.shouldDelegate;
        entry.detectedCorners = blurInfo.corners;
        entry.backdrop.setBrightness(blurInfo.brightness);
        entry.backdrop.setCorners(cornerConfig);
        if (entry.backdrop.get_parent() !== preview) {
            const oldParent = entry.backdrop.get_parent();
            if (oldParent)
                oldParent.remove_child(entry.backdrop);
            preview.insert_child_below(entry.backdrop, windowContainer);
        } else if (windowContainer.get_previous_sibling() !== entry.backdrop) {
            preview.set_child_below_sibling(entry.backdrop, windowContainer);
        }
        entry.backdrop.show();
        entry.backdrop.queue_redraw();
    }

    return true;
}

function collectOverviewWorkspaces() {
    const workspaces = [];
    const views = Main.overview?._overview?._controls?._workspacesDisplay?._workspacesViews;
    if (!Array.isArray(views))
        return workspaces;

    for (const view of views) {
        if (!view)
            continue;
        if (Array.isArray(view._workspaces))
            workspaces.push(...view._workspaces);
        else if (view._workspacesView) {
            if (Array.isArray(view._workspacesView._workspaces))
                workspaces.push(...view._workspacesView._workspaces);
            else if (view._workspacesView._workspace)
                workspaces.push(view._workspacesView._workspace);
        }
    }
    return workspaces;
}

function syncOverviewWorkspace(workspace, slots = null) {
    if (!isEnabled() || !Main.overview.visible || !overviewBackdrops || isBmsBlurOnOverviewDisabled()) {
        destroyOverviewBackdropsForWorkspace(workspace);
        return;
    }

    const livePreviews = new Set();
    if (Array.isArray(slots)) {
        for (const slot of slots) {
            const preview = slot?.[4];
            if (preview)
                livePreviews.add(preview);
        }
    }
    if (Array.isArray(workspace._windows)) {
        for (const preview of workspace._windows) {
            if (preview)
                livePreviews.add(preview);
        }
    }

    for (const preview of livePreviews) {
        if (!isEnabled())
            return;
        syncOverviewPreview(workspace, preview);
    }

    for (const [preview, entry] of [...overviewBackdrops]) {
        if (entry.workspace === workspace && !livePreviews.has(preview) && !preview.inDrag)
            destroyOverviewBackdrop(preview);
    }
}

function needsOverviewSync(workspace, slots) {
    if (!overviewBackdrops)
        return false;

    if (isBmsBlurOnOverviewDisabled()) {
        for (const entry of overviewBackdrops.values()) {
            if (entry.workspace === workspace)
                return true;
        }
        return false;
    }

    const cache = overviewCaches?.get(workspace.monitorIndex) ?? null;
    const expectedBg = getWorkspaceMetaBackground(workspace);
    const cacheBgMismatch = Boolean(cache && expectedBg && cache.sourceBg.content.background !== expectedBg);

    const previews = [];
    if (Array.isArray(slots)) {
        for (const slot of slots) {
            if (slot?.[4])
                previews.push(slot[4]);
        }
    } else if (Array.isArray(workspace._windows)) {
        for (const preview of workspace._windows) {
            if (preview)
                previews.push(preview);
        }
    }

    for (const preview of previews) {
        const metaWindow = preview.metaWindow;
        const existing = overviewBackdrops.get(preview) ?? null;
        if (!metaWindow || (!metaWindow.blur_actor && !existing))
            continue;

        const blurInfo = inspectWindowBlur(metaWindow);
        if (!isEnabled())
            return false;
        if (!blurInfo) {
            if (existing)
                return true;
            continue;
        }
        if (shouldResyncOverviewEntry({
            hasExisting: Boolean(existing),
            sameWorkspace: existing?.workspace === workspace,
            sameMonitor: existing?.monitorIndex === workspace.monitorIndex,
            samePipelineId: existing?.pipelineId === blurInfo.pipelineId,
            sameShouldDelegate: existing?.shouldDelegate === blurInfo.shouldDelegate,
            sameRadius: existing?.radius === blurInfo.radius,
            blurActorSuppressed: suppressedBlurActors?.get(metaWindow)?.blurActor === blurInfo.blurActor,
            hasCache: Boolean(cache),
            cacheBgMismatch,
        }))
            return true;
    }

    return false;
}

function flushPendingOverviewSync() {
    pendingOverviewSyncLaterId = 0;
    const scanAll = pendingOverviewScanAll;
    const queued = pendingOverviewWorkspaces ? [...pendingOverviewWorkspaces] : [];
    pendingOverviewScanAll = false;
    pendingOverviewWorkspaces?.clear();

    if (!isEnabled() || !Main.overview.visible || !overviewBackdrops)
        return GLib.SOURCE_REMOVE;

    try {
        if (isBmsBlurOnOverviewDisabled()) {
            destroyAllOverviewBackdrops();
            destroyAllOverviewCaches();
            return GLib.SOURCE_REMOVE;
        }

        const targets = scanAll ? collectOverviewWorkspaces() : queued;
        for (const ws of targets) {
            if (!isEnabled())
                break;
            syncOverviewWorkspace(ws);
        }
    } catch (error) {
        tripBlurCompat(error);
    }

    return GLib.SOURCE_REMOVE;
}

function scheduleOverviewSync(workspace = null, scanAll = false) {
    if (!isEnabled() || !Main.overview.visible || !pendingOverviewWorkspaces)
        return;

    if (scanAll)
        pendingOverviewScanAll = true;
    else if (workspace)
        pendingOverviewWorkspaces.add(workspace);

    if (!pendingOverviewSyncLaterId) {
        pendingOverviewSyncLaterId = global.compositor.get_laters().add(
            Meta.LaterType.BEFORE_REDRAW,
            () => flushPendingOverviewSync()
        );
    }
}

/**
 * Schedule deferred Overview blur synchronization (Static and Dynamic) if any
 * preview on @workspace requires creating, updating, or removing a backdrop.
 * Safe to call from layout allocation (`_getWindowSlots`) — strictly read-only.
 * @param {object} workspace
 * @param {Array|null} [slots=null]
 */
export function scheduleOverviewSyncForWorkspace(workspace, slots = null) {
    if (!isEnabled() || !Main.overview.visible || !workspace)
        return;

    try {
        if (needsOverviewSync(workspace, slots))
            scheduleOverviewSync(workspace, false);
    } catch (error) {
        tripBlurCompat(error);
    }
}

/**
 * Update horizontal edge-fade uniforms on an Overview blur backdrop.
 * Safe to call inside `_getWindowSlots` (updates uniforms only, no tree mutation).
 * @param {object} preview
 * @param {object|null} fadeParams
 */
export function setOverviewBackdropEdgeFade(preview, fadeParams) {
    const normalized = normalizeEdgeFadeParams(fadeParams);
    if (normalized.strength > 0)
        overviewEdgeFades?.set(preview, normalized);
    else
        overviewEdgeFades?.delete(preview);
    const entry = overviewBackdrops?.get(preview);
    entry?.backdrop?.setEdgeFade(normalized);
}

function ensureBackdropOrderInClone(clone, backdrop) {
    if (!clone || !backdrop || backdrop.get_parent() !== clone)
        return;

    const first = clone.first_child;
    if (first && first.name === 'selection') {
        if (first.get_next_sibling() !== backdrop)
            clone.set_child_above_sibling(backdrop, first);
    } else if (clone.cloneActor && clone.cloneActor.get_parent() === clone) {
        if (clone.cloneActor.get_previous_sibling() !== backdrop)
            clone.set_child_below_sibling(backdrop, clone.cloneActor);
    } else if (first !== backdrop) {
        clone.set_child_below_sibling(backdrop, null);
    }
}

function insertBackdropInClone(clone, backdrop) {
    const first = clone.first_child;
    if (first && first.name === 'selection')
        clone.insert_child_above(backdrop, first);
    else if (clone.cloneActor && clone.cloneActor.get_parent() === clone)
        clone.insert_child_below(backdrop, clone.cloneActor);
    else
        clone.insert_child_at_index(backdrop, 0);
}

function updateAllCornerConfigs() {
    if (tiledBackdrops) {
        for (const entry of tiledBackdrops.values())
            entry.backdrop.setCorners(getEffectiveCornerConfig(entry.detectedCorners));
    }
    if (floatingBackdrops) {
        for (const entry of floatingBackdrops)
            entry.backdrop.setCorners(getEffectiveCornerConfig(entry.detectedCorners));
    }
    if (overviewBackdrops) {
        for (const entry of overviewBackdrops.values())
            entry.backdrop.setCorners(getEffectiveCornerConfig(entry.detectedCorners));
    }
}

function destroyFloatingEntry(entry) {
    if (!entry)
        return;
    floatingBackdrops?.delete(entry);
    if (entry.destroyId && entry.backdrop) {
        entry.backdrop.disconnect(entry.destroyId);
        entry.destroyId = 0;
    }
    if (entry.metaWindow)
        restoreBmsBlurActor(entry.metaWindow);
    const backdrop = entry.backdrop;
    entry.backdrop = null;
    if (backdrop) {
        backdrop.disposeResources();
        const parent = backdrop.get_parent();
        if (parent)
            parent.remove_child(backdrop);
        backdrop.destroy();
    }
}

function destroyAllSpaceCaches() {
    if (!spaceCaches)
        return;
    for (const space of [...spaceCaches.keys()])
        destroySpaceCache(space);
    spaceCaches.clear();
}

function destroyAllBackdrops() {
    if (tiledBackdrops) {
        for (const metaWindow of [...tiledBackdrops.keys()])
            destroyBackdrop(metaWindow);
        tiledBackdrops.clear();
    }
    if (floatingBackdrops) {
        for (const entry of [...floatingBackdrops])
            destroyFloatingEntry(entry);
        floatingBackdrops.clear();
    }
    destroyAllOverviewBackdrops({ restoreBms: false });
    restoreAllSuppressedBlurActors();
}

function deactivateAllForOverview() {
    if (tiledBackdrops) {
        for (const entry of tiledBackdrops.values())
            entry.backdrop.hide();
    }
    if (floatingBackdrops) {
        for (const entry of [...floatingBackdrops])
            destroyFloatingEntry(entry);
        floatingBackdrops.clear();
    }
    destroyAllOverviewBackdrops({ restoreBms: false });
    overviewEdgeFades?.clear();
    restoreAllSuppressedBlurActors();
    if (isEnabled())
        scheduleOverviewSync(null, true);
}

function handleOverviewHidden() {
    if (pendingOverviewSyncLaterId) {
        global.compositor.get_laters().remove(pendingOverviewSyncLaterId);
        pendingOverviewSyncLaterId = 0;
    }
    pendingOverviewWorkspaces?.clear();
    pendingOverviewScanAll = false;
    destroyAllOverviewBackdrops({ restoreBms: false });
    overviewEdgeFades?.clear();
    restoreAllSuppressedBlurActors();
    destroyAllOverviewCaches();
}

/**
 * Initialize xray blur compatibility tracking and live GSettings listeners.
 * @param {object} extension
 */
export function enable(extension) {
    enabled = true;
    fallbackTracker.resetAll();
    settingCompatFromTrip = false;
    pendingTripLaterId = 0;
    pendingLevel1LaterId = 0;
    pendingLevel1Fallbacks = new Map();
    pendingOverviewSyncLaterId = 0;
    pendingOverviewWorkspaces = new Set();
    pendingOverviewScanAll = false;
    tiledBackdrops = new Map();
    floatingBackdrops = new Set();
    overviewBackdrops = new Map();
    overviewEdgeFades = new Map();
    spaceCaches = new Map();
    overviewCaches = new Map();
    suppressedBlurActors = new Map();
    overviewShowingId = Main.overview.connect('showing', () => deactivateAllForOverview());
    overviewHiddenId = Main.overview.connect('hidden', () => handleOverviewHidden());
    extensionStateChangedId = Main.extensionManager.connect(
        'extension-state-changed',
        (_mgr, ext) => {
            if (ext?.uuid === BMS_EXTENSION_UUID) {
                teardownAllDelegatedSlots();
                fallbackTracker.resetLevel1();
            }
        }
    );
    gsettings = extension.getSettings();
    gsettingsSignalIds = [
        gsettings.connect('changed::blur-my-shell-compat', () => {
            if (settingCompatFromTrip)
                return;
            if (!gsettings.get_boolean('blur-my-shell-compat')) {
                cancelDeferredWork();
                fallbackTracker.resetLevel1();
                destroyAllBackdrops();
                destroyAllSpaceCaches();
                destroyAllOverviewCaches();
            } else {
                fallbackTracker.resetForReenable();
                if (gsettings.get_boolean('blur-my-shell-compat-failed'))
                    gsettings.set_boolean('blur-my-shell-compat-failed', false);
                if (Main.overview.visible)
                    scheduleOverviewSync(null, true);
            }
        }),
        gsettings.connect('changed::blur-my-shell-auto-corner-radius', () => {
            updateAllCornerConfigs();
        }),
        gsettings.connect('changed::blur-my-shell-corner-radius', () => {
            updateAllCornerConfigs();
        }),
    ];
}

/**
 * Synchronously disconnect listeners, restore suppressed BMS actors, and free GPU resources.
 */
export function disable() {
    enabled = false;
    cancelDeferredWork();
    if (overviewShowingId) {
        Main.overview.disconnect(overviewShowingId);
        overviewShowingId = 0;
    }
    if (overviewHiddenId) {
        Main.overview.disconnect(overviewHiddenId);
        overviewHiddenId = 0;
    }
    if (extensionStateChangedId) {
        Main.extensionManager.disconnect(extensionStateChangedId);
        extensionStateChangedId = 0;
    }
    if (gsettings) {
        for (const id of gsettingsSignalIds)
            gsettings.disconnect(id);
    }
    gsettingsSignalIds = [];
    gsettings = null;

    destroyAllBackdrops();
    overviewEdgeFades?.clear();
    destroyAllSpaceCaches();
    destroyAllOverviewCaches();
    clearSnippets();
    sharedPoint1 = null;
    sharedPoint2 = null;
    fallbackTracker.resetAll();
    settingCompatFromTrip = false;
    pendingLevel1Fallbacks = null;
    pendingOverviewWorkspaces = null;
    host = null;
    tiledBackdrops = null;
    floatingBackdrops = null;
    overviewBackdrops = null;
    overviewEdgeFades = null;
    spaceCaches = null;
    overviewCaches = null;
    suppressedBlurActors = null;
}

/**
 * Return whether Blur my Shell compatibility is currently active.
 * @returns {boolean}
 */
export function isEnabled() {
    return Boolean(enabled && !fallbackTracker.isTripped() && Settings.prefs?.blur_my_shell_compat);
}

/**
 * Return whether any tiled, floating, or Overview xray blur backdrops are currently tracked.
 * @returns {boolean}
 */
export function hasAnyBackdrops() {
    return Boolean(
        (tiledBackdrops && tiledBackdrops.size > 0) ||
        (floatingBackdrops && floatingBackdrops.size > 0) ||
        (overviewBackdrops && overviewBackdrops.size > 0)
    );
}

/**
 * Return whether @metaWindow currently has a live, visible dynamic blur actor
 * that is not managed by BlurCompat's Overview xray backdrops.
 * @param {Meta.Window} metaWindow
 * @returns {boolean}
 */
export function hasLiveDynamicBlur(metaWindow) {
    if (!isEnabled() || !metaWindow)
        return false;
    if (Main.overview.visible && !isBmsBlurOnOverviewDisabled())
        return false;
    const info = inspectWindowBlur(metaWindow);
    return Boolean(info && info.isDynamic && info.blurActor.visible);
}

/**
 * Update the cached wallpaper texture when a Space switches or finishes loading a background.
 * @param {object} space
 */
export function syncSpaceBackground(space) {
    const cache = spaceCaches?.get(space);
    if (!cache || !space?.metaBackground)
        return;
    cache.sourceBg.content.set({ background: space.metaBackground });
    if (cache.fallback) {
        cache.fallback.effect.invalidate();
        cache.fallback.clone.queue_redraw();
    }
    for (const slot of cache.delegatedSlots.values()) {
        slot.captureEffect.invalidate();
        slot.captureActor.queue_redraw();
    }
}

/**
 * Update or recreate the auxiliary BackgroundActor when a Space moves to another monitor.
 * @param {object} space
 */
export function syncSpaceMonitor(space) {
    const cache = spaceCaches?.get(space);
    if (!cache || !space?.monitor)
        return;

    const w = Math.max(1, space.width || space.monitor.width);
    const h = Math.max(1, space.height || space.monitor.height);
    cache.holder.set_size(w, h);
    if (cache.fallback)
        cache.fallback.clone.set_size(w, h);
    for (const slot of cache.delegatedSlots.values()) {
        slot.captureActor.set_size(w, h);
        slot.pipelineClone.set_size(w, h);
    }

    if (cache.monitorIndex !== space.monitor.index) {
        const oldSource = cache.sourceBg;
        const newSource = new Meta.BackgroundActor({
            monitor: space.monitor.index,
            meta_display: global.display,
            opacity: 0,
            reactive: false,
        });
        newSource.set_size(w, h);
        if (space.metaBackground)
            newSource.content.set({ background: space.metaBackground });
        cache.holder.insert_child_at_index(newSource, 0);
        if (cache.fallback)
            cache.fallback.clone.source = newSource;
        for (const slot of cache.delegatedSlots.values())
            slot.pipelineClone.source = newSource;
        oldSource.destroy();
        cache.sourceBg = newSource;
        cache.monitorIndex = space.monitor.index;
    } else {
        cache.sourceBg.set_size(w, h);
    }

    if (cache.fallback) {
        cache.fallback.effect.invalidate();
        cache.fallback.clone.queue_redraw();
    }
    for (const slot of cache.delegatedSlots.values()) {
        slot.captureEffect.invalidate();
        slot.captureActor.queue_redraw();
    }
}

/**
 * Release offscreen blur/pipeline textures while a Space is hidden without destroying its actors.
 * @param {object} space
 */
export function releaseSpaceCache(space) {
    const cache = spaceCaches?.get(space);
    if (!cache)
        return;
    cache.fallback?.effect.releaseTargets();
    for (const slot of cache.delegatedSlots.values()) {
        slot.captureEffect.releaseTargets();
        slot.delegate.releaseTargets();
    }
}

/**
 * Destroy a Space's xray cache actors, delegated BMS pipelines, and GPU resources.
 * @param {object} space
 */
export function destroySpaceCache(space) {
    const cache = spaceCaches?.get(space);
    if (!cache)
        return;
    spaceCaches.delete(space);
    if (cache.destroyId) {
        cache.holder.disconnect(cache.destroyId);
        cache.destroyId = 0;
    }
    destroyAllDelegatedSlots(cache);
    cache.fallback?.effect.disposeResources();
    const parent = cache.holder.get_parent();
    if (parent)
        parent.remove_child(cache.holder);
    cache.holder.destroy();
}

/**
 * Suppress BMS's blur actor before capturing a manual or Overview resize snapshot
 * so the snapshot does not bake in stale Static Blur or blank Dynamic Blur content.
 * @param {Meta.Window} metaWindow
 * @returns {boolean}
 */
export function prepareResizeSnapshot(metaWindow) {
    if (!isEnabled() || !metaWindow)
        return false;
    if (Main.overview.visible && isBmsBlurOnOverviewDisabled())
        return false;
    if (suppressedBlurActors?.has(metaWindow))
        return false;
    const info = inspectWindowBlur(metaWindow);
    if (!info)
        return false;
    return suppressBmsBlurActor(metaWindow, info.blurActor);
}

/**
 * Restore BMS's blur actor if a resize snapshot capture failed and aborted.
 * @param {Meta.Window} metaWindow
 */
export function restoreResizeSnapshot(metaWindow) {
    restoreBmsBlurActor(metaWindow);
}

/**
 * Activate and show a tiled xray backdrop inside @metaWindow.clone while animating.
 * Preserves the clone Z-order invariant: selection (0) -> blurBackdrop -> cloneActor -> overlay.
 * @param {Meta.Window} metaWindow
 * @returns {boolean}
 */
export function activateBackdrop(metaWindow) {
    if (!isEnabled() || !tiledBackdrops || !metaWindow)
        return false;
    if (Main.overview.visible) {
        deactivateBackdrop(metaWindow);
        return false;
    }

    try {
        const clone = metaWindow.clone;
        if (!clone)
            return false;

        const space = host?.getSpaceForWindow(metaWindow) ?? null;
        if (!space)
            return false;

        const blurInfo = inspectWindowBlur(metaWindow);
        if (!blurInfo) {
            deactivateBackdrop(metaWindow);
            return false;
        }

        ensureSpaceCache(
            space,
            blurInfo.radius,
            blurInfo.pipelineId,
            blurInfo.shouldDelegate,
            blurInfo.delegationFailureReason
        );
        if (!isEnabled())
            return false;
        if (!suppressBmsBlurActor(metaWindow, blurInfo.blurActor) || !isEnabled())
            return false;

        const cornerConfig = getEffectiveCornerConfig(blurInfo.corners);
        let entry = tiledBackdrops.get(metaWindow);

        if (!entry) {
            entry = {
                backdrop: null,
                clone,
                space,
                radius: blurInfo.radius,
                pipelineId: blurInfo.pipelineId,
                shouldDelegate: blurInfo.shouldDelegate,
                detectedCorners: blurInfo.corners,
                destroyId: 0,
            };
            const backdrop = new XrayBackdrop({
                name: BACKDROP_NAME,
                x: 0,
                y: 0,
                opacity: 255,
                reactive: false,
                getSampleSource: () => getSpaceCacheSample(entry.space, entry),
                getSampleRect: () => {
                    const sp = entry.space;
                    const cl = entry.clone;
                    if (!sp || !cl)
                        return null;
                    const isTiled = sp.indexOf(metaWindow) !== -1;
                    const winX = isTiled ? sp.cloneContainer.x + cl.x : cl.x;
                    const winY = isTiled ? sp.cloneContainer.y + cl.y : cl.y;
                    return { winX, winY, spaceW: sp.width, spaceH: sp.height };
                },
            });
            backdrop.setBrightness(blurInfo.brightness);
            backdrop.setCorners(cornerConfig);
            insertBackdropInClone(clone, backdrop);

            entry.backdrop = backdrop;
            entry.destroyId = backdrop.connect('destroy', () => {
                entry.destroyId = 0;
                backdrop.disposeResources();
                entry.backdrop = null;
                if (tiledBackdrops?.get(metaWindow) === entry)
                    tiledBackdrops.delete(metaWindow);
            });
            tiledBackdrops.set(metaWindow, entry);
        } else {
            entry.space = space;
            entry.radius = blurInfo.radius;
            entry.pipelineId = blurInfo.pipelineId;
            entry.shouldDelegate = blurInfo.shouldDelegate;
            entry.detectedCorners = blurInfo.corners;
            if (entry.backdrop.get_parent() !== clone) {
                const oldParent = entry.backdrop.get_parent();
                if (oldParent)
                    oldParent.remove_child(entry.backdrop);
                insertBackdropInClone(clone, entry.backdrop);
                entry.clone = clone;
            } else {
                ensureBackdropOrderInClone(clone, entry.backdrop);
            }
            entry.backdrop.setBrightness(blurInfo.brightness);
            entry.backdrop.setCorners(cornerConfig);
        }

        let size = computeBlurBackdropSize(clone.width, clone.height);
        if (!size) {
            const frame = metaWindow.get_frame_rect();
            size = computeBlurBackdropSize(frame.width, frame.height);
        }
        if (size) {
            entry.backdrop.set_position(0, 0);
            entry.backdrop.set_size(size.width, size.height);
        }

        entry.backdrop.show();
        return true;
    } catch (error) {
        tripBlurCompat(error);
        return false;
    }
}

/**
 * Hide the tiled xray backdrop for @metaWindow and restore BMS's blur actor.
 * @param {Meta.Window} metaWindow
 */
export function deactivateBackdrop(metaWindow) {
    const entry = tiledBackdrops?.get(metaWindow);
    if (entry)
        entry.backdrop.hide();
    restoreBmsBlurActor(metaWindow);
}

/**
 * Keep the tiled xray backdrop aligned with @width x @height and Z-order invariants.
 * @param {Meta.Window} metaWindow
 * @param {number} width
 * @param {number} height
 */
export function syncBackdropSize(metaWindow, width, height) {
    const entry = tiledBackdrops?.get(metaWindow);
    if (!entry)
        return;

    const size = computeBlurBackdropSize(width, height);
    if (size) {
        entry.backdrop.set_position(0, 0);
        entry.backdrop.set_size(size.width, size.height);
    }
    ensureBackdropOrderInClone(entry.clone, entry.backdrop);
}

/**
 * Check whether @metaWindow currently has an active visible tiled xray backdrop.
 * @param {Meta.Window} metaWindow
 * @returns {boolean}
 */
export function hasActiveBackdrop(metaWindow) {
    const entry = tiledBackdrops?.get(metaWindow);
    return Boolean(entry && entry.backdrop.visible);
}

/**
 * Destroy and remove the tiled xray backdrop entry for @metaWindow.
 * @param {Meta.Window} metaWindow
 */
export function destroyBackdrop(metaWindow) {
    const entry = tiledBackdrops?.get(metaWindow);
    if (entry) {
        tiledBackdrops.delete(metaWindow);
        if (entry.destroyId && entry.backdrop) {
            entry.backdrop.disconnect(entry.destroyId);
            entry.destroyId = 0;
        }
        const backdrop = entry.backdrop;
        entry.backdrop = null;
        if (backdrop) {
            backdrop.disposeResources();
            const parent = backdrop.get_parent();
            if (parent)
                parent.remove_child(backdrop);
            backdrop.destroy();
        }
    }
    restoreBmsBlurActor(metaWindow);
}

/**
 * Create an xray backdrop at index 0 of a floating/Scratch resize overlay.
 * Lifecycle is tied to @overlay destruction (and disable()).
 * @param {Meta.Window} metaWindow
 * @param {Clutter.Actor} overlay
 * @param {number} width
 * @param {number} height
 * @returns {Clutter.Actor | null}
 */
export function createOverlayBackdrop(metaWindow, overlay, width, height) {
    if (!isEnabled() || !floatingBackdrops || !metaWindow || !overlay || Main.overview.visible)
        return null;

    try {
        const blurInfo = inspectWindowBlur(metaWindow);
        if (!blurInfo)
            return null;

        const space = host?.getActiveSpaceForMonitor(metaWindow.get_monitor()) ?? null;
        if (!space)
            return null;

        ensureSpaceCache(
            space,
            blurInfo.radius,
            blurInfo.pipelineId,
            blurInfo.shouldDelegate,
            blurInfo.delegationFailureReason
        );
        if (!isEnabled())
            return null;
        if (!suppressBmsBlurActor(metaWindow, blurInfo.blurActor) || !isEnabled())
            return null;

        const size = computeBlurBackdropSize(width, height) ?? { width: 1, height: 1 };
        const entry = {
            metaWindow,
            backdrop: null,
            space,
            radius: blurInfo.radius,
            pipelineId: blurInfo.pipelineId,
            shouldDelegate: blurInfo.shouldDelegate,
            detectedCorners: blurInfo.corners,
            destroyId: 0,
        };
        const backdrop = new XrayBackdrop({
            name: BACKDROP_NAME,
            x: 0,
            y: 0,
            width: size.width,
            height: size.height,
            opacity: 255,
            reactive: false,
            getSampleSource: () => {
                const activeSpace = host?.getActiveSpaceForMonitor(metaWindow.get_monitor()) ?? entry.space;
                entry.space = activeSpace;
                return getSpaceCacheSample(activeSpace, entry);
            },
            getSampleRect: () => {
                const sp = entry.space;
                if (!sp || !sp.monitor)
                    return null;
                return {
                    winX: overlay.x - sp.monitor.x,
                    winY: overlay.y - sp.monitor.y,
                    spaceW: sp.width,
                    spaceH: sp.height,
                };
            },
        });
        backdrop.setBrightness(blurInfo.brightness);
        backdrop.setCorners(getEffectiveCornerConfig(blurInfo.corners));
        overlay.insert_child_at_index(backdrop, 0);

        entry.backdrop = backdrop;
        entry.destroyId = backdrop.connect('destroy', () => {
            entry.destroyId = 0;
            backdrop.disposeResources();
            entry.backdrop = null;
            floatingBackdrops?.delete(entry);
            restoreBmsBlurActor(metaWindow);
        });
        floatingBackdrops.add(entry);

        return backdrop;
    } catch (error) {
        tripBlurCompat(error);
        return null;
    }
}

/**
 * Keep a floating/Scratch resize overlay backdrop aligned with @width x @height.
 * @param {Clutter.Actor | null} backdrop
 * @param {number} width
 * @param {number} height
 */
export function syncOverlayBackdropSize(backdrop, width, height) {
    if (!backdrop)
        return;

    const size = computeBlurBackdropSize(width, height);
    if (!size)
        return;

    backdrop.set_position(0, 0);
    backdrop.set_size(size.width, size.height);
}
