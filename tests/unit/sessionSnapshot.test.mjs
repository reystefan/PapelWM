import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    SNAPSHOT_VERSION,
    SESSION_SNAPSHOT_TTL_MS,
    MAX_SNAPSHOT_BYTES,
    normalizeWindowId,
    captureSessionSnapshot,
    serializeSessionSnapshot,
    parseSessionSnapshot,
    reconcileSpaceColumns,
    resolveMonitorAssignments,
    resolveWindowWorkspaceTargets,
} from '../../core/sessionSnapshot.js';

describe('normalizeWindowId', () => {
    it('normalizes safe integers, bigints, and decimal strings', () => {
        assert.equal(normalizeWindowId(0), '0');
        assert.equal(normalizeWindowId(42), '42');
        assert.equal(normalizeWindowId(9007199254740993n), '9007199254740993');
        assert.equal(normalizeWindowId('123456'), '123456');
    });

    it('rejects negative, floating, non-numeric, and nullish values', () => {
        for (const bad of [-1, -1n, 1.5, NaN, Infinity, '', 'abc', '12a', null, undefined, {}])
            assert.equal(normalizeWindowId(bad), null);
    });
});

describe('capture/serialize/parse session snapshot', () => {
    const nowMs = 1_700_000_000_000;
    const monotonicUs = 5_000_000;

    it('round-trips primitive layout state with zero object references', () => {
        const w1 = { get_id: () => 101 };
        const w2 = { get_id: () => 102n };
        const w3 = { get_id: () => 103 };
        const w4 = { get_id: () => 104 };

        const snapshot = captureSessionSnapshot({
            spaces: [
                {
                    uuid: 'ws-a',
                    index: 0,
                    targetX: -320,
                    focusMode: 1,
                    selectedWindow: w2,
                    columns: [[w1, w2, w1], [w3]],
                },
                {
                    uuid: 'ws-b',
                    index: 1,
                    targetX: 0,
                    focusMode: 0,
                    selectedWindow: w4,
                    columns: [[w4]],
                },
            ],
            monitorEntries: [
                { connector: 'DP-1', spaceUuid: 'ws-a', spaceIndex: 0 },
                { connector: 'HDMI-1', spaceUuid: 'ws-b', spaceIndex: 1 },
            ],
            nowMs,
            monotonicUs,
        });

        const raw = serializeSessionSnapshot(snapshot);
        assert.ok(raw.length > 0 && raw.length <= MAX_SNAPSHOT_BYTES);

        const parsed = parseSessionSnapshot(raw, {
            nowMs: nowMs + 60_000,
            monotonicUs: monotonicUs + 60_000_000,
        });

        assert.deepEqual(parsed, {
            version: SNAPSHOT_VERSION,
            savedAtMs: nowMs,
            monotonicUs,
            monitors: {
                'DP-1': { spaceUuid: 'ws-a', spaceIndex: 0 },
                'HDMI-1': { spaceUuid: 'ws-b', spaceIndex: 1 },
            },
            spaces: [
                {
                    uuid: 'ws-a',
                    index: 0,
                    targetX: -320,
                    focusMode: 1,
                    selectedWindowId: '102',
                    columns: [['101', '102'], ['103']],
                },
                {
                    uuid: 'ws-b',
                    index: 1,
                    targetX: 0,
                    focusMode: 0,
                    selectedWindowId: '104',
                    columns: [['104']],
                },
            ],
        });
    });

    it('preserves prevMonitors when monitorEntries is empty (0-monitor disable)', () => {
        const prevMonitors = new Map([
            ['eDP-1', { spaceUuid: 'ws-0', spaceIndex: 0 }],
            ['DP-2', 2],
        ]);
        const snapshot = captureSessionSnapshot({
            spaces: [],
            monitorEntries: [],
            prevMonitors,
            nowMs,
            monotonicUs,
        });
        assert.deepEqual(snapshot.monitors, {
            'eDP-1': { spaceUuid: 'ws-0', spaceIndex: 0 },
            'DP-2': { spaceUuid: null, spaceIndex: 2 },
        });
    });

    it('rejects expired TTL, future clock skew, reboot, bad JSON, wrong version, and oversized payload', () => {
        const snapshot = captureSessionSnapshot({
            spaces: [{ uuid: 'ws-a', index: 0, targetX: 0, focusMode: 0, selectedWindow: null, columns: [] }],
            monitorEntries: [],
            nowMs,
            monotonicUs,
        });
        const raw = serializeSessionSnapshot(snapshot);

        // TTL expired
        assert.equal(parseSessionSnapshot(raw, { nowMs: nowMs + SESSION_SNAPSHOT_TTL_MS + 1, monotonicUs }), null);
        // Wall clock jumped backwards beyond TTL
        assert.equal(parseSessionSnapshot(raw, { nowMs: nowMs - SESSION_SNAPSHOT_TTL_MS - 1, monotonicUs }), null);
        // Reboot detected via monotonic clock reset
        assert.equal(parseSessionSnapshot(raw, { nowMs: nowMs + 1000, monotonicUs: monotonicUs - 1 }), null);
        // Corrupted JSON
        assert.equal(parseSessionSnapshot('{not json', { nowMs, monotonicUs }), null);
        // Wrong version
        const wrongVer = JSON.stringify({ ...snapshot, version: SNAPSHOT_VERSION + 1 });
        assert.equal(parseSessionSnapshot(wrongVer, { nowMs, monotonicUs }), null);
        // Empty
        assert.equal(parseSessionSnapshot('', { nowMs, monotonicUs }), null);
        // Oversized
        const huge = JSON.stringify({
            ...snapshot,
            spaces: [{ uuid: 'x'.repeat(MAX_SNAPSHOT_BYTES + 10), index: 0, targetX: 0, focusMode: 0, selectedWindowId: null, columns: [] }],
        });
        assert.equal(serializeSessionSnapshot(JSON.parse(huge)), '');
        assert.equal(parseSessionSnapshot(huge, { nowMs, monotonicUs }), null);
    });
});

