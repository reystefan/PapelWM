export const SPRING_PRESETS = Object.freeze({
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
});

export { SPRING_PRESETS as NIRI_PRESETS };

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

export const MAX_FIRST_TICK_SEC = 1.0 / 60.0;
export const MIN_ANIMATION_SPEED = 0.25;
export const MAX_ANIMATION_SPEED = 3.0;
export const DEFAULT_ANIMATION_SPEED = 1.0;

export function clampAnimationSpeed(speed) {
    if (typeof speed !== 'number' || !Number.isFinite(speed))
        return DEFAULT_ANIMATION_SPEED;
    return Math.max(MIN_ANIMATION_SPEED, Math.min(MAX_ANIMATION_SPEED, speed));
}

export function scaleSpringPreset(preset, speed = DEFAULT_ANIMATION_SPEED) {
    const s = clampAnimationSpeed(speed);
    if (s === 1.0)
        return preset;
    // Scaling stiffness by s^2 multiplies omega0 = sqrt(k) by s (settling time by 1/s)
    // while keeping dampingRatio exact and preserving C1 initialVelocity in px/s.
    return {
        ...preset,
        stiffness: preset.stiffness * s * s,
    };
}

export function scaleDurationMs(baseMs, speed = DEFAULT_ANIMATION_SPEED) {
    if (!Number.isFinite(baseMs) || baseMs <= 0)
        return 0;
    const s = clampAnimationSpeed(speed);
    return Math.max(10, Math.round(baseMs / s));
}

export function scaleDurationSec(baseSec, speed = DEFAULT_ANIMATION_SPEED) {
    if (!Number.isFinite(baseSec) || baseSec <= 0)
        return 0;
    const s = clampAnimationSpeed(speed);
    return Math.max(0.01, baseSec / s);
}

export function computeTrackStepSec(deltaUs, firstTick, slowDown = 1.0) {
    let dtSec = Math.max(0.0, deltaUs / 1e6);
    if (firstTick)
        dtSec = Math.min(dtSec, MAX_FIRST_TICK_SEC);
    const safeSlowDown = slowDown > 0 ? slowDown : 1.0;
    return dtSec / safeSlowDown;
}

export function clutterPropName(prop) {
    return prop.replaceAll('_', '-');
}

export function snapValue(value, scaleFactor) {
    return Math.round(value * scaleFactor) / scaleFactor;
}
