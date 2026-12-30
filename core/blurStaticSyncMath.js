/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

/**
 * Pure monitor-key parsing, target background resolution, and state-transition
 * helpers for Blur my Shell Static Blur synchronization (zero GI/Shell imports).
 */

function isValidMonitorIndex(value) {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * Parse a monitor index from a Blur my Shell `_shared_backgrounds` key
 * (`"${monitorIndex}:${pipelineId}"`), falling back to `fallbackMonitorIndex`.
 * @param {string | null | undefined} key
 * @param {number | null | undefined} [fallbackMonitorIndex=null]
 * @returns {number | null}
 */
export function parseSharedBackgroundMonitorIndex(key, fallbackMonitorIndex = null) {
    if (typeof key === 'string') {
        const match = /^(\d+):/.exec(key);
        if (match) {
            const parsed = Number.parseInt(match[1], 10);
            if (isValidMonitorIndex(parsed))
                return parsed;
        }
    }
    return isValidMonitorIndex(fallbackMonitorIndex) ? fallbackMonitorIndex : null;
}

/**
 * Resolve the target `Meta.Background` for a BMS static blur surface, or `null`
 * when the surface should restore BMS's original background.
 * @param {{
 *   surfaceKind?: string | null,
 *   monitorIndex?: number | null,
 *   activeMonitorBackground?: object | null,
 *   windowSpaceBackground?: object | null,
 *   isOnAllWorkspaces?: boolean,
 *   excludeBackground?: object | null,
 * }} [params]
 * @returns {object | null}
 */
export function resolveStaticTargetBackground({
    surfaceKind = 'shared',
    monitorIndex = null,
    activeMonitorBackground = null,
    windowSpaceBackground = null,
    isOnAllWorkspaces = false,
    excludeBackground = null,
} = {}) {
    if (!isValidMonitorIndex(monitorIndex))
        return null;

    const safeMonitorBg = activeMonitorBackground && activeMonitorBackground !== excludeBackground
        ? activeMonitorBackground
        : null;

    if (surfaceKind === 'app-own') {
        if (!isOnAllWorkspaces && windowSpaceBackground && windowSpaceBackground !== excludeBackground)
            return windowSpaceBackground;
        return safeMonitorBg;
    }

    return safeMonitorBg;
}

/**
 * Decide which mutation/invalidation action to perform on a tracked BMS
 * `BackgroundManager` entry.
 * @param {{
 *   currentBg?: object | null,
 *   appliedBg?: object | null,
 *   targetBg?: object | null,
 *   forceInvalidate?: boolean,
 * }} [state]
 * @returns {'restore' | 'apply' | 'invalidate' | 'noop'}
 */
export function computeStaticBackgroundAction({
    currentBg = null,
    appliedBg = null,
    targetBg = null,
    forceInvalidate = false,
} = {}) {
    if (!targetBg)
        return appliedBg !== null ? 'restore' : 'noop';

    if (currentBg !== targetBg || appliedBg !== targetBg)
        return 'apply';

    if (forceInvalidate)
        return 'invalidate';

    return 'noop';
}

/**
 * Return whether a tracked BMS `BackgroundManager` currently holds
 * `targetBackground` and must be detached before that background is destroyed.
 * @param {{
 *   recordAppliedBg?: object | null,
 *   recordCurrentBg?: object | null,
 *   targetBackground?: object | null,
 * }} [state]
 * @returns {boolean}
 */
export function shouldDetachStaticRecord({
    recordAppliedBg = null,
    recordCurrentBg = null,
    targetBackground = null,
} = {}) {
    if (!targetBackground)
        return false;
    return recordAppliedBg === targetBackground || recordCurrentBg === targetBackground;
}

/**
 * Return whether an application's BMS `StaticBlur` actor is already backed by a
 * PapelWM-synced BMS background (either via `_shared_backgrounds` or `StaticBlur.own`).
 * @param {{
 *   hasSharedBg?: boolean,
 *   sharedBgSynced?: boolean,
 *   hasOwnBg?: boolean,
 *   ownBgSynced?: boolean,
 * }} [state]
 * @returns {boolean}
 */
export function isStaticBlurActorSynced({
    hasSharedBg = false,
    sharedBgSynced = false,
    hasOwnBg = false,
    ownBgSynced = false,
} = {}) {
    if (hasSharedBg && sharedBgSynced)
        return true;
    if (hasOwnBg && ownBgSynced)
        return true;
    return false;
}
