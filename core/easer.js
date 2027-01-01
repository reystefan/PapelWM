/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2017-2026 PaperWM contributors (https://github.com/paperwm/PaperWM)
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Clutter from 'gi://Clutter';

import {
    driver as MotionDriver,
    SPRING_PRESETS,
    scaleDurationSec,
} from '../motion/animator.js';

const DEFAULT_AUX_ANIMATION_SEC = 0.25;

export function getAuxAnimationTime(baseSec = DEFAULT_AUX_ANIMATION_SEC) {
    return scaleDurationSec(baseSec, MotionDriver.getAnimationSpeed());
}

/**
 * Animation bridge that routes spatial properties (`x`, `y`, `scale_x`, `scale_y`)
 * and `springPreset` requests to `MotionDriver` analytical springs, falling back to
 * `actor.ease()` for opacity or mixed Clutter transitions.
 */
export const Easer = {
    /**
     * Safer time setting to essentially disable easer animation.
     * Setting values lower than this can cause side effects such as
     * jumpy three-finger left/right swiping.
     */
    ANIMATION_SAFE_TIME: 0.03,

    /**
     * Instant override duration. Setting to 0 can have side effects and
     * cause race conditions in Clutter transitions.
     */
    ANIMATION_INSTANT_TIME: 0.0001,

    addEase(actor, params) {
        if (!actor || !params)
            return;

        const {
            time,
            duration,
            mode,
            instant,
            transition: _transition,
            onComplete,
            onStopped,
            springPreset,
            initialVelocities,
            snapToPixel,
            scaleFactor,
            ...numericProps
        } = params;

        const propKeys = Object.keys(numericProps);
        const isInstant = instant === true || time === 0 || duration === 0;
        const spatialOnly = propKeys.length > 0 && propKeys.every(k =>
            k === 'x' || k === 'y' || k === 'scale_x' || k === 'scale_y'
        );

        if ((springPreset || spatialOnly) && propKeys.length > 0) {
            if (isInstant) {
                for (const [k, v] of Object.entries(numericProps)) {
                    MotionDriver.cancelProperty(actor, k);
                    actor.remove_transition(k.replaceAll('_', '-'));
                    actor[k] = v;
                }
                onStopped?.(true);
                onComplete?.();
                return;
            }

            this.springTo(actor, numericProps, springPreset || SPRING_PRESETS.windowMovement, {
                initialVelocities,
                snapToPixel,
                scaleFactor,
                onComplete,
                onStopped,
            });
            return;
        }

        // Cancel conflicting spatial spring tracks when a mixed/legacy Clutter ease takes over
        for (const k of propKeys) {
            if (k === 'x' || k === 'y' || k === 'scale_x' || k === 'scale_y')
                MotionDriver.cancelProperty(actor, k);
        }

        const easeParams = { ...numericProps };
        if (time !== undefined) {
            easeParams.duration = this._safeDuration(time, instant);
        } else if (duration !== undefined) {
            easeParams.duration = duration;
        } else if (instant === true) {
            easeParams.duration = this._safeDuration(0, true);
        }

        easeParams.mode = mode ?? Clutter.AnimationMode.EASE_IN_OUT_QUAD;
        if (onComplete)
            easeParams.onComplete = onComplete;
        if (onStopped)
            easeParams.onStopped = onStopped;

        actor.ease(easeParams);
    },

    springTo(actor, props, preset = SPRING_PRESETS.windowMovement, options = {}) {
        if (!actor)
            return;

        const entries = Object.entries(props);
        if (entries.length === 0) {
            options.onStopped?.(true);
            options.onComplete?.();
            return;
        }

        let pending = entries.length;
        let stoppedFired = false;

        const onOneDone = () => {
            pending--;
            if (pending === 0) {
                if (!stoppedFired) {
                    stoppedFired = true;
                    options.onStopped?.(true);
                }
                options.onComplete?.();
            }
        };

        const onOneStop = () => {
            if (!stoppedFired) {
                stoppedFired = true;
                options.onStopped?.(false);
            }
        };

        for (const [prop, target] of entries) {
            const v0 = options.initialVelocities?.[prop];
            MotionDriver.animateSpring(actor, prop, target, preset, {
                initialVelocity: v0,
                snapToPixel: options.snapToPixel ?? (prop === 'x' || prop === 'y'),
                scaleFactor: options.scaleFactor ?? 1.0,
                onComplete: onOneDone,
                onStop: onOneStop,
            });
        }
    },

    _safeDuration(time, instant) {
        let duration = Math.max(time, this.ANIMATION_SAFE_TIME);
        if (instant === true)
            duration = this.ANIMATION_INSTANT_TIME;

        return duration * 1000;
    },

    removeEase(actor) {
        if (!actor)
            return;
        MotionDriver.cancelActor(actor);
        actor.remove_all_transitions();
    },

    isEasing(actor) {
        if (!actor)
            return false;
        return Boolean(
            MotionDriver.isAnimating(actor) ||
            actor.get_transition('x') ||
            actor.get_transition('y') ||
            actor.get_transition('scale-x') ||
            actor.get_transition('scale-y')
        );
    },

    getTarget(actor, prop) {
        const motionTarget = MotionDriver.getTarget(actor, prop);
        if (motionTarget !== undefined)
            return motionTarget;
        return actor?.get_transition(prop.replaceAll('_', '-'))?.get_interval()?.final;
    },
};
