import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    SPRING_PRESETS,
    EasingCurves,
    SpringSolver,
    MAX_FIRST_TICK_SEC,
    MIN_ANIMATION_SPEED,
    MAX_ANIMATION_SPEED,
    DEFAULT_ANIMATION_SPEED,
    clampAnimationSpeed,
    scaleSpringPreset,
    scaleDurationMs,
    scaleDurationSec,
    clutterPropName,
    computeTrackStepSec,
    snapValue,
} from '../../motion/math.js';

describe('SpringSolver', () => {
    it('exhibits overshoot and converges in underdamped regime (dampingRatio < 1)', () => {
        const solver = new SpringSolver({
            from: 0,
            to: 100,
            dampingRatio: 0.5,
            stiffness: 800,
            epsilon: 0.0001,
        });

        let maxValue = -Infinity;
        let sawClampedLock = false;
        let lastEval = null;

        for (let i = 1; i <= 400; i++) {
            const res = solver.evaluate(i * 0.005);
            if (res.value > maxValue)
                maxValue = res.value;
            if (res.progress >= 1.0)
                sawClampedLock = true;
            if (sawClampedLock)
                assert.equal(res.clampedProgress, 1.0);
            lastEval = res;
            if (res.settled)
                break;
        }

        assert.ok(maxValue > 100, `expected overshoot > 100, got ${maxValue}`);
        assert.equal(lastEval.settled, true);
        assert.equal(lastEval.value, 100);
        assert.equal(lastEval.velocity, 0);
        assert.equal(lastEval.progress, 1.0);
        assert.equal(lastEval.clampedProgress, 1.0);
    });

    it('converges monotonically without overshoot in critically damped regime (dampingRatio = 1)', () => {
        const preset = SPRING_PRESETS.windowMovement;
        const solver = new SpringSolver({
            from: 0,
            to: 500,
            initialVelocity: 0,
            dampingRatio: preset.dampingRatio,
            stiffness: preset.stiffness,
            epsilon: preset.epsilon,
        });

        let prevValue = 0;
        let settledAt = null;
        let lastEval = null;

        for (let i = 1; i <= 400; i++) {
            const t = i * 0.005;
            const res = solver.evaluate(t);
            assert.ok(res.value >= prevValue - 1e-9, `expected monotonic increase at t=${t}`);
            assert.ok(res.value <= 500 + 1e-9, `expected no overshoot at t=${t}, got ${res.value}`);
            prevValue = res.value;
            lastEval = res;
            if (res.settled) {
                settledAt = t;
                break;
            }
        }

        assert.ok(settledAt !== null && settledAt < 1.0, `expected quick settle < 1s, got ${settledAt}`);
        assert.equal(lastEval.settled, true);
        assert.equal(lastEval.value, 500);
        assert.equal(lastEval.velocity, 0);
    });

    it('converges monotonically and slower than critical damping in overdamped regime (dampingRatio > 1)', () => {
        const stiffness = 800;
        const critical = new SpringSolver({ from: 0, to: 400, dampingRatio: 1.0, stiffness });
        const overdamped = new SpringSolver({ from: 0, to: 400, dampingRatio: 1.8, stiffness });

        let prev = 0;
        let criticalSettleT = null;
        let overSettleT = null;
        let lastOver = null;

        for (let i = 1; i <= 600; i++) {
            const t = i * 0.005;
            if (criticalSettleT === null && critical.evaluate(t).settled)
                criticalSettleT = t;

            const res = overdamped.evaluate(t);
            assert.ok(res.value >= prev - 1e-9, `expected monotonic increase at t=${t}`);
            assert.ok(res.value <= 400 + 1e-9, `expected no overshoot at t=${t}`);
            prev = res.value;
            lastOver = res;
            if (res.settled) {
                overSettleT = t;
                break;
            }
        }

        assert.ok(overSettleT !== null && overSettleT < 4.0);
        assert.ok(criticalSettleT !== null && overSettleT > criticalSettleT);
        assert.equal(lastOver.settled, true);
        assert.equal(lastOver.value, 400);
        assert.equal(lastOver.velocity, 0);
    });

    it('preserves C1 velocity continuity for non-zero initialVelocity and mid-flight retargets', () => {
        const v0 = -1200;
        const solver = new SpringSolver({
            from: 100,
            to: 300,
            initialVelocity: v0,
            dampingRatio: 1.0,
            stiffness: 800,
        });

        const atZero = solver.evaluate(0);
        assert.equal(atZero.value, 100);
        assert.equal(atZero.velocity, v0);
        assert.equal(atZero.settled, false);

        const dt = 1e-6;
        const nearZero = solver.evaluate(dt);
        const empiricalVel = (nearZero.value - 100) / dt;
        assert.ok(Math.abs(empiricalVel - v0) < 1.0, `expected empirical v ~ ${v0}, got ${empiricalVel}`);
        assert.ok(Math.abs(nearZero.velocity - v0) < 1.0);
        assert.ok(nearZero.value < 100, 'negative initialVelocity should move opposite to target initially');

        // Retarget mid-flight preserving position and velocity
        const mid = solver.evaluate(0.05);
        const retargeted = new SpringSolver({
            from: mid.value,
            to: 50,
            initialVelocity: mid.velocity,
            dampingRatio: 1.0,
            stiffness: 800,
        });
        const afterRetarget = retargeted.evaluate(dt);
        const retargetVel = (afterRetarget.value - mid.value) / dt;
        assert.ok(Math.abs(retargetVel - mid.velocity) < 1.0);

        // Guaranteed convergence after retarget
        const settled = retargeted.evaluate(2.0);
        assert.equal(settled.settled, true);
        assert.equal(settled.value, 50);
    });

    it('handles degenerate case (from === to) with zero and non-zero initialVelocity', () => {
        const staticSolver = new SpringSolver({ from: 250, to: 250, initialVelocity: 0 });
        const staticStep = staticSolver.evaluate(0.016);
        assert.equal(staticStep.settled, true);
        assert.equal(staticStep.value, 250);
        assert.equal(staticStep.velocity, 0);
        assert.equal(staticStep.progress, 1.0);
        assert.equal(staticStep.clampedProgress, 1.0);

        const kickedSolver = new SpringSolver({
            from: 250,
            to: 250,
            initialVelocity: 800,
            dampingRatio: 1.0,
            stiffness: 800,
        });

        const peak = kickedSolver.evaluate(0.03);
        assert.ok(peak.value > 250, 'initial kick should deflect away from target');

        let settleT = null;
        for (let i = 1; i <= 400; i++) {
            const t = i * 0.005;
            if (kickedSolver.evaluate(t).settled) {
                settleT = t;
                break;
            }
        }
        assert.ok(settleT !== null && settleT < 1.0, `expected early settle < 1s, got ${settleT}`);
    });

    it('stays finite and stable at dt = 0, negative dt, and very large dt', () => {
        for (const dampingRatio of [0.5, 1.0, 1.6]) {
            const solver = new SpringSolver({
                from: 10,
                to: 90,
                initialVelocity: 200,
                dampingRatio,
                stiffness: 900,
            });

            for (const t of [-1.0, 0.0]) {
                const res = solver.evaluate(t);
                assert.equal(res.value, 10);
                assert.equal(res.velocity, 200);
                assert.equal(res.settled, false);
                assert.ok(Number.isFinite(res.value) && Number.isFinite(res.velocity));
            }

            for (const t of [4.0, 100.0, 1e6]) {
                const res = solver.evaluate(t);
                assert.equal(res.settled, true);
                assert.equal(res.value, 90);
                assert.equal(res.velocity, 0);
                assert.equal(res.progress, 1.0);
                assert.equal(res.clampedProgress, 1.0);
                assert.ok(Number.isFinite(res.value) && Number.isFinite(res.velocity));
            }
        }
    });
});

