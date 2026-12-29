import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import * as BlurCompat from '../core/blurCompat.js';
import { NiriOverviewEdgeFadeEffect } from '../niri/shaders.js';
import { clamp } from './dropTarget.js';
import * as OverviewResize from './overviewResize.js';

/**
 * Manages Workspace._container clip bounds (preserving hover chrome headroom) and
 * per-preview horizontal edge-fade shaders on overflowing Overview strips.
 */
export class StripEdgeEffects {
    constructor(stripState, host) {
        this._state = stripState;
        this._host = host;

        this._edgeFadeEffects = new Map();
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

    clearEdgeFadeForPreview(preview) {
        BlurCompat.setOverviewBackdropEdgeFade(preview, null);
        const rec = this._edgeFadeEffects.get(preview);
        if (!rec)
            return;
        this._edgeFadeEffects.delete(preview);

        if (rec.destroyId !== 0 && rec.target) {
            const destroyId = rec.destroyId;
            rec.destroyId = 0;
            rec.target.disconnect(destroyId);
        }
        if (rec.target && rec.effect && rec.effect.get_actor() === rec.target)
            rec.target.remove_effect(rec.effect);
    }

    clearAllEdgeFades() {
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

                const slotLeft = slot.x;
                const slotRight = slot.x + slot.w;
                const intersectsCard = slotRight > cardLeft + 0.5 && slotLeft < cardRight - 0.5;
                if (!intersectsCard)
                    continue;

                const inLeftFade = hasLeftOverflow && slotLeft < cardLeft + fadePx;
                const inRightFade = hasRightOverflow && slotRight > cardRight - fadePx;
                if (!inLeftFade && !inRightFade)
                    continue;
                if (BlurCompat.hasLiveDynamicBlur(entry.metaWindow))
                    continue;

                const target = preview.window_container ?? preview;
                if (!target)
                    continue;

                let rec = this._edgeFadeEffects.get(preview);
                if (rec && rec.target !== target) {
                    this.clearEdgeFadeForPreview(preview);
                    rec = null;
                }
                if (!rec) {
                    const effect = new NiriOverviewEdgeFadeEffect();
                    target.add_effect(effect);
                    const destroyId = target.connect('destroy', () => {
                        const current = this._edgeFadeEffects.get(preview);
                        if (current && current.target === target) {
                            current.destroyId = 0;
                            this._edgeFadeEffects.delete(preview);
                        }
                    });
                    rec = { target, effect, destroyId };
                    this._edgeFadeEffects.set(preview, rec);
                }

                const fadeParams = {
                    leftStart: (cardLeft - slotLeft) / slot.w,
                    leftEnd: (cardLeft + fadePx - slotLeft) / slot.w,
                    rightStart: (cardRight - fadePx - slotLeft) / slot.w,
                    rightEnd: (cardRight - slotLeft) / slot.w,
                    leftActive: inLeftFade,
                    rightActive: inRightFade,
                    strength: fadeStrength,
                };
                rec.effect.setFade(fadeParams);
                BlurCompat.setOverviewBackdropEdgeFade(preview, fadeParams);
                activePreviews.add(preview);
            }
        }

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
