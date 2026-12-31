import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    CARD_INTERSECT_EPSILON,
    MIN_FADE_ACTOR_WIDTH,
    MIN_FADE_STRENGTH,
    computeChromeEdgeFadeParams,
    computeChromeHorizontalRect,
    computeHorizontalEdgeFadeParams,
    resolveAllocatedChromeWidth,
} from '../../overview/strip/edgeFadeMath.js';

function approx(actual, expected, eps = 1e-6) {
    assert.ok(
        Math.abs(actual - expected) <= eps,
        `expected ${actual} to be within ${eps} of ${expected}`
    );
}

function evalFadeMaskAtScreenX(params, actorLeft, actorWidth, x) {
    const uvX = (x - actorLeft) / actorWidth;
    let leftMask = 1.0;
    if (params.leftActive) {
        const spanL = Math.max(0.0001, params.leftEnd - params.leftStart);
        const tL = Math.max(0, Math.min(1, (uvX - params.leftStart) / spanL));
        leftMask = tL * tL * (3.0 - 2.0 * tL);
    }

    let rightMask = 1.0;
    if (params.rightActive) {
        const spanR = Math.max(0.0001, params.rightEnd - params.rightStart);
        const tR = Math.max(0, Math.min(1, (uvX - params.rightStart) / spanR));
        rightMask = 1.0 - (tR * tR * (3.0 - 2.0 * tR));
    }

    const rawMask = leftMask * rightMask;
    const strength = Math.max(0, Math.min(1, params.strength));
    return 1.0 + (rawMask - 1.0) * strength;
}

describe('resolveAllocatedChromeWidth', () => {
    it('clamps natural width to slot width matching clutter_actor_allocate_available_size', () => {
        assert.equal(resolveAllocatedChromeWidth(32, 32, 400), 32);
        assert.equal(resolveAllocatedChromeWidth(64, 64, 400), 64);
        assert.equal(resolveAllocatedChromeWidth(24, 180, 400), 180);
        assert.equal(resolveAllocatedChromeWidth(24, 600, 400), 400);
        assert.equal(resolveAllocatedChromeWidth(80, 200, 50), 80);
    });

    it('handles zero, negative, and non-finite inputs safely', () => {
        assert.equal(resolveAllocatedChromeWidth(0, 120, 0), 120);
        assert.equal(resolveAllocatedChromeWidth(-10, 120, 300), 120);
        assert.equal(resolveAllocatedChromeWidth(40, 20, 300), 40);
        assert.equal(resolveAllocatedChromeWidth(NaN, 90, NaN), 90);
        assert.equal(resolveAllocatedChromeWidth(NaN, NaN, 200), 0);
    });
});

describe('computeHorizontalEdgeFadeParams', () => {
    const base = {
        cardLeft: 100,
        cardRight: 1100,
        fadePx: 80,
        hasLeftOverflow: true,
        hasRightOverflow: true,
        strength: 1.0,
    };

    it('returns null when fully inside the card away from fade bands', () => {
        assert.equal(computeHorizontalEdgeFadeParams({ ...base, left: 300, width: 400 }), null);
        assert.equal(computeHorizontalEdgeFadeParams({ ...base, left: 180, width: 840 }), null);
    });

    it('returns fade parameters on left, right, and dual-edge intersections', () => {
        const left = computeHorizontalEdgeFadeParams({ ...base, left: 60, width: 400 });
        assert.ok(left);
        assert.equal(left.leftActive, true);
        assert.equal(left.rightActive, false);
        approx(left.leftStart, 0.1);
        approx(left.leftEnd, 0.3);

        const right = computeHorizontalEdgeFadeParams({ ...base, left: 740, width: 400 });
        assert.ok(right);
        assert.equal(right.leftActive, false);
        assert.equal(right.rightActive, true);
        approx(right.rightStart, (1020 - 740) / 400);
        approx(right.rightEnd, (1100 - 740) / 400);

        const both = computeHorizontalEdgeFadeParams({ ...base, left: 50, width: 1100 });
        assert.ok(both);
        assert.equal(both.leftActive, true);
        assert.equal(both.rightActive, true);
    });

    it('returns null outside card boundaries and when overflow flags are disabled', () => {
        assert.equal(
            computeHorizontalEdgeFadeParams({ ...base, left: 0, width: 100 + CARD_INTERSECT_EPSILON }),
            null
        );
        assert.equal(
            computeHorizontalEdgeFadeParams({ ...base, left: 1100 - CARD_INTERSECT_EPSILON, width: 100 }),
            null
        );
        assert.equal(
            computeHorizontalEdgeFadeParams({ ...base, left: 60, width: 400, hasLeftOverflow: false }),
            null
        );
        assert.equal(
            computeHorizontalEdgeFadeParams({ ...base, left: 740, width: 400, hasRightOverflow: false }),
            null
        );
        assert.equal(
            computeHorizontalEdgeFadeParams({
                ...base,
                left: 60,
                width: 400,
                hasLeftOverflow: false,
                hasRightOverflow: false,
            }),
            null
        );
    });

    it('returns null for degenerate dimensions, strength, or non-finite inputs', () => {
        assert.equal(computeHorizontalEdgeFadeParams({ ...base, left: 100, width: MIN_FADE_ACTOR_WIDTH }), null);
        assert.equal(computeHorizontalEdgeFadeParams({ ...base, left: 100, width: 200, fadePx: 0 }), null);
        assert.equal(computeHorizontalEdgeFadeParams({ ...base, left: 100, width: 200, cardRight: 100 }), null);
        assert.equal(computeHorizontalEdgeFadeParams({ ...base, left: 100, width: 200, strength: MIN_FADE_STRENGTH }), null);
        assert.equal(computeHorizontalEdgeFadeParams({ ...base, left: NaN, width: 200 }), null);
        assert.equal(computeHorizontalEdgeFadeParams({ ...base, left: 100, width: Infinity }), null);
    });
});

