import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import * as BlurCompat from '../core/blurCompat.js';
import { NiriOverviewEdgeFadeEffect } from '../niri/shaders.js';
import { clamp } from './dropTarget.js';
import {
    computeChromeEdgeFadeParams,
    computeHorizontalEdgeFadeParams,
    resolveAllocatedChromeWidth,
} from './edgeFadeMath.js';
import * as OverviewResize from './overviewResize.js';

function resolveChromeActorWidth(actor, slotWidth) {
    const [minW, natW] = actor.get_preferred_width(-1);
    const width = resolveAllocatedChromeWidth(minW, natW, slotWidth);
    if (width > 0)
        return width;
    return actor.allocation.get_width();
}

/**
 * Manages Workspace._container clip bounds (preserving hover chrome headroom) and
 * per-preview horizontal edge-fade shaders on overflowing Overview strips.
 */
export class StripEdgeEffects {
    constructor(stripState, host) {
        this._state = stripState;
        this._host = host;

        this._edgeFadeEffects = new Map();
        this._previewChromeSignals = new Map();
        this._clipApplied = false;
        this._clipDesired = false;
        this._updatingClip = false;
    }

    setClipDesired(desired) {
        this._clipDesired = Boolean(desired);
    }

    handleHasClipChanged() {
        const container = this._state.workspace?._container;
        const lm = container?.layout_manager;
        if (this._updatingClip || !this._clipDesired || !this._state.workspace)
            return;
        if (container && !container.has_clip &&
            Main.overview.visible &&
            this._host.isPaperStripLayout(lm)) {
            this.applyOverviewClip(container.allocation);
        }
    }

    applyOverviewClip(box) {
        const container = this._state.workspace?._container;
        if (!container || !box)
            return;
        const w = Math.max(0, (box.x2 ?? 0) - (box.x1 ?? 0));
        const h = Math.max(0, (box.y2 ?? 0) - (box.y1 ?? 0));
        if (w <= 0 || h <= 0)
            return;

        const lm = container.layout_manager;
        const samplePreview = lm?._sortedWindows?.[0] ?? null;
        const [topOversize, bottomOversize] = samplePreview ? samplePreview.chromeHeights() : [0, 0];
        const [, bottomOverlap] = samplePreview ? samplePreview.overlapHeights() : [0, 0];

        this._clipDesired = true;
        this._updatingClip = true;
        try {
            container.set_clip(0, -topOversize, w, h + topOversize + bottomOversize + bottomOverlap);
            this._clipApplied = true;
        } finally {
            this._updatingClip = false;
        }
    }

    clearOverviewClip() {
        this._clipDesired = false;
        const container = this._state.getLiveContainer();
        if (this._clipApplied && container) {
            this._updatingClip = true;
            try {
                container.remove_clip();
            } finally {
                this._clipApplied = false;
                this._updatingClip = false;
            }
        } else {
            this._clipApplied = false;
        }
    }

    syncOverviewClip(fallbackBox = null) {
        const container = this._state.workspace?._container;
        const lm = container?.layout_manager;
        if (!container || !lm)
            return;

        if (this._host.isPaperStripLayout(lm) && Main.overview.visible) {
            const alloc = container.allocation;
            const allocW = (alloc?.x2 ?? 0) - (alloc?.x1 ?? 0);
            const allocH = (alloc?.y2 ?? 0) - (alloc?.y1 ?? 0);
            const box = allocW > 0 && allocH > 0 ? alloc : fallbackBox;
            if (box)
                this.applyOverviewClip(box);
        } else {
            this.clearOverviewClip();
        }
    }

    _detachActorEffectRecord(rec) {
        if (rec.destroyId !== 0) {
            const id = rec.destroyId;
            rec.destroyId = 0;
            rec.actor.disconnect(id);
        }
        if (rec.visibleId !== 0) {
            const id = rec.visibleId;
            rec.visibleId = 0;
            rec.actor.disconnect(id);
        }
        if (rec.translationXId !== 0) {
            const id = rec.translationXId;
            rec.translationXId = 0;
            rec.actor.disconnect(id);
        }
        if (rec.effect.get_actor() === rec.actor)
            rec.actor.remove_effect(rec.effect);
    }

    _clearActorEffect(preview, key) {
        const previewEffects = this._edgeFadeEffects.get(preview);
        if (!previewEffects) {
            if (key === 'window')
                BlurCompat.setOverviewBackdropEdgeFade(preview, null);
            return;
        }
        const rec = previewEffects.get(key);
        if (!rec) {
            if (key === 'window')
                BlurCompat.setOverviewBackdropEdgeFade(preview, null);
            return;
        }
        previewEffects.delete(key);
        if (previewEffects.size === 0)
            this._edgeFadeEffects.delete(preview);
        if (key === 'window')
            BlurCompat.setOverviewBackdropEdgeFade(preview, null);
        this._detachActorEffectRecord(rec);
    }

