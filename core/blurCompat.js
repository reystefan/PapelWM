/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Shell from 'gi://Shell';

import * as Settings from '../shared/settings.js';
import {
    clampCornerRadius,
    extractDynamicBlurParams,
    computeBlurBackdropSize,
    computeRoundedCornerRadii,
} from './blurCompatParams.js';

const BACKDROP_NAME = 'papelwm-blur-backdrop';
const BLUR_EFFECT_NAME = 'papelwm-blur-compat-effect';

const ROUNDED_MASK_DECLARATIONS = [
    'uniform vec2 u_size;',
    'uniform float u_radius;',
    'uniform float u_aa;',
    'uniform float u_opacity;',
    'float papelwm_rounded_box_sdf(vec2 p, vec2 b, float r) {',
    '    vec2 q = abs(p) - b + vec2(r);',
    '    return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;',
    '}',
].join('\n');

const ROUNDED_MASK_POST = [
    'vec2 pos = cogl_tex_coord0_in.xy * u_size;',
    'vec2 half_size = u_size * 0.5;',
    'float r = min(u_radius, min(half_size.x, half_size.y));',
    'float d = papelwm_rounded_box_sdf(pos - half_size, half_size, r);',
    'float alpha = 1.0 - smoothstep(-u_aa, u_aa, d);',
    'cogl_color_out *= alpha * u_opacity;',
].join('\n');

let identityMatrix = null;
function getIdentityMatrix() {
    if (!identityMatrix) {
        identityMatrix = new Graphene.Matrix();
        identityMatrix.init_identity();
    }
    return identityMatrix;
}

/**
 * Shell.BlurEffect subclass that optionally masks background blur output to
 * anti-aliased rounded corners via Clutter.LayerNode.new_to_framebuffer()
 * WITHOUT pushing the offscreen framebuffer onto PaintContext, so
 * Shell.BlurMode.BACKGROUND continues to sample the real stage framebuffer.
 *
 * Resource teardown is handled explicitly via releaseOffscreen() and
 * disposeResources() rather than overriding vfunc_set_actor/dispose in JS.
 */
