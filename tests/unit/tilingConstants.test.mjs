import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { getMonitorScaleFactor as sharedGetMonitorScaleFactor } from '../../shared/lib.js';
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
    applyPreferredWidth,
    computeMonitorSafeResizeOrigin,
    computeClampedSpaceTargetX,
    reconcileColumnHeights,
    resolveSpaceBackgroundPath,
    isCustomSpaceBackground,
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
        assert.equal(getMonitorScaleFactor, sharedGetMonitorScaleFactor);
        assert.equal(getMonitorScaleFactor({ index: 0 }, monitors), 1);
        assert.equal(getMonitorScaleFactor({ index: 1 }, monitors), 2);
        assert.equal(getMonitorScaleFactor({ index: 2 }, monitors), 1.5);
        assert.equal(getMonitorScaleFactor(0, monitors), 1);
        assert.equal(getMonitorScaleFactor(1, monitors), 2);
        assert.equal(getMonitorScaleFactor(2, monitors), 1.5);
    });

    it('falls back to monitor.geometry_scale or 1.0 when monitors list is absent or invalid', () => {
        assert.equal(getMonitorScaleFactor({ geometry_scale: 2 }), 2);
        assert.equal(getMonitorScaleFactor({ index: 9 }, []), 1.0);
        assert.equal(getMonitorScaleFactor(9, []), 1.0);
        assert.equal(getMonitorScaleFactor({ geometry_scale: 0 }), 1.0);
        assert.equal(getMonitorScaleFactor({ geometry_scale: -1.5 }), 1.0);
        assert.equal(getMonitorScaleFactor({ geometry_scale: Number.NaN }), 1.0);
        assert.equal(getMonitorScaleFactor({ geometry_scale: Number.POSITIVE_INFINITY }), 1.0);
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

describe('applyPreferredWidth', () => {
    it('applies percentage and pixel preferredWidth values and consumes the property', () => {
        const mwPct = { preferredWidth: { value: 50, unit: '%' } };
        assert.equal(applyPreferredWidth(mwPct, 1800, { availableWidth: 2518 }), 1259);
        assert.equal('preferredWidth' in mwPct, false);
        assert.equal(applyPreferredWidth(mwPct, 1800, { availableWidth: 2518 }), 1800);

        const mwClamp = { preferredWidth: { value: 150, unit: '%' } };
        assert.equal(applyPreferredWidth(mwClamp, 900, { availableWidth: 1000 }), 1000);
        assert.equal('preferredWidth' in mwClamp, false);

        const mwPx = { preferredWidth: { value: new Number(400), unit: 'px' } };
        assert.equal(applyPreferredWidth(mwPx, 900, { availableWidth: 1000 }), 400);
        assert.equal('preferredWidth' in mwPx, false);
    });

    it('returns fallbackWidth without overriding or consuming during manual resize', () => {
        const mw = { preferredWidth: { value: 50, unit: '%' } };
        const width = applyPreferredWidth(mw, 2518, {
            availableWidth: 2518,
            isResizing: true,
        });
        assert.equal(width, 2518);
        assert.deepEqual(mw.preferredWidth, { value: 50, unit: '%' });
    });

    it('preserves preferredWidth while stabilizing, non-resizable, or when consume is false', () => {
        const mwStabilizing = { preferredWidth: { value: 50, unit: '%' } };
        assert.equal(applyPreferredWidth(mwStabilizing, 800, {
            availableWidth: 2000,
            isStabilizing: true,
        }), 1000);
        assert.deepEqual(mwStabilizing.preferredWidth, { value: 50, unit: '%' });

        const mwPreLayout = { preferredWidth: { value: 50, unit: '%' } };
        assert.equal(applyPreferredWidth(mwPreLayout, 800, {
            availableWidth: 2000,
            consume: false,
        }), 1000);
        assert.deepEqual(mwPreLayout.preferredWidth, { value: 50, unit: '%' });

        const mwFullscreen = { preferredWidth: { value: 50, unit: '%' } };
        assert.equal(applyPreferredWidth(mwFullscreen, 2560, {
            availableWidth: 2518,
            resizable: false,
        }), 1259);
        assert.deepEqual(mwFullscreen.preferredWidth, { value: 50, unit: '%' });
    });

    it('warns on invalid value or unit, keeps fallbackWidth, and still consumes when eligible', () => {
        const warnings = [];
        const onWarn = (...args) => warnings.push(args);

        const mwBadVal = { preferredWidth: { value: 0, unit: '%' } };
        assert.equal(applyPreferredWidth(mwBadVal, 900, { availableWidth: 1000, onWarn }), 900);
        assert.equal('preferredWidth' in mwBadVal, false);
        assert.equal(warnings.length, 1);

        const mwBadUnit = { preferredWidth: { value: 50, unit: 'em' } };
        assert.equal(applyPreferredWidth(mwBadUnit, 900, { availableWidth: 1000, onWarn }), 900);
        assert.equal('preferredWidth' in mwBadUnit, false);
        assert.equal(warnings.length, 2);

        assert.equal(applyPreferredWidth(null, 750, { availableWidth: 1000, onWarn }), 750);
    });
});

describe('computeMonitorSafeResizeOrigin', () => {
    const mon0 = { x: 0, y: 0, width: 1920, height: 1080 };

    it('keeps in-monitor frameX and uses monitor.y + targetCloneY when provided', () => {
        assert.deepEqual(computeMonitorSafeResizeOrigin({
            frameX: 560,
            frameY: 256,
            targetW: 800,
            targetH: 1008,
            monitor: mon0,
            targetCloneY: 52,
        }), { x: 560, y: 52 });

        assert.deepEqual(computeMonitorSafeResizeOrigin({
            frameX: 120.4,
            frameY: 60.6,
            targetW: 800,
            targetH: 600,
            monitor: mon0,
        }), { x: 120, y: 61 });
    });

    it('clamps windows on an adjacent right monitor or off-edge inside target monitor', () => {
        assert.deepEqual(computeMonitorSafeResizeOrigin({
            frameX: 2380,
            frameY: 52,
            targetW: 800,
            targetH: 1008,
            monitor: mon0,
            targetCloneY: 52,
        }), { x: 1120, y: 52 });

        assert.deepEqual(computeMonitorSafeResizeOrigin({
            frameX: 1845,
            frameY: 52,
            targetW: 800,
            targetH: 1008,
            monitor: mon0,
            targetCloneY: 52,
        }), { x: 1120, y: 52 });

        assert.deepEqual(computeMonitorSafeResizeOrigin({
            frameX: -700,
            frameY: -40,
            targetW: 800,
            targetH: 1008,
            monitor: mon0,
            targetCloneY: 52,
        }), { x: 0, y: 52 });
    });

    it('anchors oversized windows at monitor origin without NaN', () => {
        assert.deepEqual(computeMonitorSafeResizeOrigin({
            frameX: 300,
            frameY: 120,
            targetW: 2400,
            targetH: 1400,
            monitor: mon0,
            targetCloneY: 52,
        }), { x: 0, y: 0 });
    });

    it('supports non-zero monitor origin offsets and null monitor fallback', () => {
        const mon1 = { x: 1280, y: 200, width: 1920, height: 1080 };
        assert.deepEqual(computeMonitorSafeResizeOrigin({
            frameX: 400,
            frameY: 20,
            targetW: 800,
            targetH: 900,
            monitor: mon1,
            targetCloneY: 52,
        }), { x: 1280, y: 252 });

        assert.deepEqual(computeMonitorSafeResizeOrigin({
            frameX: 2900,
            frameY: 400,
            targetW: 800,
            targetH: 900,
            monitor: mon1,
            targetCloneY: 52,
        }), { x: 2400, y: 252 });

        assert.deepEqual(computeMonitorSafeResizeOrigin({
            frameX: 123.6,
            frameY: 45.4,
            targetW: 800,
            targetH: 600,
            monitor: null,
        }), { x: 124, y: 45 });
    });
});

describe('reconcileColumnHeights', () => {
    it('returns a shallow copy unchanged when no window is below its minimum', () => {
        const input = [314, 314];
        const out = reconcileColumnHeights(input, [294, 200], 649, 20);
        assert.deepEqual(out, [314, 314]);
        assert.notEqual(out, input);
        assert.deepEqual(reconcileColumnHeights([], [], 648, 20), []);
        assert.deepEqual(reconcileColumnHeights([500], [294], 648, 20), [500]);
    });

    it('raises a constrained window and redistributes the deficit at 800x600', () => {
        assert.deepEqual(reconcileColumnHeights([254, 254], [294, 200], 528, 20), [294, 214]);
        assert.deepEqual(reconcileColumnHeights([254, 254], [200, 294], 528, 20), [214, 294]);
    });

    it('redistributes excess proportionally across siblings with slack', () => {
        const out = reconcileColumnHeights([233, 233, 233], [294, 200, 150], 740, 20);
        assert.deepEqual(out, [294, 216, 190]);
        assert.equal(out.reduce((a, b) => a + b, 0), 700);
    });

    it('preserves every minimum when minimums exceed usable height', () => {
        assert.deepEqual(reconcileColumnHeights([254, 254], [294, 294], 528, 20), [294, 294]);
    });

    it('respects the 50 px fallback floor for siblings with unset minimums', () => {
        assert.deepEqual(reconcileColumnHeights([200, 200, 200], [294, 294, 0], 640, 20), [294, 294, 50]);
    });

    it('raises single or under-allocated windows without shrinking siblings unnecessarily', () => {
        assert.deepEqual(reconcileColumnHeights([200], [294], 528, 20), [294]);
        assert.deepEqual(reconcileColumnHeights([250, 200], [294, 150], 600, 20), [294, 200]);
    });
});

describe('computeClampedSpaceTargetX', () => {
    it('centers 3->2 columns fitting on screen in DEFAULT and clamps in EDGE', () => {
        // 3x~900 cols shrunk to 2 cols (width 1848 <= 1920) with stale targetX = -844
        assert.equal(computeClampedSpaceTargetX({
            targetX: -844,
            oldWidth: 2764,
            width: 1848,
            workAreaX: 0,
            workAreaWidth: 1920,
            focusMode: FocusModes.DEFAULT,
            horizontalMargin: 16,
            windowGap: 16,
        }), 36);

        // EDGE clamps to [workAreaX, workAreaEnd - width] = [0, 72]
        assert.equal(computeClampedSpaceTargetX({
            targetX: -844,
            oldWidth: 2764,
            width: 1848,
            workAreaX: 0,
            workAreaWidth: 1920,
            focusMode: FocusModes.EDGE,
            horizontalMargin: 16,
            windowGap: 16,
        }), 0);
        assert.equal(computeClampedSpaceTargetX({
            targetX: 200,
            oldWidth: 2764,
            width: 1848,
            workAreaX: 0,
            workAreaWidth: 1920,
            focusMode: FocusModes.EDGE,
            horizontalMargin: 16,
            windowGap: 16,
        }), 72);
        assert.equal(computeClampedSpaceTargetX({
            targetX: 25,
            oldWidth: 2764,
            width: 1848,
            workAreaX: 0,
            workAreaWidth: 1920,
            focusMode: FocusModes.EDGE,
            horizontalMargin: 16,
            windowGap: 16,
        }), 25);
    });

    it('retracts right void for overflowing 3->2 wide columns', () => {
        assert.equal(computeClampedSpaceTargetX({
            targetX: -1444,
            oldWidth: 3364,
            width: 2248,
            workAreaX: 0,
            workAreaWidth: 1920,
            focusMode: FocusModes.DEFAULT,
            horizontalMargin: 16,
            windowGap: 16,
        }), -328);
    });

    it('clamps left empty void (fixing old workArea.min typo)', () => {
        assert.equal(computeClampedSpaceTargetX({
            targetX: 400,
            oldWidth: 900,
            width: 2248,
            workAreaX: 0,
            workAreaWidth: 1920,
            focusMode: FocusModes.DEFAULT,
            horizontalMargin: 16,
            windowGap: 16,
        }), 0);
    });

    it('honors extraMargin when horizontalMargin exceeds windowGap on overflowing strips', () => {
        // extraMargin = 40 - 16 = 24 => range [1920 - 2248 - 24, 0 + 24] = [-352, 24]
        assert.equal(computeClampedSpaceTargetX({
            targetX: -500,
            width: 2248,
            workAreaX: 0,
            workAreaWidth: 1920,
            focusMode: FocusModes.DEFAULT,
            horizontalMargin: 40,
            windowGap: 16,
        }), -352);
        assert.equal(computeClampedSpaceTargetX({
            targetX: 100,
            width: 2248,
            workAreaX: 0,
            workAreaWidth: 1920,
            focusMode: FocusModes.DEFAULT,
            horizontalMargin: 40,
            windowGap: 16,
        }), 24);
        assert.equal(computeClampedSpaceTargetX({
            targetX: -340,
            width: 2248,
            workAreaX: 0,
            workAreaWidth: 1920,
            focusMode: FocusModes.DEFAULT,
            horizontalMargin: 40,
            windowGap: 16,
        }), -340);
    });

    it('handles non-zero workAreaX (left dock/panel) for fitting and overflowing strips', () => {
        assert.equal(computeClampedSpaceTargetX({
            targetX: -500,
            width: 1500,
            workAreaX: 64,
            workAreaWidth: 1856,
            focusMode: FocusModes.DEFAULT,
            horizontalMargin: 16,
            windowGap: 16,
        }), 64 + Math.round((1856 - 1500) / 2));

        assert.equal(computeClampedSpaceTargetX({
            targetX: 200,
            width: 2400,
            workAreaX: 64,
            workAreaWidth: 1856,
            focusMode: FocusModes.DEFAULT,
            horizontalMargin: 16,
            windowGap: 16,
        }), 64);

        assert.equal(computeClampedSpaceTargetX({
            targetX: -800,
            width: 2400,
            workAreaX: 64,
            workAreaWidth: 1856,
            focusMode: FocusModes.DEFAULT,
            horizontalMargin: 16,
            windowGap: 16,
        }), 64 + 1856 - 2400);
    });

    it('preserves FocusModes.CENTER auto heuristic and fixes workAreaX clamping', () => {
        // !auto keeps targetX untouched
        assert.equal(computeClampedSpaceTargetX({
            targetX: -200,
            oldWidth: 1500,
            width: 1200,
            workAreaX: 0,
            workAreaWidth: 1920,
            focusMode: FocusModes.CENTER,
        }), -200);

        // auto (was centered) recenters fitting strip
        const centeredOld = 64 + Math.round((1856 - 2200) / 2);
        assert.equal(computeClampedSpaceTargetX({
            targetX: centeredOld,
            oldWidth: 2200,
            width: 1400,
            workAreaX: 64,
            workAreaWidth: 1856,
            focusMode: FocusModes.CENTER,
        }), 64 + Math.round((1856 - 1400) / 2));

        // auto (targetX + oldWidth >= workAreaEnd && targetX <= workAreaX) clamps left void
        assert.equal(computeClampedSpaceTargetX({
            targetX: 64,
            oldWidth: 2200,
            width: 2400,
            workAreaX: 64,
            workAreaWidth: 1856,
            focusMode: FocusModes.CENTER,
        }), 64);

        // auto clamps right void when shrinking while still overflowing
        assert.equal(computeClampedSpaceTargetX({
            targetX: -800,
            oldWidth: 3000,
            width: 2400,
            workAreaX: 0,
            workAreaWidth: 1920,
            focusMode: FocusModes.CENTER,
        }), -480);

        // auto with left void when targetX is exactly centered on oldWidth < workAreaWidth
        // and new width overflows (fixing old workArea.min typo)
        const centeredSmall = Math.round((1920 - 900) / 2); // 510
        assert.equal(computeClampedSpaceTargetX({
            targetX: centeredSmall,
            oldWidth: 900,
            width: 2200,
            workAreaX: 0,
            workAreaWidth: 1920,
            focusMode: FocusModes.CENTER,
        }), 0);
    });

    it('returns targetX unchanged for degenerate width or workAreaWidth', () => {
        assert.equal(computeClampedSpaceTargetX({
            targetX: -123,
            width: 0,
            workAreaX: 0,
            workAreaWidth: 1920,
        }), -123);
        assert.equal(computeClampedSpaceTargetX({
            targetX: -123,
            width: 1200,
            workAreaX: 0,
            workAreaWidth: 0,
        }), -123);
    });
});

describe('resolveSpaceBackgroundPath', () => {
    const gnomeLight = 'file:///usr/share/backgrounds/gnome-light.jxl';
    const gnomeDark = 'file:///usr/share/backgrounds/gnome-dark.jxl';
    const papelDefault = '/home/user/Pictures/papelwm-default.png';
    const workspaceCustom = '/home/user/Pictures/ws-custom.jpg';

    it('prioritizes workspaceBackground over GNOME default, defaultBackground, and picture-options none', () => {
        assert.equal(resolveSpaceBackgroundPath({
            workspaceBackground: workspaceCustom,
            defaultBackground: papelDefault,
            useGnomeDefault: true,
            gnomePictureUri: gnomeLight,
            gnomePictureUriDark: gnomeDark,
            colorScheme: 'prefer-dark',
            gnomePictureOptions: 'none',
        }), workspaceCustom);

        assert.equal(resolveSpaceBackgroundPath({
            workspaceBackground: workspaceCustom,
            defaultBackground: papelDefault,
            useGnomeDefault: false,
            gnomePictureUri: gnomeLight,
            gnomePictureUriDark: gnomeDark,
            colorScheme: 'default',
            gnomePictureOptions: 'zoom',
        }), workspaceCustom);
    });

    it('ignores defaultBackground when useGnomeDefault is true and follows color-scheme', () => {
        assert.equal(resolveSpaceBackgroundPath({
            workspaceBackground: '',
            defaultBackground: papelDefault,
            useGnomeDefault: true,
            gnomePictureUri: gnomeLight,
            gnomePictureUriDark: gnomeDark,
            colorScheme: 'default',
            gnomePictureOptions: 'zoom',
        }), gnomeLight);

        assert.equal(resolveSpaceBackgroundPath({
            workspaceBackground: '   ',
            defaultBackground: papelDefault,
            useGnomeDefault: true,
            gnomePictureUri: gnomeLight,
            gnomePictureUriDark: gnomeDark,
            colorScheme: 'prefer-light',
            gnomePictureOptions: 'scaled',
        }), gnomeLight);

        assert.equal(resolveSpaceBackgroundPath({
            workspaceBackground: '',
            defaultBackground: papelDefault,
            useGnomeDefault: true,
            gnomePictureUri: gnomeLight,
            gnomePictureUriDark: gnomeDark,
            colorScheme: 'prefer-dark',
            gnomePictureOptions: 'zoom',
        }), gnomeDark);
    });

    it('falls back from gnomePictureUriDark to gnomePictureUri under prefer-dark, or null if both empty', () => {
        assert.equal(resolveSpaceBackgroundPath({
            defaultBackground: papelDefault,
            useGnomeDefault: true,
            gnomePictureUri: gnomeLight,
            gnomePictureUriDark: '',
            colorScheme: 'prefer-dark',
        }), gnomeLight);

        assert.equal(resolveSpaceBackgroundPath({
            defaultBackground: papelDefault,
            useGnomeDefault: true,
            gnomePictureUri: gnomeLight,
            gnomePictureUriDark: '  \t ',
            colorScheme: 'prefer-dark',
        }), gnomeLight);

        assert.equal(resolveSpaceBackgroundPath({
            defaultBackground: papelDefault,
            useGnomeDefault: true,
            gnomePictureUri: '',
            gnomePictureUriDark: '',
            colorScheme: 'prefer-dark',
        }), null);
    });

    it('returns null when useGnomeDefault is true and gnomePictureOptions is none', () => {
        assert.equal(resolveSpaceBackgroundPath({
            defaultBackground: papelDefault,
            useGnomeDefault: true,
            gnomePictureUri: gnomeLight,
            gnomePictureUriDark: gnomeDark,
            colorScheme: 'default',
            gnomePictureOptions: 'none',
        }), null);

        assert.equal(resolveSpaceBackgroundPath({
            defaultBackground: papelDefault,
            useGnomeDefault: true,
            gnomePictureUri: gnomeLight,
            gnomePictureUriDark: gnomeDark,
            colorScheme: 'prefer-dark',
            gnomePictureOptions: 'none',
        }), null);
    });

    it('uses defaultBackground when useGnomeDefault is false, returning null when empty or whitespace', () => {
        assert.equal(resolveSpaceBackgroundPath({
            workspaceBackground: '',
            defaultBackground: papelDefault,
            useGnomeDefault: false,
            gnomePictureUri: gnomeLight,
            gnomePictureUriDark: gnomeDark,
            colorScheme: 'prefer-dark',
            gnomePictureOptions: 'none',
        }), papelDefault);

        assert.equal(resolveSpaceBackgroundPath({
            workspaceBackground: '',
            defaultBackground: '',
            useGnomeDefault: false,
            gnomePictureUri: gnomeLight,
            gnomePictureUriDark: gnomeDark,
        }), null);

        assert.equal(resolveSpaceBackgroundPath({
            workspaceBackground: ' ',
            defaultBackground: '  \n ',
            useGnomeDefault: false,
            gnomePictureUri: gnomeLight,
        }), null);
    });

    it('handles missing, null, or whitespace inputs safely without throwing', () => {
        assert.equal(resolveSpaceBackgroundPath(), null);
        assert.equal(resolveSpaceBackgroundPath({}), null);
        assert.equal(resolveSpaceBackgroundPath({
            workspaceBackground: null,
            defaultBackground: null,
            useGnomeDefault: true,
            gnomePictureUri: null,
            gnomePictureUriDark: null,
            colorScheme: null,
            gnomePictureOptions: null,
        }), null);
        assert.equal(resolveSpaceBackgroundPath({
            workspaceBackground: undefined,
            defaultBackground: null,
            useGnomeDefault: false,
        }), null);
    });
});

describe('isCustomSpaceBackground', () => {
    const gnomeLight = 'file:///usr/share/backgrounds/gnome-light.png';
    const gnomeDark = 'file:///usr/share/backgrounds/gnome-dark.png';
    const customWs = '/home/user/Pictures/ws.png';

    it('returns true when workspace has its own background regardless of useGnomeDefault', () => {
        assert.equal(isCustomSpaceBackground({
            workspaceBackground: customWs,
            useGnomeDefault: true,
            gnomePictureUri: gnomeLight,
            gnomePictureOptions: 'zoom',
        }), true);
        assert.equal(isCustomSpaceBackground({
            workspaceBackground: customWs,
            useGnomeDefault: false,
            gnomePictureUri: gnomeLight,
            gnomePictureOptions: 'zoom',
        }), true);
    });

    it('returns true when useGnomeDefault is false (PapelWM default or solid color)', () => {
        assert.equal(isCustomSpaceBackground({
            workspaceBackground: '',
            useGnomeDefault: false,
            gnomePictureUri: gnomeLight,
            gnomePictureOptions: 'zoom',
        }), true);
    });

    it('returns false when useGnomeDefault is true and GNOME provides a visible wallpaper URI', () => {
        assert.equal(isCustomSpaceBackground({
            workspaceBackground: '',
            useGnomeDefault: true,
            gnomePictureUri: gnomeLight,
            gnomePictureUriDark: gnomeDark,
            colorScheme: 'default',
            gnomePictureOptions: 'zoom',
        }), false);
        assert.equal(isCustomSpaceBackground({
            workspaceBackground: '   ',
            useGnomeDefault: true,
            gnomePictureUri: '',
            gnomePictureUriDark: gnomeDark,
            colorScheme: 'prefer-dark',
            gnomePictureOptions: 'zoom',
        }), false);
        assert.equal(isCustomSpaceBackground({
            workspaceBackground: '',
            useGnomeDefault: true,
            gnomePictureUri: gnomeLight,
            gnomePictureUriDark: '',
            colorScheme: 'prefer-dark',
            gnomePictureOptions: 'zoom',
        }), false);
    });

    it('returns true when useGnomeDefault is true but GNOME picture-options is none or URI is empty', () => {
        assert.equal(isCustomSpaceBackground({
            workspaceBackground: '',
            useGnomeDefault: true,
            gnomePictureUri: gnomeLight,
            gnomePictureOptions: 'none',
        }), true);
        assert.equal(isCustomSpaceBackground({
            workspaceBackground: '',
            useGnomeDefault: true,
            gnomePictureUri: '',
            gnomePictureUriDark: '',
            colorScheme: 'prefer-dark',
            gnomePictureOptions: 'zoom',
        }), true);
        assert.equal(isCustomSpaceBackground(), true);
        assert.equal(isCustomSpaceBackground({}), true);
    });
});
