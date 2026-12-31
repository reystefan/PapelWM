import Clutter from 'gi://Clutter';

import { computePrevSnapshotOpacity, computeScaledCsdTransform } from './resizeMath.js';

/**
 * Create the GNOME Shell 51-style resize visual backend.
 *
 * Renders the transition inside `ctx.overlay` using one initial immutable
 * snapshot (`prevSnapshot`) above one live `Clutter.Clone` (`nextClone`),
 * matching GNOME Shell's `_prepareAnimationInfo` / `_sizeChangedWindow`
 * cross-scale technique while driven by PapelWM's `NiriMotionDriver` springs:
 * - Zero custom shaders, zero `Clutter.ShaderEffect`, zero per-frame FBOs.
 * - Keeps `nextClone` at `opacity: 1` behind `prevSnapshot` (`opacity: 255`)
 *   while waiting for the first Wayland commit so Mutter 51 continues issuing
 *   `wl_surface.frame` callbacks.
 * - Omits `actor.freeze()` / `thaw()` because the real `Meta.WindowActor` is
 *   already hidden behind the opaque snapshot, letting `actor::damaged` signal
 *   immediately without deferring surface flush to the spring launch frame.
 *
 * @returns {import('./resizeSession.js').ResizeBackend}
 */
export function createGnomeResizeBackend() {
    return {
        id: 'gnome',

        create(ctx) {
            // Allow CSD shadows to scale smoothly without hard pops at overlay bounds
            ctx.overlay.clip_to_allocation = false;

            const nextClone = new Clutter.Clone({
                source: ctx.actor,
                reactive: false,
                // Keep opacity non-zero so Clutter paints the clone on every frame and
                // Mutter continues issuing wl_surface.frame callbacks during commit wait
                opacity: 1,
            });
            nextClone.set_pivot_point(0, 0);
            nextClone.set_position(ctx.nextCsdOffsetX, ctx.nextCsdOffsetY);
            nextClone.set_size(ctx.nextBufW, ctx.nextBufH);

            ctx.prevSnapshot.set_pivot_point(0, 0);
            ctx.prevSnapshot.set_position(ctx.prevCsdOffsetX, ctx.prevCsdOffsetY);
            ctx.prevSnapshot.set_size(ctx.prevBufW, ctx.prevBufH);
            ctx.prevSnapshot.set_scale(1.0, 1.0);
            ctx.prevSnapshot.opacity = 255;

            // Preserve any floating BlurCompat backdrop already inserted at index 0
            ctx.overlay.add_child(nextClone);
            ctx.overlay.add_child(ctx.prevSnapshot);

            ctx.backendState = {
                nextClone,
                prevSnapshot: ctx.prevSnapshot,
                prevFadeStartOpacity: 255,
                fadeStartProgress: 0.0,
            };
        },

        onBufferReady(ctx) {
            const backendState = ctx.backendState;
            if (!backendState || ctx.overlayDestroyed)
                return;

            backendState.nextClone.set_size(ctx.nextBufW, ctx.nextBufH);
            backendState.nextClone.opacity = 255;
            backendState.fadeStartProgress = Math.max(0.0, Math.min(1.0, ctx.lastClampedProgress));
            this.update(ctx, ctx.curW, ctx.curH, ctx.lastClampedProgress);
        },

        onBufferUpdated(ctx) {
            const backendState = ctx.backendState;
            if (!backendState || ctx.overlayDestroyed)
                return;

            backendState.nextClone.set_size(ctx.nextBufW, ctx.nextBufH);
            this.update(ctx, ctx.curW, ctx.curH, ctx.lastClampedProgress);
        },

        onRetarget(ctx) {
            const backendState = ctx.backendState;
            if (!backendState || ctx.overlayDestroyed)
                return;

            if (ctx.prevSnapshot && ctx.prevSnapshot !== backendState.prevSnapshot) {
                const oldSnapshot = backendState.prevSnapshot;
                const newSnapshot = ctx.prevSnapshot;
                newSnapshot.set_pivot_point(0, 0);
                newSnapshot.set_position(ctx.prevCsdOffsetX, ctx.prevCsdOffsetY);
                newSnapshot.set_size(ctx.prevBufW, ctx.prevBufH);
                newSnapshot.opacity = 255;
                ctx.overlay.insert_child_above(newSnapshot, backendState.nextClone);
                if (oldSnapshot && oldSnapshot.get_parent() === ctx.overlay)
                    ctx.overlay.remove_child(oldSnapshot);
                if (oldSnapshot)
                    oldSnapshot.destroy();
                backendState.prevSnapshot = newSnapshot;
            }

            if (ctx.retargetCommitPending) {
                backendState.prevFadeStartOpacity = 255;
                backendState.fadeStartProgress = 0.0;
                // Immediately scale the fresh snapshot to (curW, curH) on Frame 0
                this.update(ctx, ctx.curW, ctx.curH, 0.0);
            } else if (ctx.springsStarted || ctx.newBufferReady) {
                const remainingOpacity = Math.min(
                    backendState.prevFadeStartOpacity,
                    backendState.prevSnapshot.opacity
                );
                backendState.prevFadeStartOpacity = remainingOpacity;
                backendState.prevSnapshot.opacity = remainingOpacity;
                backendState.fadeStartProgress = 0.0;
                backendState.nextClone.opacity = 255;
            } else {
                backendState.prevFadeStartOpacity = 255;
                backendState.fadeStartProgress = 0.0;
                backendState.prevSnapshot.opacity = 255;
                backendState.nextClone.opacity = 1;
            }
        },

        update(ctx, curW, curH, clampedProgress) {
            const backendState = ctx.backendState;
            if (!backendState || ctx.overlayDestroyed)
                return;

            const { nextClone, prevSnapshot } = backendState;
            if (!ctx.newBufferReady) {
                prevSnapshot.set_position(ctx.prevCsdOffsetX, ctx.prevCsdOffsetY);
                prevSnapshot.set_scale(1.0, 1.0);
                prevSnapshot.opacity = 255;
                nextClone.opacity = 1;
                return;
            }

            if (ctx.retargetCommitPending) {
                // Keep scaling the recaptured snapshot smoothly at full opacity while
                // the spring runs at C1 velocity and nextClone waits for the new commit.
                const prevT = computeScaledCsdTransform(
                    curW,
                    curH,
                    ctx.prevFrameW,
                    ctx.prevFrameH,
                    ctx.prevCsdOffsetX,
                    ctx.prevCsdOffsetY
                );
                prevSnapshot.set_scale(prevT.scaleX, prevT.scaleY);
                prevSnapshot.set_position(prevT.x, prevT.y);
                prevSnapshot.opacity = 255;
                nextClone.opacity = 1;
                return;
            }

            const nextT = computeScaledCsdTransform(
                curW,
                curH,
                ctx.nextFrameW,
                ctx.nextFrameH,
                ctx.nextCsdOffsetX,
                ctx.nextCsdOffsetY
            );
            nextClone.set_scale(nextT.scaleX, nextT.scaleY);
            nextClone.set_position(nextT.x, nextT.y);
            nextClone.opacity = 255;

            if (backendState.prevFadeStartOpacity <= 0) {
                prevSnapshot.opacity = 0;
                return;
            }

            const prevT = computeScaledCsdTransform(
                curW,
                curH,
                ctx.prevFrameW,
                ctx.prevFrameH,
                ctx.prevCsdOffsetX,
                ctx.prevCsdOffsetY
            );
            prevSnapshot.set_scale(prevT.scaleX, prevT.scaleY);
            prevSnapshot.set_position(prevT.x, prevT.y);
            const nextOpacity = computePrevSnapshotOpacity(
                clampedProgress,
                backendState.prevFadeStartOpacity,
                prevSnapshot.opacity,
                backendState.fadeStartProgress
            );
            prevSnapshot.opacity = nextOpacity;
            if (nextOpacity <= 0)
                backendState.prevFadeStartOpacity = 0;
        },

        destroy(ctx) {
            const backendState = ctx.backendState;
            if (!backendState)
                return;

            if (!ctx.overlayDestroyed && backendState.nextClone)
                backendState.nextClone.source = null;
            ctx.backendState = null;
        },
    };
}
