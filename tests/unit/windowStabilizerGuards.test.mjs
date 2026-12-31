import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    canStartStabilizing,
    isSpaceReadyForWindow,
    canHandOffToTiling,
    readSizeHint,
    clientSizeHintToFrameSize,
    clampDimensions,
    isGeometryConverged,
    hasCommittedWindowGeometry,
    shouldSkipWorkspaceWindowAdded,
} from '../../core/windowStabilizerGuards.js';

describe('canStartStabilizing', () => {
    it('allows stabilization only when booted, spaces initialized, and overview closed', () => {
        assert.equal(canStartStabilizing({
            startingUp: false,
            spacesReady: true,
            overviewOpen: false,
        }), true);
    });

    it('blocks during Shell startup, before spaces init, or while overview is open', () => {
        assert.equal(canStartStabilizing({
            startingUp: true,
            spacesReady: true,
            overviewOpen: false,
        }), false);
        assert.equal(canStartStabilizing({
            startingUp: false,
            spacesReady: false,
            overviewOpen: false,
        }), false);
        assert.equal(canStartStabilizing({
            startingUp: false,
            spacesReady: true,
            overviewOpen: true,
        }), false);
        assert.equal(canStartStabilizing({
            startingUp: true,
            spacesReady: false,
            overviewOpen: false,
        }), false);
    });
});

describe('isSpaceReadyForWindow', () => {
    it('requires both initialized spaces and populated space', () => {
        assert.equal(isSpaceReadyForWindow(null, { _populated: true }), false);
        assert.equal(isSpaceReadyForWindow({ isInitialized: false }, { _populated: true }), false);
        assert.equal(isSpaceReadyForWindow({ isInitialized: true }, null), false);
        assert.equal(isSpaceReadyForWindow({ isInitialized: true }, { _populated: false }), false);
        assert.equal(isSpaceReadyForWindow({ isInitialized: true }, { _populated: true }), true);
    });
});

describe('canHandOffToTiling', () => {
    it('blocks when starting up, spaces unready, or clone missing', () => {
        assert.equal(canHandOffToTiling({
            startingUp: true,
            spacesReady: true,
            spacePopulated: true,
            hasClone: true,
        }), false);
        assert.equal(canHandOffToTiling({
            startingUp: false,
            spacesReady: false,
            spacePopulated: true,
            hasClone: true,
        }), false);
        assert.equal(canHandOffToTiling({
            startingUp: false,
            spacesReady: true,
            spacePopulated: true,
            hasClone: false,
        }), false);
        assert.equal(canHandOffToTiling({
            startingUp: false,
            spacesReady: true,
            spacePopulated: false,
            hasClone: true,
        }), false);
    });

    it('allows normal populated space and sticky windows without a workspace-backed space', () => {
        assert.equal(canHandOffToTiling({
            startingUp: false,
            spacesReady: true,
            spacePopulated: true,
            hasClone: true,
        }), true);
        assert.equal(canHandOffToTiling({
            startingUp: false,
            spacesReady: true,
            spacePopulated: false,
            hasClone: true,
            isOnAllWorkspaces: true,
        }), true);
        assert.equal(canHandOffToTiling({
            startingUp: false,
            spacesReady: true,
            spacePopulated: false,
            hasClone: false,
            isOnAllWorkspaces: true,
        }), false);
    });
});

describe('readSizeHint', () => {
    it('handles 2-tuple, Mutter 51 3-tuple, object, and invalid inputs', () => {
        assert.deepEqual(readSizeHint([320, 240]), [320, 240]);
        assert.deepEqual(readSizeHint([true, 400, 300]), [400, 300]);
        assert.deepEqual(readSizeHint([false, 400, 300]), [0, 0]);
        assert.deepEqual(readSizeHint({ width: 500, height: 600 }), [500, 600]);
        assert.deepEqual(readSizeHint({}), [0, 0]);
        assert.deepEqual(readSizeHint(null), [0, 0]);
        assert.deepEqual(readSizeHint(undefined), [0, 0]);
        assert.deepEqual(readSizeHint([1]), [0, 0]);
    });
});

