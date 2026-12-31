import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    parseSharedBackgroundMonitorIndex,
    resolveStaticTargetBackground,
    computeStaticBackgroundAction,
    shouldDetachStaticRecord,
    isStaticBlurActorSynced,
} from '../../core/blur/blurStaticSyncMath.js';

describe('core/blur/blurStaticSyncMath', () => {
    it('parses monitor indices from BMS _shared_backgrounds keys with fallback', () => {
        assert.equal(parseSharedBackgroundMonitorIndex('0:pipeline_default'), 0);
        assert.equal(parseSharedBackgroundMonitorIndex('1:pipeline_12345'), 1);
        assert.equal(parseSharedBackgroundMonitorIndex('12:custom:extra'), 12);

        // Fallback used when key is missing or malformed
        assert.equal(parseSharedBackgroundMonitorIndex(null, 2), 2);
        assert.equal(parseSharedBackgroundMonitorIndex(undefined, 0), 0);
        assert.equal(parseSharedBackgroundMonitorIndex('bad_key', 1), 1);
        assert.equal(parseSharedBackgroundMonitorIndex(':pipeline_default', 3), 3);
        assert.equal(parseSharedBackgroundMonitorIndex('-1:pipeline_default', 0), 0);

        // Invalid key and invalid fallback return null
        assert.equal(parseSharedBackgroundMonitorIndex('bad_key', -1), null);
        assert.equal(parseSharedBackgroundMonitorIndex('bad_key', 1.5), null);
        assert.equal(parseSharedBackgroundMonitorIndex('bad_key', Number.NaN), null);
        assert.equal(parseSharedBackgroundMonitorIndex(null, null), null);
    });

    it('resolves target Meta.Background across monitor-scoped and app-own surfaces', () => {
        const bgA = { id: 'A' };
        const bgB = { id: 'B' };

        // Monitor-scoped surfaces always use activeMonitorBackground
        for (const surfaceKind of ['shared', 'panel-own', 'panel-overview', 'overview-own', 'dash-own']) {
            assert.equal(resolveStaticTargetBackground({
                surfaceKind,
                monitorIndex: 0,
                activeMonitorBackground: bgA,
                windowSpaceBackground: bgB,
            }), bgA);
        }

        // app-own prefers windowSpaceBackground for non-sticky windows, falls back to monitor background
        assert.equal(resolveStaticTargetBackground({
            surfaceKind: 'app-own',
            monitorIndex: 0,
            activeMonitorBackground: bgA,
            windowSpaceBackground: bgB,
            isOnAllWorkspaces: false,
        }), bgB);
        assert.equal(resolveStaticTargetBackground({
            surfaceKind: 'app-own',
            monitorIndex: 0,
            activeMonitorBackground: bgA,
            windowSpaceBackground: null,
            isOnAllWorkspaces: false,
        }), bgA);

        // Sticky / Scratch windows always track the active monitor Space background
        assert.equal(resolveStaticTargetBackground({
            surfaceKind: 'app-own',
            monitorIndex: 0,
            activeMonitorBackground: bgA,
            windowSpaceBackground: bgB,
            isOnAllWorkspaces: true,
        }), bgA);

        // excludeBackground prevents returning a background about to be destroyed
        assert.equal(resolveStaticTargetBackground({
            surfaceKind: 'shared',
            monitorIndex: 0,
            activeMonitorBackground: bgA,
            excludeBackground: bgA,
        }), null);
        assert.equal(resolveStaticTargetBackground({
            surfaceKind: 'app-own',
            monitorIndex: 0,
            activeMonitorBackground: bgA,
            windowSpaceBackground: bgB,
            isOnAllWorkspaces: false,
            excludeBackground: bgB,
        }), bgA);

        // Invalid monitor indices return null
        for (const badMonitor of [-1, 0.5, Number.NaN, null, undefined, '0']) {
            assert.equal(resolveStaticTargetBackground({
                surfaceKind: 'shared',
                monitorIndex: badMonitor,
                activeMonitorBackground: bgA,
            }), null);
        }
    });

    it('computes static background actions cleanly', () => {
        const bgOrig = { id: 'orig' };
        const bgA = { id: 'A' };
        const bgB = { id: 'B' };

        // No target: restore only if previously applied
        assert.equal(computeStaticBackgroundAction({ currentBg: bgOrig, appliedBg: null, targetBg: null }), 'noop');
        assert.equal(computeStaticBackgroundAction({ currentBg: bgA, appliedBg: bgA, targetBg: null }), 'restore');

        // Apply when current or applied differs from target
        assert.equal(computeStaticBackgroundAction({ currentBg: bgOrig, appliedBg: null, targetBg: bgA }), 'apply');
        assert.equal(computeStaticBackgroundAction({ currentBg: bgA, appliedBg: bgA, targetBg: bgB }), 'apply');
        assert.equal(computeStaticBackgroundAction({ currentBg: bgOrig, appliedBg: bgA, targetBg: bgA }), 'apply');

        // Already synced: noop unless forceInvalidate is set (e.g. async Meta.Background loaded)
        assert.equal(computeStaticBackgroundAction({ currentBg: bgA, appliedBg: bgA, targetBg: bgA }), 'noop');
        assert.equal(
            computeStaticBackgroundAction({ currentBg: bgA, appliedBg: bgA, targetBg: bgA, forceInvalidate: true }),
            'invalidate'
        );
    });

    it('detects when tracked records must detach before Meta.Background disposal', () => {
        const bgA = { id: 'A' };
        const bgB = { id: 'B' };

        assert.equal(shouldDetachStaticRecord({ recordAppliedBg: bgA, recordCurrentBg: bgA, targetBackground: bgA }), true);
        assert.equal(shouldDetachStaticRecord({ recordAppliedBg: bgA, recordCurrentBg: bgB, targetBackground: bgA }), true);
        assert.equal(shouldDetachStaticRecord({ recordAppliedBg: bgB, recordCurrentBg: bgA, targetBackground: bgA }), true);
        assert.equal(shouldDetachStaticRecord({ recordAppliedBg: bgB, recordCurrentBg: bgB, targetBackground: bgA }), false);
        assert.equal(shouldDetachStaticRecord({ recordAppliedBg: null, recordCurrentBg: null, targetBackground: null }), false);
    });

    it('reports whether an application StaticBlur actor is backed by synced BMS state', () => {
        assert.equal(isStaticBlurActorSynced({ hasSharedBg: true, sharedBgSynced: true }), true);
        assert.equal(isStaticBlurActorSynced({ hasOwnBg: true, ownBgSynced: true }), true);
        assert.equal(isStaticBlurActorSynced({ hasSharedBg: true, sharedBgSynced: false }), false);
        assert.equal(isStaticBlurActorSynced({ hasOwnBg: true, ownBgSynced: false }), false);
        assert.equal(isStaticBlurActorSynced({ hasSharedBg: false, sharedBgSynced: true }), false);
        assert.equal(isStaticBlurActorSynced({ hasOwnBg: false, ownBgSynced: true }), false);
        assert.equal(isStaticBlurActorSynced({}), false);
    });
});