    _applyActorEffect(preview, key, actor, fadeParams) {
        let previewEffects = this._edgeFadeEffects.get(preview);
        let rec = previewEffects?.get(key) ?? null;
        if (rec && rec.actor !== actor) {
            this._clearActorEffect(preview, key);
            previewEffects = this._edgeFadeEffects.get(preview);
            rec = null;
        }

        if (!rec) {
            const effect = new NiriOverviewEdgeFadeEffect();
            actor.add_effect(effect);
            rec = { actor, effect, destroyId: 0, visibleId: 0, translationXId: 0 };
            rec.destroyId = actor.connect('destroy', () => {
                rec.destroyId = 0;
                rec.visibleId = 0;
                rec.translationXId = 0;
                const currentEffects = this._edgeFadeEffects.get(preview);
                if (currentEffects?.get(key) === rec) {
                    currentEffects.delete(key);
                    if (currentEffects.size === 0)
                        this._edgeFadeEffects.delete(preview);
                }
                if (key === 'window')
                    BlurCompat.setOverviewBackdropEdgeFade(preview, null);
            });
            if (key === 'closeButton' || key === 'title') {
                rec.visibleId = actor.connect('notify::visible', () => {
                    if (!actor.visible)
                        this._clearActorEffect(preview, key);
                });
            }
            if (key === 'closeButton') {
                rec.translationXId = actor.connect('notify::translation-x', () => {
                    if (actor.visible)
                        this.syncEdgeFades();
                });
            }
            if (!previewEffects) {
                previewEffects = new Map();
                this._edgeFadeEffects.set(preview, previewEffects);
            }
            previewEffects.set(key, rec);
        }

        rec.effect.setFade(fadeParams);
        if (key === 'window')
            BlurCompat.setOverviewBackdropEdgeFade(preview, fadeParams);
    }

    _clearPreviewChromeSignals(preview) {
        const rec = this._previewChromeSignals.get(preview);
        if (!rec)
            return;
        this._previewChromeSignals.delete(preview);
        if (rec.showChromeId !== 0) {
            const id = rec.showChromeId;
            rec.showChromeId = 0;
            preview.disconnect(id);
        }
        if (rec.destroyId !== 0) {
            const id = rec.destroyId;
            rec.destroyId = 0;
            preview.disconnect(id);
        }
    }

    _clearAllPreviewChromeSignals() {
        for (const preview of [...this._previewChromeSignals.keys()])
            this._clearPreviewChromeSignals(preview);
    }

    _syncPreviewChromeSignals(trackedPreviews) {
        for (const preview of [...this._previewChromeSignals.keys()]) {
            if (!trackedPreviews.has(preview))
                this._clearPreviewChromeSignals(preview);
        }
        for (const preview of trackedPreviews) {
            if (this._previewChromeSignals.has(preview))
                continue;
            const rec = { showChromeId: 0, destroyId: 0 };
            rec.showChromeId = preview.connect('show-chrome', () => this.syncEdgeFades());
            rec.destroyId = preview.connect('destroy', () => {
                rec.showChromeId = 0;
                rec.destroyId = 0;
                this._previewChromeSignals.delete(preview);
                this.clearEdgeFadeForPreview(preview);
            });
            this._previewChromeSignals.set(preview, rec);
        }
    }

    clearEdgeFadeForPreview(preview) {
        BlurCompat.setOverviewBackdropEdgeFade(preview, null);
        const previewEffects = this._edgeFadeEffects.get(preview);
        if (!previewEffects)
            return;
        this._edgeFadeEffects.delete(preview);
        for (const rec of previewEffects.values())
            this._detachActorEffectRecord(rec);
    }

    clearAllEdgeFades() {
        this._clearAllPreviewChromeSignals();
        for (const preview of [...this._edgeFadeEffects.keys()])
            this.clearEdgeFadeForPreview(preview);
    }