describe('clientSizeHintToFrameSize', () => {
    it('converts Wayland CSD hints from client_rect to frame_rect space', () => {
        assert.deepEqual(clientSizeHintToFrameSize([410, 344], -50, -50), [360, 294]);
        assert.deepEqual(clientSizeHintToFrameSize([410, 250], -50, -50), [360, 200]);
    });

    it('keeps Wayland non-CSD hints unchanged and adds X11 SSD borders', () => {
        assert.deepEqual(clientSizeHintToFrameSize([410, 344], 0, 0), [410, 344]);
        assert.deepEqual(clientSizeHintToFrameSize([300, 200], 2, 32), [302, 232]);
    });

    it('preserves unset and sentinel values and clamps negative results to 0', () => {
        assert.deepEqual(clientSizeHintToFrameSize([0, -5], 2, 32), [0, 0]);
        assert.deepEqual(clientSizeHintToFrameSize([0, -5], -50, -50), [0, 0]);
        assert.deepEqual(
            clientSizeHintToFrameSize([100000, 2147483647], -50, -50),
            [100000, 2147483647]
        );
        assert.deepEqual(clientSizeHintToFrameSize([30, 40], -50, -50), [0, 0]);
    });

    it('avoids false clamping in clampDimensions for 1280x720 while clamping 800x600', () => {
        const minFrame = clientSizeHintToFrameSize([410, 344], -50, -50);
        const maxFrame = clientSizeHintToFrameSize([100000, 2147483647], -50, -50);
        assert.deepEqual(
            clampDimensions(700, 648, 700, 314, true, minFrame, maxFrame),
            [700, 314]
        );
        assert.deepEqual(
            clampDimensions(700, 528, 700, 254, true, minFrame, maxFrame),
            [700, 294]
        );
    });
});

describe('clampDimensions', () => {
    it('preserves frame dimensions when resizing is disallowed', () => {
        assert.deepEqual(
            clampDimensions(640, 480, 1200, 900, false, [200, 200], [1000, 1000]),
            [640, 480]
        );
    });

    it('clamps to min/max bounds, ignores >= 100000 sentinel, and rounds', () => {
        assert.deepEqual(
            clampDimensions(800, 600, 300.4, 250.6, true, [400, 350], [1200, 900]),
            [400, 350]
        );
        assert.deepEqual(
            clampDimensions(800, 600, 1500.2, 1000.8, true, [0, 0], [1200, 100000]),
            [1200, 1001]
        );
        assert.deepEqual(
            clampDimensions(800, 600, 750.4, 550.6, true, [0, 0], [2147483647, 2147483647]),
            [750, 551]
        );
    });
});

describe('isGeometryConverged', () => {
    it('checks both width and height within inclusive tolerance', () => {
        assert.equal(isGeometryConverged(800, 600, 802, 598, 2), true);
        assert.equal(isGeometryConverged(800, 600, 803, 600, 2), false);
        assert.equal(isGeometryConverged(800, 600, 800, 597, 2), false);
        assert.equal(isGeometryConverged(800, 600, 800, 600, 0), true);
    });
});

