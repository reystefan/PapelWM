import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    EDGE_SCROLL_MAX_SPEED,
    EDGE_SCROLL_MIN_SPEED_FRAC,
    computeEdgeScrollLayout,
    computeEdgeScrollVelocity,
    computeIndicatorX,
    evaluateEdgeScrollHit,
    resolveAvailableScrollDirections,
} from '../../overview/dnd/edgeScrollMath.js';

describe('resolveAvailableScrollDirections', () => {
    it('returns false on both sides when strip cannot scroll', () => {
        assert.deepEqual(
            resolveAvailableScrollDirections({ canScroll: false, scrollX: 0, minScrollX: 0, maxScrollX: 400 }),
            { canScrollLeft: false, canScrollRight: false }
        );
        assert.deepEqual(
            resolveAvailableScrollDirections({ canScroll: true, scrollX: 0, minScrollX: 0, maxScrollX: 0.2 }),
            { canScrollLeft: false, canScrollRight: false }
        );
    });

    it('detects left, right, and middle scroll limits with epsilon tolerance', () => {
        assert.deepEqual(
            resolveAvailableScrollDirections({ canScroll: true, scrollX: 0, minScrollX: 0, maxScrollX: 500 }),
            { canScrollLeft: false, canScrollRight: true }
        );
        assert.deepEqual(
            resolveAvailableScrollDirections({ canScroll: true, scrollX: 250, minScrollX: 0, maxScrollX: 500 }),
            { canScrollLeft: true, canScrollRight: true }
        );
        assert.deepEqual(
            resolveAvailableScrollDirections({ canScroll: true, scrollX: 499.7, minScrollX: 0, maxScrollX: 500 }),
            { canScrollLeft: true, canScrollRight: false }
        );
    });
});

describe('computeEdgeScrollLayout', () => {
    const monitor1080p = { x: 0, y: 0, width: 1920, height: 1080 };
    const wallpaper1080p = { x: 356, y: 210, width: 1208, height: 680 };

    it('places indicators strictly outside the wallpaper rectangle and vertically slightly shorter', () => {
        const layout = computeEdgeScrollLayout({
            wallpaperRect: wallpaper1080p,
            monitorRect: monitor1080p,
            scaleFactor: 1,
            hasLeftNeighbor: false,
            hasRightNeighbor: true,
        });

        assert.ok(layout.left);
        assert.ok(layout.right);

        // Height is slightly smaller than wallpaper and vertically centered
        assert.ok(layout.left.height < wallpaper1080p.height);
        assert.ok(layout.left.height > wallpaper1080p.height * 0.85);
        assert.equal(layout.left.height, layout.right.height);
        assert.equal(layout.left.y, layout.right.y);
        assert.ok(layout.left.y > wallpaper1080p.y);
        assert.ok(layout.left.y + layout.left.height < wallpaper1080p.y + wallpaper1080p.height);

        // Zero overlap with wallpaper rectangle at rest and at maximum displacement
        assert.ok(layout.left.restX + layout.left.width < wallpaper1080p.x);
        assert.ok(layout.right.restX > wallpaper1080p.x + wallpaper1080p.width);

        const leftMaxX = computeIndicatorX(layout.left, 1);
        const rightMaxX = computeIndicatorX(layout.right, 1);
        assert.ok(leftMaxX < layout.left.restX);
        assert.ok(leftMaxX >= monitor1080p.x);
        assert.ok(rightMaxX > layout.right.restX);
        assert.ok(rightMaxX + layout.right.width <= monitor1080p.x + monitor1080p.width);

        // Large logical icon size proportional to indicator width
        assert.ok(layout.left.iconLogicalSize >= 28 && layout.left.iconLogicalSize <= 42);
    });

    it('adapts cleanly on secondary monitors and HiDPI scaleFactor = 2 without clipping', () => {
        const monitor4k = { x: 1920, y: 0, width: 3840, height: 2160 };
        const wallpaperSecondary = { x: 1920 + 384, y: 240, width: 3072, height: 1680 };

        const layout = computeEdgeScrollLayout({
            wallpaperRect: wallpaperSecondary,
            monitorRect: monitor4k,
            scaleFactor: 2,
            hasLeftNeighbor: true,
            hasRightNeighbor: true,
        });

        assert.ok(layout.left);
        assert.ok(layout.right);
        assert.ok(layout.left.restX + layout.left.width < wallpaperSecondary.x);
        assert.ok(computeIndicatorX(layout.left, 1) >= monitor4k.x);
        assert.ok(layout.right.restX > wallpaperSecondary.x + wallpaperSecondary.width);
        assert.ok(computeIndicatorX(layout.right, 1) + layout.right.width <= monitor4k.x + monitor4k.width);
        // Logical icon size stays unscaled because St.Icon applies scaleFactor internally
        assert.ok(layout.left.iconLogicalSize >= 28 && layout.left.iconLogicalSize <= 42);
    });

    it('returns null for sides with insufficient margin outside the wallpaper', () => {
        const narrowMonitor = { x: 0, y: 0, width: 1000, height: 800 };
        const almostFullWallpaper = { x: 10, y: 80, width: 980, height: 640 };

        const layout = computeEdgeScrollLayout({
            wallpaperRect: almostFullWallpaper,
            monitorRect: narrowMonitor,
            scaleFactor: 1,
        });
        assert.equal(layout.left, null);
        assert.equal(layout.right, null);
    });
});

