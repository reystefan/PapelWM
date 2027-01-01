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
 * Horizontal edge-fade shader for overflowing Overview window previews via Clutter.ShaderEffect + Cogl.Snippet.
 */
export const OverviewEdgeFadeEffect = GObject.registerClass({
    GTypeName: 'PapelWMOverviewEdgeFadeEffect',
}, class OverviewEdgeFadeEffect extends Clutter.ShaderEffect {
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

export { OverviewEdgeFadeEffect as NiriOverviewEdgeFadeEffect };