describe('EasingCurves', () => {
    it('is frozen and hits exact 0/1 boundaries monotonically for named curves', () => {
        assert.equal(Object.isFrozen(EasingCurves), true);

        const names = ['linear', 'ease-out-quad', 'ease-out-cubic', 'ease-out-expo'];
        for (const name of names) {
            const fn = EasingCurves[name];
            assert.equal(typeof fn, 'function');
            assert.equal(fn(0), 0, `${name}(0) should be 0`);
            assert.equal(fn(1), 1, `${name}(1) should be 1`);

            let prev = 0;
            for (let i = 1; i <= 100; i++) {
                const t = i / 100;
                const y = fn(t);
                assert.ok(y >= prev - 1e-12, `${name} not monotonic at t=${t}`);
                assert.ok(y >= 0 && y <= 1, `${name} out of [0,1] at t=${t}`);
                prev = y;
            }
        }

        assert.equal(EasingCurves.linear(0.5), 0.5);
        assert.equal(EasingCurves['ease-out-quad'](0.5), 0.75);
        assert.equal(EasingCurves['ease-out-cubic'](0.5), 0.875);
    });

    it('computes cubicBezier accurately and clamps out-of-range inputs', () => {
        const linearBezier = EasingCurves.cubicBezier(0, 0, 1, 1);
        assert.equal(linearBezier(-0.5), 0);
        assert.equal(linearBezier(0), 0);
        assert.equal(linearBezier(1), 1);
        assert.equal(linearBezier(1.5), 1);
        for (let i = 1; i < 20; i++) {
            const t = i / 20;
            assert.ok(Math.abs(linearBezier(t) - t) < 1e-5);
        }

        // Standard CSS ease-out-like bezier (0.25, 0.1, 0.25, 1.0)
        const [x1, y1, x2, y2] = [0.25, 0.1, 0.25, 1.0];
        const curve = EasingCurves.cubicBezier(x1, y1, x2, y2);
        assert.equal(curve(-10), 0);
        assert.equal(curve(0), 0);
        assert.equal(curve(1), 1);
        assert.equal(curve(10), 1);

        const sampleX = u => ((1 - 3 * x2 + 3 * x1) * u + (3 * x2 - 6 * x1)) * u * u + 3 * x1 * u;
        const sampleY = u => ((1 - 3 * y2 + 3 * y1) * u + (3 * y2 - 6 * y1)) * u * u + 3 * y1 * u;

        let prev = 0;
        for (let i = 1; i <= 50; i++) {
            const u = i / 50;
            const x = sampleX(u);
            const expectedY = sampleY(u);
            const actualY = curve(x);
            assert.ok(Math.abs(actualY - expectedY) < 1e-5, `bezier mismatch at u=${u}: ${actualY} vs ${expectedY}`);
            assert.ok(actualY >= prev - 1e-12);
            prev = actualY;
        }
    });
});