describe('evaluateEdgeScrollHit & velocity', () => {
    const monitor1080p = { x: 0, y: 0, width: 1920, height: 1080 };
    const wallpaper1080p = { x: 356, y: 210, width: 1208, height: 680 };
    const midY = 550;

    it('never activates inside the wallpaper, above it (ThumbnailsBox), or below it (Dash)', () => {
        const layout = computeEdgeScrollLayout({
            wallpaperRect: wallpaper1080p,
            monitorRect: monitor1080p,
            scaleFactor: 1,
            hasLeftNeighbor: false,
            hasRightNeighbor: true,
        });

        // Inside wallpaper (including inner 36 px edge)
        assert.equal(
            evaluateEdgeScrollHit({
                stageX: wallpaper1080p.x + 5,
                stageY: midY,
                wallpaperRect: wallpaper1080p,
                layout,
                canScrollLeft: true,
                canScrollRight: true,
            }).dir,
            0
        );
        assert.equal(
            evaluateEdgeScrollHit({
                stageX: wallpaper1080p.x + wallpaper1080p.width - 5,
                stageY: midY,
                wallpaperRect: wallpaper1080p,
                layout,
                canScrollLeft: true,
                canScrollRight: true,
            }).dir,
            0
        );

        // Above wallpaper (ThumbnailsBox band) and below wallpaper (Dash band)
        assert.equal(
            evaluateEdgeScrollHit({
                stageX: wallpaper1080p.x - 40,
                stageY: wallpaper1080p.y - 10,
                wallpaperRect: wallpaper1080p,
                layout,
                canScrollLeft: true,
                canScrollRight: true,
            }).dir,
            0
        );
        assert.equal(
            evaluateEdgeScrollHit({
                stageX: wallpaper1080p.x + wallpaper1080p.width + 40,
                stageY: wallpaper1080p.y + wallpaper1080p.height + 10,
                wallpaperRect: wallpaper1080p,
                layout,
                canScrollLeft: true,
                canScrollRight: true,
            }).dir,
            0
        );
    });

    it('ramps speed and slide monotonically from slow near wallpaper edge to fast further outward', () => {
        const layout = computeEdgeScrollLayout({
            wallpaperRect: wallpaper1080p,
            monitorRect: monitor1080p,
            scaleFactor: 1,
            hasLeftNeighbor: false,
            hasRightNeighbor: true,
        });

        const wsRight = wallpaper1080p.x + wallpaper1080p.width;
        const near = evaluateEdgeScrollHit({
            stageX: wsRight + 10,
            stageY: midY,
            wallpaperRect: wallpaper1080p,
            layout,
            canScrollLeft: true,
            canScrollRight: true,
        });
        const mid = evaluateEdgeScrollHit({
            stageX: wsRight + Math.round(layout.right.zoneReach * 0.5),
            stageY: midY,
            wallpaperRect: wallpaper1080p,
            layout,
            canScrollLeft: true,
            canScrollRight: true,
        });
        const far = evaluateEdgeScrollHit({
            stageX: wsRight + layout.right.zoneReach,
            stageY: midY,
            wallpaperRect: wallpaper1080p,
            layout,
            canScrollLeft: true,
            canScrollRight: true,
        });

        assert.equal(near.dir, 1);
        assert.equal(mid.dir, 1);
        assert.equal(far.dir, 1);
        assert.ok(near.slideProgress > 0 && near.slideProgress < mid.slideProgress);
        assert.ok(mid.slideProgress < far.slideProgress && far.slideProgress <= 1);
        assert.ok(near.speedFraction >= EDGE_SCROLL_MIN_SPEED_FRAC);
        assert.ok(near.speedFraction < mid.speedFraction && mid.speedFraction < far.speedFraction);
        assert.equal(far.speedFraction, 1);

        assert.ok(computeEdgeScrollVelocity(1, near.speedFraction) < computeEdgeScrollVelocity(1, far.speedFraction));
        assert.equal(computeEdgeScrollVelocity(1, 1), EDGE_SCROLL_MAX_SPEED);
        assert.equal(computeEdgeScrollVelocity(-1, 1), -EDGE_SCROLL_MAX_SPEED);
        assert.equal(computeEdgeScrollVelocity(0, 1), 0);
    });

    it('hands off to peeking neighbor workspace past zoneReach, but keeps max speed to monitor edge without neighbor', () => {
        const layout = computeEdgeScrollLayout({
            wallpaperRect: wallpaper1080p,
            monitorRect: monitor1080p,
            scaleFactor: 1,
            hasLeftNeighbor: false,
            hasRightNeighbor: true,
        });

        // Right side HAS neighbor: past zoneReach returns dir = 0 so neighbor workspace accepts inter-workspace DnD
        const wsRight = wallpaper1080p.x + wallpaper1080p.width;
        const pastRight = evaluateEdgeScrollHit({
            stageX: wsRight + layout.right.zoneReach + 25,
            stageY: midY,
            wallpaperRect: wallpaper1080p,
            layout,
            canScrollLeft: true,
            canScrollRight: true,
        });
        assert.equal(pastRight.dir, 0);

        // Left side has NO neighbor: all the way to monitor edge stays active at max speed
        const farLeft = evaluateEdgeScrollHit({
            stageX: monitor1080p.x + 2,
            stageY: midY,
            wallpaperRect: wallpaper1080p,
            layout,
            canScrollLeft: true,
            canScrollRight: true,
        });
        assert.equal(farLeft.dir, -1);
        assert.equal(farLeft.slideProgress, 1);
        assert.equal(farLeft.speedFraction, 1);

        // Crossing beyond monitor edge onto another monitor yields dir = 0
        const otherMonitor = evaluateEdgeScrollHit({
            stageX: monitor1080p.x - 10,
            stageY: midY,
            wallpaperRect: wallpaper1080p,
            layout,
            canScrollLeft: true,
            canScrollRight: true,
        });
        assert.equal(otherMonitor.dir, 0);
    });

    it('suppresses hit when scroll direction is already at its limit', () => {
        const layout = computeEdgeScrollLayout({
            wallpaperRect: wallpaper1080p,
            monitorRect: monitor1080p,
            scaleFactor: 1,
        });
        assert.equal(
            evaluateEdgeScrollHit({
                stageX: wallpaper1080p.x - 40,
                stageY: midY,
                wallpaperRect: wallpaper1080p,
                layout,
                canScrollLeft: false,
                canScrollRight: true,
            }).dir,
            0
        );
        assert.equal(
            evaluateEdgeScrollHit({
                stageX: wallpaper1080p.x + wallpaper1080p.width + 40,
                stageY: midY,
                wallpaperRect: wallpaper1080p,
                layout,
                canScrollLeft: true,
                canScrollRight: false,
            }).dir,
            0
        );
    });
});
