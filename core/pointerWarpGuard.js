/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

/**
 * Pure monitor pointer-warp math and programmatic-warp suppression tracker
 * so PointerWatcher does not steal focus/active space after warps (zero GI imports).
 */

export const DEFAULT_WARP_TOLERANCE_PX = 2;
export const DEFAULT_WARP_SUPPRESS_TTL_US = 250_000;

/**
 * Compute a safe warp destination inside `toMonitor`.
 * Proportional coordinates are clamped to `[x, x + width - 1]` / `[y, y + height - 1]`
 * so rounding never spills onto an adjacent monitor.
 * @param {{
 *   pointerX?: number,
 *   pointerY?: number,
 *   fromMonitor?: { x: number, y: number, width: number, height: number } | null,
 *   toMonitor: { x: number, y: number, width: number, height: number } | null | undefined,
 *   center?: boolean,
 * }} params
 * @returns {{ x: number, y: number } | null}
 */
export function computeMonitorWarpTarget({
    pointerX = 0,
    pointerY = 0,
    fromMonitor = null,
    toMonitor,
    center = false,
}) {
    if (!toMonitor || !(toMonitor.width > 0) || !(toMonitor.height > 0))
        return null;

    if (center || !fromMonitor || !(fromMonitor.width > 0) || !(fromMonitor.height > 0)) {
        return {
            x: toMonitor.x + Math.floor(toMonitor.width / 2),
            y: toMonitor.y + Math.floor(toMonitor.height / 2),
        };
    }

    const proportionalX = (pointerX - fromMonitor.x) / fromMonitor.width;
    const proportionalY = (pointerY - fromMonitor.y) / fromMonitor.height;
    const minX = toMonitor.x;
    const maxX = toMonitor.x + toMonitor.width - 1;
    const minY = toMonitor.y;
    const maxY = toMonitor.y + toMonitor.height - 1;
    const rawX = toMonitor.x + Math.floor(proportionalX * toMonitor.width);
    const rawY = toMonitor.y + Math.floor(proportionalY * toMonitor.height);

    return {
        x: Math.max(minX, Math.min(rawX, maxX)),
        y: Math.max(minY, Math.min(rawY, maxY)),
    };
}

/**
 * Track in-flight and recently completed programmatic pointer warps.
 * Synchronous signals during `seat.warp_pointer()` and matching async
 * `position-invalidated` updates within `tolerancePx` and `ttlUs` are suppressed once.
 * @param {{ tolerancePx?: number, ttlUs?: number }} [options]
 */
export function createProgrammaticWarpTracker({
    tolerancePx = DEFAULT_WARP_TOLERANCE_PX,
    ttlUs = DEFAULT_WARP_SUPPRESS_TTL_US,
} = {}) {
    let inWarpDepth = 0;
    let pending = null;

    function isExpired(nowUs) {
        return !pending || nowUs < pending.timeUs || nowUs - pending.timeUs > ttlUs;
    }

    function matchesPending(x, y) {
        return Boolean(
            pending &&
            Math.abs(x - pending.targetX) <= tolerancePx &&
            Math.abs(y - pending.targetY) <= tolerancePx
        );
    }

    return {
        beginWarp(targetX, targetY, nowUs) {
            inWarpDepth++;
            pending = { targetX, targetY, timeUs: nowUs };
        },

        endWarp() {
            inWarpDepth = Math.max(0, inWarpDepth - 1);
        },

        isPendingWarpInRect(rect, nowUs) {
            if (!rect || !pending)
                return false;
            if (isExpired(nowUs)) {
                pending = null;
                return false;
            }
            return rect.x <= pending.targetX &&
                pending.targetX < rect.x + rect.width &&
                rect.y <= pending.targetY &&
                pending.targetY < rect.y + rect.height;
        },

        consumeIfProgrammatic(x, y, nowUs) {
            if (inWarpDepth > 0) {
                if (matchesPending(x, y))
                    pending = null;
                return true;
            }
            if (!pending)
                return false;
            if (isExpired(nowUs)) {
                pending = null;
                return false;
            }
            const matched = matchesPending(x, y);
            pending = null;
            return matched;
        },

        reset() {
            inWarpDepth = 0;
            pending = null;
        },
    };
}
