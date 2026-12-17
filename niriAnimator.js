import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

export const NIRI_PRESETS = Object.freeze({
    horizontalViewMovement: Object.freeze({
        kind: 'spring',
        dampingRatio: 1.0,
        stiffness: 800.0,
        epsilon: 0.0001,
    }),
    windowMovement: Object.freeze({
        kind: 'spring',
        dampingRatio: 1.0,
        stiffness: 800.0,
        epsilon: 0.0001,
    }),
    windowResize: Object.freeze({
        kind: 'spring',
        dampingRatio: 1.0,
        stiffness: 800.0,
        epsilon: 0.0001,
    }),
    overviewOpenClose: Object.freeze({
        kind: 'spring',
        dampingRatio: 1.0,
        stiffness: 800.0,
        epsilon: 0.0001,
    }),
    workspaceSwitch: Object.freeze({
        kind: 'spring',
        dampingRatio: 1.0,
        stiffness: 1000.0,
        epsilon: 0.0001,
    }),
    edgeBounce: Object.freeze({
        kind: 'spring',
        dampingRatio: 0.6,
        stiffness: 1000.0,
        epsilon: 0.001,
    }),
    windowOpen: Object.freeze({
        kind: 'easing',
        durationMs: 150,
        curve: 'ease-out-expo',
    }),
    windowClose: Object.freeze({
        kind: 'easing',
        durationMs: 150,
        curve: 'ease-out-quad',
    }),
});

/**
 * Check whether GNOME Shell settings currently permit animations.
 * @returns {boolean}
 */
export function animationsAllowed() {
    const stSettings = St.Settings.get();
    if (!stSettings.enable_animations)
        return false;
    return stSettings.reducedMotion !== St.ReducedMotion.REDUCE;
}

/**
 * Return the active St slow-down factor, falling back to 1.0 when unset.
 * @returns {number}
 */
export function getSlowDownFactor() {
    const factor = St.Settings.get().slow_down_factor;
    return factor > 0 ? factor : 1.0;
}

export const EasingCurves = Object.freeze({
    linear: t => t,
    'ease-out-quad': t => 1.0 - (1.0 - t) * (1.0 - t),
    'ease-out-cubic': t => 1.0 - Math.pow(1.0 - t, 3),
    'ease-out-expo': t => (t >= 1.0 ? 1.0 : 1.0 - Math.pow(2.0, -10.0 * t)),

    cubicBezier(x1, y1, x2, y2) {
        const sampleX = u => ((1.0 - 3.0 * x2 + 3.0 * x1) * u + (3.0 * x2 - 6.0 * x1)) * u * u + 3.0 * x1 * u;
        const sampleY = u => ((1.0 - 3.0 * y2 + 3.0 * y1) * u + (3.0 * y2 - 6.0 * y1)) * u * u + 3.0 * y1 * u;
        const sampleDX = u => (3.0 * (1.0 - 3.0 * x2 + 3.0 * x1) * u + 2.0 * (3.0 * x2 - 6.0 * x1)) * u + 3.0 * x1;

        return t => {
            if (t <= 0.0)
                return 0.0;
            if (t >= 1.0)
                return 1.0;
            let u = t;
            for (let i = 0; i < 6; i++) {
                const err = sampleX(u) - t;
                if (Math.abs(err) < 1e-6)
                    break;
                const d = sampleDX(u);
                if (Math.abs(d) < 1e-6)
                    break;
                u = Math.max(0.0, Math.min(1.0, u - err / d));
            }
            return sampleY(u);
        };
    },
});

/**
 * Closed-form analytical unit-mass damped harmonic oscillator with C1 velocity continuity.
 */
