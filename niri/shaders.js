import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';

export function setFloatUniform(effect, name, val) {
    const gval = new GObject.Value();
    gval.init(GObject.TYPE_FLOAT);
    gval.set_float(val);
    effect.set_uniform_value(name, gval);
}

export function setIntUniform(effect, name, val) {
    const gval = new GObject.Value();
    gval.init(GObject.TYPE_INT);
    gval.set_int(val);
    effect.set_uniform_value(name, gval);
}

/**
 * Niri-style window open/close fragment shader via Clutter.ShaderEffect + Cogl.Snippet.
 */
export const NiriOpenCloseEffect = GObject.registerClass({
    GTypeName: 'PapelWMNiriOpenCloseEffect',
}, class NiriOpenCloseEffect extends Clutter.ShaderEffect {
    _init(mode = 'open') {
        super._init();
        this._mode = mode;
        this._progress = mode === 'open' ? 0.0 : 1.0;
        this._clampedProgress = this._progress;
    }

    setProgress(progress, clampedProgress = progress) {
        this._progress = progress;
        this._clampedProgress = clampedProgress;
        const actor = this.get_actor();
        if (actor) {
            this.queue_repaint();
            actor.queue_redraw();
        }
    }

    vfunc_get_static_snippet() {
        const declarations = `
            uniform sampler2D tex;
            uniform float niri_progress;
            uniform float niri_clamped_progress;
            uniform float niri_is_close;
        `;
        const code = `
            float p = clamp(niri_clamped_progress, 0.0, 1.0);
            float alpha = mix(p, 1.0 - p, niri_is_close);
            vec2 uv = cogl_tex_coord_in[0].xy;

            float zoom = mix(0.94, 1.0, alpha);
            vec2 centered = (uv - vec2(0.5)) / max(zoom, 0.001) + vec2(0.5);

            if (centered.x < 0.0 || centered.x > 1.0 || centered.y < 0.0 || centered.y > 1.0) {
                cogl_color_out = vec4(0.0);
            } else {
                vec4 texel = texture2D(tex, centered);
                cogl_color_out = texel * cogl_color_in * alpha;
            }
        `;
        const snippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, declarations, null);
        snippet.set_replace(code);
        return snippet;
    }

    vfunc_paint_target(node, paintContext) {
        setIntUniform(this, 'tex', 0);
        setFloatUniform(this, 'niri_progress', this._progress);
        setFloatUniform(this, 'niri_clamped_progress', this._clampedProgress);
        setFloatUniform(this, 'niri_is_close', this._mode === 'close' ? 1.0 : 0.0);
        super.vfunc_paint_target(node, paintContext);
    }
});

/**
 * Progressive crop-on-grow / crossfade-on-shrink shader via Clutter.ShaderEffect + Cogl.Snippet.
 */
export const NiriResizeCropEffect = GObject.registerClass({
    GTypeName: 'PapelWMNiriResizeCropEffect',
}, class NiriResizeCropEffect extends Clutter.ShaderEffect {
    _init() {
        super._init();
        this._clipRatioX = 1.0;
        this._clipRatioY = 1.0;
        this._alpha = 1.0;
    }

    setCrop(clipRatioX, clipRatioY, alpha) {
        this._clipRatioX = Math.max(0.0, Math.min(1.0, clipRatioX));
        this._clipRatioY = Math.max(0.0, Math.min(1.0, clipRatioY));
        this._alpha = Math.max(0.0, Math.min(1.0, alpha));
        const actor = this.get_actor();
        if (actor) {
            this.queue_repaint();
            actor.queue_redraw();
        }
    }

    vfunc_get_static_snippet() {
        const declarations = `
            uniform sampler2D tex;
            uniform float u_clip_x;
            uniform float u_clip_y;
            uniform float u_alpha;
        `;
        const code = `
            vec2 uv = cogl_tex_coord_in[0].xy;
            if (uv.x > u_clip_x || uv.y > u_clip_y) {
                cogl_color_out = vec4(0.0);
            } else {
                float edgeX = u_clip_x <= 0.001 ? 0.0
                    : (u_clip_x >= 0.999 ? 1.0
                        : 1.0 - smoothstep(max(0.0, u_clip_x - 0.002), u_clip_x, uv.x));
                float edgeY = u_clip_y <= 0.001 ? 0.0
                    : (u_clip_y >= 0.999 ? 1.0
                        : 1.0 - smoothstep(max(0.0, u_clip_y - 0.002), u_clip_y, uv.y));
                vec4 sampleColor = texture2D(tex, uv);
                cogl_color_out = sampleColor * cogl_color_in * (u_alpha * edgeX * edgeY);
            }
        `;
        const snippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, declarations, null);
        snippet.set_replace(code);
        return snippet;
    }

    vfunc_paint_target(node, paintContext) {
        setIntUniform(this, 'tex', 0);
        setFloatUniform(this, 'u_clip_x', this._clipRatioX);
        setFloatUniform(this, 'u_clip_y', this._clipRatioY);
        setFloatUniform(this, 'u_alpha', this._alpha);
        super.vfunc_paint_target(node, paintContext);
    }
});