    syncEdgeFades(slots = null) {
        const lm = this._state.workspace?._container?.layout_manager;
        if (Settings.prefs?.overview_edge_fade === false ||
            !Main.overview.visible ||
            !this._host.isPaperStripLayout(lm) ||
            this._state.virtualColumns.length === 0 ||
            this._state.area.width <= 1) {
            this.clearAllEdgeFades();
            return;
        }

        const stateAdjValue = lm?._stateAdjustment?.value ?? 1.0;
        const fadeStrength = clamp((stateAdjValue - 0.15) / 0.85, 0, 1);
        if (fadeStrength <= 0.01) {
            this.clearAllEdgeFades();
            return;
        }

        const firstCol = this._state.virtualColumns[0];
        const lastCol = this._state.virtualColumns[this._state.virtualColumns.length - 1];
        let firstX = firstCol.x;
        let lastRight = lastCol.x + lastCol.width;
        for (const item of firstCol.windows) {
            const ox = this._state.windowOffsets.get(item.metaWindow)?.x ?? 0;
            firstX = Math.min(firstX, item.x + ox);
        }
        for (const item of lastCol.windows) {
            const ox = this._state.windowOffsets.get(item.metaWindow)?.x ?? 0;
            lastRight = Math.max(lastRight, item.x + ox + item.width);
        }

        const cardLeft = this._state.area.x;
        const cardRight = this._state.area.x + this._state.area.width;
        const stripScreenLeft = this._state.originX + (firstX - this._state.scrollX) * this._state.scale;
        const stripScreenRight = this._state.originX + (lastRight - this._state.scrollX) * this._state.scale;
        const hasLeftOverflow = stripScreenLeft < cardLeft - 1.5;
        const hasRightOverflow = stripScreenRight > cardRight + 1.5;

        if (!hasLeftOverflow && !hasRightOverflow) {
            this.clearAllEdgeFades();
            return;
        }

        const activeSlots = slots ?? lm._windowSlots;
        if (!Array.isArray(activeSlots) || activeSlots.length === 0) {
            this.clearAllEdgeFades();
            return;
        }

        const slotByPreview = new Map();
        for (const slot of activeSlots) {
            const [sx, , sw, , preview] = slot;
            if (preview)
                slotByPreview.set(preview, { x: sx, w: sw });
        }

        const scaleFactor = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const fadePx = clamp(this._state.area.width * 0.08, 40 * scaleFactor, 110 * scaleFactor);
        const activeDrag = this._host.getActiveDrag();
        const trackedPreviews = new Set();
        const activePreviews = new Set();

        for (const col of this._state.virtualColumns) {
            for (const entry of col.windows) {
                const preview = entry.preview;
                if (!preview || activeDrag?.preview === preview)
                    continue;
                if (OverviewResize.isResizingPreview(preview))
                    continue;
                const slot = slotByPreview.get(preview);
                if (!slot || slot.w <= 1)
                    continue;
                // Keep chrome coherent with window_container when live BMS dynamic blur blocks fading.
                if (BlurCompat.hasLiveDynamicBlur(entry.metaWindow))
                    continue;

                trackedPreviews.add(preview);
                const slotLeft = slot.x;
                const slotW = slot.w;
                let hasAnyFade = false;

                const windowTarget = preview.window_container ?? preview;
                const windowFade = windowTarget
                    ? computeHorizontalEdgeFadeParams({
                        left: slotLeft,
                        width: slotW,
                        cardLeft,
                        cardRight,
                        fadePx,
                        hasLeftOverflow,
                        hasRightOverflow,
                        strength: fadeStrength,
                    })
                    : null;
                if (windowFade) {
                    this._applyActorEffect(preview, 'window', windowTarget, windowFade);
                    hasAnyFade = true;
                } else {
                    this._clearActorEffect(preview, 'window');
                }

                const iconActor = preview._icon;
                const iconFade = iconActor && iconActor.visible
                    ? computeChromeEdgeFadeParams({
                        kind: 'icon',
                        slotLeft,
                        slotWidth: slotW,
                        actorWidth: resolveChromeActorWidth(iconActor, slotW),
                        scaleX: iconActor.scale_x,
                        cardLeft,
                        cardRight,
                        fadePx,
                        hasLeftOverflow,
                        hasRightOverflow,
                        strength: fadeStrength,
                    })
                    : null;
                if (iconFade) {
                    this._applyActorEffect(preview, 'icon', iconActor, iconFade);
                    hasAnyFade = true;
                } else {
                    this._clearActorEffect(preview, 'icon');
                }

                const closeActor = preview._closeButton;
                const closeFade = closeActor && closeActor.visible
                    ? computeChromeEdgeFadeParams({
                        kind: 'closeButton',
                        slotLeft,
                        slotWidth: slotW,
                        actorWidth: resolveChromeActorWidth(closeActor, slotW),
                        closeButtonSide: preview._closeButtonSide === St.Side.LEFT ? 'left' : 'right',
                        translationX: closeActor.translation_x,
                        cardLeft,
                        cardRight,
                        fadePx,
                        hasLeftOverflow,
                        hasRightOverflow,
                        strength: fadeStrength,
                    })
                    : null;
                if (closeFade) {
                    this._applyActorEffect(preview, 'closeButton', closeActor, closeFade);
                    hasAnyFade = true;
                } else {
                    this._clearActorEffect(preview, 'closeButton');
                }

                const titleActor = preview._title;
                const titleFade = titleActor && titleActor.visible
                    ? computeChromeEdgeFadeParams({
                        kind: 'title',
                        slotLeft,
                        slotWidth: slotW,
                        actorWidth: resolveChromeActorWidth(titleActor, slotW),
                        cardLeft,
                        cardRight,
                        fadePx,
                        hasLeftOverflow,
                        hasRightOverflow,
                        strength: fadeStrength,
                    })
                    : null;
                if (titleFade) {
                    this._applyActorEffect(preview, 'title', titleActor, titleFade);
                    hasAnyFade = true;
                } else {
                    this._clearActorEffect(preview, 'title');
                }

                if (hasAnyFade)
                    activePreviews.add(preview);
            }
        }

        this._syncPreviewChromeSignals(trackedPreviews);
        for (const preview of [...this._edgeFadeEffects.keys()]) {
            if (!activePreviews.has(preview))
                this.clearEdgeFadeForPreview(preview);
        }
    }

    destroy() {
        this.clearAllEdgeFades();
        this.clearOverviewClip();
    }
}
