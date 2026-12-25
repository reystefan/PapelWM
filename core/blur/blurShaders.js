/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Graphene from 'gi://Graphene';

export const BACKDROP_NAME = 'papelwm-blur-backdrop';
export const CACHE_HOLDER_NAME = 'papelwm-xray-cache-holder';
export const OVERVIEW_CACHE_HOLDER_NAME = 'papelwm-overview-xray-cache-holder';
export const CACHE_CLONE_NAME = 'papelwm-xray-cache-clone';
export const CACHE_EFFECT_NAME = 'papelwm-xray-cache-effect';
export const PIPELINE_CAPTURE_ACTOR_NAME = 'papelwm-xray-pipeline-capture';
export const PIPELINE_CLONE_NAME = 'papelwm-xray-pipeline-clone';
export const PIPELINE_CAPTURE_EFFECT_NAME = 'papelwm-xray-pipeline-capture-effect';

export const DOWNSAMPLE_DECLARATIONS = [
    'uniform float u_halfpixel_x;',
    'uniform float u_halfpixel_y;',
].join('\n');

export const DOWNSAMPLE_CODE = [
    'vec2 uv = cogl_tex_coord_in[0].xy;',
    'vec2 hp = vec2(u_halfpixel_x, u_halfpixel_y);',
    'vec4 sum = texture2D(cogl_sampler0, uv) * 4.0;',
    'sum += texture2D(cogl_sampler0, uv - hp * 2.0);',
    'sum += texture2D(cogl_sampler0, uv + hp * 2.0);',
    'sum += texture2D(cogl_sampler0, uv + vec2(hp.x, -hp.y) * 2.0);',
    'sum += texture2D(cogl_sampler0, uv - vec2(hp.x, -hp.y) * 2.0);',
    'cogl_color_out = sum / 8.0;',
].join('\n');

export const UPSAMPLE_DECLARATIONS = [
    'uniform float u_halfpixel_x;',
    'uniform float u_halfpixel_y;',
    'uniform float u_blend;',
].join('\n');

export const UPSAMPLE_CODE = [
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

export const XRAY_DECLARATIONS = [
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

export const XRAY_CODE = [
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

export function getIdentityMatrix() {
    if (!identityMatrix) {
        identityMatrix = new Graphene.Matrix();
        identityMatrix.init_identity();
    }
    return identityMatrix;
}

export function getSharedBox(x1, y1, x2, y2) {
    if (!sharedBox)
        sharedBox = new Clutter.ActorBox();
    sharedBox.init(x1, y1, x2, y2);
    return sharedBox;
}

export function getSharedPoint(slot, x, y) {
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

export function clearSharedGeometry() {
    identityMatrix = null;
    sharedBox = null;
    sharedPoint1 = null;
    sharedPoint2 = null;
}

export function getFragmentSnippet(key, declarations, code) {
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

export function clearSnippets() {
    downsampleSnippet = null;
    upsampleSnippet = null;
    xraySnippet = null;
}

export function levelSize(size, level) {
    return Math.max(1, Math.ceil(size / 2 ** level));
}

export function createRenderTarget(ctx, width, height) {
    const tex = Cogl.Texture2D.new_with_size(ctx, width, height);
    tex.set_components(Cogl.TextureComponents.RGBA);
    const fb = Cogl.Offscreen.new_with_texture(tex);
    // GPU texture/FBO allocation can fail (e.g. VRAM pressure); return null for L1/L2 fallback.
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

export function configurePassTarget(target, logicalW, logicalH) {
    target.fb.set_viewport(0, 0, target.width, target.height);
    target.fb.orthographic(0, 0, logicalW, logicalH, -1, 1);
    target.fb.set_modelview_matrix(getIdentityMatrix());
}

export function createPassPipeline(ctx, sourceTex, snippetKey, declarations, code, originalTex = null) {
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

export function addPassNode(parent, target, pipeline, name) {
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

export function destroyBackdropActor(backdrop) {
    if (!backdrop)
        return;
    backdrop.disposeResources();
    const parent = backdrop.get_parent();
    if (parent)
        parent.remove_child(backdrop);
    backdrop.destroy();
}