describe('computeChromeHorizontalRect and computeChromeEdgeFadeParams', () => {
    const card = {
        cardLeft: 200,
        cardRight: 1200,
        fadePx: 80,
        hasLeftOverflow: true,
        hasRightOverflow: true,
        strength: 0.9,
    };

    it('computes _icon rect with scaleX and handles inside, fade, outside, and disabled overflow', () => {
        assert.deepEqual(
            computeChromeHorizontalRect({ kind: 'icon', slotLeft: 300, slotWidth: 400, actorWidth: 64 }),
            { left: 468, width: 64 }
        );
        assert.deepEqual(
            computeChromeHorizontalRect({
                kind: 'icon',
                slotLeft: 300,
                slotWidth: 400,
                actorWidth: 64,
                scaleX: 0.5,
            }),
            { left: 484, width: 32 }
        );
        assert.equal(
            computeChromeHorizontalRect({ kind: 'icon', slotLeft: 300, slotWidth: 400, actorWidth: 64, scaleX: 0 }),
            null
        );

        assert.equal(
            computeChromeEdgeFadeParams({ ...card, kind: 'icon', slotLeft: 400, slotWidth: 400, actorWidth: 64 }),
            null
        );
        assert.ok(
            computeChromeEdgeFadeParams({ ...card, kind: 'icon', slotLeft: 60, slotWidth: 400, actorWidth: 64 })
        );
        assert.ok(
            computeChromeEdgeFadeParams({ ...card, kind: 'icon', slotLeft: 920, slotWidth: 400, actorWidth: 64 })
        );
        assert.equal(
            computeChromeEdgeFadeParams({ ...card, kind: 'icon', slotLeft: -300, slotWidth: 400, actorWidth: 64 }),
            null
        );
        assert.equal(
            computeChromeEdgeFadeParams({
                ...card,
                hasLeftOverflow: false,
                kind: 'icon',
                slotLeft: 60,
                slotWidth: 400,
                actorWidth: 64,
            }),
            null
        );
    });

    it('computes _closeButton for LEFT and RIGHT sides with and without hover translationX', () => {
        assert.deepEqual(
            computeChromeHorizontalRect({
                kind: 'closeButton',
                slotLeft: 400,
                slotWidth: 300,
                actorWidth: 32,
                closeButtonSide: 'right',
                translationX: 0,
            }),
            { left: 684, width: 32 }
        );
        assert.deepEqual(
            computeChromeHorizontalRect({
                kind: 'closeButton',
                slotLeft: 400,
                slotWidth: 300,
                actorWidth: 32,
                closeButtonSide: 'right',
                translationX: 5,
            }),
            { left: 689, width: 32 }
        );
        assert.deepEqual(
            computeChromeHorizontalRect({
                kind: 'closeButton',
                slotLeft: 400,
                slotWidth: 300,
                actorWidth: 32,
                closeButtonSide: 'left',
                translationX: 0,
            }),
            { left: 384, width: 32 }
        );
        assert.deepEqual(
            computeChromeHorizontalRect({
                kind: 'closeButton',
                slotLeft: 400,
                slotWidth: 300,
                actorWidth: 32,
                closeButtonSide: 'left',
                translationX: -5,
            }),
            { left: 379, width: 32 }
        );

        // Overhang case: window_container ends 5 px before right fade band, but closeButton + hover enters it.
        const rightSlotLeft = 1115 - 300;
        assert.equal(
            computeHorizontalEdgeFadeParams({ ...card, left: rightSlotLeft, width: 300 }),
            null
        );
        assert.ok(
            computeChromeEdgeFadeParams({
                ...card,
                kind: 'closeButton',
                slotLeft: rightSlotLeft,
                slotWidth: 300,
                actorWidth: 32,
                closeButtonSide: 'right',
                translationX: 5,
            })
        );

        // Symmetric left overhang: window_container starts 5 px after left fade band, closeButton enters it.
        const leftSlotLeft = 285;
        assert.equal(
            computeHorizontalEdgeFadeParams({ ...card, left: leftSlotLeft, width: 300 }),
            null
        );
        assert.ok(
            computeChromeEdgeFadeParams({
                ...card,
                kind: 'closeButton',
                slotLeft: leftSlotLeft,
                slotWidth: 300,
                actorWidth: 32,
                closeButtonSide: 'left',
                translationX: -5,
            })
        );

        // Totally inside / outside / overflow disabled
        assert.equal(
            computeChromeEdgeFadeParams({
                ...card,
                kind: 'closeButton',
                slotLeft: 400,
                slotWidth: 300,
                actorWidth: 32,
                closeButtonSide: 'right',
            }),
            null
        );
        assert.equal(
            computeChromeEdgeFadeParams({
                ...card,
                kind: 'closeButton',
                slotLeft: 1250,
                slotWidth: 300,
                actorWidth: 32,
                closeButtonSide: 'left',
            }),
            null
        );
        assert.equal(
            computeChromeEdgeFadeParams({
                ...card,
                hasRightOverflow: false,
                kind: 'closeButton',
                slotLeft: rightSlotLeft,
                slotWidth: 300,
                actorWidth: 32,
                closeButtonSide: 'right',
                translationX: 5,
            }),
            null
        );
    });

    it('computes _title for short centered and ellipsized full-width captions', () => {
        assert.deepEqual(
            computeChromeHorizontalRect({ kind: 'title', slotLeft: 300, slotWidth: 400, actorWidth: 160 }),
            { left: 420, width: 160 }
        );
        assert.deepEqual(
            computeChromeHorizontalRect({ kind: 'title', slotLeft: 300, slotWidth: 400, actorWidth: 400 }),
            { left: 300, width: 400 }
        );
        assert.equal(
            computeChromeEdgeFadeParams({ ...card, kind: 'title', slotLeft: 400, slotWidth: 400, actorWidth: 160 }),
            null
        );
        assert.ok(
            computeChromeEdgeFadeParams({ ...card, kind: 'title', slotLeft: 100, slotWidth: 400, actorWidth: 260 })
        );
        assert.ok(
            computeChromeEdgeFadeParams({ ...card, kind: 'title', slotLeft: 900, slotWidth: 400, actorWidth: 260 })
        );
        assert.equal(
            computeChromeEdgeFadeParams({ ...card, kind: 'title', slotLeft: -300, slotWidth: 400, actorWidth: 260 }),
            null
        );
        assert.equal(
            computeChromeEdgeFadeParams({
                ...card,
                hasRightOverflow: false,
                kind: 'title',
                slotLeft: 900,
                slotWidth: 400,
                actorWidth: 260,
            }),
            null
        );
    });

    it('aligns GLSL Hermite mask identically with window_container across left and right fade bands', () => {
        const cases = [
            {
                slotLeft: 80,
                slotWidth: 400,
                closeButtonSide: 'left',
                translationX: -5,
                samples: [200, 220, 240, 260, 280],
            },
            {
                slotLeft: 920,
                slotWidth: 400,
                closeButtonSide: 'right',
                translationX: 5,
                samples: [1120, 1140, 1160, 1180, 1200],
            },
        ];

        for (const c of cases) {
            const winParams = computeHorizontalEdgeFadeParams({
                ...card,
                left: c.slotLeft,
                width: c.slotWidth,
            });
            assert.ok(winParams);

            const chromeSpecs = [
                { kind: 'icon', actorWidth: 64, scaleX: 1, translationX: 0 },
                { kind: 'icon', actorWidth: 64, scaleX: 0.6, translationX: 0 },
                {
                    kind: 'closeButton',
                    actorWidth: 32,
                    scaleX: 1,
                    closeButtonSide: c.closeButtonSide,
                    translationX: 0,
                },
                {
                    kind: 'closeButton',
                    actorWidth: 32,
                    scaleX: 1,
                    closeButtonSide: c.closeButtonSide,
                    translationX: c.translationX,
                },
                { kind: 'title', actorWidth: 320, scaleX: 1, translationX: 0 },
            ];

            for (const spec of chromeSpecs) {
                const rect = computeChromeHorizontalRect({
                    ...spec,
                    slotLeft: c.slotLeft,
                    slotWidth: c.slotWidth,
                });
                const chromeParams = computeChromeEdgeFadeParams({
                    ...card,
                    ...spec,
                    slotLeft: c.slotLeft,
                    slotWidth: c.slotWidth,
                });
                if (!chromeParams)
                    continue;

                for (const x of c.samples) {
                    if (x < rect.left || x > rect.left + rect.width)
                        continue;
                    const expectedMask = evalFadeMaskAtScreenX(winParams, c.slotLeft, c.slotWidth, x);
                    const actualMask = evalFadeMaskAtScreenX(chromeParams, rect.left, rect.width, x);
                    approx(actualMask, expectedMask, 1e-6);
                }
            }
        }
    });
});