export class SpringSolver {
    constructor({
        from,
        to,
        initialVelocity = 0.0,
        dampingRatio = 1.0,
        stiffness = 800.0,
        epsilon = 0.0001,
        minPosTol = 0.1,
        minVelTol = 0.5,
    }) {
        this.from = from;
        this.to = to;
        this.initialVelocity = initialVelocity;
        this.dampingRatio = Math.max(0.05, dampingRatio);
        this.stiffness = Math.max(1.0, stiffness);
        this.epsilon = Math.max(1e-6, epsilon);

        this._y0 = from - to;
        this._omega0 = Math.sqrt(this.stiffness);
        this._beta = this.dampingRatio * this._omega0;

        // Amplitude-scaled tolerances with absolute floors prevent a 4s stall when from === to with v0 != 0
        const amplitude = Math.max(Math.abs(this._y0), Math.abs(this.initialVelocity) / this._omega0);
        this._posTol = Math.max(minPosTol, this.epsilon * amplitude);
        this._velTol = Math.max(minVelTol, this.epsilon * amplitude * this._omega0 * 2.0);

        this._clampedCrossed = false;

        if (Math.abs(this.dampingRatio - 1.0) < 1e-5) {
            this._regime = 'critical';
            this._A = this._y0;
            this._B = this.initialVelocity + this._omega0 * this._y0;
        } else if (this.dampingRatio < 1.0) {
            this._regime = 'underdamped';
            this._omegaD = this._omega0 * Math.sqrt(1.0 - this.dampingRatio * this.dampingRatio);
            this._A = this._y0;
            this._B = (this.initialVelocity + this._beta * this._y0) / this._omegaD;
        } else {
            this._regime = 'overdamped';
            const gamma = this._omega0 * Math.sqrt(this.dampingRatio * this.dampingRatio - 1.0);
            this._r1 = -this._beta + gamma;
            this._r2 = -this._beta - gamma;
            const inv2Gamma = 1.0 / (2.0 * gamma);
            this._c1 = (this.initialVelocity - this._r2 * this._y0) * inv2Gamma;
            this._c2 = (this._r1 * this._y0 - this.initialVelocity) * inv2Gamma;
        }
    }

    evaluate(tSec) {
        if (tSec <= 0.0) {
            return {
                value: this.from,
                velocity: this.initialVelocity,
                progress: 0.0,
                clampedProgress: 0.0,
                settled: false,
            };
        }

        let y;
        let v;

        if (this._regime === 'critical') {
            const e = Math.exp(-this._omega0 * tSec);
            const lin = this._A + this._B * tSec;
            y = lin * e;
            v = (this._B - this._omega0 * lin) * e;
        } else if (this._regime === 'underdamped') {
            const e = Math.exp(-this._beta * tSec);
            const wt = this._omegaD * tSec;
            const c = Math.cos(wt);
            const s = Math.sin(wt);
            y = e * (this._A * c + this._B * s);
            v = e * (
                (-this._beta * this._A + this._omegaD * this._B) * c +
                (-this._beta * this._B - this._omegaD * this._A) * s
            );
        } else {
            const e1 = Math.exp(this._r1 * tSec);
            const e2 = Math.exp(this._r2 * tSec);
            y = this._c1 * e1 + this._c2 * e2;
            v = this._c1 * this._r1 * e1 + this._c2 * this._r2 * e2;
        }

        const settled = (Math.abs(y) <= this._posTol && Math.abs(v) <= this._velTol) || tSec >= 4.0;
        const value = settled ? this.to : this.to + y;
        const velocity = settled ? 0.0 : v;

        const rawProgress = Math.abs(this._y0) > 1e-6 ? 1.0 - (y / this._y0) : 1.0;
        if (rawProgress >= 1.0 || settled)
            this._clampedCrossed = true;

        const clampedProgress = this._clampedCrossed ? 1.0 : Math.max(0.0, Math.min(1.0, rawProgress));
        return {
            value,
            velocity,
            progress: settled ? 1.0 : rawProgress,
            clampedProgress,
            settled,
        };
    }
}

