import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';

import {
    computeEffectiveCrossfadeProgress,
    computeNiriResizeGeometry,
    computeScaledCsdTransform,
} from './resizeMath.js';

const DAMAGE_REFRESH_MAX_CAPTURES = 2;
const DAMAGE_REFRESH_MIN_INTERVAL_US = 24000;
const DAMAGE_REFRESH_MAX_PROGRESS = 0.85;
const RETARGET_PROMOTE_PROGRESS = 0.45;

const RESIZE_DECLARATIONS = [
    'uniform float u_progress;',
    'uniform int u_has_next;',
    'uniform float u_opacity;',
    'uniform float u_prev_uv_x;',
    'uniform float u_prev_uv_y;',
    'uniform float u_prev_uv_w;',
    'uniform float u_prev_uv_h;',
    'uniform float u_next_uv_x;',
    'uniform float u_next_uv_y;',
    'uniform float u_next_uv_w;',
    'uniform float u_next_uv_h;',
].join('\n');

const RESIZE_CODE = [
    'vec2 quad_uv = cogl_tex_coord_in[0].xy;',
    'vec2 uv_prev = vec2(u_prev_uv_x, u_prev_uv_y) + quad_uv * vec2(u_prev_uv_w, u_prev_uv_h);',
    'vec4 color_prev = (uv_prev.x >= 0.0 && uv_prev.x <= 1.0 && uv_prev.y >= 0.0 && uv_prev.y <= 1.0)',
    '    ? texture2D(cogl_sampler0, uv_prev)',
    '    : vec4(0.0);',
    'vec4 color = color_prev;',
    'if (u_has_next != 0 && u_progress > 0.0001) {',
    '    vec2 uv_next = vec2(u_next_uv_x, u_next_uv_y) + quad_uv * vec2(u_next_uv_w, u_next_uv_h);',
    '    vec4 color_next = (uv_next.x >= 0.0 && uv_next.x <= 1.0 && uv_next.y >= 0.0 && uv_next.y <= 1.0)',
    '        ? texture2D(cogl_sampler1, uv_next)',
    '        : vec4(0.0);',
    '    color = mix(color_prev, color_next, clamp(u_progress, 0.0, 1.0));',
    '}',
    'cogl_color_out = color * u_opacity;',
].join('\n');

let resizeSnippet = null;
let sharedBox = null;

function getResizeSnippet() {
    if (!resizeSnippet) {
        resizeSnippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, RESIZE_DECLARATIONS, null);
        resizeSnippet.set_replace(RESIZE_CODE);
    }
    return resizeSnippet;
}

function getSharedBox(x1, y1, x2, y2) {
    if (!sharedBox)
        sharedBox = new Clutter.ActorBox();
    sharedBox.init(x1, y1, x2, y2);
    return sharedBox;
}

/**
 * Release cached Cogl/Clutter resources held by the Niri resize backend so
 * switching away from `'niri'` or disabling the extension retains zero GPU objects.
 */
export function clearNiriResizeResources() {
    resizeSnippet = null;
    sharedBox = null;
}

function captureActorTexture(actor) {
    if (!actor || actor.is_destroyed() || actor.get_stage() === null)
        return null;
    if (actor.width <= 0 || actor.height <= 0)
        return null;

    let content = null;
    try {
        content = actor.paint_to_content(null);
    } catch {
        return null;
    }
    if (!(content instanceof Clutter.TextureContent))
        return null;

    const texture = content.get_texture();
    if (!texture || texture.get_width() <= 0 || texture.get_height() <= 0)
        return null;

    return { content, texture };
}

function readWindowMetrics(metaWindow) {
    const frame = metaWindow.get_frame_rect();
    const buffer = metaWindow.get_buffer_rect();
    return {
        frameW: Math.max(1, frame.width),
        frameH: Math.max(1, frame.height),
        bufW: Math.max(1, buffer.width),
        bufH: Math.max(1, buffer.height),
        csdOffsetX: buffer.x - frame.x,
        csdOffsetY: buffer.y - frame.y,
    };
}

function cancelDeferredCapture(backendState) {
    if (!backendState.captureLaterId)
        return;
    const id = backendState.captureLaterId;
    backendState.captureLaterId = 0;
    global.compositor.get_laters().remove(id);
}

function disarmDamageRefresh(backendState, ctx) {
    backendState.remainingDamageCaptures = 0;
    if (!backendState.damageSignalId)
        return;
    const id = backendState.damageSignalId;
    backendState.damageSignalId = 0;
    if (ctx.actor && !ctx.actorDestroyed && !ctx.actor.is_destroyed())
        ctx.actor.disconnect(id);
}