const RoundedBlurEffect = GObject.registerClass({
    GTypeName: 'PapelWMRoundedBlurEffect',
}, class RoundedBlurEffect extends Shell.BlurEffect {
    constructor(params = {}) {
        super(params);
        this._cornerRadius = 0;
        this._tex = null;
        this._fb = null;
        this._texW = 0;
        this._texH = 0;
        this._pipeline = null;
        this._pipelineCtx = null;
        this._uSize = -1;
        this._uRadius = -1;
        this._uAa = -1;
        this._uOpacity = -1;
    }

    setCornerRadius(radius) {
        const clamped = clampCornerRadius(radius);
        if (this._cornerRadius === clamped)
            return;
        this._cornerRadius = clamped;
        if (clamped === 0)
            this.releaseOffscreen();
        this.queue_repaint();
        const actor = this.get_actor();
        actor?.queue_redraw();
    }

    releaseOffscreen() {
        this._fb = null;
        this._tex = null;
        this._texW = 0;
        this._texH = 0;
    }

    disposeResources() {
        this.releaseOffscreen();
        this._pipeline = null;
        this._pipelineCtx = null;
        this._uSize = -1;
        this._uRadius = -1;
        this._uAa = -1;
        this._uOpacity = -1;
    }

    _ensurePipeline(ctx) {
        if (this._pipeline && this._pipelineCtx === ctx)
            return this._pipeline;

        const pipeline = Cogl.Pipeline.new(ctx);
        const snippet = Cogl.Snippet.new(
            Cogl.SnippetHook.FRAGMENT,
            ROUNDED_MASK_DECLARATIONS,
            ROUNDED_MASK_POST
        );
        pipeline.add_snippet(snippet);
        pipeline.set_layer_filters(
            0,
            Cogl.PipelineFilter.LINEAR,
            Cogl.PipelineFilter.LINEAR
        );
        pipeline.set_layer_wrap_mode_s(0, Cogl.PipelineWrapMode.CLAMP_TO_EDGE);
        pipeline.set_layer_wrap_mode_t(0, Cogl.PipelineWrapMode.CLAMP_TO_EDGE);

        this._pipeline = pipeline;
        this._pipelineCtx = ctx;
        this._uSize = pipeline.get_uniform_location('u_size');
        this._uRadius = pipeline.get_uniform_location('u_radius');
        this._uAa = pipeline.get_uniform_location('u_aa');
        this._uOpacity = pipeline.get_uniform_location('u_opacity');
        return pipeline;
    }

    _ensureOffscreen(ctx, tw, th) {
        if (this._fb && this._tex && this._texW === tw && this._texH === th)
            return true;

        const tex = Cogl.Texture2D.new_with_size(ctx, tw, th);
        const fb = Cogl.Offscreen.new_with_texture(tex);
        try {
            fb.allocate();
        } catch (e) {
            this.releaseOffscreen();
            return false;
        }
        this._tex = tex;
        this._fb = fb;
        this._texW = tw;
        this._texH = th;
        return true;
    }

    vfunc_paint_node(node, paintContext, flags) {
        const actor = this.get_actor();
        if (!actor)
            return;

        const opacity = actor.get_paint_opacity() / 255.0;
        if (opacity <= 0.0)
            return;

        if (this._cornerRadius <= 0) {
            super.vfunc_paint_node(node, paintContext, flags);
            return;
        }

        const alloc = actor.get_allocation_box();
        const w = alloc.get_width();
        const h = alloc.get_height();
        if (w <= 0 || h <= 0)
            return;

        const stageFb = paintContext.get_framebuffer();
        const ctx = stageFb.get_context();
        const scale = Math.max(1.0, actor.get_resource_scale());
        const tw = Math.max(1, Math.ceil(w * scale));
        const th = Math.max(1, Math.ceil(h * scale));

        if (!this._ensureOffscreen(ctx, tw, th)) {
            super.vfunc_paint_node(node, paintContext, flags);
            return;
        }

        const pipeline = this._ensurePipeline(ctx);
        const { radius, aaWidth } = computeRoundedCornerRadii(w, h, this._cornerRadius, scale);

        pipeline.set_layer_texture(0, this._tex);
        pipeline.set_uniform_float(this._uSize, 2, 1, [w, h]);
        pipeline.set_uniform_1f(this._uRadius, radius);
        pipeline.set_uniform_1f(this._uAa, aaWidth);
        pipeline.set_uniform_1f(this._uOpacity, opacity);

        this._fb.set_viewport(0, 0, tw, th);
        this._fb.orthographic(0, 0, w, h, -1, 1);
        this._fb.set_modelview_matrix(getIdentityMatrix());
        this._fb.clear4f(Cogl.BufferBit.COLOR, 0, 0, 0, 0);

        const layerNode = Clutter.LayerNode.new_to_framebuffer(this._fb, pipeline);
        const box = new Clutter.ActorBox({ x1: 0, y1: 0, x2: w, y2: h });
        layerNode.add_rectangle(box);
        // Keep paintContext targeting the stage framebuffer so Shell.BlurMode.BACKGROUND
        // blits the real scene underneath instead of an empty offscreen FBO.
        super.vfunc_paint_node(layerNode, paintContext, flags);
        node.add_child(layerNode);
    }
});

let enabled = false;
let gsettings = null;
let gsettingsSignalIds = [];
let tiledBackdrops = null;
let floatingBackdrops = null;

function ensureBackdropOrderInClone(clone, backdrop) {
    if (!clone || !backdrop || backdrop.get_parent() !== clone)
        return;

    const first = clone.first_child;
    if (first && first.name === 'selection') {
        clone.set_child_above_sibling(backdrop, first);
    } else if (clone.cloneActor && clone.cloneActor.get_parent() === clone) {
        clone.set_child_below_sibling(backdrop, clone.cloneActor);
    } else {
        clone.set_child_below_sibling(backdrop, null);
    }
}

function insertBackdropInClone(clone, backdrop) {
    const first = clone.first_child;
    if (first && first.name === 'selection') {
        clone.insert_child_above(backdrop, first);
    } else if (clone.cloneActor && clone.cloneActor.get_parent() === clone) {
        clone.insert_child_below(backdrop, clone.cloneActor);
    } else {
        clone.insert_child_at_index(backdrop, 0);
    }
}

function getCurrentCornerRadius() {
    return clampCornerRadius(Settings.prefs?.blur_my_shell_corner_radius ?? 0);
}

