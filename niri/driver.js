import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {
    SPRING_PRESETS,
    EasingCurves,
    SpringSolver,
    DEFAULT_ANIMATION_SPEED,
    clampAnimationSpeed,
    scaleSpringPreset,
    scaleDurationMs,
    clutterPropName,
    computeTrackStepSec,
    snapValue,
} from './math.js';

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

function isVirtualTrack(prop) {
    return prop.startsWith('_motion_') || prop.startsWith('_niri_');
}

export class MotionDriver {
    constructor() {
        this._tracks = null;
        this._destroyIds = null;
        this._timeline = null;
        this._frameSignalId = 0;
        this._animationSpeed = DEFAULT_ANIMATION_SPEED;
    }

    setAnimationSpeed(speed) {
        this._animationSpeed = clampAnimationSpeed(speed);
    }

    getAnimationSpeed() {
        return this._animationSpeed;
    }

    enable() {
        if (this._tracks)
            return;
        this._tracks = new Map();
        this._destroyIds = new Map();
    }

    disable() {
        this._stopTimeline();

        const entries = this._tracks ? [...this._tracks.entries()] : [];
        const destroyIds = this._destroyIds ? [...this._destroyIds.entries()] : [];
        this._tracks = null;
        this._destroyIds = null;
        this._animationSpeed = DEFAULT_ANIMATION_SPEED;

        for (const [actor, id] of destroyIds)
            actor.disconnect(id);

        for (const [, propMap] of entries) {
            for (const track of propMap.values()) {
                try {
                    track.onStop?.(false);
                } catch (e) {
                    console.error('MotionDriver disable onStop failed:', e);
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
        const timeline = this._timeline;
        if (!timeline)
            return;
        this._timeline = null;
        if (this._frameSignalId) {
            const frameSignalId = this._frameSignalId;
            this._frameSignalId = 0;
            timeline.disconnect(frameSignalId);
        }
        timeline.stop();
    }

    _watchActor(actor) {
        if (!this._destroyIds || this._destroyIds.has(actor))
            return;
        const id = actor.connect('destroy', () => {
            this._destroyIds?.delete(actor);
            const propMap = this._tracks?.get(actor);
            if (propMap) {
                this._tracks.delete(actor);
                for (const track of propMap.values()) {
                    try {
                        track.onStop?.(true);
                    } catch (e) {
                        console.error('MotionDriver destroy onStop failed:', e);
                    }
                }
            }
            if (!this._tracks || this._tracks.size === 0)
                this._stopTimeline();
        });
        this._destroyIds.set(actor, id);
    }

    _detachActor(actor) {
        this._tracks?.delete(actor);
        const destroyId = this._destroyIds?.get(actor);
        if (destroyId) {
            this._destroyIds.delete(actor);
            actor.disconnect(destroyId);
        }
    }

    getVelocity(actor, prop) {
        const track = this._tracks?.get(actor)?.get(prop);
        return track ? track.lastVelocity : 0.0;
    }

    isAnimating(actor, prop = null) {
        const propMap = this._tracks?.get(actor);
        if (!propMap)
            return false;
        if (prop === null)
            return propMap.size > 0;
        return propMap.has(prop);
    }

    getTarget(actor, prop) {
        const track = this._tracks?.get(actor)?.get(prop);
        if (!track)
            return undefined;
        return track.kind === 'spring' ? track.target : track.to;
    }

    animateSpring(actor, prop, target, preset = SPRING_PRESETS.windowMovement, options = {}) {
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

        if (!this._tracks || !animationsAllowed()) {
            this.cancelProperty(actor, prop);
            if (!isVirtualTrack(prop)) {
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

        if (!isVirtualTrack(prop))
            actor.remove_transition(clutterPropName(prop));

        if (Math.abs(currentVal - target) <= minPosTol && Math.abs(v0) <= minVelTol) {
            if (!isVirtualTrack(prop))
                actor[prop] = finalValue;
            if (this._tracks.size === 0)
                this._stopTimeline();
            onUpdate?.(finalValue, 1.0, 1.0);
            onComplete?.();
            return;
        }

        const scaledPreset = scaleSpringPreset(preset, this._animationSpeed);
        const solver = new SpringSolver({
            from: currentVal,
            to: target,
            initialVelocity: v0,
            dampingRatio: scaledPreset.dampingRatio,
            stiffness: scaledPreset.stiffness,
            epsilon: scaledPreset.epsilon,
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
            firstTick: true,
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

    animateEasing(actor, key, preset = { durationMs: 150, curve: 'ease-out-quad' }, options = {}) {
        const {
            from = 0.0,
            to = 1.0,
            onUpdate = null,
            onComplete = null,
            onStop = null,
        } = options;

        if (!actor)
            return;

        if (!this._tracks || !animationsAllowed()) {
            this.cancelProperty(actor, key);
            onUpdate?.(to, 1.0, 1.0);
            onComplete?.();
            return;
        }

        const curveFn = typeof preset.curve === 'function'
            ? preset.curve
            : (EasingCurves[preset.curve] || EasingCurves['ease-out-quad']);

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

        const durationMs = scaleDurationMs(preset.durationMs || 150, this._animationSpeed);
        propMap.set(key, {
            kind: 'easing',
            from,
            to,
            durationSec: Math.max(0.01, durationMs / 1000.0),
            curveFn,
            lastUs: GLib.get_monotonic_time(),
            elapsedSec: 0.0,
            firstTick: true,
            lastValue: from,
            lastVelocity: 0.0,
            onUpdate,
            onComplete,
            onStop,
        });

        this._ensureTimeline();
    }

    cancelProperty(actor, prop) {
        const propMap = this._tracks?.get(actor);
        if (!propMap)
            return;
        const track = propMap.get(prop);
        if (!track)
            return;
        propMap.delete(prop);
        if (propMap.size === 0)
            this._detachActor(actor);
        track.onStop?.(false);
        if (!this._tracks || this._tracks.size === 0)
            this._stopTimeline();
    }

    cancelActor(actor) {
        const propMap = this._tracks?.get(actor);
        if (!propMap)
            return;
        const tracks = [...propMap.values()];
        this._detachActor(actor);
        for (const track of tracks)
            track.onStop?.(false);
        if (!this._tracks || this._tracks.size === 0)
            this._stopTimeline();
    }

    _tick() {
        if (!this._tracks)
            return;
        const nowUs = GLib.get_monotonic_time();
        const slowDown = getSlowDownFactor();
        const completedCallbacks = [];

        for (const [actor, propMap] of [...this._tracks.entries()]) {
            for (const [prop, track] of [...propMap.entries()]) {
                if (!this._tracks || propMap.get(prop) !== track)
                    continue;

                // Timeline already wraps at 1000 ms and scales delta internally; integrate
                // monotonic wall-clock delta once so slow_down_factor is never squared.
                const stepSec = computeTrackStepSec(nowUs - track.lastUs, track.firstTick, slowDown);
                track.lastUs = nowUs;
                if (track.firstTick)
                    track.firstTick = false;
                track.elapsedSec += stepSec;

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

                if (!isVirtualTrack(prop))
                    actor[prop] = appliedValue;

                if (track.onUpdate) {
                    try {
                        track.onUpdate(appliedValue, progress, clampedProgress);
                    } catch (e) {
                        console.error('MotionDriver onUpdate failed:', e);
                    }
                }

                if (settled && propMap.get(prop) === track) {
                    propMap.delete(prop);
                    if (track.onComplete)
                        completedCallbacks.push(track.onComplete);
                }
            }

            if (propMap.size === 0 && this._tracks?.get(actor) === propMap)
                this._detachActor(actor);
        }

        for (const cb of completedCallbacks) {
            if (!this._tracks)
                break;
            try {
                cb();
            } catch (e) {
                console.error('MotionDriver onComplete failed:', e);
            }
        }

        if (!this._tracks || this._tracks.size === 0)
            this._stopTimeline();
    }
}

export const driver = new MotionDriver();

export function enable() {
    driver.enable();
}

export function disable() {
    driver.disable();
}
