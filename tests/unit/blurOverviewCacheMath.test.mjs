import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    OVERVIEW_MAX_CACHES_PER_MONITOR,
    computeOverviewCacheEvictionForInsert,
    computeOverviewCachePruneList,
    resolveOverviewWorkspaceBackground,
    shouldRedrawOverviewBackdrop,
} from '../../core/blur/blurOverviewCacheMath.js';

describe('core/blur/blurOverviewCacheMath', () => {
    it('exports expected per-monitor cache cap constant', () => {
        assert.equal(OVERVIEW_MAX_CACHES_PER_MONITOR, 8);
    });

    it('resolves Overview workspace background with card > space > activeMonitor precedence', () => {
        const cardBg = { id: 'card' };
        const spaceBg = { id: 'space' };
        const activeBg = { id: 'active' };

        assert.equal(resolveOverviewWorkspaceBackground({
            cardBackground: cardBg,
            spaceBackground: spaceBg,
            activeMonitorBackground: activeBg,
        }), cardBg);

        assert.equal(resolveOverviewWorkspaceBackground({
            cardBackground: null,
            spaceBackground: spaceBg,
            activeMonitorBackground: activeBg,
        }), spaceBg);

        assert.equal(resolveOverviewWorkspaceBackground({
            cardBackground: null,
            spaceBackground: null,
            activeMonitorBackground: activeBg,
        }), activeBg);

        assert.equal(resolveOverviewWorkspaceBackground({
            cardBackground: null,
            spaceBackground: null,
            activeMonitorBackground: null,
        }), null);

        assert.equal(resolveOverviewWorkspaceBackground(), null);
    });

    it('prunes unreferenced orphan caches first and enforces per-monitor LRU cap', () => {
        const bgA = { id: 'A' };
        const bgB = { id: 'B' };
        const bgC = { id: 'C' };
        const bgD = { id: 'D' };
        const bgE = { id: 'E' };

        // Null / empty inputs
        assert.deepEqual(computeOverviewCachePruneList(null, null), []);
        assert.deepEqual(computeOverviewCachePruneList([], new Set()), []);

        // All referenced within cap -> nothing pruned
        assert.deepEqual(computeOverviewCachePruneList([bgA, bgB], new Set([bgA, bgB]), 8), []);

        // Orphans removed while referenced entries stay
        assert.deepEqual(
            computeOverviewCachePruneList([bgA, bgB, bgC], new Set([bgB]), 8),
            [bgA, bgC]
        );

        // Accepts non-Set iterables for referencedKeys and deduplicates cacheKeys
        assert.deepEqual(
            computeOverviewCachePruneList([bgA, bgB, bgA, bgC], [bgC], 8),
            [bgA, bgB]
        );

        // All referenced exceeding cap -> evicts oldest LRU entries from front
        assert.deepEqual(
            computeOverviewCachePruneList([bgA, bgB, bgC, bgD], new Set([bgA, bgB, bgC, bgD]), 2),
            [bgA, bgB]
        );

        // Mixed orphans + referenced overflow -> prunes orphans first, then oldest referenced
        assert.deepEqual(
            computeOverviewCachePruneList([bgA, bgB, bgC, bgD, bgE], new Set([bgA, bgC, bgD, bgE]), 2),
            [bgB, bgA, bgC]
        );

        // Limit 0 prunes everything
        assert.deepEqual(
            computeOverviewCachePruneList([bgA, bgB], new Set([bgA]), 0),
            [bgB, bgA]
        );

        // Invalid/negative maxPerMonitor falls back to OVERVIEW_MAX_CACHES_PER_MONITOR (8)
        const ten = Array.from({ length: 10 }, (_, i) => ({ id: i }));
        assert.deepEqual(
            computeOverviewCachePruneList(ten, new Set(ten), -1),
            [ten[0], ten[1]]
        );
        assert.deepEqual(
            computeOverviewCachePruneList(ten, new Set(ten), Number.NaN),
            [ten[0], ten[1]]
        );
    });

    it('computes capacity evictions before inserting a new Overview cache', () => {
        const bg1 = { id: 1 };
        const bg2 = { id: 2 };
        const bg3 = { id: 3 };
        const bg4 = { id: 4 };

        // Already present -> no eviction even at cap
        assert.deepEqual(
            computeOverviewCacheEvictionForInsert([bg1, bg2], bg1, new Set([bg1, bg2]), 2),
            []
        );

        // Below cap -> no eviction on insert
        assert.deepEqual(
            computeOverviewCacheEvictionForInsert([bg1], bg2, new Set([bg1]), 2),
            []
        );

        // At cap with an unreferenced orphan -> evicts orphan without evicting referenced entry
        assert.deepEqual(
            computeOverviewCacheEvictionForInsert([bg1, bg2], bg3, new Set([bg1]), 2),
            [bg2]
        );

        // At cap with all referenced -> evicts oldest LRU entry to stay within cap after insert
        assert.deepEqual(
            computeOverviewCacheEvictionForInsert([bg1, bg2], bg3, new Set([bg1, bg2]), 2),
            [bg1]
        );

        // Above cap with all referenced -> evicts enough oldest entries for incoming key
        assert.deepEqual(
            computeOverviewCacheEvictionForInsert([bg1, bg2, bg3], bg4, new Set([bg1, bg2, bg3]), 2),
            [bg1, bg2]
        );

        // Null keys or cap 0
        assert.deepEqual(computeOverviewCacheEvictionForInsert(null, bg1, null, 2), []);
        assert.deepEqual(computeOverviewCacheEvictionForInsert([bg1, bg2], bg3, new Set([bg1]), 0), [bg1, bg2]);
    });

    it('filters Overview backdrop redraws by monitor and source Meta.Background', () => {
        const bgA = { id: 'A' };
        const bgB = { id: 'B' };

        assert.equal(shouldRedrawOverviewBackdrop(0, bgA, 0, bgA), true);
        assert.equal(shouldRedrawOverviewBackdrop(0, bgA, 0, bgB), false);
        assert.equal(shouldRedrawOverviewBackdrop(0, bgA, 1, bgA), false);
        assert.equal(shouldRedrawOverviewBackdrop(0, bgA, 0, null), true);
        assert.equal(shouldRedrawOverviewBackdrop(0, bgA, 0, undefined), true);
        assert.equal(shouldRedrawOverviewBackdrop(0, null, 0, bgA), false);
        assert.equal(shouldRedrawOverviewBackdrop(0, null, 0, null), true);
    });
});
