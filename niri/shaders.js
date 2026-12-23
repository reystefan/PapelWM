import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';

const USE_LEGACY_GLSL_EFFECT = Boolean(Shell.GLSLEffect);

function setLegacyFloatUniform(effect, location, val) {
    if (location >= 0)
        effect.set_uniform_float(location, 1, [val]);
}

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
 * Progressive crop-on-grow / crossfade-on-shrink shader.
 * Uses Shell.GLSLEffect on GNOME Shell 50 and Clutter.ShaderEffect + Cogl.Snippet on 51+.
 */
export const NiriResizeCropEffect = USE_LEGACY_GLSL_EFFECT
    ? GObject.registerClass({
        GTypeName: 'PapelWMNiriResizeCropLegacyEffect',
    }, class NiriResizeCropLegacyEffect extends Shell.GLSLEffect {
        constructor() {
            super();
            this._clipRatioX = 1.0;
            this._clipRatioY = 1.0;
            this._alpha = 1.0;
            this._uClipX = this.get_uniform_location('u_clip_x');
            this._uClipY = this.get_uniform_location('u_clip_y');
            this._uAlpha = this.get_uniform_location('u_alpha');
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

        vfunc_build_pipeline() {
            const declarations = `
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
                    cogl_color_out *= (u_alpha * edgeX * edgeY);
                }
            `;
            this.add_glsl_snippet(Cogl.SnippetHook.FRAGMENT, declarations, code, false);
        }

        vfunc_paint_target(node, paintContext) {
            setLegacyFloatUniform(this, this._uClipX, this._clipRatioX);
            setLegacyFloatUniform(this, this._uClipY, this._clipRatioY);
            setLegacyFloatUniform(this, this._uAlpha, this._alpha);
            super.vfunc_paint_target(node, paintContext);
        }
    })
    : GObject.registerClass({
        GTypeName: 'PapelWMNiriResizeCropEffect',
    }, class NiriResizeCropEffect extends Clutter.ShaderEffect {
        constructor() {
            super();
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
 * Horizontal edge-fade shader for overflowing Overview window previews.
 * Uses Shell.GLSLEffect on GNOME Shell 50 and Clutter.ShaderEffect + Cogl.Snippet on 51+.
 */
export const NiriOverviewEdgeFadeEffect = USE_LEGACY_GLSL_EFFECT
    ? GObject.registerClass({
        GTypeName: 'PapelWMNiriOverviewEdgeFadeLegacyEffect',
    }, class NiriOverviewEdgeFadeLegacyEffect extends Shell.GLSLEffect {
        constructor() {
            super();
            this._leftStart = 0.0;
            this._leftEnd = 0.0;
            this._rightStart = 1.0;
            this._rightEnd = 1.0;
            this._leftActive = 0.0;
            this._rightActive = 0.0;
            this._strength = 0.0;
            this._uLeftStart = this.get_uniform_location('u_left_start');
            this._uLeftEnd = this.get_uniform_location('u_left_end');
            this._uRightStart = this.get_uniform_location('u_right_start');
            this._uRightEnd = this.get_uniform_location('u_right_end');
            this._uLeftActive = this.get_uniform_location('u_left_active');
            this._uRightActive = this.get_uniform_location('u_right_active');
            this._uStrength = this.get_uniform_location('u_strength');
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

        vfunc_build_pipeline() {
            const declarations = `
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
                cogl_color_out *= mask;
            `;
            this.add_glsl_snippet(Cogl.SnippetHook.FRAGMENT, declarations, code, false);
        }

        vfunc_paint_target(node, paintContext) {
            setLegacyFloatUniform(this, this._uLeftStart, this._leftStart);
            setLegacyFloatUniform(this, this._uLeftEnd, this._leftEnd);
            setLegacyFloatUniform(this, this._uRightStart, this._rightStart);
            setLegacyFloatUniform(this, this._uRightEnd, this._rightEnd);
            setLegacyFloatUniform(this, this._uLeftActive, this._leftActive);
            setLegacyFloatUniform(this, this._uRightActive, this._rightActive);
            setLegacyFloatUniform(this, this._uStrength, this._strength);
            super.vfunc_paint_target(node, paintContext);
        }
    })
    : GObject.registerClass({
        GTypeName: 'PapelWMNiriOverviewEdgeFadeEffect',
    }, class NiriOverviewEdgeFadeEffect extends Clutter.ShaderEffect {
        constructor() {
            super();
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