describe('SPRING_PRESETS', () => {
    it('is deeply frozen and every preset has valid parameters', () => {
        assert.equal(Object.isFrozen(SPRING_PRESETS), true);
        const entries = Object.entries(SPRING_PRESETS);
        assert.ok(entries.length >= 6);

        for (const [name, preset] of entries) {
            assert.equal(Object.isFrozen(preset), true, `preset ${name} should be frozen`);
            if (preset.kind === 'spring') {
                assert.ok(Number.isFinite(preset.dampingRatio) && preset.dampingRatio > 0, `${name} dampingRatio`);
                assert.ok(Number.isFinite(preset.stiffness) && preset.stiffness > 0, `${name} stiffness`);
                assert.ok(Number.isFinite(preset.epsilon) && preset.epsilon > 0, `${name} epsilon`);

                const solver = new SpringSolver({ from: 0, to: 1000, ...preset });
                assert.equal(solver.evaluate(4.0).settled, true);
            } else if (preset.kind === 'easing') {
                assert.ok(Number.isFinite(preset.durationMs) && preset.durationMs > 0, `${name} durationMs`);
                assert.equal(typeof EasingCurves[preset.curve], 'function', `${name} curve ${preset.curve}`);
            } else {
                assert.fail(`Unexpected preset kind for ${name}: ${preset.kind}`);
            }
        }
    });
});