function updateAllCornerRadii() {
    const radius = getCurrentCornerRadius();
    if (tiledBackdrops) {
        for (const entry of tiledBackdrops.values())
            entry.effect.setCornerRadius(radius);
    }
    if (floatingBackdrops) {
        for (const entry of floatingBackdrops)
            entry.effect.setCornerRadius(radius);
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
    entry.effect.disposeResources();
    const backdrop = entry.backdrop;
    entry.backdrop = null;
    if (backdrop) {
        const parent = backdrop.get_parent();
        if (parent)
            parent.remove_child(backdrop);
        backdrop.destroy();
    }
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
}

/**
 * Initialize dynamic blur compatibility tracking and live GSettings listeners.
 * @param {object} extension
 */
export function enable(extension) {
    enabled = true;
    tiledBackdrops = new Map();
    floatingBackdrops = new Set();
    gsettings = extension.getSettings();
    gsettingsSignalIds = [
        gsettings.connect('changed::blur-my-shell-compat', () => {
            if (!gsettings.get_boolean('blur-my-shell-compat'))
                destroyAllBackdrops();
        }),
        gsettings.connect('changed::blur-my-shell-corner-radius', () => {
            updateAllCornerRadii();
        }),
    ];
}

/**
 * Synchronously disconnect listeners and destroy all backdrop actors and GPU resources.
 */
export function disable() {
    enabled = false;
    if (gsettings) {
        for (const id of gsettingsSignalIds)
            gsettings.disconnect(id);
    }
    gsettingsSignalIds = [];
    gsettings = null;

    destroyAllBackdrops();
    tiledBackdrops = null;
    floatingBackdrops = null;
}

/**
 * Return whether Blur my Shell dynamic blur compatibility is currently active.
 * @returns {boolean}
 */
export function isEnabled() {
    return Boolean(enabled && Settings.prefs?.blur_my_shell_compat);
}

/**
 * Return whether any tiled or floating blur backdrop actors are currently tracked.
 * @returns {boolean}
 */
export function hasAnyBackdrops() {
    return Boolean(
        (tiledBackdrops && tiledBackdrops.size > 0) ||
        (floatingBackdrops && floatingBackdrops.size > 0)
    );
}

/**
 * Inspect visible direct children of @metaWindow's WindowActor for an active
 * Shell.BlurEffect in Shell.BlurMode.BACKGROUND mode without mutating them.
 * Returns immediately when compatibility is disabled.
 * @param {Meta.Window} metaWindow
 * @returns {{ radius: number, brightness: number } | null}
 */
export function detectDynamicBlur(metaWindow) {
    if (!isEnabled() || !metaWindow)
        return null;

    const actor = metaWindow.get_compositor_private();
    if (!actor || actor.is_destroyed())
        return null;

    const children = actor.get_children();
    for (const child of children) {
        if (!child.visible || child.opacity <= 0)
            continue;
        const found = extractDynamicBlurParams(
            child.get_effects(),
            Shell.BlurMode.BACKGROUND,
            effect => effect instanceof Shell.BlurEffect
        );
        if (found)
            return found;
    }

    return null;
}

/**
 * Create/update and show a tiled blur backdrop inside @metaWindow.clone while animating.
 * Preserves the clone Z-order invariant: selection (index 0) -> blurBackdrop -> cloneActor -> overlay.
 * @param {Meta.Window} metaWindow
 * @returns {boolean}
 */
export function activateBackdrop(metaWindow) {
    if (!isEnabled() || !tiledBackdrops || !metaWindow)
        return false;

    const clone = metaWindow.clone;
    if (!clone)
        return false;

    const blurParams = detectDynamicBlur(metaWindow);
    if (!blurParams) {
        deactivateBackdrop(metaWindow);
        return false;
    }

    const cornerRadius = getCurrentCornerRadius();
    let entry = tiledBackdrops.get(metaWindow);

    if (!entry) {
        const effect = new RoundedBlurEffect({
            mode: Shell.BlurMode.BACKGROUND,
            radius: blurParams.radius,
            brightness: blurParams.brightness,
        });
        effect.setCornerRadius(cornerRadius);

        const backdrop = new Clutter.Actor({
            name: BACKDROP_NAME,
            x: 0,
            y: 0,
            opacity: 255,
            reactive: false,
        });
        backdrop.add_effect_with_name(BLUR_EFFECT_NAME, effect);
        insertBackdropInClone(clone, backdrop);

        entry = {
            backdrop,
            effect,
            clone,
            destroyId: 0,
        };
        entry.destroyId = backdrop.connect('destroy', () => {
            entry.destroyId = 0;
            entry.effect.disposeResources();
            entry.backdrop = null;
            if (tiledBackdrops?.get(metaWindow) === entry)
                tiledBackdrops.delete(metaWindow);
        });
        tiledBackdrops.set(metaWindow, entry);
    } else {
        if (entry.backdrop.get_parent() !== clone) {
            const oldParent = entry.backdrop.get_parent();
            if (oldParent)
                oldParent.remove_child(entry.backdrop);
            insertBackdropInClone(clone, entry.backdrop);
            entry.clone = clone;
        } else {
            ensureBackdropOrderInClone(clone, entry.backdrop);
        }
        entry.effect.radius = blurParams.radius;
        entry.effect.brightness = blurParams.brightness;
        entry.effect.setCornerRadius(cornerRadius);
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

    entry.effect.enabled = true;
    entry.backdrop.show();
    return true;
}

/**
 * Hide and disable the tiled blur backdrop for @metaWindow, releasing its offscreen FBO.
 * Always runs cleanup even when compatibility has just been toggled off.
 * @param {Meta.Window} metaWindow
 */
export function deactivateBackdrop(metaWindow) {
    const entry = tiledBackdrops?.get(metaWindow);
    if (!entry)
        return;

    entry.backdrop.hide();
    entry.effect.enabled = false;
    entry.effect.releaseOffscreen();
}

/**
 * Keep the tiled blur backdrop aligned with @width x @height and Z-order invariants.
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
 * Check whether @metaWindow currently has an active visible tiled blur backdrop.
 * @param {Meta.Window} metaWindow
 * @returns {boolean}
 */
export function hasActiveBackdrop(metaWindow) {
    const entry = tiledBackdrops?.get(metaWindow);
    return Boolean(entry && entry.backdrop.visible && entry.effect.enabled);
}

/**
 * Destroy and remove the tiled blur backdrop entry for @metaWindow.
 * @param {Meta.Window} metaWindow
 */
export function destroyBackdrop(metaWindow) {
    const entry = tiledBackdrops?.get(metaWindow);
    if (!entry)
        return;

    tiledBackdrops.delete(metaWindow);
    if (entry.destroyId && entry.backdrop) {
        entry.backdrop.disconnect(entry.destroyId);
        entry.destroyId = 0;
    }
    entry.effect.disposeResources();
    const backdrop = entry.backdrop;
    entry.backdrop = null;
    if (backdrop) {
        const parent = backdrop.get_parent();
        if (parent)
            parent.remove_child(backdrop);
        backdrop.destroy();
    }
}

/**
 * Create a blur backdrop at index 0 of a floating/Scratch resize overlay.
 * Lifecycle is tied to @overlay destruction (and disable()).
 * @param {Meta.Window} metaWindow
 * @param {Clutter.Actor} overlay
 * @param {number} width
 * @param {number} height
 * @returns {Clutter.Actor | null}
 */
export function createOverlayBackdrop(metaWindow, overlay, width, height) {
    if (!isEnabled() || !floatingBackdrops || !metaWindow || !overlay)
        return null;

    const blurParams = detectDynamicBlur(metaWindow);
    if (!blurParams)
        return null;

    const effect = new RoundedBlurEffect({
        mode: Shell.BlurMode.BACKGROUND,
        radius: blurParams.radius,
        brightness: blurParams.brightness,
    });
    effect.setCornerRadius(getCurrentCornerRadius());

    const size = computeBlurBackdropSize(width, height) ?? { width: 1, height: 1 };
    const backdrop = new Clutter.Actor({
        name: BACKDROP_NAME,
        x: 0,
        y: 0,
        width: size.width,
        height: size.height,
        opacity: 255,
        reactive: false,
    });
    backdrop.add_effect_with_name(BLUR_EFFECT_NAME, effect);
    overlay.insert_child_at_index(backdrop, 0);

    const entry = {
        backdrop,
        effect,
        destroyId: 0,
    };
    entry.destroyId = backdrop.connect('destroy', () => {
        entry.destroyId = 0;
        entry.effect.disposeResources();
        entry.backdrop = null;
        floatingBackdrops?.delete(entry);
    });
    floatingBackdrops.add(entry);

    return backdrop;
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
