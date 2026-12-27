import test from 'node:test';
import assert from 'node:assert/strict';

import {
    COLUMN_ZONE_MARGIN_PX,
    ROW_ZONE_MARGIN_PX,
    sameDndTarget,
    computeDndZone,
    computeDragDrift,
    resolveTiledDropFrame,
    resolveFloatingDropFrame,
} from '../../tiling/grabMath.js';

test('sameDndTarget compares space and position structurally', () => {
    const spaceA = { id: 'a' };
    const spaceB = { id: 'b' };

    assert.equal(sameDndTarget(null, null), true);
    assert.equal(sameDndTarget(null, { space: spaceA, position: [0] }), false);
    assert.equal(sameDndTarget({ space: spaceA, position: [0] }, null), false);

    assert.equal(
        sameDndTarget({ space: spaceA, position: [1] }, { space: spaceA, position: [1] }),
        true
    );
    assert.equal(
        sameDndTarget({ space: spaceA, position: [1, 0] }, { space: spaceA, position: [1, 0] }),
        true
    );
    assert.equal(
        sameDndTarget({ space: spaceA, position: [1] }, { space: spaceB, position: [1] }),
        false
    );
    assert.equal(
        sameDndTarget({ space: spaceA, position: [1] }, { space: spaceA, position: [1, 0] }),
        false
    );
    assert.equal(
        sameDndTarget({ space: spaceA, position: [1, 0] }, { space: spaceA, position: [1, 1] }),
        false
    );
});

test('computeDndZone covers 100% of usable width on an empty space even when scrolled', () => {
    const gap = 16;
    const scrollX = -120;
    const workArea = { x: 0, width: 1600 };
    const usableLeft = -scrollX; // 120
    const usableRight = usableLeft + workArea.width; // 1720

    for (const frac of [0, 0.05, 0.24, 0.5, 0.76, 0.95, 1]) {
        const x = usableLeft + frac * workArea.width;
        const zone = computeDndZone({
            columns: [],
            x,
            y: 400,
            gap,
            spaceWidth: 1600,
            spaceHeight: 900,
            workArea,
            scrollX,
            topInset: 32,
        });
        assert.ok(zone, `expected zone at frac=${frac} (x=${x})`);
        assert.deepEqual(zone.position, [0]);
        assert.equal(zone.center, usableLeft + workArea.width / 2);
        assert.equal(zone.marginA, COLUMN_ZONE_MARGIN_PX + gap / 2);
        assert.equal(zone.marginB, COLUMN_ZONE_MARGIN_PX + gap / 2);
        assert.deepEqual(zone.actorParams, { y: 32, height: 868 });
    }

    assert.equal(
        computeDndZone({
            columns: [],
            x: usableLeft - 1,
            y: 400,
            gap,
            spaceWidth: 1600,
            spaceHeight: 900,
            workArea,
            scrollX,
            topInset: 0,
        }),
        null
    );
    assert.equal(
        computeDndZone({
            columns: [],
            x: usableRight + 1,
            y: 400,
            gap,
            spaceWidth: 1600,
            spaceHeight: 900,
            workArea,
            scrollX,
            topInset: 0,
        }),
        null
    );
});

test('computeDndZone resolves column insertion and vertical stack slots on populated spaces', () => {
    const gap = 16;
    const halfGap = gap / 2;
    const columns = [
        [{ targetX: 16, targetY: 40, width: 700, height: 1000 }],
        [{ targetX: 732, targetY: 40, width: 700, height: 1000 }],
    ];
    const base = { columns, gap, spaceWidth: 1600, spaceHeight: 1080, topInset: 32 };

    // Left of column 0
    const left = computeDndZone({ ...base, x: 16, y: 500 });
    assert.deepEqual(left?.position, [0]);
    assert.equal(left?.originProp, 'x');
    assert.deepEqual(left?.actorParams, { y: 32, height: 1048 });

    // Between column 0 and column 1
    const between = computeDndZone({ ...base, x: 724, y: 500 });
    assert.deepEqual(between?.position, [1]);
    assert.equal(between?.center, 732 - halfGap);

    // After last column (uses targetX)
    const after = computeDndZone({ ...base, x: 1448, y: 500 });
    assert.deepEqual(after?.position, [2]);
    assert.equal(after?.center, 1448 - halfGap);

    // Beyond trailing fake column margin -> null
    assert.equal(computeDndZone({ ...base, x: 1600, y: 500 }), null);

    // Stack top of column 0
    const top = computeDndZone({ ...base, x: 350, y: 120 });
    assert.deepEqual(top?.position, [0, 0]);
    assert.equal(top?.originProp, 'y');
    assert.equal(top?.marginA, 0);
    assert.equal(top?.marginB, ROW_ZONE_MARGIN_PX + halfGap);
    assert.deepEqual(top?.actorParams, { x: 16, width: 700 });

    // Stack bottom of column 0
    const bottom = computeDndZone({ ...base, x: 350, y: 980 });
    assert.deepEqual(bottom?.position, [0, 1]);
    assert.equal(bottom?.originProp, 'y');
    assert.equal(bottom?.marginA, ROW_ZONE_MARGIN_PX + halfGap);
    assert.equal(bottom?.marginB, 0);

    // Middle vertical dead-zone of a tall window -> null
    assert.equal(computeDndZone({ ...base, x: 350, y: 550 }), null);

    // Stack middle between 2 stacked windows
    const stackedColumns = [
        [
            { targetX: 16, targetY: 40, width: 700, height: 492 },
            { targetX: 16, targetY: 548, width: 700, height: 492 },
        ],
    ];
    const mid = computeDndZone({
        columns: stackedColumns,
        x: 350,
        y: 540,
        gap,
        spaceWidth: 1600,
        spaceHeight: 1080,
        topInset: 32,
    });
    assert.deepEqual(mid?.position, [0, 1]);
    assert.equal(mid?.marginA, ROW_ZONE_MARGIN_PX + halfGap);
    assert.equal(mid?.marginB, ROW_ZONE_MARGIN_PX + halfGap);
});

