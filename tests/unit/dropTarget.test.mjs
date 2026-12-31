import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    COLUMN_PREVIEW_GAP_PX,
    STACK_PREVIEW_GAP_PX,
    COL_EDGE_MIN_PX,
    COL_EDGE_MAX_PX,
    ZONE_HYSTERESIS_PX,
    DROP_INDICATOR_MIN_THICKNESS_PX,
    DROP_INDICATOR_EMPTY_MIN_WIDTH_PX,
    DROP_INDICATOR_CORE_MIN_SPAN_PX,
    PENDING_INDICATOR_PULSE_PERIOD_SEC,
    PENDING_INDICATOR_MIN_OPACITY,
    PENDING_INDICATOR_MAX_OPACITY,
    clamp,
    computeAdaptiveEdge,
    sameDropTarget,
    workspaceToStrip,
    stripToWorkspaceRect,
    resolveDropTarget,
    resolvePendingDropTarget,
    computeNeighborShifts,
    computePendingIndicatorPulseOpacity,
    isMismatchedMonitorWorkspaceCard,
    isSameWorkspaceDrop,
    resolveDropIndicatorPresentation,
} from '../../overview/dnd/dropTarget.js';
import { computeEmptyStripGeometry } from '../../overview/strip/overviewScrollMath.js';

function makeStripState(overrides = {}) {
    return {
        area: { x: 100, y: 50, width: 960, height: 540 },
        baseScale: 0.5,
        scale: 0.5,
        zoomFactor: 1.0,
        originX: 100,
        originY: 50,
        scrollX: 0,
        stripTopY: 0,
        workAreaHeight: 1080,
        dropTarget: null,
        virtualColumns: [],
        ...overrides,
    };
}

describe('computeAdaptiveEdge', () => {
    it('clamps narrow, medium, and wide columns accurately', () => {
        assert.equal(computeAdaptiveEdge(100), COL_EDGE_MIN_PX);
        assert.equal(computeAdaptiveEdge(200), COL_EDGE_MIN_PX);
        assert.equal(computeAdaptiveEdge(400), 88);
        assert.equal(computeAdaptiveEdge(500), 110);
        assert.equal(computeAdaptiveEdge(1000), COL_EDGE_MAX_PX);
        assert.equal(computeAdaptiveEdge(2400), COL_EDGE_MAX_PX);
    });
});

describe('sameDropTarget', () => {
    it('matches identical or structurally equal targets and rejects differences', () => {
        const a = { kind: 'column', col: 1, row: 0 };
        assert.equal(sameDropTarget(a, a), true);
        assert.equal(sameDropTarget(null, null), true);
        assert.equal(sameDropTarget(null, a), false);
        assert.equal(sameDropTarget(a, undefined), false);
        assert.equal(sameDropTarget(a, { kind: 'column', col: 1, row: 0, beforeWindow: {} }), true);
        assert.equal(sameDropTarget(a, { kind: 'stack', col: 1, row: 0 }), false);
        assert.equal(sameDropTarget(a, { kind: 'column', col: 2, row: 0 }), false);
        assert.equal(sameDropTarget(
            { kind: 'stack', col: 1, row: 0 },
            { kind: 'stack', col: 1, row: 1 }
        ), false);
    });
});

describe('workspaceToStrip and stripToWorkspaceRect', () => {
    it('round-trips coordinates across varied scrollX, zoomFactor, and baseScale', () => {
        const cases = [
            { baseScale: 0.5, zoomFactor: 1.0, scrollX: 0, originX: 120, originY: 60 },
            { baseScale: 0.5, zoomFactor: 0.7, scrollX: 340, originX: 80, originY: 110 },
            { baseScale: 0.25, zoomFactor: 0.6, scrollX: -120, originX: 40, originY: 20 },
        ];

        for (const cfg of cases) {
            const state = makeStripState({
                ...cfg,
                scale: cfg.baseScale * cfg.zoomFactor,
            });
            const stripRect = { x: 420, y: 120, width: 600, height: 840 };
            const wsRect = stripToWorkspaceRect(state, stripRect);
            const [sx, sy] = workspaceToStrip(state, wsRect.x, wsRect.y);

            assert.ok(Math.abs(sx - stripRect.x) <= 1 / state.scale + 0.01);
            assert.ok(Math.abs(sy - stripRect.y) <= 1 / state.scale + 0.01);
            assert.equal(wsRect.width, Math.max(6, Math.round(stripRect.width * state.scale)));
            assert.equal(wsRect.height, Math.max(6, Math.round(stripRect.height * state.scale)));
        }
    });
});

