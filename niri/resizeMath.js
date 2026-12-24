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

/**
 * Compute union bounding box (covering frame and CSD shadow margins) and
 * normalized affine UV mappings for both `prev` and `next` window buffers in
 * a single-pass multi-texture resize quad.
 *
 * For any normalized quad coordinate `quadUv` in `[0, 1]^2`:
 * `bufferUv = uvOffset + quadUv * uvScale`.
 * Frame corner `(0, 0)` maps to `(-csdOffsetX / bufW, -csdOffsetY / bufH)` and
 * `(curW, curH)` maps to `((-csdOffsetX + frameW) / bufW, (-csdOffsetY + frameH) / bufH)`.
 *
 * @param {number} curW Current animated frame width.
 * @param {number} curH Current animated frame height.
 * @param {{ frameW: number, frameH: number, bufW: number, bufH: number, csdOffsetX: number, csdOffsetY: number }} prevMetrics
 * @param {{ frameW: number, frameH: number, bufW: number, bufH: number, csdOffsetX: number, csdOffsetY: number } | null} [nextMetrics=null]
 * @returns {{
 *   drawX: number, drawY: number, drawW: number, drawH: number,
 *   prevUvX: number, prevUvY: number, prevUvW: number, prevUvH: number,
 *   nextUvX: number, nextUvY: number, nextUvW: number, nextUvH: number,
 *   hasNext: boolean,
 * }}
 */
export function computeNiriResizeGeometry(curW, curH, prevMetrics, nextMetrics = null) {
    const safeCurW = Math.max(1, curW);
    const safeCurH = Math.max(1, curH);

    const prevFrameW = Math.max(1, prevMetrics.frameW);
    const prevFrameH = Math.max(1, prevMetrics.frameH);
    const prevBufW = Math.max(1, prevMetrics.bufW);
    const prevBufH = Math.max(1, prevMetrics.bufH);
    const prevCsdX = prevMetrics.csdOffsetX;
    const prevCsdY = prevMetrics.csdOffsetY;

    const prevScaleX = safeCurW / prevFrameW;
    const prevScaleY = safeCurH / prevFrameH;
    const prevX1 = prevCsdX * prevScaleX;
    const prevY1 = prevCsdY * prevScaleY;
    const prevX2 = (prevCsdX + prevBufW) * prevScaleX;
    const prevY2 = (prevCsdY + prevBufH) * prevScaleY;

    const hasNext = Boolean(nextMetrics);
    let nextFrameW = 1;
    let nextFrameH = 1;
    let nextBufW = 1;
    let nextBufH = 1;
    let nextCsdX = 0;
    let nextCsdY = 0;
    let nextX1 = 0;
    let nextY1 = 0;
    let nextX2 = safeCurW;
    let nextY2 = safeCurH;

    if (hasNext) {
        nextFrameW = Math.max(1, nextMetrics.frameW);
        nextFrameH = Math.max(1, nextMetrics.frameH);
        nextBufW = Math.max(1, nextMetrics.bufW);
        nextBufH = Math.max(1, nextMetrics.bufH);
        nextCsdX = nextMetrics.csdOffsetX;
        nextCsdY = nextMetrics.csdOffsetY;

        const nextScaleX = safeCurW / nextFrameW;
        const nextScaleY = safeCurH / nextFrameH;
        nextX1 = nextCsdX * nextScaleX;
        nextY1 = nextCsdY * nextScaleY;
        nextX2 = (nextCsdX + nextBufW) * nextScaleX;
        nextY2 = (nextCsdY + nextBufH) * nextScaleY;
    }

    const drawX1 = hasNext ? Math.min(0, prevX1, nextX1) : Math.min(0, prevX1);
    const drawY1 = hasNext ? Math.min(0, prevY1, nextY1) : Math.min(0, prevY1);
    const drawX2 = hasNext ? Math.max(safeCurW, prevX2, nextX2) : Math.max(safeCurW, prevX2);
    const drawY2 = hasNext ? Math.max(safeCurH, prevY2, nextY2) : Math.max(safeCurH, prevY2);
    const drawW = Math.max(1, drawX2 - drawX1);
    const drawH = Math.max(1, drawY2 - drawY1);

    const prevUvX = (-prevCsdX + (drawX1 / safeCurW) * prevFrameW) / prevBufW;
    const prevUvY = (-prevCsdY + (drawY1 / safeCurH) * prevFrameH) / prevBufH;
    const prevUvW = (drawW / safeCurW) * (prevFrameW / prevBufW);
    const prevUvH = (drawH / safeCurH) * (prevFrameH / prevBufH);

    let nextUvX = 0;
    let nextUvY = 0;
    let nextUvW = 1;
    let nextUvH = 1;
    if (hasNext) {
        nextUvX = (-nextCsdX + (drawX1 / safeCurW) * nextFrameW) / nextBufW;
        nextUvY = (-nextCsdY + (drawY1 / safeCurH) * nextFrameH) / nextBufH;
        nextUvW = (drawW / safeCurW) * (nextFrameW / nextBufW);
        nextUvH = (drawH / safeCurH) * (nextFrameH / nextBufH);
    }

    return {
        drawX: drawX1,
        drawY: drawY1,
        drawW,
        drawH,
        prevUvX,
        prevUvY,
        prevUvW,
        prevUvH,
        nextUvX,
        nextUvY,
        nextUvW,
        nextUvH,
        hasNext,
    };
}

/**
 * Remap overall spring progress when the `next` buffer arrives mid-animation so
 * the crossfade begins smoothly at 0 instead of snapping straight to the
 * already-elapsed progress.
 *
 * @param {number} clampedProgress Overall resize progress in `[0, 1]`.
 * @param {number} [fadeStartProgress=0] Progress recorded when `next` texture became available.
 * @returns {number} Effective crossfade factor in `[0, 1]`.
 */
export function computeEffectiveCrossfadeProgress(clampedProgress, fadeStartProgress = 0) {
    const p = Math.max(0, Math.min(1, clampedProgress));
    const start = Math.max(0, Math.min(1, fadeStartProgress));
    if (start >= 0.999)
        return 1.0;
    if (p <= start)
        return 0.0;
    return Math.max(0, Math.min(1, (p - start) / (1.0 - start)));
}
