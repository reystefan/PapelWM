import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    stack_margin,
    sizeSlack,
    PreviewMode,
    FocusModes,
    CycleWindowSizesDirection,
    SlurpInsertPosition,
    StackPositions,
    getMonitorScaleFactor,
    snapToPhysicalPixel,
    fitProportionally,
    rotated,
} from '../../tiling/constants.js';

describe('tiling/constants enums and constants', () => {
    it('exports expected numeric constants and frozen enums', () => {
        assert.equal(stack_margin, 75);
        assert.equal(sizeSlack, 30);

        assert.deepEqual(PreviewMode, { NONE: 0, STACK: 1, SEQUENTIAL: 2 });
        assert.deepEqual(FocusModes, { DEFAULT: 0, CENTER: 1, EDGE: 2 });
        assert.deepEqual(CycleWindowSizesDirection, { FORWARD: 0, BACKWARDS: 1 });
        assert.deepEqual(SlurpInsertPosition, { BOTTOM: 0, TOP: 1, ABOVE: 2, BELOW: 3 });
        assert.deepEqual(StackPositions, {
            top: 0.01,
            up: 0.035,
            selected: 0.1,
            down: 0.95,
            bottom: 1.1,
        });

        assert.ok(Object.isFrozen(PreviewMode));
        assert.ok(Object.isFrozen(FocusModes));
        assert.ok(Object.isFrozen(CycleWindowSizesDirection));
        assert.ok(Object.isFrozen(SlurpInsertPosition));
        assert.ok(Object.isFrozen(StackPositions));
    });
});

describe('getMonitorScaleFactor', () => {
    it('reads geometry_scale from monitors array when provided', () => {
        const monitors = [
            { geometry_scale: 1 },
            { geometry_scale: 2 },
            { geometry_scale: 1.5 },
        ];
        assert.equal(getMonitorScaleFactor({ index: 0 }, monitors), 1);
        assert.equal(getMonitorScaleFactor({ index: 1 }, monitors), 2);
        assert.equal(getMonitorScaleFactor({ index: 2 }, monitors), 1.5);
    });

    it('falls back to monitor.geometry_scale or 1.0 when monitors list is absent or missing index', () => {
        assert.equal(getMonitorScaleFactor({ geometry_scale: 2 }), 2);
        assert.equal(getMonitorScaleFactor({ index: 9 }, []), 1.0);
        assert.equal(getMonitorScaleFactor({ geometry_scale: 0 }), 1.0);
        assert.equal(getMonitorScaleFactor(null), 1.0);
        assert.equal(getMonitorScaleFactor(undefined), 1.0);
    });
});

describe('snapToPhysicalPixel', () => {
    it('snaps coordinates cleanly across integer and fractional HiDPI scales', () => {
        assert.equal(snapToPhysicalPixel(10.4, 1), 10);
        assert.equal(snapToPhysicalPixel(10.6, 1), 11);
        assert.equal(snapToPhysicalPixel(10.3, 2), 10.5);
        assert.equal(snapToPhysicalPixel(10.74, 2), 10.5);
        assert.equal(snapToPhysicalPixel(10.76, 2), 11);
        assert.equal(snapToPhysicalPixel(-10.3, 2), -10.5);
        assert.ok(Math.abs(snapToPhysicalPixel(10.33, 1.5) - 10) < 1e-12);
        assert.ok(Math.abs(snapToPhysicalPixel(10.34, 1.5) - (16 / 1.5)) < 1e-12);
        assert.ok(Math.abs(snapToPhysicalPixel(10.1, 1.25) - 10.4) < 1e-12);
    });
});

describe('fitProportionally', () => {
    it('scales values proportionally and preserves exact targetSum', () => {
        assert.deepEqual(fitProportionally([100, 100], 500), [250, 250]);
        assert.deepEqual(fitProportionally([1, 2, 1], 400), [100, 200, 100]);

        const odd = fitProportionally([1, 1, 1], 100);
        assert.equal(odd.reduce((a, b) => a + b, 0), 100);
        assert.deepEqual(odd, [34, 33, 33]);
    });

    it('assigns rounding remainder to the first element', () => {
        const res = fitProportionally([1, 1, 1], 101);
        assert.equal(res.reduce((a, b) => a + b, 0), 101);
        assert.deepEqual(res, [33, 34, 34]);
    });

    it('handles single-element and empty inputs without mutating the source array', () => {
        const src = [200, 300];
        const res = fitProportionally(src, 1000);
        assert.deepEqual(res, [400, 600]);
        assert.deepEqual(src, [200, 300]);
        assert.deepEqual(fitProportionally([42], 777), [777]);
        assert.deepEqual(fitProportionally([], 100), []);
    });
});

describe('rotated', () => {
    it('rotates forward by default and by positive offsets', () => {
        assert.deepEqual(rotated([1, 2, 3, 4]), [2, 3, 4, 1]);
        assert.deepEqual(rotated([1, 2, 3, 4], 2), [3, 4, 1, 2]);
        assert.deepEqual(rotated([1, 2, 3, 4], 0), [1, 2, 3, 4]);
    });

    it('rotates backwards with negative offsets and leaves original untouched', () => {
        const orig = ['a', 'b', 'c', 'd'];
        assert.deepEqual(rotated(orig, -1), ['d', 'a', 'b', 'c']);
        assert.deepEqual(rotated(orig, -2), ['c', 'd', 'a', 'b']);
        assert.deepEqual(orig, ['a', 'b', 'c', 'd']);
    });
});
