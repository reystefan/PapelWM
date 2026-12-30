import test from 'node:test';
import assert from 'node:assert/strict';

import { FocusModes } from '../../tiling/constants.js';
import {
    MAX_DRIFT_DT_MS,
    computeDriftBounds,
    stepDriftPosition,
    selectDriftColumn,
} from '../../tiling/driftMath.js';

function makeStrip(widths, gap = 16) {
    let x = gap;
    return widths.map(width => {
        const col = { targetX: x, width };
        x += width + gap;
        return col;
    });
}

test('computeDriftBounds returns null for empty or invalid inputs', () => {
    assert.equal(computeDriftBounds({ columns: [], workAreaWidth: 1920 }), null);
    assert.equal(computeDriftBounds({ columns: null, workAreaWidth: 1920 }), null);
    assert.equal(computeDriftBounds({ columns: makeStrip([800]), workAreaWidth: 0 }), null);
    assert.equal(computeDriftBounds({ columns: [{ targetX: 16, width: 0 }], workAreaWidth: 1920 }), null);
});

test('computeDriftBounds handles DEFAULT and EDGE modes across strip widths and workAreaX', () => {
    // 3 columns of 800px + 16px gaps: [16..816], [832..1632], [1648..2448]
    const columns = makeStrip([800, 800, 800], 16);

    for (const focusMode of [FocusModes.DEFAULT, FocusModes.EDGE]) {
        const bounds = computeDriftBounds({
            columns,
            workAreaX: 0,
            workAreaWidth: 1920,
            focusMode,
            horizontalMargin: 32,
        });
        assert.deepEqual(bounds, {
            minTargetX: 1920 - 32 - 2448, // -560 -> col2 ends at 1888
            maxTargetX: 32 - 16, // 16 -> col0 starts at 32
        });

        // Non-zero workAreaX (e.g. left dock of 64px)
        const dockBounds = computeDriftBounds({
            columns,
            workAreaX: 64,
            workAreaWidth: 1856,
            focusMode,
            horizontalMargin: 16,
        });
        assert.deepEqual(dockBounds, {
            minTargetX: (64 + 1856) - 16 - 2448, // -544 -> col2 ends at 1904
            maxTargetX: 64 + 16 - 16, // 64 -> col0 starts at 80
        });
    }
});

test('computeDriftBounds handles narrow strips that fit inside workArea margins', () => {
    // Single 800px window at [16..816] on 1920px monitor with 32px margin
    const single = makeStrip([800], 16);
    const singleBounds = computeDriftBounds({
        columns: single,
        workAreaX: 0,
        workAreaWidth: 1920,
        focusMode: FocusModes.DEFAULT,
        horizontalMargin: 32,
    });
    assert.deepEqual(singleBounds, { minTargetX: 544, maxTargetX: 544 });

    // Two 600px windows: total strip width 1216 < 1920 - 64
    const pair = makeStrip([600, 600], 16);
    const pairBounds = computeDriftBounds({
        columns: pair,
        workAreaX: 64,
        workAreaWidth: 1856,
        focusMode: FocusModes.EDGE,
        horizontalMargin: 32,
    });
    const expectedCenter = 64 + Math.round((1856 - 1216) / 2) - 16;
    assert.deepEqual(pairBounds, { minTargetX: expectedCenter, maxTargetX: expectedCenter });
});

test('computeDriftBounds handles wide columns >= workAreaWidth - 2 * margin and oversized columns', () => {
    // Column width 1880 on 1920px workArea with 32px margin -> leftInset/rightInset = 20
    const wide = makeStrip([1880, 800], 16);
    const wideBounds = computeDriftBounds({
        columns: wide,
        workAreaX: 0,
        workAreaWidth: 1920,
        focusMode: FocusModes.DEFAULT,
        horizontalMargin: 32,
    });
    assert.equal(wideBounds.maxTargetX, 20 - 16); // col0 sits centered at [20..1900]
    assert.equal(wideBounds.minTargetX, 1920 - 32 - (16 + 1880 + 16 + 800));

    // Single column wider than monitor (2200px on 1920px) allows drifting left edge to right edge
    const oversized = makeStrip([2200], 16);
    const oversizedBounds = computeDriftBounds({
        columns: oversized,
        workAreaX: 0,
        workAreaWidth: 1920,
        focusMode: FocusModes.DEFAULT,
        horizontalMargin: 32,
    });
    assert.deepEqual(oversizedBounds, {
        minTargetX: 1920 - 2216, // -296 -> right edge at 1920
        maxTargetX: -16, // left edge at 0
    });
});

