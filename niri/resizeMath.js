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
 * @param {number|null} [supersededW=null] Previously requested width superseded by a rapid retarget.
 * @param {number|null} [supersededH=null] Previously requested height superseded by a rapid retarget.
 * @returns {boolean}
 */
export function isResizeCommitReady(
    preW,
    preH,
    curW,
    curH,
    targetW,
    targetH,
    tolerance = 4,
    supersededW = null,
    supersededH = null
) {
    if (Math.abs(curW - targetW) <= tolerance && Math.abs(curH - targetH) <= tolerance)
        return true;

    if (supersededW !== null && supersededH !== null &&
        Math.abs(curW - supersededW) <= tolerance &&
        Math.abs(curH - supersededH) <= tolerance) {
        return false;
    }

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

/**
 * Compute the monotonically decaying opacity (`0..255`) for `prevSnapshot`
 * during a resize crossfade, normalizing progress over `[fadeStartProgress, 1]`
 * so deferred post-commit retarget crossfades decay smoothly without jumps.
 *
 * @param {number} clampedProgress Spring progress in `[0, 1]`.
 * @param {number} fadeStartOpacity Opacity captured when the current fade segment started (`0..255`).
 * @param {number} [currentOpacity=255] Current opacity of `prevSnapshot` (`0..255`) for monotonic clamping.
 * @param {number} [fadeStartProgress=0.0] Spring progress at which the fade started (`0..1`).
 * @returns {number} Integer opacity in `[0, 255]`.
 */
export function computePrevSnapshotOpacity(
    clampedProgress,
    fadeStartOpacity,
    currentOpacity = 255,
    fadeStartProgress = 0.0
) {
    const start = Math.max(0, Math.min(255, Math.round(fadeStartOpacity)));
    const ceiling = Math.max(0, Math.min(start, Math.round(currentOpacity)));
    if (ceiling <= 0)
        return 0;

    const p0 = Math.max(0.0, Math.min(1.0, fadeStartProgress));
    const span = 1.0 - p0;
    const normalizedP = span > 1e-4
        ? Math.max(0.0, Math.min(1.0, (clampedProgress - p0) / span))
        : 1.0;

    return Math.min(ceiling, Math.round((1.0 - normalizedP) * start));
}