describe('computeTrackStepSec', () => {
    it('caps firstTick stalls to 1/60s while preserving smaller high-refresh deltas', () => {
        assert.equal(computeTrackStepSec(50_000, true, 1.0), MAX_FIRST_TICK_SEC);
        assert.equal(computeTrackStepSec(120_000, true, 1.0), MAX_FIRST_TICK_SEC);
        assert.equal(computeTrackStepSec(8_333, true, 1.0), 8_333 / 1e6);
        assert.equal(computeTrackStepSec(50_000, false, 1.0), 0.05);
    });

    it('clamps non-positive deltas and applies slowDown once with safe fallback', () => {
        assert.equal(computeTrackStepSec(0, true, 1.0), 0);
        assert.equal(computeTrackStepSec(-10_000, true, 1.0), 0);
        assert.equal(computeTrackStepSec(-10_000, false, 2.0), 0);
        assert.equal(computeTrackStepSec(120_000, true, 3.0), MAX_FIRST_TICK_SEC / 3.0);
        assert.equal(computeTrackStepSec(30_000, false, 3.0), 0.01);
        assert.equal(computeTrackStepSec(10_000, false, 0), 0.01);
        assert.equal(computeTrackStepSec(10_000, false, -1), 0.01);
    });

    it('prevents large first-frame spring jumps after setup/commit stalls while keeping C1 velocity', () => {
        const preset = SPRING_PRESETS.windowResize;
        const solver = new SpringSolver({ from: 700, to: 1000, ...preset });

        const cappedStep = computeTrackStepSec(60_000, true, 1.0);
        const uncappedStep = computeTrackStepSec(60_000, false, 1.0);

        const cappedRes = solver.evaluate(cappedStep);
        const uncappedRes = solver.evaluate(uncappedStep);

        assert.ok(cappedRes.progress < 0.1, `expected capped first tick < 10%, got ${cappedRes.progress}`);
        assert.ok(uncappedRes.progress > 0.4, `expected uncapped 60ms jump > 40%, got ${uncappedRes.progress}`);

        // Retarget preserving velocity after capped first tick
        const retargeted = new SpringSolver({
            from: cappedRes.value,
            to: 600,
            initialVelocity: cappedRes.velocity,
            ...preset,
        });
        const atZero = retargeted.evaluate(0);
        assert.equal(atZero.value, cappedRes.value);
        assert.equal(atZero.velocity, cappedRes.velocity);
    });
});

describe('clutterPropName and snapValue', () => {
    it('normalizes underscores to dashes for Clutter transition property names', () => {
        assert.equal(clutterPropName('scale_x'), 'scale-x');
        assert.equal(clutterPropName('scale_y'), 'scale-y');
        assert.equal(clutterPropName('pivot_point_x'), 'pivot-point-x');
        assert.equal(clutterPropName('x'), 'x');
    });

    it('snaps values to physical pixels across integer and fractional HiDPI scales', () => {
        for (const scale of [1, 1.25, 1.5, 2]) {
            assert.equal(snapValue(0, scale), 0);
            assert.equal(snapValue(100, scale), 100);

            for (const val of [12.3, 12.74, -45.6, 333.333]) {
                const snapped = snapValue(val, scale);
                assert.ok(Number.isFinite(snapped));
                // Idempotent
                assert.equal(snapValue(snapped, scale), snapped);
                // Within half a physical pixel
                assert.ok(Math.abs(snapped - val) <= (0.5 / scale) + 1e-12);
                // Exact multiple of 1 / scale
                assert.ok(Math.abs(snapped * scale - Math.round(snapped * scale)) < 1e-12);
            }
        }

        assert.equal(snapValue(10.3, 1), 10);
        assert.equal(snapValue(10.6, 1), 11);
        assert.equal(snapValue(10.4, 1.25), 10.4);
        assert.equal(snapValue(10.5, 1.25), 10.4);
        assert.equal(snapValue(10.34, 1.5), 16 / 1.5);
        assert.equal(snapValue(10.26, 2), 10.5);
    });
});