function setFloatUniform(effect, name, val) {
    const gval = new GObject.Value();
    gval.init(GObject.TYPE_FLOAT);
    gval.set_float(val);
    effect.set_uniform_value(name, gval);
}

function setIntUniform(effect, name, val) {
    const gval = new GObject.Value();
    gval.init(GObject.TYPE_INT);
    gval.set_int(val);
    effect.set_uniform_value(name, gval);
}

function clutterPropName(prop) {
    return prop.replaceAll('_', '-');
}

function snapValue(value, scaleFactor) {
    return Math.round(value * scaleFactor) / scaleFactor;
}

/**
 * Niri-style window open/close fragment shader via Clutter.ShaderEffect + Cogl.Snippet.
 */
export const NiriOpenCloseEffect = GObject.registerClass({
    GTypeName: 'PaperWMNiriOpenCloseEffect',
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
    GTypeName: 'PaperWMNiriResizeCropEffect',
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
    GTypeName: 'PaperWMNiriOverviewEdgeFadeEffect',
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

class NiriMotionDriver {
    constructor() {
        this._tracks = new Map();
        this._destroyIds = new Map();
        this._timeline = null;
        this._frameSignalId = 0;
        this._enabled = false;
    }

    enable() {
        this._enabled = true;
    }

    disable() {
        this._enabled = false;
        this._stopTimeline();

        const entries = [...this._tracks.entries()];
        const destroyIds = [...this._destroyIds.entries()];
        this._tracks.clear();
        this._destroyIds.clear();

        for (const [actor, id] of destroyIds) {
            try {
                actor.disconnect(id);
            } catch (e) {
                // Actor may already be disposed on C side
            }
        }

        for (const [, propMap] of entries) {
            for (const track of propMap.values()) {
                try {
                    track.onStop?.(false);
                } catch (e) {
                    console.error('NiriMotionDriver disable onStop failed:', e);
                }
            }
        }
    }

    isTimelineRunning() {
        return this._timeline !== null;
    }

    _ensureTimeline() {
        if (this._timeline)
            return;
        this._timeline = new Clutter.Timeline({
            actor: global.stage,
            duration: 1000,
            repeat_count: -1,
        });
        this._frameSignalId = this._timeline.connect('new-frame', () => this._tick());
        this._timeline.start();
    }

    _stopTimeline() {
        if (!this._timeline)
            return;
        if (this._frameSignalId) {
            try {
                this._timeline.disconnect(this._frameSignalId);
            } catch (e) {
                // Timeline may already be disposed
            }
            this._frameSignalId = 0;
        }
        try {
            this._timeline.stop();
        } catch (e) {
            // Timeline may already be disposed
        }
        this._timeline = null;
    }

    _watchActor(actor) {
        if (this._destroyIds.has(actor))
            return;
        const id = actor.connect('destroy', () => {
            this._destroyIds.delete(actor);
            const propMap = this._tracks.get(actor);
            if (propMap) {
                this._tracks.delete(actor);
                for (const track of propMap.values()) {
                    try {
                        track.onStop?.(true);
                    } catch (e) {
                        console.error('NiriMotionDriver destroy onStop failed:', e);
                    }
                }
            }
            if (this._tracks.size === 0)
                this._stopTimeline();
        });
        this._destroyIds.set(actor, id);
    }

    _detachActor(actor) {
        this._tracks.delete(actor);
        const destroyId = this._destroyIds.get(actor);
        if (destroyId) {
            this._destroyIds.delete(actor);
            try {
                actor.disconnect(destroyId);
            } catch (e) {
                // Actor may already be disposed on C side
            }
        }
    }

    getVelocity(actor, prop) {
        const track = this._tracks.get(actor)?.get(prop);
        return track ? track.lastVelocity : 0.0;
    }

    isAnimating(actor, prop = null) {
        const propMap = this._tracks.get(actor);
        if (!propMap)
            return false;
        if (prop === null)
            return propMap.size > 0;
        return propMap.has(prop);
    }

    getTarget(actor, prop) {
        const track = this._tracks.get(actor)?.get(prop);
        if (!track)
            return undefined;
        return track.kind === 'spring' ? track.target : track.to;
    }

    animateSpring(actor, prop, target, preset = NIRI_PRESETS.windowMovement, options = {}) {
        const {
            initialVelocity = undefined,
            snapToPixel = false,
            scaleFactor = 1.0,
            onUpdate = null,
            onComplete = null,
            onStop = null,
        } = options;

        if (!actor)
            return;

        const isUnitProp = prop === 'scale_x' || prop === 'scale_y';
        const minPosTol = isUnitProp ? 1e-4 : 0.1;
        const minVelTol = isUnitProp ? 1e-3 : 0.5;
        const finalValue = snapToPixel ? snapValue(target, scaleFactor) : target;

        if (!this._enabled || !animationsAllowed()) {
            this.cancelProperty(actor, prop);
            if (!prop.startsWith('_niri_')) {
                actor.remove_transition(clutterPropName(prop));
                actor[prop] = finalValue;
            }
            onUpdate?.(finalValue, 1.0, 1.0);
            onComplete?.();
            return;
        }

        const propMap = this._tracks.get(actor);
        const prevTrack = propMap?.get(prop);
        const currentVal = prevTrack
            ? prevTrack.lastValue
            : (options.from !== undefined ? options.from : actor[prop]);
        const v0 = initialVelocity !== undefined && initialVelocity !== null
            ? initialVelocity
            : (prevTrack ? prevTrack.lastVelocity : 0.0);

        if (prevTrack) {
            propMap.delete(prop);
            if (propMap.size === 0)
                this._detachActor(actor);
            prevTrack.onStop?.(false);
        }

        if (!prop.startsWith('_niri_'))
            actor.remove_transition(clutterPropName(prop));

        if (Math.abs(currentVal - target) <= minPosTol && Math.abs(v0) <= minVelTol) {
            if (!prop.startsWith('_niri_'))
                actor[prop] = finalValue;
            if (this._tracks.size === 0)
                this._stopTimeline();
            onUpdate?.(finalValue, 1.0, 1.0);
            onComplete?.();
            return;
        }

        const solver = new SpringSolver({
            from: currentVal,
            to: target,
            initialVelocity: v0,
            dampingRatio: preset.dampingRatio,
            stiffness: preset.stiffness,
            epsilon: preset.epsilon,
            minPosTol,
            minVelTol,
        });

        this._watchActor(actor);
        let activeMap = this._tracks.get(actor);
        if (!activeMap) {
            activeMap = new Map();
            this._tracks.set(actor, activeMap);
        }

        activeMap.set(prop, {
            kind: 'spring',
            solver,
            lastUs: GLib.get_monotonic_time(),
            elapsedSec: 0.0,
            lastValue: currentVal,
            lastVelocity: v0,
            target,
            snapToPixel,
            scaleFactor,
            onUpdate,
            onComplete,
            onStop,
        });

        this._ensureTimeline();
    }

    animateEasing(actor, key, preset = NIRI_PRESETS.windowOpen, options = {}) {
        const {
            from = 0.0,
            to = 1.0,
            onUpdate = null,
            onComplete = null,
            onStop = null,
        } = options;

        if (!actor)
            return;

        if (!this._enabled || !animationsAllowed()) {
            this.cancelProperty(actor, key);
            onUpdate?.(to, 1.0, 1.0);
            onComplete?.();
            return;
        }

        const curveFn = typeof preset.curve === 'function'
            ? preset.curve
            : (EasingCurves[preset.curve] || EasingCurves['ease-out-expo']);

        const existingMap = this._tracks.get(actor);
        const prevTrack = existingMap?.get(key);
        if (prevTrack) {
            existingMap.delete(key);
            if (existingMap.size === 0)
                this._detachActor(actor);
            prevTrack.onStop?.(false);
        }

        this._watchActor(actor);
        let propMap = this._tracks.get(actor);
        if (!propMap) {
            propMap = new Map();
            this._tracks.set(actor, propMap);
        }

        propMap.set(key, {
            kind: 'easing',
            from,
            to,
            durationSec: Math.max(0.01, (preset.durationMs || 150) / 1000.0),
            curveFn,
            lastUs: GLib.get_monotonic_time(),
            elapsedSec: 0.0,
            lastValue: from,
            lastVelocity: 0.0,
            onUpdate,
            onComplete,
            onStop,
        });

        this._ensureTimeline();
    }

    cancelProperty(actor, prop) {
        const propMap = this._tracks.get(actor);
        if (!propMap)
            return;
        const track = propMap.get(prop);
        if (!track)
            return;
        propMap.delete(prop);
        if (propMap.size === 0)
            this._detachActor(actor);
        track.onStop?.(false);
        if (this._tracks.size === 0)
            this._stopTimeline();
    }

    cancelActor(actor) {
        const propMap = this._tracks.get(actor);
        if (!propMap)
            return;
        const tracks = [...propMap.values()];
        this._detachActor(actor);
        for (const track of tracks)
            track.onStop?.(false);
        if (this._tracks.size === 0)
            this._stopTimeline();
    }

    _tick() {
        const nowUs = GLib.get_monotonic_time();
        const slowDown = getSlowDownFactor();
        const completedCallbacks = [];

        for (const [actor, propMap] of [...this._tracks.entries()]) {
            for (const [prop, track] of [...propMap.entries()]) {
                if (propMap.get(prop) !== track)
                    continue;

                // Timeline already wraps at 1000 ms and scales delta internally; integrate
                // monotonic wall-clock delta once so slow_down_factor is never squared.
                const dtSec = Math.max(0.0, (nowUs - track.lastUs) / 1e6);
                track.lastUs = nowUs;
                track.elapsedSec += dtSec / slowDown;

                let value;
                let progress;
                let clampedProgress;
                let settled;

                if (track.kind === 'spring') {
                    const res = track.solver.evaluate(track.elapsedSec);
                    value = res.value;
                    progress = res.progress;
                    clampedProgress = res.clampedProgress;
                    settled = res.settled;
                    track.lastValue = value;
                    track.lastVelocity = res.velocity;
                } else {
                    const rawT = Math.min(1.0, track.elapsedSec / track.durationSec);
                    progress = track.curveFn(rawT);
                    clampedProgress = Math.max(0.0, Math.min(1.0, progress));
                    value = track.from + (track.to - track.from) * progress;
                    settled = rawT >= 1.0;
                    track.lastValue = value;
                }

                const appliedValue = (settled && track.snapToPixel)
                    ? snapValue(track.target, track.scaleFactor)
                    : value;

                if (!prop.startsWith('_niri_'))
                    actor[prop] = appliedValue;

                if (track.onUpdate) {
                    try {
                        track.onUpdate(appliedValue, progress, clampedProgress);
                    } catch (e) {
                        console.error('NiriMotionDriver onUpdate failed:', e);
                    }
                }

                if (settled && propMap.get(prop) === track) {
                    propMap.delete(prop);
                    if (track.onComplete)
                        completedCallbacks.push(track.onComplete);
                }
            }

            if (propMap.size === 0 && this._tracks.get(actor) === propMap)
                this._detachActor(actor);
        }

        for (const cb of completedCallbacks) {
            if (!this._enabled)
                break;
            try {
                cb();
            } catch (e) {
                console.error('NiriMotionDriver onComplete failed:', e);
            }
        }

        if (this._tracks.size === 0)
            this._stopTimeline();
    }
}

export const driver = new NiriMotionDriver();

export function enable() {
    driver.enable();
}

export function disable() {
    driver.disable();
}