describe('resolveDropTarget', () => {
    const winA = { id: 'A' };
    const winB1 = { id: 'B1' };
    const winB2 = { id: 'B2' };
    const winC = { id: 'C' };

    const sampleColumns = [
        {
            x: 16,
            width: 500, // edge = 110 => core [126, 406]
            windows: [{ metaWindow: winA, y: 0, height: 1000 }],
        },
        {
            x: 532,
            width: 500, // edge = 110 => core [642, 922]
            windows: [
                { metaWindow: winB1, y: 0, height: 492 },
                { metaWindow: winB2, y: 508, height: 492 },
            ],
        },
        {
            x: 1048,
            width: 500, // edge = 110 => core [1158, 1438]
            windows: [{ metaWindow: winC, y: 0, height: 1000 }],
        },
    ];

    function wsX(state, stripX) {
        return state.originX + (stripX - state.scrollX) * state.scale;
    }

    function wsY(state, stripY) {
        return state.originY + stripY * state.scale;
    }

    it('returns column 0 target on an empty strip', () => {
        const state = makeStripState({ virtualColumns: [] });
        const target = resolveDropTarget(state, wsX(state, 300), wsY(state, 200));

        assert.equal(target.kind, 'column');
        assert.equal(target.col, 0);
        assert.equal(target.row, 0);
        assert.equal(target.beforeWindow, null);
        assert.equal(target.anchorWindow, null);
        assert.equal(target.indicatorRect.x, 0);
    });

    it('resolves column insertions before first, between columns, and after last', () => {
        const state = makeStripState({ virtualColumns: sampleColumns });

        const beforeFirst = resolveDropTarget(state, wsX(state, 60), wsY(state, 300));
        assert.equal(beforeFirst.kind, 'column');
        assert.equal(beforeFirst.col, 0);
        assert.equal(beforeFirst.beforeWindow, winA);

        const between01 = resolveDropTarget(state, wsX(state, 524), wsY(state, 300));
        assert.equal(between01.kind, 'column');
        assert.equal(between01.col, 1);
        assert.equal(between01.beforeWindow, winB1);

        const between12 = resolveDropTarget(state, wsX(state, 1040), wsY(state, 300));
        assert.equal(between12.kind, 'column');
        assert.equal(between12.col, 2);
        assert.equal(between12.beforeWindow, winC);

        const afterLast = resolveDropTarget(state, wsX(state, 1500), wsY(state, 300));
        assert.equal(afterLast.kind, 'column');
        assert.equal(afterLast.col, 3);
        assert.equal(afterLast.beforeWindow, null);
    });

    it('resolves vertical stack insertions above, between, and below windows in a column core', () => {
        const state = makeStripState({ virtualColumns: sampleColumns });
        const coreX = wsX(state, 780); // interior of column 1 [642, 922]

        const top = resolveDropTarget(state, coreX, wsY(state, 100));
        assert.deepEqual(
            { kind: top.kind, col: top.col, row: top.row, anchorWindow: top.anchorWindow },
            { kind: 'stack', col: 1, row: 0, anchorWindow: winB1 }
        );

        const middle = resolveDropTarget(state, coreX, wsY(state, 500));
        assert.deepEqual(
            { kind: middle.kind, col: middle.col, row: middle.row, anchorWindow: middle.anchorWindow },
            { kind: 'stack', col: 1, row: 1, anchorWindow: winB1 }
        );

        const bottom = resolveDropTarget(state, coreX, wsY(state, 900));
        assert.deepEqual(
            { kind: bottom.kind, col: bottom.col, row: bottom.row, anchorWindow: bottom.anchorWindow },
            { kind: 'stack', col: 1, row: 2, anchorWindow: winB1 }
        );
    });

    it('ignores the dragged window when computing column and stack targets', () => {
        const state = makeStripState({ virtualColumns: sampleColumns });

        // Dragging winA removes column 0, making column 1 (winB1/winB2) the new index 0
        const t1 = resolveDropTarget(
            state,
            wsX(state, 550),
            wsY(state, 300),
            { draggedWindow: winA }
        );
        assert.equal(t1.kind, 'column');
        assert.equal(t1.col, 0);
        assert.equal(t1.beforeWindow, winB1);

        // Dragging winB1 leaves only winB2 in column 1 -> stack has row 0 or row 1
        const t2 = resolveDropTarget(
            state,
            wsX(state, 780),
            wsY(state, 900),
            { draggedWindow: winB1 }
        );
        assert.equal(t2.kind, 'stack');
        assert.equal(t2.col, 1);
        assert.equal(t2.row, 1);
        assert.equal(t2.anchorWindow, winB2);
    });

    it('applies adaptive edge boundaries and 12 px spatial hysteresis', () => {
        const firstEdge = computeAdaptiveEdge(sampleColumns[0].width); // 110
        const boundaryStripX = sampleColumns[0].x + firstEdge; // 126

        // Without previous target, 5 px past boundary enters column 0 stack core
        const freshState = makeStripState({ virtualColumns: sampleColumns, dropTarget: null });
        const enteredStack = resolveDropTarget(
            freshState,
            wsX(freshState, boundaryStripX + 5),
            wsY(freshState, 300)
        );
        assert.equal(enteredStack.kind, 'stack');
        assert.equal(enteredStack.col, 0);

        // With previous column-0 target, 5 px past boundary stays sticky (< +12 px hysteresis)
        const stickyState = makeStripState({
            virtualColumns: sampleColumns,
            dropTarget: { kind: 'column', col: 0, row: 0 },
        });
        const stayedCol0 = resolveDropTarget(
            stickyState,
            wsX(stickyState, boundaryStripX + 5),
            wsY(stickyState, 300)
        );
        assert.equal(stayedCol0.kind, 'column');
        assert.equal(stayedCol0.col, 0);

        // Beyond hysteresis (+15 px > 12 px), switches to stack
        const switched = resolveDropTarget(
            stickyState,
            wsX(stickyState, boundaryStripX + ZONE_HYSTERESIS_PX + 3),
            wsY(stickyState, 300)
        );
        assert.equal(switched.kind, 'stack');
        assert.equal(switched.col, 0);
    });
});