describe('reconcileSpaceColumns', () => {
    it('restores column/stack order while dropping closed windows, duplicates, and empty columns', () => {
        const w1 = { name: 'w1' };
        const w2 = { name: 'w2' };
        const w3 = { name: 'w3' };
        const wNew = { name: 'wNew' };

        const { columns, restoredIds } = reconcileSpaceColumns(
            [['1', '999', '2'], ['888'], ['3', '1'], ['4']],
            [
                { id: 1, window: w1 },
                { id: 2n, window: w2 },
                { id: '3', window: w3 },
                { id: 50, window: wNew },
            ]
        );

        assert.deepEqual(columns, [[w1, w2], [w3]]);
        assert.deepEqual([...restoredIds], ['1', '2', '3']);
    });
});

describe('resolveMonitorAssignments', () => {
    it('matches monitors by connector preferring spaceUuid over spaceIndex, then fills MRU without duplicates', () => {
        const m1 = { connector: 'HDMI-1', index: 0 };
        const m2 = { connector: 'DP-1', index: 1 };
        const m3 = { connector: 'USB-C-1', index: 2 };

        const s0 = { uuid: 'ws-0', index: 0 };
        const s1 = { uuid: 'ws-1', index: 1 };
        const s2 = { uuid: 'ws-2', index: 2 };

        // Monitors swapped order; ws-1 moved from index 1 to index 1 while ws-0 moved index via UUID match
        const prevMonitors = new Map([
            ['DP-1', { spaceUuid: 'ws-0', spaceIndex: 1 }],
            ['HDMI-1', { spaceUuid: 'ws-1', spaceIndex: 0 }],
        ]);

        const result = resolveMonitorAssignments([m1, m2, m3], prevMonitors, [s2, s1, s0]);
        assert.deepEqual(result, [
            { monitor: m1, space: s1 },
            { monitor: m2, space: s0 },
            { monitor: m3, space: s2 },
        ]);
    });

    it('falls back to spaceIndex and MRU, prevents duplicate space assignment, and handles extra monitors', () => {
        const m1 = { connector: 'DP-1', index: 0 };
        const m2 = { connector: 'DP-2', index: 1 };
        const m3 = { connector: 'DP-3', index: 2 };
        const s0 = { uuid: 'ws-a', index: 0 };
        const s1 = { uuid: 'ws-b', index: 1 };

        const prevMonitors = new Map([
            ['DP-1', { spaceUuid: 'missing-uuid', spaceIndex: 1 }],
            ['DP-2', 1], // legacy index pointing to same space already claimed by DP-1
        ]);

        const result = resolveMonitorAssignments([m1, m2, m3], prevMonitors, [s0, s1]);
        assert.deepEqual(result, [
            { monitor: m1, space: s1 },
            { monitor: m2, space: s0 },
        ]);
    });
});