/**
 * Horizontal edge-fade shader for overflowing Overview window previews via Clutter.ShaderEffect + Cogl.Snippet.
 */
export const NiriOverviewEdgeFadeEffect = GObject.registerClass({
    GTypeName: 'PapelWMNiriOverviewEdgeFadeEffect',
}, class NiriOverviewEdgeFadeEffect extends Clutter.ShaderEffect {
    _init() {
        super._init();
        this._leftStart = 0.0;
        this._leftEnd = 0.0;
        this._rightStart = 1.0;
        this._rightEnd = 1.0;
        this._leftActive = 0.0;
        this._rightActive = 0.0;
        this._strength = 0.0;
    }

    setFade({
        leftStart = 0.0,
        leftEnd = 0.0,
        rightStart = 1.0,
        rightEnd = 1.0,
        leftActive = false,
        rightActive = false,
        strength = 1.0,
    }) {
        const nextLeftActive = leftActive ? 1.0 : 0.0;
        const nextRightActive = rightActive ? 1.0 : 0.0;
        const nextStrength = Math.max(0.0, Math.min(1.0, strength));

        const changed =
            Math.abs(this._leftStart - leftStart) > 1e-4 ||
            Math.abs(this._leftEnd - leftEnd) > 1e-4 ||
            Math.abs(this._rightStart - rightStart) > 1e-4 ||
            Math.abs(this._rightEnd - rightEnd) > 1e-4 ||
            this._leftActive !== nextLeftActive ||
            this._rightActive !== nextRightActive ||
            Math.abs(this._strength - nextStrength) > 1e-4;

        if (!changed)
            return;

        this._leftStart = leftStart;
        this._leftEnd = leftEnd;
        this._rightStart = rightStart;
        this._rightEnd = rightEnd;
        this._leftActive = nextLeftActive;
        this._rightActive = nextRightActive;
        this._strength = nextStrength;

        const actor = this.get_actor();
        if (actor) {
            this.queue_repaint();
            actor.queue_redraw();
        }
    }

    vfunc_get_static_snippet() {
        const declarations = `
            uniform sampler2D tex;
            uniform float u_left_start;
            uniform float u_left_end;
            uniform float u_right_start;
            uniform float u_right_end;
            uniform float u_left_active;
            uniform float u_right_active;
            uniform float u_strength;
        `;
        const code = `
            vec2 uv = cogl_tex_coord_in[0].xy;
            float leftMask = 1.0;
            if (u_left_active > 0.5) {
                float spanL = max(0.0001, u_left_end - u_left_start);
                float tL = clamp((uv.x - u_left_start) / spanL, 0.0, 1.0);
                leftMask = tL * tL * (3.0 - 2.0 * tL);
            }

            float rightMask = 1.0;
            if (u_right_active > 0.5) {
                float spanR = max(0.0001, u_right_end - u_right_start);
                float tR = clamp((uv.x - u_right_start) / spanR, 0.0, 1.0);
                rightMask = 1.0 - (tR * tR * (3.0 - 2.0 * tR));
            }

            float rawMask = leftMask * rightMask;
            float mask = mix(1.0, rawMask, clamp(u_strength, 0.0, 1.0));
            vec4 sampleColor = texture2D(tex, uv);
            cogl_color_out = sampleColor * cogl_color_in * mask;
        `;
        const snippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, declarations, null);
        snippet.set_replace(code);
        return snippet;
    }

    vfunc_paint_target(node, paintContext) {
        setIntUniform(this, 'tex', 0);
        setFloatUniform(this, 'u_left_start', this._leftStart);
        setFloatUniform(this, 'u_left_end', this._leftEnd);
        setFloatUniform(this, 'u_right_start', this._rightStart);
        setFloatUniform(this, 'u_right_end', this._rightEnd);
        setFloatUniform(this, 'u_left_active', this._leftActive);
        setFloatUniform(this, 'u_right_active', this._rightActive);
        setFloatUniform(this, 'u_strength', this._strength);
        super.vfunc_paint_target(node, paintContext);
    }
});