describe('computeNeighborShifts', () => {
    const winA = { id: 'A' };
    const winB1 = { id: 'B1' };
    const winB2 = { id: 'B2' };
    const winC = { id: 'C' };

    const cols = [
        { windows: [{ metaWindow: winA }] },
        { windows: [{ metaWindow: winB1 }, { metaWindow: winB2 }] },
        { windows: [{ metaWindow: winC }] },
    ];

    it('computes horizontal shifts for column targets and vertical shifts for stack targets', () => {
        const colShifts = computeNeighborShifts(cols, { kind: 'column', col: 1, row: 0 });
        assert.deepEqual(colShifts.get(winA), { x: -COLUMN_PREVIEW_GAP_PX / 2, y: 0 });
        assert.deepEqual(colShifts.get(winB1), { x: COLUMN_PREVIEW_GAP_PX / 2, y: 0 });
        assert.deepEqual(colShifts.get(winB2), { x: COLUMN_PREVIEW_GAP_PX / 2, y: 0 });
        assert.deepEqual(colShifts.get(winC), { x: COLUMN_PREVIEW_GAP_PX / 2, y: 0 });

        const stackShifts = computeNeighborShifts(cols, { kind: 'stack', col: 1, row: 1 });
        assert.equal(stackShifts.has(winA), false);
        assert.equal(stackShifts.has(winC), false);
        assert.deepEqual(stackShifts.get(winB1), { x: 0, y: -STACK_PREVIEW_GAP_PX / 2 });
        assert.deepEqual(stackShifts.get(winB2), { x: 0, y: STACK_PREVIEW_GAP_PX / 2 });

        assert.equal(computeNeighborShifts(cols, null).size, 0);
        assert.equal(clamp(150, 0, 100), 100);
    });
});