describe('resolveWindowWorkspaceTargets', () => {
    it('restores Meta-1 windows collapsed to ws-0 under workspaces-only-on-primary default', () => {
        const wM0a = { name: 'M0_Win1' };
        const wM0b = { name: 'M0_Win2' };
        const wM1a = { name: 'M1_Win1' };
        const wM1b = { name: 'M1_Win2' };

        const savedSpaces = new Map([
            ['ws-0', { uuid: 'ws-0', index: 0, columns: [['10'], ['11']] }],
            ['ws-1', { uuid: 'ws-1', index: 1, columns: [['20', '21']] }],
        ]);
        const liveSpaces = [
            { uuid: 'ws-0', index: 0, monitorIndex: 0 },
            { uuid: 'ws-1', index: 1, monitorIndex: 1 },
        ];
        const liveWindows = [
            { id: 10, window: wM0a, workspaceUuid: 'ws-0', monitorIndex: 0, onAllWorkspaces: false },
            { id: 11, window: wM0b, workspaceUuid: 'ws-0', monitorIndex: 0, onAllWorkspaces: false },
            { id: 20, window: wM1a, workspaceUuid: 'ws-0', monitorIndex: 1, onAllWorkspaces: false },
            { id: 21, window: wM1b, workspaceUuid: 'ws-0', monitorIndex: 1, onAllWorkspaces: false },
        ];

        const moves = resolveWindowWorkspaceTargets({
            liveWindows,
            savedSpaces,
            liveSpaces,
            monitorSpaceUuids: new Map([[0, 'ws-0'], [1, 'ws-1']]),
            activeSpaceUuid: 'ws-0',
            onlyOnPrimary: false,
        });

        assert.deepEqual(moves, [
            { window: wM1a, targetSpaceUuid: 'ws-1', unstick: false, reason: 'snapshot' },
            { window: wM1b, targetSpaceUuid: 'ws-1', unstick: false, reason: 'snapshot' },
        ]);
    });

    it('maps both ws-1 and shifted ws-2 windows back to their original UUIDs after dynamic pruning', () => {
        const wM1 = { name: 'M1_Win' };
        const wWs2 = { name: 'W2_Win' };

        const savedSpaces = new Map([
            ['ws-0', { uuid: 'ws-0', index: 0, columns: [['1']] }],
            ['ws-1', { uuid: 'ws-1', index: 1, columns: [['2']] }],
            ['ws-2', { uuid: 'ws-2', index: 2, columns: [['3']] }],
        ]);
        // ws-1 was pruned during disable(), so old ws-2 shifted to index 1 while keeping its UUID.
        const liveSpaces = [
            { uuid: 'ws-0', index: 0, monitorIndex: 0 },
            { uuid: 'ws-2', index: 1, monitorIndex: 0 },
            { uuid: 'ws-1', index: 2, monitorIndex: 1 },
        ];
        const liveWindows = [
            { id: 2, window: wM1, workspaceUuid: 'ws-0', monitorIndex: 1, onAllWorkspaces: false },
            { id: 3, window: wWs2, workspaceUuid: 'ws-2', monitorIndex: 0, onAllWorkspaces: false },
        ];

        const moves = resolveWindowWorkspaceTargets({
            liveWindows,
            savedSpaces,
            liveSpaces,
            monitorSpaceUuids: new Map([[0, 'ws-0'], [1, 'ws-1']]),
            activeSpaceUuid: 'ws-0',
            onlyOnPrimary: false,
        });

        assert.deepEqual(moves, [
            { window: wM1, targetSpaceUuid: 'ws-1', unstick: false, reason: 'snapshot' },
        ]);
    });

    it('gives snapshot authority over physical monitorIndex for off-edge windows', () => {
        const wOffEdge = { name: 'M0_OffEdge' };

        const savedSpaces = new Map([
            ['ws-0', { uuid: 'ws-0', index: 0, columns: [['100']] }],
            ['ws-1', { uuid: 'ws-1', index: 1, columns: [] }],
        ]);
        const liveSpaces = [
            { uuid: 'ws-0', index: 0, monitorIndex: 0 },
            { uuid: 'ws-1', index: 1, monitorIndex: 1 },
        ];
        const liveWindows = [
            { id: 100, window: wOffEdge, workspaceUuid: 'ws-0', monitorIndex: 1, onAllWorkspaces: false },
        ];

        const moves = resolveWindowWorkspaceTargets({
            liveWindows,
            savedSpaces,
            liveSpaces,
            monitorSpaceUuids: new Map([[0, 'ws-0'], [1, 'ws-1']]),
            activeSpaceUuid: 'ws-0',
            onlyOnPrimary: false,
        });

        assert.deepEqual(moves, []);
    });

    it('unsticks snapshotted tiled windows when onAllWorkspaces is still true, leaving non-snapshotted sticky untouched', () => {
        const wSnapSticky = { name: 'SnapSticky' };
        const wUserSticky = { name: 'UserSticky' };

        const savedSpaces = new Map([
            ['ws-0', { uuid: 'ws-0', index: 0, columns: [] }],
            ['ws-1', { uuid: 'ws-1', index: 1, columns: [['50']] }],
        ]);
        const liveSpaces = [
            { uuid: 'ws-0', index: 0, monitorIndex: 0 },
            { uuid: 'ws-1', index: 1, monitorIndex: 1 },
        ];
        const liveWindows = [
            { id: 50, window: wSnapSticky, workspaceUuid: 'ws-1', monitorIndex: 1, onAllWorkspaces: true },
            { id: 51, window: wUserSticky, workspaceUuid: 'ws-0', monitorIndex: 1, onAllWorkspaces: true },
        ];

        const moves = resolveWindowWorkspaceTargets({
            liveWindows,
            savedSpaces,
            liveSpaces,
            monitorSpaceUuids: new Map([[0, 'ws-0'], [1, 'ws-1']]),
            activeSpaceUuid: 'ws-0',
            onlyOnPrimary: false,
        });

        assert.deepEqual(moves, [
            { window: wSnapSticky, targetSpaceUuid: 'ws-1', unstick: true, reason: 'snapshot' },
        ]);
    });

    it('falls back to monitor assignment only for unsnapshotted windows on activeSpace when !onlyOnPrimary', () => {
        const wOpenedDisabled = { name: 'NewOnM1' };
        const wOnOtherWs = { name: 'AlreadyOnWs2' };

        const liveSpaces = [
            { uuid: 'ws-0', index: 0, monitorIndex: 0 },
            { uuid: 'ws-1', index: 1, monitorIndex: 1 },
            { uuid: 'ws-2', index: 2, monitorIndex: 0 },
        ];
        const liveWindows = [
            { id: 70, window: wOpenedDisabled, workspaceUuid: 'ws-0', monitorIndex: 1, onAllWorkspaces: false },
            { id: 71, window: wOnOtherWs, workspaceUuid: 'ws-2', monitorIndex: 1, onAllWorkspaces: false },
        ];

        assert.deepEqual(
            resolveWindowWorkspaceTargets({
                liveWindows,
                savedSpaces: null,
                liveSpaces,
                monitorSpaceUuids: new Map([[0, 'ws-0'], [1, 'ws-1']]),
                activeSpaceUuid: 'ws-0',
                onlyOnPrimary: false,
            }),
            [{ window: wOpenedDisabled, targetSpaceUuid: 'ws-1', unstick: false, reason: 'monitor' }]
        );

        assert.deepEqual(
            resolveWindowWorkspaceTargets({
                liveWindows,
                savedSpaces: null,
                liveSpaces,
                monitorSpaceUuids: new Map([[0, 'ws-0'], [1, 'ws-1']]),
                activeSpaceUuid: 'ws-0',
                onlyOnPrimary: true,
            }),
            []
        );
    });

    it('falls back to saved space index when the saved UUID does not exist', () => {
        const wMoved = { name: 'MovedByIdx' };

        const savedSpaces = new Map([
            ['missing-uuid', { uuid: 'missing-uuid', index: 1, columns: [['88']] }],
        ]);
        const liveSpaces = [
            { uuid: 'ws-0', index: 0, monitorIndex: 0 },
            { uuid: 'ws-new-1', index: 1, monitorIndex: 1 },
        ];
        const liveWindows = [
            { id: 88, window: wMoved, workspaceUuid: 'ws-0', monitorIndex: 1, onAllWorkspaces: false },
        ];

        const moves = resolveWindowWorkspaceTargets({
            liveWindows,
            savedSpaces,
            liveSpaces,
            monitorSpaceUuids: new Map([[0, 'ws-0'], [1, 'ws-new-1']]),
            activeSpaceUuid: 'ws-0',
            onlyOnPrimary: false,
        });

        assert.deepEqual(moves, [
            { window: wMoved, targetSpaceUuid: 'ws-new-1', unstick: false, reason: 'snapshot' },
        ]);
    });

    it('unsticks and moves stale secondary-monitor sticky windows when wasWorkspacesOnlyOnPrimary is true', () => {
        const wSecondaryStale = { name: 'SecondaryStaleSticky' };
        const wPrimarySticky = { name: 'PrimarySticky' };

        const liveSpaces = [
            { uuid: 'ws-0', index: 0, monitorIndex: 0 },
            { uuid: 'ws-1', index: 1, monitorIndex: 1 },
        ];
        const liveWindows = [
            { id: 200, window: wSecondaryStale, workspaceUuid: 'ws-0', monitorIndex: 1, onAllWorkspaces: true },
            { id: 201, window: wPrimarySticky, workspaceUuid: 'ws-0', monitorIndex: 0, onAllWorkspaces: true },
        ];

        assert.deepEqual(
            resolveWindowWorkspaceTargets({
                liveWindows,
                savedSpaces: null,
                liveSpaces,
                monitorSpaceUuids: new Map([[0, 'ws-0'], [1, 'ws-1']]),
                activeSpaceUuid: 'ws-0',
                onlyOnPrimary: false,
                primaryMonitorIndex: 0,
                wasWorkspacesOnlyOnPrimary: true,
            }),
            [{ window: wSecondaryStale, targetSpaceUuid: 'ws-1', unstick: true, reason: 'monitor' }]
        );

        assert.deepEqual(
            resolveWindowWorkspaceTargets({
                liveWindows,
                savedSpaces: null,
                liveSpaces,
                monitorSpaceUuids: new Map([[0, 'ws-0'], [1, 'ws-1']]),
                activeSpaceUuid: 'ws-0',
                onlyOnPrimary: false,
                primaryMonitorIndex: 0,
                wasWorkspacesOnlyOnPrimary: false,
            }),
            []
        );
    });
});