/**
 * Single-pass GPU multi-texture resize actor using one `Clutter.PipelineNode`
 * and a `Cogl.Pipeline` fragment snippet (layer 0 = prevTex, layer 1 = nextTex).
 *
 * Avoids `Clutter.ShaderEffect` and per-frame offscreen FBOs entirely.
 * Intentionally omits JS `dispose` / `vfunc_set_actor` overrides to prevent
 * GJS GC sweep warnings; callers invoke `disposeResources()` synchronously.
 */
const NiriResizeActor = GObject.registerClass({
    GTypeName: 'PapelWMNiriResizeActor',
}, class NiriResizeActor extends Clutter.Actor {
    constructor(params = {}) {
        super(params);
        this._prevContent = null;
        this._prevTex = null;
        this._nextContent = null;
        this._nextTex = null;

        this._pipeline = null;
        this._pipelineCtx = null;
        this._boundPrevTex = null;
        this._boundNextTex = null;

        this._uProgress = -1;
        this._uHasNext = -1;
        this._uOpacity = -1;
        this._uPrevUvX = -1;
        this._uPrevUvY = -1;
        this._uPrevUvW = -1;
        this._uPrevUvH = -1;
        this._uNextUvX = -1;
        this._uNextUvY = -1;
        this._uNextUvW = -1;
        this._uNextUvH = -1;

        this._geom = null;
        this._progress = 0.0;
    }

    setPrevTexture(content, texture) {
        this._prevContent = content;
        this._prevTex = texture;
        this.queue_redraw();
    }

    setNextTexture(content, texture) {
        this._nextContent = content;
        this._nextTex = texture;
        this.queue_redraw();
    }

    clearNextTexture() {
        this._nextContent = null;
        this._nextTex = null;
        this.queue_redraw();
    }

    setRenderState(geom, progress) {
        this._geom = geom;
        this._progress = Math.max(0.0, Math.min(1.0, progress));
        this.queue_redraw();
    }

    disposeResources() {
        this._pipeline = null;
        this._pipelineCtx = null;
        this._boundPrevTex = null;
        this._boundNextTex = null;
        this._prevContent = null;
        this._prevTex = null;
        this._nextContent = null;
        this._nextTex = null;
        this._geom = null;
        this._progress = 0.0;
        this._uProgress = -1;
        this._uHasNext = -1;
        this._uOpacity = -1;
        this._uPrevUvX = -1;
        this._uPrevUvY = -1;
        this._uPrevUvW = -1;
        this._uPrevUvH = -1;
        this._uNextUvX = -1;
        this._uNextUvY = -1;
        this._uNextUvW = -1;
        this._uNextUvH = -1;
    }

    _ensurePipeline(ctx) {
        if (this._pipeline && this._pipelineCtx === ctx)
            return this._pipeline;

        const pipeline = Cogl.Pipeline.new(ctx);
        for (const layer of [0, 1]) {
            pipeline.set_layer_filters(layer, Cogl.PipelineFilter.LINEAR, Cogl.PipelineFilter.LINEAR);
            pipeline.set_layer_wrap_mode_s(layer, Cogl.PipelineWrapMode.CLAMP_TO_EDGE);
            pipeline.set_layer_wrap_mode_t(layer, Cogl.PipelineWrapMode.CLAMP_TO_EDGE);
        }
        pipeline.add_snippet(getResizeSnippet());

        this._pipeline = pipeline;
        this._pipelineCtx = ctx;
        this._boundPrevTex = null;
        this._boundNextTex = null;

        this._uProgress = pipeline.get_uniform_location('u_progress');
        this._uHasNext = pipeline.get_uniform_location('u_has_next');
        this._uOpacity = pipeline.get_uniform_location('u_opacity');
        this._uPrevUvX = pipeline.get_uniform_location('u_prev_uv_x');
        this._uPrevUvY = pipeline.get_uniform_location('u_prev_uv_y');
        this._uPrevUvW = pipeline.get_uniform_location('u_prev_uv_w');
        this._uPrevUvH = pipeline.get_uniform_location('u_prev_uv_h');
        this._uNextUvX = pipeline.get_uniform_location('u_next_uv_x');
        this._uNextUvY = pipeline.get_uniform_location('u_next_uv_y');
        this._uNextUvW = pipeline.get_uniform_location('u_next_uv_w');
        this._uNextUvH = pipeline.get_uniform_location('u_next_uv_h');
        return pipeline;
    }

    vfunc_paint_node(node, paintContext) {
        const prevTex = this._prevTex;
        const geom = this._geom;
        if (!prevTex || !geom)
            return;

        const opacity = this.get_paint_opacity() / 255.0;
        const w = this.width;
        const h = this.height;
        if (opacity <= 0.0 || w <= 0 || h <= 0)
            return;

        const hasNext = Boolean(geom.hasNext && this._nextTex);
        const layer1Tex = hasNext ? this._nextTex : prevTex;

        const ctx = paintContext.get_framebuffer().get_context();
        const pipeline = this._ensurePipeline(ctx);

        if (this._boundPrevTex !== prevTex) {
            pipeline.set_layer_texture(0, prevTex);
            this._boundPrevTex = prevTex;
        }
        if (this._boundNextTex !== layer1Tex) {
            pipeline.set_layer_texture(1, layer1Tex);
            this._boundNextTex = layer1Tex;
        }

        pipeline.set_uniform_1f(this._uProgress, hasNext ? this._progress : 0.0);
        pipeline.set_uniform_1i(this._uHasNext, hasNext ? 1 : 0);
        pipeline.set_uniform_1f(this._uOpacity, opacity);
        pipeline.set_uniform_1f(this._uPrevUvX, geom.prevUvX);
        pipeline.set_uniform_1f(this._uPrevUvY, geom.prevUvY);
        pipeline.set_uniform_1f(this._uPrevUvW, geom.prevUvW);
        pipeline.set_uniform_1f(this._uPrevUvH, geom.prevUvH);
        pipeline.set_uniform_1f(this._uNextUvX, geom.nextUvX);
        pipeline.set_uniform_1f(this._uNextUvY, geom.nextUvY);
        pipeline.set_uniform_1f(this._uNextUvW, geom.nextUvW);
        pipeline.set_uniform_1f(this._uNextUvH, geom.nextUvH);

        const pipelineNode = new Clutter.PipelineNode(pipeline);
        pipelineNode.set_name('PapelWMNiriResizeActor');
        pipelineNode.add_texture_rectangle(getSharedBox(0, 0, w, h), 0, 0, 1, 1);
        node.add_child(pipelineNode);
    }
});