describe('empty card geometry integration', () => {
    it('projects empty-card drop indicator inside card bounds at workArea scale', () => {
        const geom = computeEmptyStripGeometry({
            areaX: 0,
            areaY: 0,
            areaWidth: 1355,
            areaHeight: 740,
            monitorX: 0,
            workAreaX: 0,
            workAreaWidth: 1920,
            workAreaHeight: 1048,
            verticalMargin: 20,
            verticalMarginBottom: 20,
            scaleFactor: 1,
            showMinimap: true,
        });
        assert.ok(geom);
        const state = {
            ...geom,
            scrollX: 0,
            dropTarget: null,
            virtualColumns: [],
        };

        const target = resolveDropTarget(state, geom.area.width / 2, geom.area.height / 2);
        assert.equal(target.kind, 'column');
        assert.equal(target.col, 0);
        assert.equal(target.row, 0);

        const rect = stripToWorkspaceRect(state, target.indicatorRect);
        assert.ok(rect.x >= geom.area.x && rect.x < geom.area.x + geom.area.width);
        assert.ok(rect.y >= geom.area.y && rect.y < geom.area.y + geom.area.height);
        assert.ok(rect.width > 100 && rect.width <= geom.area.width);
        assert.ok(rect.height > 100 && rect.height <= geom.area.height);
    });
});

describe('isSameWorkspaceDrop', () => {
    it('trusts Space ownership for off-edge tiled windows across Meta-0 and Meta-1', () => {
        // Off-edge window owned by Meta-0 Space 0 whose frame overlaps Meta-1
        assert.equal(isSameWorkspaceDrop({
            isScratch: false,
            sameWorkspace: true,
            inTargetSpace: true,
            targetSpaceMonitorMatches: true,
            windowMonitorMatches: false,
            sameSourceWorkspace: true,
            isActiveWorkspace: true,
        }), true);

        // Off-edge window owned by Meta-1 Space 1 whose frame overlaps Meta-0
        assert.equal(isSameWorkspaceDrop({
            isScratch: false,
            sameWorkspace: true,
            inTargetSpace: true,
            targetSpaceMonitorMatches: true,
            windowMonitorMatches: false,
            sameSourceWorkspace: false,
            isActiveWorkspace: false,
        }), true);
    });

    it('rejects inter-workspace, inter-monitor, and mismatched card drops', () => {
        assert.equal(isSameWorkspaceDrop({
            isScratch: false,
            sameWorkspace: false,
            inTargetSpace: false,
            targetSpaceMonitorMatches: true,
            windowMonitorMatches: false,
            sameSourceWorkspace: false,
            isActiveWorkspace: true,
        }), false);

        assert.equal(isSameWorkspaceDrop({
            isScratch: false,
            sameWorkspace: true,
            inTargetSpace: true,
            targetSpaceMonitorMatches: false,
            windowMonitorMatches: true,
            sameSourceWorkspace: true,
            isActiveWorkspace: true,
        }), false);
    });

    it('handles Scratch window drops accurately', () => {
        // Scratch dropped back on its source Overview card
        assert.equal(isSameWorkspaceDrop({
            isScratch: true,
            sameWorkspace: false,
            inTargetSpace: false,
            targetSpaceMonitorMatches: true,
            windowMonitorMatches: false,
            sameSourceWorkspace: true,
            isActiveWorkspace: false,
        }), true);

        // Scratch fallback when on matching monitor and active workspace
        assert.equal(isSameWorkspaceDrop({
            isScratch: true,
            sameWorkspace: false,
            inTargetSpace: false,
            targetSpaceMonitorMatches: true,
            windowMonitorMatches: true,
            sameSourceWorkspace: false,
            isActiveWorkspace: true,
        }), true);

        // Scratch dragged to another workspace/monitor
        assert.equal(isSameWorkspaceDrop({
            isScratch: true,
            sameWorkspace: false,
            inTargetSpace: false,
            targetSpaceMonitorMatches: true,
            windowMonitorMatches: false,
            sameSourceWorkspace: false,
            isActiveWorkspace: true,
        }), false);
    });
});

