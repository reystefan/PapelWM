import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    MINIMAP_BASE_ICON_SIZE,
    MINIMAP_EXPAND_SPRING,
    MINIMAP_MIN_ICON_SIZE,
    alignLocalPointToPhysicalGrid,
    buildMinimapTopologyKey,
    computeMinimapContentBounds,
    computeMinimapIconState,
    computeMinimapLayout,
    computeMinimapSettledIconLogicalSize,
    computeMinimapTileRect,
    computePointerScrollTarget,
    computeTooltipPosition,
    createEmptyMinimapLayout,
    findHoveredMinimapItem,
    isTileVisibleInViewport,
} from '../../overview/minimap/overviewMinimapMath.js';

describe('computeMinimapLayout', () => {
    it('spans the workspace wallpaper width concentrically and expands upward from the bottom edge', () => {
        const area = { x: 0, y: 0, width: 1220, height: 665 };
        const base = {
            area,
            scaleFactor: 1,
            scrollX: 400,
            minScrollX: 0,
            maxScrollX: 1600,
            visibleStripWidth: 1920,
            totalSpan: 3520,
        };

        const collapsed = computeMinimapLayout({ ...base, expandProgress: 0 });
        const mid = computeMinimapLayout({ ...base, expandProgress: 0.5 });
        const expanded = computeMinimapLayout({ ...base, expandProgress: 1 });

        // Width matches wallpaper with concentric margin (14px each side -> 1192px)
        assert.equal(collapsed.marginX, 14);
        assert.equal(collapsed.trackW, 1192);
        assert.equal(collapsed.trackX, 14);

        // Outer horizontal bounds stay strictly invariant across expansion
        assert.equal(mid.trackX, collapsed.trackX);
        assert.equal(mid.trackW, collapsed.trackW);
        assert.equal(expanded.trackX, collapsed.trackX);
        assert.equal(expanded.trackW, collapsed.trackW);

        // Padding stays strictly uniform on all four sides across expansion
        for (const layout of [collapsed, mid, expanded]) {
            assert.equal(layout.padTop, layout.padBottom);
            assert.equal(layout.padX, layout.padTop);
            assert.equal(layout.thumbTop, layout.thumbInset);
            assert.equal(layout.trackH - (layout.thumbTop + layout.thumbH), layout.thumbInset);
        }
        assert.equal(collapsed.padX, 4);
        assert.equal(expanded.padX, 6);

        // Bottom edge stays anchored while height expands smoothly upward
        const collapsedBottom = collapsed.trackY + collapsed.trackH;
        const midBottom = mid.trackY + mid.trackH;
        const expandedBottom = expanded.trackY + expanded.trackH;
        assert.equal(collapsedBottom, area.height - collapsed.bottomMargin);
        assert.equal(midBottom, collapsedBottom);
        assert.equal(expandedBottom, collapsedBottom);

        assert.equal(collapsed.trackH, 14);
        assert.ok(mid.trackH > collapsed.trackH && mid.trackH < expanded.trackH);
        assert.ok(expanded.trackH >= 46 && expanded.trackH <= 60);

        // Collapsed bar fits cleanly within the 30px bottom minimap reserve
        assert.ok(area.height - collapsed.trackY <= 30);

        // Viewport outline aligns symmetrically at scroll start and end
        const atStart = computeMinimapLayout({ ...base, scrollX: 0, expandProgress: 1 });
        const atEnd = computeMinimapLayout({ ...base, scrollX: 1600, expandProgress: 1 });
        assert.equal(atStart.thumbLeft, atStart.thumbInset);
        assert.equal(atEnd.trackW - (atEnd.thumbLeft + atEnd.thumbW), atEnd.thumbInset);
    });

    it('scales proportionally for HiDPI 2x, 768p, and tiny secondary monitor cards', () => {
        const hidpi = computeMinimapLayout({
            area: { x: 0, y: 0, width: 2440, height: 1330 },
            scaleFactor: 2,
            expandProgress: 1,
            scrollX: 0,
            minScrollX: 0,
            maxScrollX: 2000,
            visibleStripWidth: 3840,
            totalSpan: 5840,
        });
        assert.equal(hidpi.marginX, 28);
        assert.equal(hidpi.trackW, 2384);
        assert.ok(hidpi.trackH >= 92 && hidpi.trackH <= 120);
        assert.equal(hidpi.padTop, 12);
        assert.equal(hidpi.padBottom, 12);
        assert.equal(hidpi.padX, 12);

        const small768 = computeMinimapLayout({
            area: { x: 0, y: 0, width: 860, height: 460 },
            scaleFactor: 1,
            expandProgress: 0,
            scrollX: 0,
            minScrollX: 0,
            maxScrollX: 1000,
            visibleStripWidth: 1366,
            totalSpan: 2366,
        });
        assert.equal(small768.trackH, 13);
        assert.equal(small768.trackW, 840);

        const tiny = computeMinimapLayout({
            area: { x: 10, y: 20, width: 120, height: 120 },
            scaleFactor: 1,
            expandProgress: 1,
            scrollX: 0,
            minScrollX: 0,
            maxScrollX: 500,
            visibleStripWidth: 100,
            totalSpan: 600,
        });
        assert.ok(tiny.trackH <= Math.round(120 * 0.24));
        assert.ok(tiny.trackH >= tiny.collapsedH);
        assert.ok(tiny.thumbW >= 8);
    });

    it('exports a critically damped expansion spring preset', () => {
        assert.equal(MINIMAP_EXPAND_SPRING.kind, 'spring');
        assert.equal(MINIMAP_EXPAND_SPRING.dampingRatio, 1.0);
        assert.ok(MINIMAP_EXPAND_SPRING.stiffness > 0);
    });
});