test('computeDriftBounds handles FocusModes.CENTER for single and multiple columns', () => {
    const columns = makeStrip([600, 900, 500], 16);
    const bounds = computeDriftBounds({
        columns,
        workAreaX: 40,
        workAreaWidth: 1880,
        focusMode: FocusModes.CENTER,
        horizontalMargin: 32,
    });
    const first = columns[0];
    const last = columns[2];
    assert.deepEqual(bounds, {
        minTargetX: 40 + Math.round((1880 - last.width) / 2) - last.targetX,
        maxTargetX: 40 + Math.round((1880 - first.width) / 2) - first.targetX,
    });
    assert.ok(bounds.minTargetX < bounds.maxTargetX);

    const single = makeStrip([600], 16);
    const singleCenter = computeDriftBounds({
        columns: single,
        workAreaX: 0,
        workAreaWidth: 1920,
        focusMode: FocusModes.CENTER,
    });
    assert.deepEqual(singleCenter, { minTargetX: 644, maxTargetX: 644 });
});

test('stepDriftPosition maintains identical speed across 60/120/144 Hz refresh rates', () => {
    const bounds = { minTargetX: -5000, maxTargetX: 100 };
    const speedPxPerMs = 2.5; // 2500 px/s
    const durationMs = 1000;

    for (const hz of [60, 120, 144]) {
        const dtMs = 1000 / hz;
        let x = 0;
        for (let frame = 0; frame < hz; frame++) {
            x = stepDriftPosition({
                currentX: x,
                speedPxPerMs,
                dtMs,
                bounds,
            });
        }
        assert.ok(
            Math.abs(x - (-speedPxPerMs * durationMs)) < 1e-6,
            `expected -${speedPxPerMs * durationMs} at ${hz}Hz, got ${x}`
        );
    }
});

test('stepDriftPosition clamps dt to maxDtMs, handles zero speed, and clamps monotonically', () => {
    const bounds = { minTargetX: -500, maxTargetX: 16 };

    // Frame stall capped at MAX_DRIFT_DT_MS (50ms)
    assert.equal(
        stepDriftPosition({ currentX: 0, speedPxPerMs: 2, dtMs: 250, bounds }),
        -2 * MAX_DRIFT_DT_MS
    );

    // Zero speed or non-positive dt makes no change
    assert.equal(stepDriftPosition({ currentX: -40, speedPxPerMs: 0, dtMs: 16, bounds }), -40);
    assert.equal(stepDriftPosition({ currentX: -40, speedPxPerMs: 2, dtMs: 0, bounds }), -40);
    assert.equal(stepDriftPosition({ currentX: -40, speedPxPerMs: 2, dtMs: -5, bounds }), -40);

    // Normal clamp at right/left endpoints
    assert.equal(stepDriftPosition({ currentX: -490, speedPxPerMs: 2, dtMs: 16, bounds }), -500);
    assert.equal(stepDriftPosition({ currentX: 10, speedPxPerMs: -2, dtMs: 16, bounds }), 16);

    // Monotonic clamp: starting past a bound never snaps backwards when drifting further out
    assert.equal(stepDriftPosition({ currentX: -550, speedPxPerMs: 2, dtMs: 16, bounds }), -550);
    assert.equal(stepDriftPosition({ currentX: 80, speedPxPerMs: -2, dtMs: 16, bounds }), 80);

    // Starting past a bound and drifting back inward moves smoothly without teleporting
    assert.equal(stepDriftPosition({ currentX: -550, speedPxPerMs: -2, dtMs: 10, bounds }), -530);
    assert.equal(stepDriftPosition({ currentX: 80, speedPxPerMs: 2, dtMs: 10, bounds }), 60);
});