describe('isMismatchedMonitorWorkspaceCard', () => {
    it('flags cards whose Space belongs to a different monitor', () => {
        assert.equal(isMismatchedMonitorWorkspaceCard({
            hasTargetSpace: true,
            targetSpaceMonitorIndex: 0,
            cardMonitorIndex: 1,
        }), true);
        assert.equal(isMismatchedMonitorWorkspaceCard({
            hasTargetSpace: true,
            targetSpaceMonitorIndex: 1,
            cardMonitorIndex: 0,
        }), true);
    });

    it('allows matching monitors, missing Spaces, only-scratch mode, and non-numeric indices', () => {
        assert.equal(isMismatchedMonitorWorkspaceCard({
            hasTargetSpace: true,
            targetSpaceMonitorIndex: 0,
            cardMonitorIndex: 0,
        }), false);
        assert.equal(isMismatchedMonitorWorkspaceCard({
            hasTargetSpace: true,
            targetSpaceMonitorIndex: 1,
            cardMonitorIndex: 1,
        }), false);
        assert.equal(isMismatchedMonitorWorkspaceCard({
            hasTargetSpace: true,
            targetSpaceMonitorIndex: 0,
            cardMonitorIndex: 1,
            onlyScratchInOverview: true,
        }), false);
        assert.equal(isMismatchedMonitorWorkspaceCard({
            hasTargetSpace: false,
            targetSpaceMonitorIndex: 0,
            cardMonitorIndex: 1,
        }), false);
        assert.equal(isMismatchedMonitorWorkspaceCard({
            hasTargetSpace: true,
            targetSpaceMonitorIndex: undefined,
            cardMonitorIndex: 1,
        }), false);
        assert.equal(isMismatchedMonitorWorkspaceCard({
            hasTargetSpace: true,
            targetSpaceMonitorIndex: 0,
            cardMonitorIndex: null,
        }), false);
    });
});

