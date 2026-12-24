/**
 * Pure-JS geometry and commit-readiness helpers for window resize animations.
 * Contains zero `gi://` or `resource://` imports so it can be unit-tested in Node
 * and imported directly in GJS.
 */

/**
 * Compute scale and CSD-compensated top-left position for scaling a window actor
 * or snapshot so its frame rect aligns exactly with (0, 0)-(curW, curH) inside
 * the resize overlay regardless of shadow margins (`buffer.x - frame.x <= 0`).
 *
 * @param {number} curW Current animated frame width.
 * @param {number} curH Current animated frame height.
 * @param {number} refFrameW Reference frame width of the buffer/snapshot.
 * @param {number} refFrameH Reference frame height of the buffer/snapshot.
 * @param {number} csdOffsetX `buffer.x - frame.x` offset for the buffer/snapshot.
 * @param {number} csdOffsetY `buffer.y - frame.y` offset for the buffer/snapshot.
 * @returns {{ scaleX: number, scaleY: number, x: number, y: number }}
 */
export function computeScaledCsdTransform(
    curW,
    curH,
    refFrameW,
    refFrameH,
    csdOffsetX,
    csdOffsetY
) {
    const safeFrameW = Math.max(1, refFrameW);
    const safeFrameH = Math.max(1, refFrameH);
    const scaleX = curW / safeFrameW;
    const scaleY = curH / safeFrameH;

    return {
        scaleX,
        scaleY,
        x: csdOffsetX * scaleX,
        y: csdOffsetY * scaleY,
    };
}

/**
 * Determine whether a `size-changed` or `damaged` event represents a real
 * client commit for the pending resize request.
 *
 * Accepts either:
 * - dimensions already within `tolerance` px of `(targetW, targetH)`, or
 * - strict directional progress on every axis whose requested delta exceeds 1 px
 *   (handling quantized terminal/clamped commits immediately while ignoring
 *   unchanged video/cursor damage or stale opposite-direction commits).
 *
 * @param {number} preW Frame width before `move_resize_frame()`.
 * @param {number} preH Frame height before `move_resize_frame()`.
 * @param {number} curW Current reported frame width.
 * @param {number} curH Current reported frame height.
 * @param {number} targetW Requested target frame width.
 * @param {number} targetH Requested target frame height.
 * @param {number} [tolerance=4] Pixel tolerance for exact target match.
 * @returns {boolean}
 */
export function isResizeCommitReady(
    preW,
    preH,
    curW,
    curH,
    targetW,
    targetH,
    tolerance = 4
) {
    if (Math.abs(curW - targetW) <= tolerance && Math.abs(curH - targetH) <= tolerance)
        return true;

    const wantW = Math.abs(targetW - preW) > 1;
    const wantH = Math.abs(targetH - preH) > 1;
    if (!wantW && !wantH)
        return false;

    const wReady = !wantW || (targetW > preW ? curW > preW : curW < preW);
    const hReady = !wantH || (targetH > preH ? curH > preH : curH < preH);
    return wReady && hReady;
}

/**
 * Guard against `layoutSpace()` re-triggering an in-flight resize transition
 * when clamp/rounding causes a small divergence from the active target.
 *
 * @param {number} existingTargetW Active resize target width.
 * @param {number} existingTargetH Active resize target height.
 * @param {number} requestedW Layout requested width.
 * @param {number} requestedH Layout requested height.
 * @param {number} [thresholdPx=10] Maximum divergence to ignore.
 * @returns {boolean}
 */
export function shouldIgnoreLayoutResize(
    existingTargetW,
    existingTargetH,
    requestedW,
    requestedH,
    thresholdPx = 10
) {
    return (
        Math.abs(requestedW - existingTargetW) <= thresholdPx &&
        Math.abs(requestedH - existingTargetH) <= thresholdPx
    );
}