describe('animation-speed helpers', () => {
    it('clamps animation speed to [0.25, 3.0] and falls back to 1.0 for invalid values', () => {
        assert.equal(MIN_ANIMATION_SPEED, 0.25);
        assert.equal(MAX_ANIMATION_SPEED, 3.0);
        assert.equal(DEFAULT_ANIMATION_SPEED, 1.0);

        assert.equal(clampAnimationSpeed(1.0), 1.0);
        assert.equal(clampAnimationSpeed(0.25), 0.25);
        assert.equal(clampAnimationSpeed(3.0), 3.0);
        assert.equal(clampAnimationSpeed(1.4), 1.4);

        assert.equal(clampAnimationSpeed(0), 0.25);
        assert.equal(clampAnimationSpeed(-5), 0.25);
        assert.equal(clampAnimationSpeed(0.1), 0.25);
        assert.equal(clampAnimationSpeed(5.0), 3.0);
        assert.equal(clampAnimationSpeed(100), 3.0);

        assert.equal(clampAnimationSpeed(NaN), 1.0);
        assert.equal(clampAnimationSpeed(Infinity), 1.0);
        assert.equal(clampAnimationSpeed(-Infinity), 1.0);
        assert.equal(clampAnimationSpeed(undefined), 1.0);
        assert.equal(clampAnimationSpeed(null), 1.0);
        assert.equal(clampAnimationSpeed('2.0'), 1.0);
    });

    it('scales spring stiffness by speed^2 while preserving dampingRatio, C1 velocity, and 1/speed settle time', () => {
        const base = SPRING_PRESETS.horizontalViewMovement;

        // Identity at 1.0 returns the preset unchanged without mutating frozen preset
        assert.equal(scaleSpringPreset(base, 1.0), base);
        assert.equal(scaleSpringPreset(base, NaN), base);

        const slow = scaleSpringPreset(base, 0.5);
        const fast = scaleSpringPreset(base, 2.0);
        assert.equal(slow.stiffness, base.stiffness * 0.25);
        assert.equal(fast.stiffness, base.stiffness * 4.0);
        assert.equal(slow.dampingRatio, base.dampingRatio);
        assert.equal(fast.dampingRatio, base.dampingRatio);
        assert.equal(slow.epsilon, base.epsilon);
        assert.equal(fast.epsilon, base.epsilon);
        assert.equal(base.stiffness, 800.0);

        // Zero initial velocity: trajectory at speed s satisfies y_s(t) == y_1(s * t)
        const solverBase = new SpringSolver({ from: 0, to: 1000, ...base });
        const solverSlow = new SpringSolver({ from: 0, to: 1000, ...slow });
        const solverFast = new SpringSolver({ from: 0, to: 1000, ...fast });

        for (const t of [0.02, 0.05, 0.1, 0.2]) {
            assert.ok(Math.abs(solverFast.evaluate(t / 2).value - solverBase.evaluate(t).value) < 1e-6);
            assert.ok(Math.abs(solverSlow.evaluate(t * 2).value - solverBase.evaluate(t).value) < 1e-6);
        }

        // Non-zero initial velocity stays exact in px/s at t -> 0 (C1 continuity)
        const v0 = -900;
        const dt = 1e-6;
        for (const speed of [0.25, 0.5, 1.0, 2.0, 3.0]) {
            const solver = new SpringSolver({
                from: 200,
                to: 700,
                initialVelocity: v0,
                ...scaleSpringPreset(base, speed),
            });
            const nearZero = solver.evaluate(dt);
            const empiricalVel = (nearZero.value - 200) / dt;
            assert.ok(Math.abs(empiricalVel - v0) < 2.0, `speed=${speed}: got v=${empiricalVel}`);

            // Even at slowest 0.25x, spring settles naturally well before 4.0s safety cap
            let settleT = null;
            for (let i = 1; i <= 750; i++) {
                const t = i * 0.005;
                if (solver.evaluate(t).settled) {
                    settleT = t;
                    break;
                }
            }
            assert.ok(settleT !== null && settleT < 3.5, `speed=${speed} failed to settle cleanly: ${settleT}`);
        }
    });

    it('scales millisecond and second durations inversely with speed and enforces safe floors', () => {
        assert.equal(scaleDurationMs(150, 1.0), 150);
        assert.equal(scaleDurationMs(150, 2.0), 75);
        assert.equal(scaleDurationMs(150, 0.5), 300);
        assert.equal(scaleDurationMs(150, 0.25), 600);
        assert.equal(scaleDurationMs(150, 3.0), 50);
        assert.equal(scaleDurationMs(15, 3.0), 10); // floor at 10 ms
        assert.equal(scaleDurationMs(250, 10.0), 83); // speed clamped to 3.0
        assert.equal(scaleDurationMs(250, 0.01), 1000); // speed clamped to 0.25
        assert.equal(scaleDurationMs(0, 1.0), 0);
        assert.equal(scaleDurationMs(-100, 1.0), 0);
        assert.equal(scaleDurationMs(NaN, 1.0), 0);

        assert.equal(scaleDurationSec(0.25, 1.0), 0.25);
        assert.equal(scaleDurationSec(0.25, 2.0), 0.125);
        assert.equal(scaleDurationSec(0.25, 0.5), 0.5);
        assert.equal(scaleDurationSec(0.25, 0.25), 1.0);
        assert.ok(Math.abs(scaleDurationSec(0.25, 3.0) - (0.25 / 3.0)) < 1e-12);
        assert.equal(scaleDurationSec(0.015, 3.0), 0.01); // floor at 0.01 s
        assert.equal(scaleDurationSec(0, 1.0), 0);
        assert.equal(scaleDurationSec(-1, 1.0), 0);
        assert.equal(scaleDurationSec(NaN, 1.0), 0);
    });
});