describe('resolveDropIndicatorPresentation', () => {
    const area = { x: 20, y: 10, width: 1000, height: 600 };

    it('preserves standard column bar geometry and shows inner core', () => {
        const res = resolveDropIndicatorPresentation({
            kind: 'column',
            rect: { x: 300, y: 20, width: 20, height: 560 },
            area,
        });
        assert.deepEqual(res, {
            x: 300,
            y: 20,
            width: 20,
            height: 560,
            isEmptySlot: false,
            showCore: true,
            styleClass: 'papelwm-overview-drop-indicator papelwm-overview-drop-column',
        });
    });

    it('symmetrically expands zoomed-out narrow column bar to min thickness and clamps', () => {
        const res = resolveDropIndicatorPresentation({
            kind: 'column',
            rect: { x: 100, y: -10, width: 8, height: 700 },
            area,
        });
        assert.equal(res.width, DROP_INDICATOR_MIN_THICKNESS_PX);
        assert.equal(res.x, 98);
        assert.equal(res.y, 12);
        assert.equal(res.height, 596);
        assert.equal(res.isEmptySlot, false);
        assert.equal(res.showCore, true);

        const clampedLeft = resolveDropIndicatorPresentation({
            kind: 'column',
            rect: { x: 0, y: 20, width: 6, height: 200 },
            area,
        });
        assert.equal(clampedLeft.x, 22);
        assert.equal(clampedLeft.width, DROP_INDICATOR_MIN_THICKNESS_PX);
    });

    it('marks wide empty-workspace slot with empty class and hides core', () => {
        const res = resolveDropIndicatorPresentation({
            kind: 'column',
            rect: { x: 100, y: 30, width: 240, height: 520 },
            area,
        });
        assert.equal(res.isEmptySlot, true);
        assert.equal(res.showCore, false);
        assert.equal(
            res.styleClass,
            'papelwm-overview-drop-indicator papelwm-overview-drop-column papelwm-overview-drop-empty'
        );
    });

    it('floors stack bar height symmetrically and toggles core by width', () => {
        const wide = resolveDropIndicatorPresentation({
            kind: 'stack',
            rect: { x: 200, y: 300, width: 320, height: 9 },
            area,
            useAltStackTone: false,
        });
        assert.equal(wide.height, DROP_INDICATOR_MIN_THICKNESS_PX);
        assert.equal(wide.y, 299);
        assert.equal(wide.isEmptySlot, false);
        assert.equal(wide.showCore, true);
        assert.equal(wide.styleClass, 'papelwm-overview-drop-indicator papelwm-overview-drop-stack');

        const narrow = resolveDropIndicatorPresentation({
            kind: 'stack',
            rect: { x: 200, y: 300, width: DROP_INDICATOR_CORE_MIN_SPAN_PX - 1, height: 14 },
            area,
        });
        assert.equal(narrow.showCore, false);
    });

    it('appends alternate stack tone class when requested for green/teal accents', () => {
        const alt = resolveDropIndicatorPresentation({
            kind: 'stack',
            rect: { x: 200, y: 300, width: 200, height: 14 },
            area,
            useAltStackTone: true,
        });
        assert.equal(
            alt.styleClass,
            'papelwm-overview-drop-indicator papelwm-overview-drop-stack papelwm-overview-drop-stack-alt'
        );
    });

    it('scales thresholds on HiDPI and handles tiny areas safely', () => {
        const hidpiEmpty = resolveDropIndicatorPresentation({
            kind: 'column',
            rect: { x: 100, y: 30, width: DROP_INDICATOR_EMPTY_MIN_WIDTH_PX, height: 200 },
            area,
            scaleFactor: 2,
        });
        assert.equal(hidpiEmpty.isEmptySlot, false);
        assert.equal(hidpiEmpty.showCore, true);

        const hidpiStack = resolveDropIndicatorPresentation({
            kind: 'stack',
            rect: { x: 100, y: 300, width: 120, height: 10 },
            area,
            scaleFactor: 2,
        });
        assert.equal(hidpiStack.height, DROP_INDICATOR_MIN_THICKNESS_PX * 2);
        assert.equal(hidpiStack.showCore, false);

        const tiny = resolveDropIndicatorPresentation({
            kind: 'column',
            rect: { x: 0, y: 0, width: 20, height: 20 },
            area: { x: 5, y: 5, width: 0, height: 0 },
            scaleFactor: Number.NaN,
        });
        assert.equal(tiny.width, 1);
        assert.equal(tiny.height, 1);
        assert.equal(tiny.x, 7);
        assert.equal(tiny.y, 7);
        assert.ok(Number.isFinite(tiny.x) && Number.isFinite(tiny.y));
    });

    it('appends pending style class across column, empty, stack, and alt-stack variants', () => {
        const colPending = resolveDropIndicatorPresentation({
            kind: 'column',
            rect: { x: 300, y: 20, width: 20, height: 560 },
            area,
            isPending: true,
        });
        assert.equal(
            colPending.styleClass,
            'papelwm-overview-drop-indicator papelwm-overview-drop-column papelwm-overview-drop-pending'
        );

        const emptyPending = resolveDropIndicatorPresentation({
            kind: 'column',
            rect: { x: 100, y: 30, width: 240, height: 520 },
            area,
            isPending: true,
        });
        assert.equal(
            emptyPending.styleClass,
            'papelwm-overview-drop-indicator papelwm-overview-drop-column papelwm-overview-drop-empty papelwm-overview-drop-pending'
        );

        const stackPending = resolveDropIndicatorPresentation({
            kind: 'stack',
            rect: { x: 200, y: 300, width: 200, height: 14 },
            area,
            useAltStackTone: true,
            isPending: true,
        });
        assert.equal(
            stackPending.styleClass,
            'papelwm-overview-drop-indicator papelwm-overview-drop-stack papelwm-overview-drop-stack-alt papelwm-overview-drop-pending'
        );
    });
});

