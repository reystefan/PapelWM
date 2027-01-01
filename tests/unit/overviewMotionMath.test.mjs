import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    MIN_SLOT_OFFSET_PX,
    MIN_INITIAL_DROP_SCALE,
    MAX_INITIAL_DROP_SCALE,
    computeVisualOriginFromBox,
    computeInitialDropScale,
    resolveInitialDropOpacity,
    projectVisualOriginToStripOffset,
    shouldAnimateOffset,
    applySlotOffset,
    filterLiveWindowSlots,
    unlinkRemovedPreviewFromStack,
} from '../../overview/overviewMotionMath.js';

describe('overview/overviewMotionMath', () => {
    it('exports the expected minimum screen-pixel animation threshold', () => {
        assert.equal(MIN_SLOT_OFFSET_PX, 1.0);
    });

    it('computes visual origin from plain allocation and center-anchored drop thumbnail boxes', () => {
        assert.equal(computeVisualOriginFromBox(null, 400, 300), null);
        assert.equal(computeVisualOriginFromBox({ x: NaN, y: 10, width: 100, height: 100 }, 100, 100), null);

        assert.deepEqual(
            computeVisualOriginFromBox({ x: 120, y: 40, width: 500, height: 600, anchorCenter: false }, 500, 300),
            { visX: 120, visY: 40 }
        );

        assert.deepEqual(
            computeVisualOriginFromBox({ x: 400, y: 200, width: 256, height: 180, anchorCenter: true }, 560, 400),
            { visX: 400 + (256 - 560) / 2, visY: 200 + (180 - 400) / 2 }
        );
    });

    it('computes uniform initial drop scale for center-anchored drag thumbnails', () => {
        assert.equal(computeInitialDropScale(null, 500, 400), null);
        assert.equal(
            computeInitialDropScale({ width: 256, height: 180, anchorCenter: false }, 512, 360),
            null
        );
        assert.equal(
            computeInitialDropScale({ width: 256, height: 180, anchorCenter: true }, 512, 360),
            0.5
        );
        // Uses minimum axis ratio when aspect differs so Frame 0 never exceeds miniature bounds
        assert.equal(
            computeInitialDropScale({ width: 200, height: 256, anchorCenter: true }, 400, 320),
            0.5
        );
        // Near-full-size or oversized thumbnails skip redundant scale animation
        assert.equal(
            computeInitialDropScale({ width: 254, height: 179, anchorCenter: true }, 256, 180),
            null
        );
        assert.equal(
            computeInitialDropScale({ width: 300, height: 220, anchorCenter: true }, 256, 180),
            null
        );
        // Boundary around MAX_INITIAL_DROP_SCALE
        assert.ok(
            computeInitialDropScale(
                { width: 100 * (MAX_INITIAL_DROP_SCALE - 0.01), height: 100, anchorCenter: true },
                100,
                100
            ) !== null
        );
        // Clamps degenerate tiny thumbnails to MIN_INITIAL_DROP_SCALE
        assert.equal(
            computeInitialDropScale({ width: 1, height: 1, anchorCenter: true }, 1000, 1000),
            MIN_INITIAL_DROP_SCALE
        );
        // Rejects non-finite or non-positive inputs
        assert.equal(
            computeInitialDropScale({ width: NaN, height: 100, anchorCenter: true }, 400, 400),
            null
        );
        assert.equal(
            computeInitialDropScale({ width: 256, height: 180, anchorCenter: true }, 0, 360),
            null
        );
        assert.equal(
            computeInitialDropScale({ width: 256, height: 180, anchorCenter: true }, 512, -10),
            null
        );
    });

    it('normalizes starting drop opacity only for center-anchored thumbnails below 255', () => {
        assert.equal(resolveInitialDropOpacity(null), null);
        assert.equal(resolveInitialDropOpacity({ anchorCenter: false, startOpacity: 100 }), null);
        assert.equal(resolveInitialDropOpacity({ anchorCenter: true }), null);
        assert.equal(resolveInitialDropOpacity({ anchorCenter: true, startOpacity: NaN }), null);
        assert.equal(resolveInitialDropOpacity({ anchorCenter: true, startOpacity: 255 }), null);
        assert.equal(resolveInitialDropOpacity({ anchorCenter: true, startOpacity: 300 }), null);
        assert.equal(resolveInitialDropOpacity({ anchorCenter: true, startOpacity: 100 }), 100);
        assert.equal(resolveInitialDropOpacity({ anchorCenter: true, startOpacity: 173.6 }), 174);
        assert.equal(resolveInitialDropOpacity({ anchorCenter: true, startOpacity: -20 }), 0);
    });

    it('projects Frame-0 visual origin across scroll, origin, and scale changes with zero error', () => {
        // Reproduces [A], [B] stack scenario: B stayed at visX for old scrollX=-236
        // while the centered 1-column layout jumps to newScrollX=-594 (oldCloneX was 732).
        const cases = [
            { scale: 1.0, originX: 0, originY: 0, oldScrollX: -236, newScrollX: -594, entryX: 16, entryY: 20, visX: 252, visY: 20 },
            { scale: 0.808, originX: 184, originY: 64, oldScrollX: -236, newScrollX: -594, entryX: 16, entryY: 20, visX: 184 + (732 - (-236)) * 0.808, visY: 80.16 },
            { scale: 0.55, originX: 432, originY: 140, oldScrollX: 400, newScrollX: -120, entryX: 16, entryY: 36, visX: 780, visY: 190 },
        ];

        for (const c of cases) {
            const targetX = c.originX + (c.entryX - c.newScrollX) * c.scale;
            const targetY = c.originY + c.entryY * c.scale;
            const { offsetX, offsetY } = projectVisualOriginToStripOffset({
                visX: c.visX,
                visY: c.visY,
                targetX,
                targetY,
                scale: c.scale,
            });
            const frame0 = applySlotOffset(targetX, targetY, offsetX, offsetY, c.scale);
            assert.ok(Math.abs(frame0.x - c.visX) < 1e-9, `Frame-0 X drift: ${frame0.x} vs ${c.visX}`);
            assert.ok(Math.abs(frame0.y - c.visY) < 1e-9, `Frame-0 Y drift: ${frame0.y} vs ${c.visY}`);

            const settled = applySlotOffset(targetX, targetY, 0, 0, c.scale);
            assert.equal(settled.x, targetX);
            assert.equal(settled.y, targetY);
        }
    });

    it('falls back safely on degenerate scales without NaN or Infinity', () => {
        const res = projectVisualOriginToStripOffset({
            visX: 300,
            visY: 100,
            targetX: 250,
            targetY: 100,
            scale: 0,
        });
        assert.deepEqual(res, { offsetX: 50, offsetY: 0 });
        assert.deepEqual(applySlotOffset(250, 100, res.offsetX, res.offsetY, 0), { x: 300, y: 100 });
    });

    it('evaluates screen-pixel animation threshold across scales', () => {
        assert.equal(shouldAnimateOffset(1.0, 0, 1.0), false);
        assert.equal(shouldAnimateOffset(1.01, 0, 1.0), true);
        assert.equal(shouldAnimateOffset(0, -1.5, 0.55), false); // 0.825 px on screen
        assert.equal(shouldAnimateOffset(0, -2.0, 0.55), true);  // 1.1 px on screen
        assert.equal(shouldAnimateOffset(0.5, 0.5, 0.8), false);
        assert.equal(shouldAnimateOffset(1.5, 0, 0.8), true);
    });

    it('filters out slots whose previews are no longer in liveWindows', () => {
        const a = { id: 'a' };
        const b = { id: 'b' };
        const c = { id: 'c' };
        const slotA = [0, 0, 100, 100, a];
        const slotB = [120, 0, 100, 100, b];
        const slotC = [240, 0, 100, 100, c];
        const allSlots = [slotA, slotB, slotC];

        // All live: preserves the exact same array instance
        const allLive = new Map([[a, {}], [b, {}], [c, {}]]);
        assert.equal(filterLiveWindowSlots(allSlots, allLive), allSlots);

        // First removed
        assert.deepEqual(
            filterLiveWindowSlots(allSlots, new Map([[b, {}], [c, {}]])),
            [slotB, slotC]
        );

        // Middle removed
        assert.deepEqual(
            filterLiveWindowSlots(allSlots, new Map([[a, {}], [c, {}]])),
            [slotA, slotC]
        );

        // Last removed
        assert.deepEqual(
            filterLiveWindowSlots(allSlots, new Map([[a, {}], [b, {}]])),
            [slotA, slotB]
        );

        // Only slot removed
        assert.deepEqual(
            filterLiveWindowSlots([slotA], new Map()),
            []
        );

        // Empty array and null/undefined liveWindows return original array safely
        const empty = [];
        assert.equal(filterLiveWindowSlots(empty, new Map()), empty);
        assert.equal(filterLiveWindowSlots(allSlots, null), allSlots);
        assert.equal(filterLiveWindowSlots(allSlots, undefined), allSlots);
    });

    it('excludes slots whose previews are reparented outside container or detached', () => {
        const container = { name: 'wsContainer' };
        const uiGroup = { name: 'uiGroup' };
        const inContainer = { id: 'a', get_parent: () => container };
        const inUiGroup = { id: 'b', get_parent: () => uiGroup };
        const detached = { id: 'c', get_parent: () => null };
        const slotA = [0, 0, 100, 100, inContainer];
        const slotB = [120, 0, 100, 100, inUiGroup];
        const slotC = [240, 0, 100, 100, detached];

        const live = new Map([[inContainer, {}], [inUiGroup, {}], [detached, {}]]);

        // All previews in container: preserves exact array instance
        const sameParentSlots = [slotA];
        assert.equal(filterLiveWindowSlots(sameParentSlots, live, container), sameParentSlots);

        // Excludes preview reparented to Main.uiGroup (drag snap-back) and detached preview
        assert.deepEqual(
            filterLiveWindowSlots([slotA, slotB, slotC], live, container),
            [slotA]
        );
        assert.deepEqual(
            filterLiveWindowSlots([slotB, slotA], live, container),
            [slotA]
        );
        assert.deepEqual(
            filterLiveWindowSlots([slotB, slotC], live, container),
            []
        );
    });

    it('relinks surviving previews when removing a preview from _stackAbove chain', () => {
        const a = { id: 'a', _stackAbove: null };
        const b = { id: 'b', _stackAbove: a };
        const c = { id: 'c', _stackAbove: b };
        const map = new Map([[a, {}], [b, {}], [c, {}]]);

        // Remove middle: c now points to a
        unlinkRemovedPreviewFromStack(map, b);
        assert.equal(c._stackAbove, a);
        assert.equal(a._stackAbove, null);

        // Remove base: c now points to null
        unlinkRemovedPreviewFromStack(map, a);
        assert.equal(c._stackAbove, null);

        // Remove top: no side effects
        const d = { id: 'd', _stackAbove: null };
        const e = { id: 'e', _stackAbove: d };
        unlinkRemovedPreviewFromStack(new Map([[d, {}], [e, {}]]), e);
        assert.equal(d._stackAbove, null);

        // Prevent self-reference cycle
        const x = { id: 'x', _stackAbove: null };
        const y = { id: 'y', _stackAbove: x };
        x._stackAbove = y;
        unlinkRemovedPreviewFromStack(new Map([[x, {}], [y, {}]]), x);
        assert.equal(y._stackAbove, null);

        // Null/empty safety
        unlinkRemovedPreviewFromStack(null, a);
        unlinkRemovedPreviewFromStack(map, null);
    });
});