describe('hasCommittedWindowGeometry', () => {
    it('returns true only when frame and buffer dimensions are finite and positive', () => {
        assert.equal(hasCommittedWindowGeometry(800, 600, 850, 650), true);
        assert.equal(hasCommittedWindowGeometry(1, 1, 1, 1), true);
    });

    it('rejects zero, negative, and non-finite or missing values', () => {
        assert.equal(hasCommittedWindowGeometry(0, 600, 850, 650), false);
        assert.equal(hasCommittedWindowGeometry(800, 0, 850, 650), false);
        assert.equal(hasCommittedWindowGeometry(800, 600, 0, 650), false);
        assert.equal(hasCommittedWindowGeometry(800, 600, 850, 0), false);

        assert.equal(hasCommittedWindowGeometry(-1, 600, 850, 650), false);
        assert.equal(hasCommittedWindowGeometry(800, -1, 850, 650), false);
        assert.equal(hasCommittedWindowGeometry(800, 600, -1, 650), false);
        assert.equal(hasCommittedWindowGeometry(800, 600, 850, -1), false);

        assert.equal(hasCommittedWindowGeometry(NaN, 600, 850, 650), false);
        assert.equal(hasCommittedWindowGeometry(800, Infinity, 850, 650), false);
        assert.equal(hasCommittedWindowGeometry(800, 600, -Infinity, 650), false);
        assert.equal(hasCommittedWindowGeometry(800, 600, 850, undefined), false);
        assert.equal(hasCommittedWindowGeometry(null, 600, 850, 650), false);
    });

    it('rejects mismatched frame-only or buffer-only geometry', () => {
        assert.equal(hasCommittedWindowGeometry(800, 600, 0, 0), false);
        assert.equal(hasCommittedWindowGeometry(800, 600, 800, 0), false);
        assert.equal(hasCommittedWindowGeometry(800, 600, 0, 600), false);
        assert.equal(hasCommittedWindowGeometry(0, 0, 800, 600), false);
        assert.equal(hasCommittedWindowGeometry(800, 0, 800, 600), false);
        assert.equal(hasCommittedWindowGeometry(0, 600, 800, 600), false);
    });
});

describe('shouldSkipWorkspaceWindowAdded', () => {
    const baseState = Object.freeze({
        hasActor: true,
        hasClone: true,
        isMapped: true,
        isPendingCreation: false,
        isStabilizing: false,
        isResizing: false,
        isOverviewPending: false,
        isGrabbed: false,
    });

    it('skips when actor is absent (initial ws0 window-added before compositor attach)', () => {
        assert.equal(shouldSkipWorkspaceWindowAdded({
            ...baseState,
            hasActor: false,
            hasClone: false,
            isMapped: false,
        }), true);
    });

    it('skips pre-window-created ws(n)::window-added where actor exists but window is unregistered and unmapped', () => {
        assert.equal(shouldSkipWorkspaceWindowAdded({
            ...baseState,
            hasActor: true,
            hasClone: false,
            isMapped: false,
        }), true);
    });

    it('skips windows with a pending creation record even after clone registration', () => {
        assert.equal(shouldSkipWorkspaceWindowAdded({
            ...baseState,
            hasClone: true,
            isMapped: false,
            isPendingCreation: true,
        }), true);
        assert.equal(shouldSkipWorkspaceWindowAdded({
            ...baseState,
            hasClone: true,
            isMapped: true,
            isPendingCreation: true,
        }), true);
    });

    it('skips grabbed, stabilizing, resizing, and overview-pending windows', () => {
        assert.equal(shouldSkipWorkspaceWindowAdded({ ...baseState, isGrabbed: true }), true);
        assert.equal(shouldSkipWorkspaceWindowAdded({ ...baseState, isStabilizing: true }), true);
        assert.equal(shouldSkipWorkspaceWindowAdded({ ...baseState, isResizing: true }), true);
        assert.equal(shouldSkipWorkspaceWindowAdded({ ...baseState, isOverviewPending: true }), true);
    });

    it('allows existing tiled, minimized, redirected, and pre-existing mapped dialog windows', () => {
        assert.equal(shouldSkipWorkspaceWindowAdded(baseState), false);
        assert.equal(shouldSkipWorkspaceWindowAdded({
            ...baseState,
            hasClone: true,
            isMapped: false,
        }), false);
        assert.equal(shouldSkipWorkspaceWindowAdded({
            ...baseState,
            hasClone: false,
            isMapped: true,
        }), false);
        assert.equal(shouldSkipWorkspaceWindowAdded({
            ...baseState,
            hasClone: true,
            isMapped: true,
            isPendingCreation: false,
        }), false);
    });
});