describe('resolvePendingDropTarget', () => {
    const winA = { id: 'A' };
    const winB1 = { id: 'B1' };
    const winB2 = { id: 'B2' };
    const winC = { id: 'C' };

    const fullColumns = [
        { x: 16, width: 500, windows: [{ metaWindow: winA, y: 0, height: 1000 }] },
        {
            x: 532,
            width: 500,
            windows: [
                { metaWindow: winB1, y: 0, height: 492 },
                { metaWindow: winB2, y: 508, height: 492 },
            ],
        },
        { x: 1048, width: 500, windows: [{ metaWindow: winC, y: 0, height: 1000 }] },
    ];

    it('tracks beforeWindow across column removals and computes fresh indicatorRect', () => {
        const afterWinAClosed = [
            { ...fullColumns[1], x: 16 },
            { ...fullColumns[2], x: 532 },
        ];
        const state = makeStripState({ virtualColumns: afterWinAClosed });

        const resolved = resolvePendingDropTarget(state, {
            kind: 'column',
            col: 1,
            row: 0,
            beforeWindow: winB1,
            anchorWindow: null,
        }, { windowGap: 16 });

        assert.equal(resolved.kind, 'column');
        assert.equal(resolved.col, 0);
        assert.equal(resolved.beforeWindow, winB1);
        assert.equal(resolved.indicatorRect.x, 16 - 28 - 8);
        assert.equal(resolved.indicatorRect.width, 28);
    });

    it('falls back to clamped column index when beforeWindow is gone and handles empty strips', () => {
        const state = makeStripState({ virtualColumns: fullColumns.slice(0, 1) });
        const clamped = resolvePendingDropTarget(state, {
            kind: 'column',
            col: 5,
            row: 0,
            beforeWindow: winC,
            anchorWindow: null,
        }, { windowGap: 16 });

        assert.equal(clamped.kind, 'column');
        assert.equal(clamped.col, 1);
        assert.equal(clamped.beforeWindow, null);
        assert.equal(clamped.indicatorRect.x, 16 + 500 + 8);

        const emptyState = makeStripState({ virtualColumns: [] });
        const emptyTarget = resolvePendingDropTarget(emptyState, {
            kind: 'stack',
            col: 1,
            row: 1,
            beforeWindow: null,
            anchorWindow: winB1,
        });
        assert.equal(emptyTarget.kind, 'column');
        assert.equal(emptyTarget.col, 0);
        assert.equal(emptyTarget.indicatorRect.x, 0);
        assert.ok(emptyTarget.indicatorRect.width >= 180);
    });

    it('tracks stack anchorWindow after column shifts and clamps row bounds', () => {
        const shiftedColumns = [
            { ...fullColumns[1], x: 16 },
        ];
        const state = makeStripState({ virtualColumns: shiftedColumns });
        const resolved = resolvePendingDropTarget(state, {
            kind: 'stack',
            col: 1,
            row: 5,
            beforeWindow: null,
            anchorWindow: winB2,
        });

        assert.equal(resolved.kind, 'stack');
        assert.equal(resolved.col, 0);
        assert.equal(resolved.row, 2);
        assert.equal(resolved.anchorWindow, winB1);
        assert.equal(resolved.indicatorRect.x, 20);
        assert.equal(resolved.indicatorRect.y, 508 + 492 - 8);
    });

    it('returns null when state or pendingTarget is missing', () => {
        assert.equal(resolvePendingDropTarget(null, { kind: 'column', col: 0 }), null);
        assert.equal(resolvePendingDropTarget(makeStripState(), null), null);
    });
});

describe('computePendingIndicatorPulseOpacity', () => {
    it('starts at max opacity, troughs at half period, and returns to max at full period', () => {
        const period = PENDING_INDICATOR_PULSE_PERIOD_SEC;
        assert.equal(computePendingIndicatorPulseOpacity(0), PENDING_INDICATOR_MAX_OPACITY);
        assert.equal(computePendingIndicatorPulseOpacity(period / 2), PENDING_INDICATOR_MIN_OPACITY);
        assert.equal(computePendingIndicatorPulseOpacity(period), PENDING_INDICATOR_MAX_OPACITY);

        const quarter = computePendingIndicatorPulseOpacity(period / 4);
        const threeQuarter = computePendingIndicatorPulseOpacity((3 * period) / 4);
        assert.equal(quarter, threeQuarter);
        assert.ok(quarter > PENDING_INDICATOR_MIN_OPACITY && quarter < PENDING_INDICATOR_MAX_OPACITY);
    });

    it('handles non-finite or out-of-range inputs safely', () => {
        assert.equal(computePendingIndicatorPulseOpacity(Number.NaN), PENDING_INDICATOR_MAX_OPACITY);
        assert.equal(computePendingIndicatorPulseOpacity(-1), PENDING_INDICATOR_MAX_OPACITY);
        assert.equal(
            computePendingIndicatorPulseOpacity(0.5, { periodSec: 0, minOpacity: -50, maxOpacity: 999 }),
            computePendingIndicatorPulseOpacity(0.5, { minOpacity: 0, maxOpacity: 255 })
        );
    });
});