describe('computeMinimapTileRect', () => {
    it('keeps stacked rows separated with a crisp gap and bounded within innerH', () => {
        const top = computeMinimapTileRect({
            normX: 0.2,
            normW: 0.25,
            normY: 0,
            normH: 0.5,
            isStacked: true,
            rowIndex: 0,
            rowCount: 2,
            padX: 6,
            padTop: 11,
            innerW: 1000,
            innerH: 45,
            scaleFactor: 1,
            expandProgress: 1,
        });
        const bottom = computeMinimapTileRect({
            normX: 0.2,
            normW: 0.25,
            normY: 0.5,
            normH: 0.5,
            isStacked: true,
            rowIndex: 1,
            rowCount: 2,
            padX: 6,
            padTop: 11,
            innerW: 1000,
            innerH: 45,
            scaleFactor: 1,
            expandProgress: 1,
        });

        assert.equal(top.x, bottom.x);
        assert.equal(top.width, bottom.width);
        assert.ok(top.y >= 11);
        assert.ok(bottom.y >= top.y + top.height + 2);
        assert.ok(bottom.y + bottom.height <= 11 + 45);
    });

    it('matches left, right, top, and bottom spacing uniformly for outer columns', () => {
        const layout = computeMinimapLayout({
            area: { x: 22, y: 12, width: 1398, height: 763 },
            scaleFactor: 1,
            expandProgress: 1,
            scrollX: 0,
            minScrollX: 0,
            maxScrollX: 1200,
            visibleStripWidth: 1920,
            totalSpan: 3120,
        });
        const first = computeMinimapTileRect({
            normX: 0,
            normW: 0.3,
            normY: 0,
            normH: 1,
            colIndex: 0,
            colCount: 3,
            padX: layout.padX,
            padTop: layout.padTop,
            innerW: layout.innerW,
            innerH: layout.innerH,
            scaleFactor: 1,
            expandProgress: 1,
        });
        const middle = computeMinimapTileRect({
            normX: 0.35,
            normW: 0.3,
            normY: 0,
            normH: 1,
            colIndex: 1,
            colCount: 3,
            padX: layout.padX,
            padTop: layout.padTop,
            innerW: layout.innerW,
            innerH: layout.innerH,
            scaleFactor: 1,
            expandProgress: 1,
        });
        const last = computeMinimapTileRect({
            normX: 0.7,
            normW: 0.3,
            normY: 0,
            normH: 1,
            colIndex: 2,
            colCount: 3,
            padX: layout.padX,
            padTop: layout.padTop,
            innerW: layout.innerW,
            innerH: layout.innerH,
            scaleFactor: 1,
            expandProgress: 1,
        });

        const leftSpacing = first.x;
        const rightSpacing = layout.trackW - (last.x + last.width);
        const topSpacing = first.y;
        const bottomSpacing = layout.trackH - (first.y + first.height);
        assert.equal(leftSpacing, layout.padX);
        assert.equal(rightSpacing, layout.padX);
        assert.equal(topSpacing, layout.padX);
        assert.equal(bottomSpacing, layout.padX);
        assert.ok(middle.x > first.x + first.width);
        assert.ok(last.x > middle.x + middle.width);
    });

    it('enforces readable minimum dimensions on ultra-dense strips', () => {
        const tiny = computeMinimapTileRect({
            normX: 0.99,
            normW: 0.001,
            normY: 0.8,
            normH: 0.01,
            padX: 6,
            padTop: 3,
            innerW: 200,
            innerH: 8,
            scaleFactor: 1,
            expandProgress: 0,
        });
        assert.ok(tiny.width >= 3);
        assert.ok(tiny.height >= 2);
        assert.ok(tiny.y + tiny.height <= 3 + 8);
    });
});

