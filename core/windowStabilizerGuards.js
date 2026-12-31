/**
 * Pure JS boot/readiness guards and geometry helpers for `core/windowStabilizer.js`.
 * Zero GI/resource imports so this module stays 100% testable in Node and GJS.
 */

/**
 * Return true when the shell and tiling subsystem are ready to engage the
 * pre-frame window stabilization barrier.
 * @param {{ startingUp: boolean, spacesReady: boolean, overviewOpen: boolean }} state
 * @returns {boolean}
 */
export function canStartStabilizing({ startingUp, spacesReady, overviewOpen }) {
    return !startingUp && Boolean(spacesReady) && !overviewOpen;
}

/**
 * Return true when `spaces` is initialized and `space` is populated.
 * @param {{ isInitialized?: boolean } | null | undefined} spaces
 * @param {{ _populated?: boolean } | null | undefined} space
 * @returns {boolean}
 */
export function isSpaceReadyForWindow(spaces, space) {
    return Boolean(spaces?.isInitialized && space?._populated);
}

/**
 * Return true when a window may be handed off from `onFirstFrame` to `Tiling`.
 * Sticky windows (`isOnAllWorkspaces === true`) may lack a workspace-backed space.
 * @param {{
 *   startingUp: boolean,
 *   spacesReady: boolean,
 *   spacePopulated: boolean,
 *   hasClone: boolean,
 *   isOnAllWorkspaces?: boolean,
 * }} state
 * @returns {boolean}
 */
export function canHandOffToTiling({
    startingUp,
    spacesReady,
    spacePopulated,
    hasClone,
    isOnAllWorkspaces = false,
}) {
    return !startingUp &&
        Boolean(spacesReady) &&
        Boolean(hasClone) &&
        (Boolean(spacePopulated) || Boolean(isOnAllWorkspaces));
}

/**
 * Normalize Mutter/GJS size hint return shapes to `[width, height]`.
 * Mutter 51 returns `[ok, width, height]` from `get_min_size`/`get_max_size`.
 * @param {unknown} hintResult
 * @returns {[number, number]}
 */
export function readSizeHint(hintResult) {
    if (Array.isArray(hintResult)) {
        if (hintResult.length === 2)
            return [hintResult[0], hintResult[1]];
        if (hintResult.length === 3)
            return hintResult[0] ? [hintResult[1], hintResult[2]] : [0, 0];
    } else if (hintResult && typeof hintResult === 'object') {
        return [hintResult.width || 0, hintResult.height || 0];
    }
    return [0, 0];
}

const SIZE_HINT_SENTINEL = 100000;

function convertHintAxis(raw, delta) {
    if (!(raw > 0) || raw >= SIZE_HINT_SENTINEL)
        return raw > 0 ? raw : 0;
    return Math.max(0, Math.round(raw + delta));
}

/**
 * Convert a Mutter `client_rect` size hint (`[width, height]`) into `frame_rect`
 * space using `frameDelta = frame - frame_rect_to_client_rect(frame)`.
 * Preserves unset (`<= 0`) and sentinel (`>= 100000` / `INT_MAX`) axes.
 * @param {[number, number]} hint
 * @param {number} frameDeltaW
 * @param {number} frameDeltaH
 * @returns {[number, number]}
 */
export function clientSizeHintToFrameSize(hint, frameDeltaW, frameDeltaH) {
    const [w, h] = hint;
    return [
        convertHintAxis(w, frameDeltaW),
        convertHintAxis(h, frameDeltaH),
    ];
}

/**
 * Clamp requested window dimensions against `allowsResize` and size hints.
 * @param {number} frameWidth
 * @param {number} frameHeight
 * @param {number} targetW
 * @param {number} targetH
 * @param {boolean} allowsResize
 * @param {[number, number]} minHint
 * @param {[number, number]} maxHint
 * @returns {[number, number]}
 */
export function clampDimensions(
    frameWidth,
    frameHeight,
    targetW,
    targetH,
    allowsResize,
    minHint,
    maxHint
) {
    if (!allowsResize)
        return [frameWidth, frameHeight];

    let w = targetW;
    let h = targetH;
    const [minW, minH] = minHint;
    const [maxW, maxH] = maxHint;

    if (minW > 0)
        w = Math.max(w, minW);
    if (minH > 0)
        h = Math.max(h, minH);
    if (maxW > 0 && maxW < SIZE_HINT_SENTINEL)
        w = Math.min(w, maxW);
    if (maxH > 0 && maxH < SIZE_HINT_SENTINEL)
        h = Math.min(h, maxH);

    return [Math.round(w), Math.round(h)];
}

/**
 * Return true when actual frame dimensions are within `tolerancePx` of target.
 * @param {number} frameWidth
 * @param {number} frameHeight
 * @param {number} targetW
 * @param {number} targetH
 * @param {number} tolerancePx
 * @returns {boolean}
 */
export function isGeometryConverged(frameWidth, frameHeight, targetW, targetH, tolerancePx) {
    return Math.abs(frameWidth - targetW) <= tolerancePx &&
        Math.abs(frameHeight - targetH) <= tolerancePx;
}

/**
 * Return true when both frame and buffer rects have positive finite dimensions,
 * indicating the client has committed an initial surface buffer.
 * @param {number} frameWidth
 * @param {number} frameHeight
 * @param {number} bufferWidth
 * @param {number} bufferHeight
 * @returns {boolean}
 */
export function hasCommittedWindowGeometry(frameWidth, frameHeight, bufferWidth, bufferHeight) {
    return Number.isFinite(frameWidth) && frameWidth > 0 &&
        Number.isFinite(frameHeight) && frameHeight > 0 &&
        Number.isFinite(bufferWidth) && bufferWidth > 0 &&
        Number.isFinite(bufferHeight) && bufferHeight > 0;
}

/**
 * Return true when `Workspace::window-added` should skip handling a window
 * because it has no compositor actor, is grabbed or mid-transition, still has
 * a pending creation record, or arrived before `Display::window-created` on a
 * non-active workspace (actor already attached, but neither registered nor mapped).
 * @param {{
 *   hasActor: boolean,
 *   hasClone: boolean,
 *   isMapped: boolean,
 *   isPendingCreation: boolean,
 *   isStabilizing: boolean,
 *   isResizing: boolean,
 *   isOverviewPending: boolean,
 *   isGrabbed: boolean,
 * }} state
 * @returns {boolean}
 */
export function shouldSkipWorkspaceWindowAdded({
    hasActor,
    hasClone,
    isMapped,
    isPendingCreation,
    isStabilizing,
    isResizing,
    isOverviewPending,
    isGrabbed,
}) {
    return !hasActor ||
        Boolean(isGrabbed) ||
        Boolean(isStabilizing) ||
        Boolean(isResizing) ||
        Boolean(isOverviewPending) ||
        Boolean(isPendingCreation) ||
        (!hasClone && !isMapped);
}
