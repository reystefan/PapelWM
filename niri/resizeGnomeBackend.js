import Clutter from 'gi://Clutter';

import { computeScaledCsdTransform } from './resizeMath.js';

function freezeActor(backendState, actor) {
    if (!backendState.frozen && actor && !actor.is_destroyed()) {
        actor.freeze();
        backendState.frozen = true;
    }
}

function thawActor(backendState, actor) {
    if (!backendState.frozen)
        return;
    backendState.frozen = false;
    if (actor && !actor.is_destroyed())
        actor.thaw();
}

/**
 * Create the GNOME Shell 51-style resize visual backend.
 *
 * Renders the transition inside `ctx.overlay` using one initial immutable
 * snapshot (`prevSnapshot`) above one live `Clutter.Clone` (`nextClone`),
 * matching GNOME Shell's `_prepareAnimationInfo` / `_sizeChangedWindow`
 * cross-scale technique while driven by PapelWM's `NiriMotionDriver` springs:
 * - Zero custom shaders, zero `Clutter.ShaderEffect`, zero per-frame FBOs.
 * - Keeps `nextClone` at `opacity: 1` behind `prevSnapshot` while waiting for
 *   the first Wayland commit so Mutter 51 continues delivering `wl_surface.frame`.
 * - Enforces a strict balanced `freeze()` / `thaw()` invariant across all exit paths.
 *
 * @returns {import('./manualResize.js').ResizeBackend}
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

            const backendState = {
                nextClone,
                prevSnapshot: ctx.prevSnapshot,
                frozen: false,
                keepNextVisible: false,
            };
            ctx.backendState = backendState;

            freezeActor(backendState, ctx.actor);
        },

        onBufferReady(ctx) {
            const backendState = ctx.backendState;
            if (!backendState || ctx.overlayDestroyed)
                return;

            thawActor(backendState, ctx.actor);
            backendState.nextClone.set_size(ctx.nextBufW, ctx.nextBufH);
            backendState.nextClone.opacity = 255;
            this.update(ctx, ctx.curW, ctx.curH, ctx.lastClampedProgress);
        },

        onBufferUpdated(ctx) {
            const backendState = ctx.backendState;
            if (!backendState || ctx.overlayDestroyed)
                return;

            thawActor(backendState, ctx.actor);
            backendState.nextClone.set_size(ctx.nextBufW, ctx.nextBufH);
            this.update(ctx, ctx.curW, ctx.curH, ctx.lastClampedProgress);
        },

        onRetarget(ctx) {
            const backendState = ctx.backendState;
            if (!backendState || ctx.overlayDestroyed)
                return;

            if (ctx.springsStarted) {
                backendState.keepNextVisible = true;
                thawActor(backendState, ctx.actor);
                backendState.prevSnapshot.opacity = 0;
                backendState.nextClone.opacity = 255;
            } else {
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

            if (backendState.keepNextVisible) {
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
            const p = Math.max(0.0, Math.min(1.0, clampedProgress));
            prevSnapshot.opacity = Math.round((1.0 - p) * 255);
        },

        destroy(ctx) {
            const backendState = ctx.backendState;
            if (!backendState)
                return;

            thawActor(backendState, ctx.actor);
            if (!ctx.overlayDestroyed && backendState.nextClone)
                backendState.nextClone.source = null;
            ctx.backendState = null;
        },
    };
}