describe('computeMinimapIconState', () => {
    it('hides icons while collapsed or when tiles are too small, and smoothly fades them in when expanded', () => {
        const collapsed = computeMinimapIconState({
            tileW: 120,
            tileH: 44,
            expandProgress: 0.1,
            scaleFactor: 1,
            baseIconPx: MINIMAP_BASE_ICON_SIZE,
        });
        assert.equal(collapsed.visible, false);
        assert.equal(collapsed.opacity, 0);

        const tooSmall = computeMinimapIconState({
            tileW: 10,
            tileH: 44,
            expandProgress: 1,
            scaleFactor: 1,
            baseIconPx: MINIMAP_BASE_ICON_SIZE,
        });
        assert.equal(tooSmall.visible, false);

        const mid = computeMinimapIconState({
            tileW: 140,
            tileH: 44,
            expandProgress: 0.55,
            scaleFactor: 1,
            baseIconPx: MINIMAP_BASE_ICON_SIZE,
        });
        const full = computeMinimapIconState({
            tileW: 140,
            tileH: 44,
            expandProgress: 1.0,
            scaleFactor: 1,
            baseIconPx: MINIMAP_BASE_ICON_SIZE,
        });
        assert.equal(mid.visible, true);
        assert.equal(full.visible, true);
        assert.ok(mid.opacity > 0 && mid.opacity < 255);
        assert.equal(full.opacity, 255);
        assert.equal(full.scale, 1);
        assert.ok(mid.scale > 0 && mid.scale < 1);
        assert.equal(full.x, Math.round((140 - MINIMAP_BASE_ICON_SIZE) / 2));
        assert.equal(full.y, Math.round((44 - MINIMAP_BASE_ICON_SIZE) / 2));
    });

    it('returns exact scale=1 at expandProgress=1 for settled native icon sizes (single-row and stacked)', () => {
        // 1366x768 single row (tileH=34) -> 20px icon, exact scale 1 at rest
        const logical768 = computeMinimapSettledIconLogicalSize({ tileW: 180, tileH: 34, scaleFactor: 1 });
        assert.equal(logical768, 20);
        const state768 = computeMinimapIconState({
            tileW: 180, tileH: 34, expandProgress: 1, scaleFactor: 1, iconPx: logical768,
        });
        assert.equal(state768.visible, true);
        assert.equal(state768.scale, 1);
        assert.equal(state768.opacity, 255);
        assert.equal(state768.y, 7);

        // 1080p/1440p stacked row (tileH=18) -> clamped min even 12px icon, exact scale 1 at rest
        const logicalStacked = computeMinimapSettledIconLogicalSize({ tileW: 160, tileH: 18, scaleFactor: 1 });
        assert.equal(logicalStacked, MINIMAP_MIN_ICON_SIZE);
        const stateStacked = computeMinimapIconState({
            tileW: 160, tileH: 18, expandProgress: 1, scaleFactor: 1, iconPx: logicalStacked,
        });
        assert.equal(stateStacked.visible, true);
        assert.equal(stateStacked.scale, 1);
        assert.equal(stateStacked.y, 3);

        // HiDPI 2x theme scaleFactor produces the same logical icon size as 1x
        const logical2x = computeMinimapSettledIconLogicalSize({ tileW: 360, tileH: 68, scaleFactor: 2 });
        assert.equal(logical2x, 20);
        const state2x = computeMinimapIconState({
            tileW: 360, tileH: 68, expandProgress: 1, scaleFactor: 2, iconPx: logical2x * 2,
        });
        assert.equal(state2x.scale, 1);
        assert.equal(state2x.y, 14);

        // Very large tile clamps cleanly at MINIMAP_BASE_ICON_SIZE (28)
        assert.equal(
            computeMinimapSettledIconLogicalSize({ tileW: 400, tileH: 100, scaleFactor: 1 }),
            MINIMAP_BASE_ICON_SIZE
        );
    });
});