test('computeDragDrift detects monitor edges and stops when crossing monitors', () => {
    const monA = { x: 0, width: 1920 };
    const monB = { x: 1920, width: 1600 };

    assert.equal(computeDragDrift({ gx: 5, monitor: null, dragDriftPx: 12, driftSpeed: 10 }), null);
    assert.equal(computeDragDrift({ gx: 500, monitor: monA, dragDriftPx: 12, driftSpeed: 10 }), null);
    assert.equal(computeDragDrift({ gx: 5, monitor: { x: 0, width: 20 }, dragDriftPx: 12, driftSpeed: 10 }), null);

    const leftDrift = computeDragDrift({ gx: 4, monitor: monA, dragDriftPx: 12, driftSpeed: 10 });
    assert.ok(leftDrift);
    assert.equal(leftDrift.direction, -1);
    assert.equal(leftDrift.dx, -10);
    assert.equal(leftDrift.isInEdge(6, monA), true);
    assert.equal(leftDrift.isInEdge(20, monA), false);
    assert.equal(leftDrift.isInEdge(6, monB), false);

    const rightDrift = computeDragDrift({ gx: 1915, monitor: monA, dragDriftPx: 12, driftSpeed: 10 });
    assert.ok(rightDrift);
    assert.equal(rightDrift.direction, 1);
    assert.equal(rightDrift.dx, 10);
    assert.equal(rightDrift.isInEdge(1918, monA), true);
    assert.equal(rightDrift.isInEdge(1922, monB), false);
    assert.equal(rightDrift.isInEdge(1900, monA), false);
});

test('resolveTiledDropFrame clamps frame X and produces monitor-safe resize origin', () => {
    const monA = { x: 0, y: 0, width: 1920, height: 1080 };
    const monB = { x: 1920, y: 0, width: 1600, height: 900 };

    // Clamping right-edge offscreen position on Monitor B (smaller -> normal)
    const onB = resolveTiledDropFrame({
        visibleX: 1580,
        visibleY: 40,
        targetWidth: 800,
        targetHeight: 820,
        spaceWidth: 1600,
        monitor: monB,
        stackMargin: 75,
        targetCloneY: 40,
    });
    assert.equal(onB.x, 1920 + 1525);
    assert.equal(onB.y, 40);
    assert.equal(onB.resizeX, 1920 + 800);
    assert.equal(onB.resizeY, 40);
    assert.equal(onB.width, 800);
    assert.equal(onB.height, 820);

    // Expanding from Monitor B (900px) onto Monitor A (1080px)
    const onA = resolveTiledDropFrame({
        visibleX: -2000,
        visibleY: 32,
        targetWidth: 900,
        targetHeight: 1008,
        spaceWidth: 1920,
        monitor: monA,
        stackMargin: 75,
        targetCloneY: 32,
    });
    assert.equal(onA.x, 75 - 900);
    assert.equal(onA.y, 32);
    assert.equal(onA.resizeX, 0);
    assert.equal(onA.resizeY, 32);
    assert.equal(onA.width, 900);
    assert.equal(onA.height, 1008);
});

test('resolveFloatingDropFrame keeps window center inside target monitor', () => {
    const monB = { index: 1, x: 1920, y: 0, width: 1600, height: 900 };

    assert.deepEqual(
        resolveFloatingDropFrame({
            cloneX: 100.4,
            cloneY: 200.6,
            frameWidth: 800,
            frameHeight: 600,
            monitor: null,
        }),
        { x: 100, y: 201, monitorIndex: null }
    );

    // Inside Monitor B stays untouched
    assert.deepEqual(
        resolveFloatingDropFrame({
            cloneX: 2100,
            cloneY: 120,
            frameWidth: 800,
            frameHeight: 600,
            monitor: monB,
        }),
        { x: 2100, y: 120, monitorIndex: 1 }
    );

    // Straddling left seam back toward Monitor A gets nudged so center is in Monitor B
    const leftClamped = resolveFloatingDropFrame({
        cloneX: 1300,
        cloneY: -40,
        frameWidth: 800,
        frameHeight: 600,
        monitor: monB,
    });
    assert.equal(leftClamped.monitorIndex, 1);
    assert.ok(leftClamped.x + 400 > monB.x);
    assert.equal(leftClamped.y, 0);

    // Straddling bottom/right gets clamped cleanly
    const rightClamped = resolveFloatingDropFrame({
        cloneX: 3400,
        cloneY: 950,
        frameWidth: 800,
        frameHeight: 600,
        monitor: monB,
    });
    assert.equal(rightClamped.monitorIndex, 1);
    assert.ok(rightClamped.x + 400 < monB.x + monB.width);
    assert.equal(rightClamped.y, 900 - 64);
});