test('selectDriftColumn is strictly monotonic across continuous sweeps in all FocusModes', () => {
    const stripConfigs = [
        { name: 'uniform', widths: [700, 700, 700, 700, 700] },
        { name: 'narrow-and-wide', widths: [350, 1750, 400, 1800, 350] },
        { name: 'oversized-mix', widths: [2100, 400, 1600, 2000, 500] },
    ];

    for (const { name, widths } of stripConfigs) {
        const columns = makeStrip(widths, 16);
        for (const focusMode of [FocusModes.DEFAULT, FocusModes.EDGE, FocusModes.CENTER]) {
            const bounds = computeDriftBounds({
                columns,
                workAreaX: 40,
                workAreaWidth: 1880,
                focusMode,
                horizontalMargin: 16,
            });
            assert.ok(bounds, `bounds missing for ${name}/${focusMode}`);

            // Sweep left -> right (targetX decreasing from maxTargetX to minTargetX)
            let current = 0;
            let prev = current;
            for (let x = bounds.maxTargetX; x >= bounds.minTargetX; x -= 7) {
                current = selectDriftColumn({
                    columns,
                    targetX: x,
                    workAreaX: 40,
                    workAreaWidth: 1880,
                    direction: 1,
                    currentColIndex: current,
                    focusMode,
                });
                assert.ok(
                    current >= prev,
                    `right sweep oscillated (${prev} -> ${current}) at x=${x} for ${name}/mode=${focusMode}`
                );
                prev = current;
            }
            const rightEnd = selectDriftColumn({
                columns,
                targetX: bounds.minTargetX,
                workAreaX: 40,
                workAreaWidth: 1880,
                direction: 1,
                currentColIndex: current,
                focusMode,
            });
            assert.ok(rightEnd >= prev && rightEnd < columns.length);
            if (focusMode === FocusModes.CENTER) {
                assert.equal(rightEnd, columns.length - 1);
            } else {
                const col = columns[rightEnd];
                assert.ok(col.targetX + bounds.minTargetX + col.width > 40);
                assert.ok(col.targetX + bounds.minTargetX < 40 + 1880);
            }

            // Sweep right -> left (targetX increasing from minTargetX to maxTargetX)
            current = columns.length - 1;
            prev = current;
            for (let x = bounds.minTargetX; x <= bounds.maxTargetX; x += 7) {
                current = selectDriftColumn({
                    columns,
                    targetX: x,
                    workAreaX: 40,
                    workAreaWidth: 1880,
                    direction: -1,
                    currentColIndex: current,
                    focusMode,
                });
                assert.ok(
                    current <= prev,
                    `left sweep oscillated (${prev} -> ${current}) at x=${x} for ${name}/mode=${focusMode}`
                );
                prev = current;
            }
            const leftEnd = selectDriftColumn({
                columns,
                targetX: bounds.maxTargetX,
                workAreaX: 40,
                workAreaWidth: 1880,
                direction: -1,
                currentColIndex: current,
                focusMode,
            });
            assert.ok(leftEnd <= prev && leftEnd >= 0);
            if (focusMode === FocusModes.CENTER) {
                assert.equal(leftEnd, 0);
            } else {
                const col = columns[leftEnd];
                assert.ok(col.targetX + bounds.maxTargetX + col.width > 40);
                assert.ok(col.targetX + bounds.maxTargetX < 40 + 1880);
            }
        }
    }
});

test('selectDriftColumn tie-breaks CENTER mode to currentColIndex and preserves fully visible current in DEFAULT', () => {
    const columns = makeStrip([600, 600, 600], 16);
    // Midpoint between col0 center (316) and col1 center (932) is 624 -> align with workAreaCenter (960): targetX = 336
    assert.equal(
        selectDriftColumn({
            columns,
            targetX: 336,
            workAreaX: 0,
            workAreaWidth: 1920,
            direction: 1,
            currentColIndex: 0,
            focusMode: FocusModes.CENTER,
        }),
        0
    );
    assert.equal(
        selectDriftColumn({
            columns,
            targetX: 336,
            workAreaX: 0,
            workAreaWidth: 1920,
            direction: -1,
            currentColIndex: 1,
            focusMode: FocusModes.CENTER,
        }),
        1
    );

    // In DEFAULT mode, col1 stays selected while fully visible even if col0 is also fully visible
    assert.equal(
        selectDriftColumn({
            columns,
            targetX: 16,
            workAreaX: 0,
            workAreaWidth: 1920,
            direction: 1,
            currentColIndex: 1,
            focusMode: FocusModes.DEFAULT,
        }),
        1
    );

    // Empty columns returns -1
    assert.equal(
        selectDriftColumn({ columns: [], targetX: 0, workAreaWidth: 1920 }),
        -1
    );
});