describe('alignLocalPointToPhysicalGrid', () => {
    it('snaps fractional ancestor stage origins to physical pixels at 1x, 1.25x, 1.5x, and 2x', () => {
        // 1080p @ 1x with GNOME WorkspacesDisplay thumbnails fractional Y = 160.3984375
        const p1 = alignLocalPointToPhysicalGrid({
            localX: 340,
            localY: 676,
            parentStageX: 0,
            parentStageY: 160.3984375,
            physicalScale: 1,
        });
        assert.equal(p1.x, 340);
        assert.ok(Math.abs((160.3984375 + p1.y) - 836) < 1e-6);

        // 1.25x fractional scale: stage * 1.25 must be an exact integer
        const p125 = alignLocalPointToPhysicalGrid({
            localX: 101,
            localY: 500,
            parentStageX: 12.2,
            parentStageY: 138.80078125,
            physicalScale: 1.25,
        });
        const stageX125 = (12.2 + p125.x) * 1.25;
        const stageY125 = (138.80078125 + p125.y) * 1.25;
        assert.ok(Math.abs(stageX125 - Math.round(stageX125)) < 1e-6);
        assert.ok(Math.abs(stageY125 - Math.round(stageY125)) < 1e-6);

        // 1.5x fractional scale: odd local X snaps onto 1/1.5 physical pixel grid
        const p15 = alignLocalPointToPhysicalGrid({
            localX: 101,
            localY: 676,
            parentStageX: 0,
            parentStageY: 160.3984375,
            physicalScale: 1.5,
        });
        const stageX15 = (0 + p15.x) * 1.5;
        const stageY15 = (160.3984375 + p15.y) * 1.5;
        assert.ok(Math.abs(stageX15 - Math.round(stageX15)) < 1e-6);
        assert.ok(Math.abs(stageY15 - Math.round(stageY15)) < 1e-6);

        // 2x HiDPI scale: stage * 2 must be an exact integer
        const p2 = alignLocalPointToPhysicalGrid({
            localX: 340,
            localY: 676,
            parentStageX: 0,
            parentStageY: 160.3984375,
            physicalScale: 2,
        });
        const stageY2 = (160.3984375 + p2.y) * 2;
        assert.ok(Math.abs(stageY2 - Math.round(stageY2)) < 1e-6);
    });

    it('falls back safely to input local coordinates on invalid scale or non-finite values', () => {
        assert.deepEqual(
            alignLocalPointToPhysicalGrid({
                localX: 15, localY: 25, parentStageX: 10.4, parentStageY: 20.6, physicalScale: 0,
            }),
            { x: 15, y: 25 }
        );
        assert.deepEqual(
            alignLocalPointToPhysicalGrid({
                localX: 15, localY: 25, parentStageX: NaN, parentStageY: 20.6, physicalScale: 1,
            }),
            { x: 15, y: 25.4 }
        );
    });
});