/**
 * Create the Niri-style single-pass multi-texture resize visual backend.
 *
 * Renders old and new window snapshots in a single `Clutter.PipelineNode`
 * pass with premultiplied-alpha crossfade, CSD shadow alignment, and zero
 * per-frame offscreen FBOs.
 *
 * @returns {import('./manualResize.js').ResizeBackend}
 */
export function createNiriResizeBackend() {
    function captureNextSnapshot(backend, ctx, { markFadeStartIfNew = false } = {}) {
        const backendState = ctx.backendState;
        if (!backendState || !backendState.resizeActor || ctx.overlayDestroyed ||
            ctx.actorDestroyed || !ctx.actor || ctx.actor.is_destroyed())
            return false;

        const captured = captureActorTexture(ctx.actor);
        if (!captured)
            return false;

        const wasHasNext = backendState.hasNext;
        backendState.nextMetrics = readWindowMetrics(ctx.metaWindow);
        backendState.nextContent = captured.content;
        backendState.nextTex = captured.texture;
        backendState.hasNext = true;
        backendState.resizeActor.setNextTexture(captured.content, captured.texture);

        if (markFadeStartIfNew && !wasHasNext)
            backendState.fadeStartProgress = backendState.lastProgress;

        backend.update(ctx, ctx.curW, ctx.curH, backendState.lastProgress);
        return true;
    }

    function scheduleDeferredCapture(backend, ctx) {
        const backendState = ctx.backendState;
        if (!backendState || !backendState.resizeActor || ctx.overlayDestroyed)
            return;

        cancelDeferredCapture(backendState);
        backendState.captureLaterId = global.compositor.get_laters().add(
            Meta.LaterType.BEFORE_REDRAW,
            () => {
                backendState.captureLaterId = 0;
                if (ctx.backendState !== backendState || ctx.overlayDestroyed)
                    return GLib.SOURCE_REMOVE;
                captureNextSnapshot(backend, ctx, { markFadeStartIfNew: true });
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    function armPostCommitDamageRefresh(backend, ctx) {
        const backendState = ctx.backendState;
        if (!backendState || !backendState.resizeActor || ctx.overlayDestroyed ||
            ctx.actorDestroyed || !ctx.actor || ctx.actor.is_destroyed())
            return;

        backendState.remainingDamageCaptures = DAMAGE_REFRESH_MAX_CAPTURES;
        if (backendState.damageSignalId)
            return;

        backendState.damageSignalId = ctx.actor.connect('damaged', () => {
            if (ctx.backendState !== backendState || ctx.overlayDestroyed) {
                disarmDamageRefresh(backendState, ctx);
                return;
            }
            if (backendState.remainingDamageCaptures <= 0 ||
                backendState.lastProgress >= DAMAGE_REFRESH_MAX_PROGRESS) {
                disarmDamageRefresh(backendState, ctx);
                return;
            }

            const nowUs = GLib.get_monotonic_time();
            if (nowUs - backendState.lastDamageCaptureUs < DAMAGE_REFRESH_MIN_INTERVAL_US)
                return;

            backendState.lastDamageCaptureUs = nowUs;
            backendState.remainingDamageCaptures--;
            captureNextSnapshot(backend, ctx, { markFadeStartIfNew: true });

            if (backendState.remainingDamageCaptures <= 0)
                disarmDamageRefresh(backendState, ctx);
        });
    }

    return {
        id: 'niri',

        create(ctx) {
            ctx.overlay.clip_to_allocation = false;

            const prevContent = ctx.prevSnapshot?.content ?? null;
            const prevTex = prevContent instanceof Clutter.TextureContent
                ? prevContent.get_texture()
                : null;

            const prevMetrics = {
                frameW: Math.max(1, ctx.prevFrameW),
                frameH: Math.max(1, ctx.prevFrameH),
                bufW: Math.max(1, ctx.prevBufW),
                bufH: Math.max(1, ctx.prevBufH),
                csdOffsetX: ctx.prevCsdOffsetX,
                csdOffsetY: ctx.prevCsdOffsetY,
            };

            if (!prevTex) {
                // Graceful fallback if snapshot content did not expose a Cogl.Texture
                const fallbackSnapshot = ctx.prevSnapshot;
                if (fallbackSnapshot) {
                    fallbackSnapshot.set_pivot_point(0, 0);
                    fallbackSnapshot.set_position(ctx.prevCsdOffsetX, ctx.prevCsdOffsetY);
                    fallbackSnapshot.set_size(ctx.prevBufW, ctx.prevBufH);
                    fallbackSnapshot.set_scale(1.0, 1.0);
                    fallbackSnapshot.opacity = 255;
                    ctx.overlay.add_child(fallbackSnapshot);
                }
                ctx.backendState = {
                    fallbackSnapshot,
                    framePumpClone: null,
                    resizeActor: null,
                    prevContent: null,
                    prevTex: null,
                    nextContent: null,
                    nextTex: null,
                    prevMetrics,
                    nextMetrics: null,
                    hasNext: false,
                    lastProgress: 0.0,
                    fadeStartProgress: 0.0,
                    captureLaterId: 0,
                    damageSignalId: 0,
                    remainingDamageCaptures: 0,
                    lastDamageCaptureUs: 0,
                };
                return;
            }

            // Keep Mutter delivering wl_surface.frame callbacks while the real actor
            // is hidden and clone.cloneActor.opacity is 0 during the resize transition.
            const framePumpClone = new Clutter.Clone({
                source: ctx.actor,
                x: 0,
                y: 0,
                width: 1,
                height: 1,
                opacity: 1,
                reactive: false,
            });

            const resizeActor = new NiriResizeActor({
                reactive: false,
            });
            resizeActor.setPrevTexture(prevContent, prevTex);

            // Release the unused wrapper actor now that prevContent is strongly held
            // by resizeActor (keeping its Cogl.Texture alive for the pipeline).
            if (ctx.prevSnapshot) {
                ctx.prevSnapshot.content = null;
                ctx.prevSnapshot.destroy();
                ctx.prevSnapshot = null;
            }

            // Preserve any floating BlurCompat backdrop already inserted at index 0
            ctx.overlay.add_child(framePumpClone);
            ctx.overlay.add_child(resizeActor);

            ctx.backendState = {
                fallbackSnapshot: null,
                framePumpClone,
                resizeActor,
                prevContent,
                prevTex,
                nextContent: null,
                nextTex: null,
                prevMetrics,
                nextMetrics: null,
                hasNext: false,
                lastProgress: 0.0,
                fadeStartProgress: 0.0,
                captureLaterId: 0,
                damageSignalId: 0,
                remainingDamageCaptures: 0,
                lastDamageCaptureUs: 0,
            };

            this.update(ctx, ctx.curW, ctx.curH, 0.0);
        },

        onBufferReady(ctx) {
            const backendState = ctx.backendState;
            if (!backendState || !backendState.resizeActor || ctx.overlayDestroyed)
                return;

            const committed =
                ctx.nextFrameW !== ctx.preRequestW ||
                ctx.nextFrameH !== ctx.preRequestH ||
                ctx.nextBufW !== backendState.prevMetrics.bufW ||
                ctx.nextBufH !== backendState.prevMetrics.bufH;
            if (!committed)
                return;

            captureNextSnapshot(this, ctx, { markFadeStartIfNew: false });
            scheduleDeferredCapture(this, ctx);
            armPostCommitDamageRefresh(this, ctx);
        },

        onBufferUpdated(ctx) {
            const backendState = ctx.backendState;
            if (!backendState || !backendState.resizeActor || ctx.overlayDestroyed)
                return;

            captureNextSnapshot(this, ctx, { markFadeStartIfNew: true });
            scheduleDeferredCapture(this, ctx);
            armPostCommitDamageRefresh(this, ctx);
        },

        onRetarget(ctx) {
            const backendState = ctx.backendState;
            if (!backendState || ctx.overlayDestroyed)
                return;

            cancelDeferredCapture(backendState);
            disarmDamageRefresh(backendState, ctx);

            if (!backendState.resizeActor)
                return;

            if (!ctx.springsStarted) {
                if (backendState.hasNext) {
                    backendState.hasNext = false;
                    backendState.nextMetrics = null;
                    backendState.nextContent = null;
                    backendState.nextTex = null;
                    backendState.resizeActor.clearNextTexture();
                }
                backendState.lastProgress = 0.0;
                backendState.fadeStartProgress = 0.0;
                this.update(ctx, ctx.curW, ctx.curH, 0.0);
                return;
            }

            if (backendState.hasNext && backendState.lastProgress >= RETARGET_PROMOTE_PROGRESS) {
                backendState.prevMetrics = backendState.nextMetrics;
                backendState.prevContent = backendState.nextContent;
                backendState.prevTex = backendState.nextTex;
                backendState.resizeActor.setPrevTexture(
                    backendState.prevContent,
                    backendState.prevTex
                );
            }

            backendState.hasNext = false;
            backendState.nextMetrics = null;
            backendState.nextContent = null;
            backendState.nextTex = null;
            backendState.resizeActor.clearNextTexture();
            backendState.lastProgress = 0.0;
            backendState.fadeStartProgress = 0.0;
            this.update(ctx, ctx.curW, ctx.curH, 0.0);
        },

        update(ctx, curW, curH, clampedProgress) {
            const backendState = ctx.backendState;
            if (!backendState || ctx.overlayDestroyed)
                return;

            const p = Math.max(0.0, Math.min(1.0, clampedProgress));
            backendState.lastProgress = p;

            if (backendState.fallbackSnapshot) {
                const t = computeScaledCsdTransform(
                    curW,
                    curH,
                    backendState.prevMetrics.frameW,
                    backendState.prevMetrics.frameH,
                    backendState.prevMetrics.csdOffsetX,
                    backendState.prevMetrics.csdOffsetY
                );
                backendState.fallbackSnapshot.set_scale(t.scaleX, t.scaleY);
                backendState.fallbackSnapshot.set_position(t.x, t.y);
                return;
            }

            const resizeActor = backendState.resizeActor;
            if (!resizeActor)
                return;

            const geom = computeNiriResizeGeometry(
                curW,
                curH,
                backendState.prevMetrics,
                backendState.hasNext ? backendState.nextMetrics : null
            );
            resizeActor.set_position(geom.drawX, geom.drawY);
            resizeActor.set_size(geom.drawW, geom.drawH);

            const effProgress = backendState.hasNext
                ? computeEffectiveCrossfadeProgress(p, backendState.fadeStartProgress)
                : 0.0;
            resizeActor.setRenderState(geom, effProgress);
        },

        destroy(ctx) {
            const backendState = ctx.backendState;
            if (!backendState)
                return;

            cancelDeferredCapture(backendState);
            disarmDamageRefresh(backendState, ctx);

            if (!ctx.overlayDestroyed && backendState.framePumpClone)
                backendState.framePumpClone.source = null;

            backendState.resizeActor?.disposeResources();
            backendState.fallbackSnapshot = null;
            backendState.framePumpClone = null;
            backendState.resizeActor = null;
            backendState.prevContent = null;
            backendState.prevTex = null;
            backendState.nextContent = null;
            backendState.nextTex = null;
            backendState.prevMetrics = null;
            backendState.nextMetrics = null;
            ctx.backendState = null;
        },
    };
}