describe('viewport overlap, hover hit-testing, tooltip clamping, and pointer scrubbing', () => {
    it('detects tiles overlapping the viewport lens', () => {
        assert.equal(isTileVisibleInViewport({
            tileLeft: 100, tileWidth: 80, thumbLeft: 80, thumbWidth: 200,
        }), true);
        assert.equal(isTileVisibleInViewport({
            tileLeft: 320, tileWidth: 80, thumbLeft: 80, thumbWidth: 200,
        }), false);
    });

    it('hit-tests exact tiles and falls back cleanly inside vertical track padding', () => {
        const items = [
            { id: 'col0', rectX: 10, rectY: 11, rectW: 100, rectH: 44 },
            { id: 'col1-top', rectX: 120, rectY: 11, rectW: 100, rectH: 20 },
            { id: 'col1-bot', rectX: 120, rectY: 35, rectW: 100, rectH: 20 },
        ];
        assert.equal(findHoveredMinimapItem(items, 50, 30)?.id, 'col0');
        assert.equal(findHoveredMinimapItem(items, 150, 15)?.id, 'col1-top');
        assert.equal(findHoveredMinimapItem(items, 150, 45)?.id, 'col1-bot');
        // Pointer in top padding above col1 resolves nearest row in col1
        assert.equal(findHoveredMinimapItem(items, 150, 4)?.id, 'col1-top');
        // Pointer in empty gap far from any column returns null
        assert.equal(findHoveredMinimapItem(items, 300, 30), null);
    });

    it('clamps floating tooltip within track horizontal edges and positions above the track', () => {
        const leftEdge = computeTooltipPosition({
            anchorCenterX: 20,
            trackX: 14,
            trackY: 593,
            trackW: 1192,
            tooltipW: 180,
            tooltipH: 26,
            scaleFactor: 1,
            areaY: 0,
        });
        assert.equal(leftEdge.x, 18);
        assert.equal(leftEdge.y, 561);

        const rightEdge = computeTooltipPosition({
            anchorCenterX: 1200,
            trackX: 14,
            trackY: 593,
            trackW: 1192,
            tooltipW: 180,
            tooltipH: 26,
            scaleFactor: 1,
            areaY: 0,
        });
        assert.equal(rightEdge.x, 14 + 1192 - 180 - 4);
        assert.equal(rightEdge.y, 561);
    });

    it('maps pointer X to clamped scrollX targets across the travel range', () => {
        const common = {
            dragOffsetX: 50,
            padX: 6,
            innerW: 1006,
            thumbW: 100,
            minScrollX: -100,
            maxScrollX: 900,
        };
        assert.equal(computePointerScrollTarget({ ...common, localX: 0 }), -100);
        assert.equal(computePointerScrollTarget({ ...common, localX: 56 }), -100);
        assert.equal(computePointerScrollTarget({ ...common, localX: 2000 }), 900);
        const mid = computePointerScrollTarget({ ...common, localX: 6 + 453 + 50 });
        assert.ok(Math.abs(mid - 400) < 1e-6);
    });

    it('computes exact column content bounds independent of strip gaps and hidden topbars', () => {
        const cols = [
            { x: 16, width: 700, windows: [{ y: 20, height: 1000 }] },
            { x: 732, width: 700, windows: [{ y: 20, height: 492 }, { y: 528, height: 492 }] },
            { x: 1448, width: 700, windows: [{ y: 20, height: 1000 }] },
        ];
        const bounds = computeMinimapContentBounds({
            virtualColumns: cols,
            workAreaHeight: 960,
            fallbackStripTop: 0,
        });
        assert.equal(bounds.spanMin, 16);
        assert.equal(bounds.contentSpan, 2132);
        assert.equal(bounds.stripTop, 20);
        assert.equal(bounds.workH, 1000);
        // First column normalizes to 0 and last column normalizes to 1
        assert.equal((cols[0].x - bounds.spanMin) / bounds.contentSpan, 0);
        assert.equal((cols[2].x + cols[2].width - bounds.spanMin) / bounds.contentSpan, 1);
    });

    it('builds stable topology keys independent of scroll/expand and updates on selection change', () => {
        const winA = { get_id: () => 101 };
        const winB = { get_id: () => 202 };
        const cols = [
            { spaceColIndex: 0, x: 16, width: 900, windows: [{ metaWindow: winA, y: 0, height: 1000 }] },
            { spaceColIndex: 1, x: 932, width: 900, windows: [{ metaWindow: winB, y: 0, height: 1000 }] },
        ];
        const k1 = buildMinimapTopologyKey({
            scaleFactor: 1, spanMin: 0, totalSpan: 1848, stripTop: 0, workH: 1000,
            virtualColumns: cols, selectedWin: winA,
        });
        const k2 = buildMinimapTopologyKey({
            scaleFactor: 1, spanMin: 0, totalSpan: 1848, stripTop: 0, workH: 1000,
            virtualColumns: cols, selectedWin: winB,
        });
        assert.notEqual(k1, k2);
        assert.equal(createEmptyMinimapLayout().trackW, 0);
    });
});
