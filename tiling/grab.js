import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import * as Utils from '../core/utils.js';
import { DispatcherMode } from '../core/utils.js';
import { Easer, getAuxAnimationTime } from '../core/easer.js';
import * as PointerWarp from '../core/pointerWarp.js';
import * as WindowState from '../core/windowState.js';
import {
    sameDndTarget,
    computeDndZone,
    computeDragDrift,
    resolveFloatingDropFrame,
} from './grabMath.js';
import {
    getVirtualKeyboard,
    sendMutterGrabEscape,
    resetGrabActor,
    trackEndEase,
    consumeEndEase,
    scheduleGrabLater,
    scheduleWindowActivation,
    cancelPendingGrabCleanups,
    applyTiledDropGeometry,
    scheduleMutterGrabCancel,
    disableGrabDrop,
} from './grabDrop.js';
import * as Tiling from './tiling.js';
import * as Navigator from './navigator.js';
import * as Scratch from './scratch.js';
import * as Gestures from '../shell/gestures.js';

export { getVirtualKeyboard };
export let grabbed = false;

/**
 * Sets the cursor type to Grabbing or Default.
 */
function setCursorGrabbing(cursorType) {
    global.stage.set_cursor_type(cursorType ? Clutter.CursorType.GRABBING : Clutter.CursorType.DEFAULT);
}

let dragDriftTimeout;
let activeMoveGrab = null;

export function abortActiveGrab() {
    if (activeMoveGrab)
        activeMoveGrab.abort();
}

export function disable() {
    abortActiveGrab();
    disableGrabDrop();
    grabbed = null;
    Utils.timeout_remove(dragDriftTimeout);
    dragDriftTimeout = null;
}

export class MoveGrab {
    constructor(metaWindow, type, space) {
        this.window = metaWindow;
        this.type = type;
        this.signals = new Utils.Signals();

        this.dragDriftPx = 12;

        this.initialSpace = space || Tiling.spaces.spaceOfWindow(metaWindow);
        this.zoneActors = new Set();
        this._animatedSpaces = new Set();

        // save whether this was tiled window at start of grab
        this.wasTiled = Boolean(this.initialSpace &&
            !(this.initialSpace.isFloating(metaWindow) ||
                Scratch.isScratchWindow(metaWindow)));
        const pos = this.wasTiled ? this.initialSpace.positionOf(metaWindow) : null;
        this._initialPos = pos ? [pos[0], pos[1]] : null;
        this._initialWasSingleInColumn = Boolean(pos && this.initialSpace[pos[0]]?.length === 1);

        this.dndTargets = [];
        this.dndTarget = null;
        this._mutterGrabActive = false;
    }

    _resolveSpaceAtPoint(gx, gy) {
        const monitor = PointerWarp.monitorAtPoint(gx, gy);
        if (!monitor)
            return null;
        const space = Tiling.spaces?.monitors?.get(monitor) ?? null;
        return space?.monitor ? space : null;
    }

    _startAnimateSpace(space) {
        if (!space?.monitor || !space.background)
            return;
        space.startAnimate();
        this._animatedSpaces.add(space);
    }

    _finishAnimatedSpaces(extraSpaces = []) {
        const spaces = new Set(this._animatedSpaces);
        this._animatedSpaces.clear();
        for (const visibleSpace of Tiling.spaces?.monitors?.values() ?? []) {
            if (visibleSpace)
                spaces.add(visibleSpace);
        }
        for (const extra of extraSpaces) {
            if (extra)
                spaces.add(extra);
        }
        for (const space of spaces) {
            if (space.signals && space.monitor)
                space.moveDone();
        }
    }

    _clearZoneTargets() {
        for (const target of this.dndTargets) {
            if (target?.space?.signals && !target.space.selectedWindow?.fullscreen)
                target.space.showSelection();
        }
        for (const zoneActor of [...this.zoneActors]) {
            this.zoneActors.delete(zoneActor);
            Easer.removeEase(zoneActor);
            zoneActor.destroy();
        }
        this.zoneActors.clear();
        this.dndTargets = [];
        this.dndTarget = null;
    }

    begin({ center } = {}) {
        this.center = center;
        if (grabbed || !this.initialSpace?.monitor || !this.window?.clone)
            return;

        cancelPendingGrabCleanups(this.window);
        activeMoveGrab = this;
        grabbed = true;
        this._mutterGrabActive = true;
        setCursorGrabbing(true);
        this.dispatcher = new Navigator.getActionDispatcher(DispatcherMode.POINTER);
        this.actor = this.dispatcher.actor;

        let metaWindow = this.window;
        let actor = metaWindow.get_compositor_private();
        let clone = metaWindow.clone;
        let space = this.initialSpace;
        let frame = metaWindow.get_frame_rect();

        this.initialY = clone.targetY;
        Easer.removeEase(clone);
        clone.opacity = 255;
        if (actor && !actor.is_destroyed())
            actor.opacity = 255;
        let [gx, gy] = PointerWarp.getPointerCoords();

        const clampPivot = v => Math.max(0, Math.min(1, v));
        let px = actor.width > 0 ? clampPivot((gx - actor.x) / actor.width) : 0.5;
        let py = actor.height > 0 ? clampPivot((gy - actor.y) / actor.height) : 0.5;
        actor.set_pivot_point(px, py);

        let [x, y] = space.globalToScroll(gx, gy);
        if (clone.get_parent() === this.initialSpace.cloneContainer) {
            this.pointerOffset = [x - clone.x, y - clone.y];
            px = clone.width > 0 ? clampPivot((x - clone.x) / clone.width) : 0.5;
            py = clone.height > 0 ? clampPivot((y - clone.y) / clone.height) : 0.5;
        } else {
            this.pointerOffset = [gx - frame.x, gy - frame.y];
            clone.x = frame.x;
            clone.y = frame.y;
            px = clone.width > 0 ? clampPivot((gx - clone.x) / clone.width) : 0.5;
            py = clone.height > 0 ? clampPivot((gy - clone.y) / clone.height) : 0.5;
        }
        !center && clone.set_pivot_point(px, py);
        center && clone.set_pivot_point(0, 0);

        this.signals.connect(this.actor, "button-release-event", this.end.bind(this));
        this.signals.connect(this.actor, "touch-event", (act, evt) => {
            if (evt.type() === Clutter.EventType.TOUCH_END) {
                this.end();
            } else {
                this.motion(act, evt);
            }
        });
        this.signals.connect(this.actor, "motion-event", this.motion.bind(this));
        this.signals.connect(this.actor, "captured-event", (_actor, event) => {
            if (event.type() === Clutter.EventType.KEY_PRESS &&
                event.get_key_symbol() === Clutter.KEY_Escape) {
                this.abort();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this.signals.connect(global.display, "window-entered-monitor",
            (_display, _monitorIndex, w) => {
                if (w === this.window)
                    this.beginDnD();
            }
        );
        this.signals.connect(global.display, "grab-op-end", (_display, w) => {
            if (w === this.window) {
                this._mutterGrabActive = false;
            }
        });

        this.scrollAnchor = x;
        this._startAnimateSpace(space);
        // Make sure the window actor is visible
        Navigator.getNavigator();
        Tiling.animateWindow(metaWindow);
        Easer.removeEase(space.cloneContainer);
    }

    beginDnD({ center } = {}) {
        if (this.dnd) {
            return;
        }

        this.center = center;
        this.dnd = true;
        const minimaps = Navigator.getNavigator().minimaps;
        for (const [k, m] of [...minimaps.entries()]) {
            if (typeof m === 'number') {
                Utils.timeout_remove(m);
                minimaps.delete(k);
            } else {
                m.hide();
            }
        }
        setCursorGrabbing(true);
        let metaWindow = this.window;
        let clone = metaWindow.clone;
        let space = this.initialSpace;

        let [gx, gy] = global.get_pointer();
        let point = {};
        if (center) {
            point = space.cloneContainer.apply_relative_transform_to_point(
                global.stage, new Graphene.Point3D({ x: Math.round(clone.x), y: Math.round(clone.y) }));
        } else {
            // For some reason the above isn't smooth when DnD is triggered from dragging
            let [dx, dy] = this.pointerOffset;
            point.x = gx - dx;
            point.y = gy - dy;
        }

        let i = space.indexOf(metaWindow);
        let single = i !== -1 && space[i].length === 1;
        space.removeWindow(metaWindow);

        // Animate all visible monitor spaces so real WindowActors on other monitors
        // stay hidden and every monitor can receive and clean up drop previews.
        this._startAnimateSpace(space);
        for (const visibleSpace of Tiling.spaces?.monitors?.values() ?? []) {
            this._startAnimateSpace(visibleSpace);
        }

        Utils.actor_reparent(clone, Main.uiGroup);
        Tiling.animateWindow(metaWindow);
        clone.x = Math.round(point.x);
        clone.y = Math.round(point.y);
        let newScale = clone.scale_x * space.actor.scale_x;
        clone.set_scale(newScale, newScale);

        let params = { time: getAuxAnimationTime(), scale_x: 0.5, scale_y: 0.5, opacity: 240 };
        if (center) {
            this.pointerOffset = [0, 0];
            clone.set_pivot_point(0, 0);
            params.x = gx;
            params.y = gy;
        }

        Easer.addEase(clone, params);

        this.signals.connect(global.stage, "button-press-event", this.end.bind(this));

        const pointerSpace = this._resolveSpaceAtPoint(gx, gy);
        const onSame = pointerSpace === space;

        let [x] = space.globalToViewport(gx, gy);
        if (!this.center && onSame && single && space[i]) {
            Tiling.move_to(space, space[i][0], { x: x + Settings.prefs.window_gap / 2 });
        } else if (!this.center && onSame && single && space[i - 1]) {
            Tiling.move_to(space, space[i - 1][0], { x: x - space[i - 1][0].clone.width - Settings.prefs.window_gap / 2 });
        } else if (!this.center && onSame && space.length === 0) {
            Easer.removeEase(space.cloneContainer);
            space.targetX = x;
            space.cloneContainer.x = x;
        }

        if (pointerSpace) {
            const [sx, sy] = pointerSpace.globalToScroll(gx, gy, { useTarget: true });
            this.selectDndZone(pointerSpace, sx, sy, single && onSame);
        } else {
            this.activateDndTarget(null);
        }
    }

    /** x,y in scroll coordinates */
    selectDndZone(space, x, y, initial = false) {
        if (!space?.monitor)
            return;

        const columns = [...space].map(column => column.map(metaWindow => ({
            targetX: metaWindow.clone.targetX,
            targetY: metaWindow.clone.targetY,
            width: metaWindow.clone.width,
            height: metaWindow.clone.height,
        })));
        const zone = computeDndZone({
            columns,
            x,
            y,
            gap: Settings.prefs.window_gap,
            spaceWidth: space.width,
            spaceHeight: space.height,
            workArea: space.workArea(),
            scrollX: space.targetX,
            topInset: space.hasTopBar ? Main.layoutManager.panelBox.height : 0,
        });
        const target = zone ? { ...zone, space } : null;

        if (!sameDndTarget(target, this.dndTarget)) {
            this.activateDndTarget(target, initial);
        }
    }

    _dragDrfit(space, drift) {
        if (!space || !drift)
            return;
        // only drift if there is at least one tiled window
        if (space.getWindows().filter(w => Tiling.isTiled(w)).length <= 0) {
            return;
        }

        Utils.timeout_remove(dragDriftTimeout);
        dragDriftTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1, () => {
            const [px, py] = global.get_pointer();
            const currentMonitor = PointerWarp.monitorAtPoint(px, py);
            if (!drift.isInEdge(px, currentMonitor) || !space.signals ||
                space !== Tiling?.spaces?.activeSpace) {
                dragDriftTimeout = null;
                return GLib.SOURCE_REMOVE;
            }
            Gestures.update(space, drift.dx, 1);
            return GLib.SOURCE_CONTINUE;
        });
    }

    motion(_actor, event) {
        const metaWindow = this.window;
        let [gx, gy] = global.get_pointer();

        if (event.type() === Clutter.EventType.TOUCH_UPDATE) {
            [gx, gy] = event.get_coords();
            // We update global pointer to match touch event
            PointerWarp.warpPointer(gx, gy, false);
        }

        const monitor = PointerWarp.monitorAtPoint(gx, gy);
        const pointerSpace = monitor ? (Tiling.spaces?.monitors?.get(monitor) ?? null) : null;
        const driftSpace = this.dnd
            ? pointerSpace
            : (monitor === this.initialSpace.monitor ? this.initialSpace : null);
        const drift = computeDragDrift({
            gx,
            monitor,
            dragDriftPx: this.dragDriftPx,
            driftSpeed: Settings.prefs.drag_drift_speed,
        });
        if (drift && driftSpace) {
            this._dragDrfit(driftSpace, drift);
        }

        let [dx, dy] = this.pointerOffset;
        const clone = metaWindow?.clone;

        // check if window and clone exists
        if (!clone) {
            this.end();
            return;
        }

        let tx = clone.get_transition('x');
        let ty = clone.get_transition('y');

        if (this.dnd) {
            if (tx)
                tx.set_to(gx - dx);
            else
                clone.x = gx - dx;

            if (ty)
                ty.set_to(gy - dy);
            else
                clone.y = gy - dy;

            if (pointerSpace?.monitor) {
                if (!this._animatedSpaces.has(pointerSpace))
                    this._startAnimateSpace(pointerSpace);
                const [sx, sy] = pointerSpace.globalToScroll(gx, gy, { useTarget: true });
                this.selectDndZone(pointerSpace, sx, sy);
            } else {
                this.activateDndTarget(null);
            }
            return;
        }

        if (monitor && monitor !== this.initialSpace.monitor) {
            this.beginDnD();
            return;
        }

        if (event.get_state() & Clutter.ModifierType.CONTROL_MASK) {
            // NB: only works in wayland
            this.beginDnD();
            return;
        }

        const space = this.initialSpace;
        let [x, y] = space.globalToViewport(gx, gy);
        space.targetX = x - this.scrollAnchor;
        space.cloneContainer.x = space.targetX;

        clone.y = y - dy;

        const threshold = 300;
        dy = Math.min(threshold, Math.abs(clone.y - this.initialY));
        let s = 1 - Math.pow(dy / 500, 3);
        let actor = metaWindow.get_compositor_private();
        actor.set_scale(s, s);
        clone.set_scale(s, s);

        if (dy >= threshold) {
            this.beginDnD();
        }
    }

    abort() {
        if (activeMoveGrab === this) {
            activeMoveGrab = null;
        }
        grabbed = null;
        Utils.timeout_remove(dragDriftTimeout);
        dragDriftTimeout = null;
        const needsMutterGrabCancel = this._mutterGrabActive;
        this._mutterGrabActive = false;

        if (this.signals) {
            this.signals.destroy();
            this.signals = null;
        }

        const metaWindow = this.window;
        const initialSpace = this.initialSpace;
        this._clearZoneTargets();

        if (metaWindow) {
            const actor = metaWindow.get_compositor_private();
            const clone = metaWindow.clone;
            if (clone) {
                Easer.removeEase(clone);
                resetGrabActor(clone);
            }
            if (actor && !actor.is_destroyed()) {
                Easer.removeEase(actor);
                resetGrabActor(actor);
            }

            if (this.dnd && !WindowState.isUnmanaging(metaWindow) &&
                actor && initialSpace?.signals && initialSpace.monitor) {
                if (this.wasTiled) {
                    if (initialSpace.workspace && metaWindow.get_workspace() !== initialSpace.workspace)
                        metaWindow.change_workspace(initialSpace.workspace);
                    if (metaWindow.get_monitor() !== initialSpace.monitor.index)
                        metaWindow.move_to_monitor(initialSpace.monitor.index);
                    delete metaWindow._clampedLayoutSize;

                    if (initialSpace.indexOf(metaWindow) === -1) {
                        const col = Math.max(0, Math.min(this._initialPos?.[0] ?? initialSpace.length, initialSpace.length));
                        if (!this._initialWasSingleInColumn && this._initialPos && initialSpace[col]) {
                            const row = Math.max(0, Math.min(this._initialPos[1], initialSpace[col].length));
                            initialSpace.addWindow(metaWindow, col, row);
                        } else {
                            initialSpace.addWindow(metaWindow, col);
                        }
                    }
                    initialSpace.selectedWindow = metaWindow;
                    initialSpace.layout(false);
                } else if (Scratch.isScratchWindow(metaWindow)) {
                    if (clone)
                        Utils.actor_remove_parent(clone);
                    Tiling.showWindow(metaWindow);
                } else if (!initialSpace.isFloating(metaWindow)) {
                    initialSpace.addFloating(metaWindow);
                    Tiling.showWindow(metaWindow);
                }
            }

            WindowState.setEndingGrab(metaWindow, false);
        }

        this.window = null;
        Tiling.setInGrab(false);
        if (this.dispatcher) {
            Navigator.dismissDispatcher(DispatcherMode.POINTER);
            this.dispatcher = null;
        }
        setCursorGrabbing(false);
        this._finishAnimatedSpaces([initialSpace]);

        if (needsMutterGrabCancel) {
            sendMutterGrabEscape();
        }
    }

    end() {
        if (activeMoveGrab === this) {
            activeMoveGrab = null;
        }
        grabbed = null;
        Utils.timeout_remove(dragDriftTimeout);
        dragDriftTimeout = null;
        const needsMutterGrabCancel = this.wasTiled && this._mutterGrabActive;
        this._mutterGrabActive = false;
        this.signals.destroy();
        this.signals = null;

        let metaWindow = this.window;
        let actor = metaWindow.get_compositor_private();
        let clone = metaWindow.clone;
        let [gx, gy] = global.get_pointer();

        const dndTarget = this.dndTarget;
        this._clearZoneTargets();

        const isTiledDrop = Boolean(
            clone && (
                (this.dnd && dndTarget) ||
                (!this.dnd && this.initialSpace.indexOf(metaWindow) !== -1)
            )
        );
        if (needsMutterGrabCancel && metaWindow) {
            WindowState.setEndingGrab(metaWindow, true);
        }

        let targetSpace = null;
        let dropSpace = null;
        let floatingTarget = null;
        let onFloatingSettled = null;
        let params = {
            time: getAuxAnimationTime(),
            scale_x: 1,
            scale_y: 1,
            opacity: 255,
        };

        if (clone && this.dnd) {
            if (dndTarget) {
                const space = dndTarget.space;
                targetSpace = space;
                const changedSpace = space !== this.initialSpace;
                space.showSelection();

                if (Scratch.isScratchWindow(metaWindow)) {
                    Scratch.unmakeScratch(metaWindow);
                }

                // Remember the global coordinates of the clone before reparenting
                let [x] = clone.get_position();

                // Transfer workspace/monitor while inGrab is still active so
                // window-added/window-removed handlers do not duplicate the insert.
                if (space.workspace && metaWindow.get_workspace() !== space.workspace)
                    metaWindow.change_workspace(space.workspace);
                if (space.monitor && metaWindow.get_monitor() !== space.monitor.index)
                    metaWindow.move_to_monitor(space.monitor.index);
                delete metaWindow._clampedLayoutSize;

                metaWindow.foreach_transient(t => {
                    if (t.is_on_all_workspaces())
                        return;
                    if (space.workspace && t.get_workspace() !== space.workspace)
                        t.change_workspace(space.workspace);
                    if (space.monitor && t.get_monitor() !== space.monitor.index)
                        t.move_to_monitor(space.monitor.index);
                });

                if (changedSpace && space.workspace && Tiling.spaces?.activeSpace !== space)
                    space.activate(false, false);

                space.addWindow(metaWindow, ...dndTarget.position);

                let [sx, sy] = space.globalToScroll(gx, gy);
                let [dx, dy] = this.pointerOffset;
                clone.x = sx - dx;
                clone.y = sy - dy;
                let newScale = clone.scale_x / space.actor.scale_x;
                clone.set_scale(newScale, newScale);

                if (actor && !actor.is_destroyed())
                    resetGrabActor(actor);
                Tiling.animateWindow(metaWindow);

                trackEndEase(clone);
                params.onStopped = () => {
                    if (!consumeEndEase(clone) || metaWindow.clone !== clone)
                        return;
                    resetGrabActor(clone);
                    // Defer moveDone() out of transition::stopped so sibling
                    // transitions (scale-y/opacity) are already cleared.
                    scheduleGrabLater(Meta.LaterType.IDLE, () => {
                        if (space.signals && space.monitor)
                            space.moveDone();
                        return GLib.SOURCE_REMOVE;
                    });
                };
                Easer.addEase(clone, params);

                space.targetX = space.cloneContainer.x;
                space.selectedWindow = metaWindow;
                if (dndTarget.position) {
                    space.layout(true, { customAllocators: { [dndTarget.position[0]]: Tiling.allocateEqualHeight } });
                } else {
                    space.layout();
                }
                Tiling.move_to(space, metaWindow, { x: x - space.monitor.x });
                Tiling.ensureViewport(metaWindow, space);

                Utils.actor_raise(clone);
            } else {
                const dropMonitor = PointerWarp.monitorAtPoint(gx, gy) ?? PointerWarp.monitorOfPoint(clone.x, clone.y);
                dropSpace = dropMonitor ? (Tiling.spaces?.monitors?.get(dropMonitor) ?? null) : null;
                const frame = metaWindow.get_frame_rect();
                floatingTarget = resolveFloatingDropFrame({
                    cloneX: clone.x,
                    cloneY: clone.y,
                    frameWidth: frame.width,
                    frameHeight: frame.height,
                    monitor: dropMonitor,
                });

                if (dropMonitor && metaWindow.get_monitor() !== dropMonitor.index)
                    metaWindow.move_to_monitor(dropMonitor.index);
                metaWindow.move_frame(true, floatingTarget.x, floatingTarget.y);

                Scratch.makeScratch(metaWindow);
                // Keep real actor hidden behind the clone until both the scale
                // ease and Mutter's Escape revert have completed.
                Tiling.animateWindow(metaWindow);
                // Clear window before activating dropSpace so switchWorkspace()
                // does not call change_workspace() on the newly sticky window.
                this.window = null;
                if (dropSpace && dropSpace !== Tiling.spaces?.activeSpace)
                    dropSpace.activate(false, false);

                this.initialSpace.showSelection();

                if (actor && !actor.is_destroyed()) {
                    Easer.removeEase(actor);
                    resetGrabActor(actor);
                }

                let floatingEaseDone = false;
                let floatingFinished = false;
                const finishFloatingDrop = () => {
                    if (floatingFinished || !floatingEaseDone || WindowState.isEndingGrab(metaWindow))
                        return;
                    floatingFinished = true;
                    resetGrabActor(clone);
                    Utils.actor_remove_parent(clone);
                    const currentActor = metaWindow.get_compositor_private();
                    if (!WindowState.isUnmanaging(metaWindow) && currentActor && !currentActor.is_destroyed()) {
                        currentActor.opacity = 255;
                        Tiling.showWindow(metaWindow);
                    }
                };
                onFloatingSettled = finishFloatingDrop;

                trackEndEase(clone);
                params.x = floatingTarget.x;
                params.y = floatingTarget.y;
                params.time = getAuxAnimationTime(0.125);
                params.onStopped = () => {
                    if (!consumeEndEase(clone))
                        return;
                    floatingEaseDone = true;
                    finishFloatingDrop();
                };
                Easer.addEase(clone, params);
            }

            Navigator.getNavigator().accept();
        } else if (clone && this.initialSpace.indexOf(metaWindow) !== -1) {
            let space = this.initialSpace;
            targetSpace = space;
            space.targetX = space.cloneContainer.x;

            if (actor && !actor.is_destroyed())
                resetGrabActor(actor);

            Tiling.animateWindow(metaWindow);
            trackEndEase(clone);
            params.onStopped = () => {
                if (!consumeEndEase(clone) || metaWindow.clone !== clone)
                    return;
                resetGrabActor(clone);
                // Defer moveDone() out of transition::stopped so sibling
                // transitions (scale-y/opacity) are already cleared.
                scheduleGrabLater(Meta.LaterType.IDLE, () => {
                    if (space.signals && space.monitor)
                        space.moveDone();
                    return GLib.SOURCE_REMOVE;
                });
            };
            Easer.addEase(clone, params);

            Tiling.ensureViewport(metaWindow, space);
            Navigator.getNavigator().accept();
        } else {
            if (clone) {
                Easer.removeEase(clone);
                resetGrabActor(clone);
            }
            if (actor && !actor.is_destroyed())
                resetGrabActor(actor);
        }

        // Reset window before releasing inGrab so subsequent window-added signals
        // and layouts work normally.
        this.window = null;

        if (!this.dnd || !dndTarget || dndTarget.space !== this.initialSpace) {
            this.initialSpace.layout();
        }

        Tiling.setInGrab(false);
        if (this.dispatcher) {
            Navigator.dismissDispatcher(DispatcherMode.POINTER);
            this.dispatcher = null;
        }
        setCursorGrabbing(false);
        this._finishAnimatedSpaces([this.initialSpace, targetSpace, dropSpace]);

        /**
         * Gnome 44 removed the ability to manually end_grab_op.
         * Previously we would end the grab_op before doing
         * PaperWM grabs.  In 44, we can't do this so the grab op
         * may still be in progress, which is okay, but won't be ended
         * until we "click out".  We do this here if needed.
         */
        if (needsMutterGrabCancel) {
            scheduleMutterGrabCancel(metaWindow, {
                isTiledDrop,
                targetSpace,
                floatingTarget,
                onFloatingSettled,
                spaces: Tiling.spaces,
            });
        } else {
            if (isTiledDrop && targetSpace) {
                const settledSpace = applyTiledDropGeometry(metaWindow, targetSpace, Tiling.spaces);
                settledSpace?.moveDone();
            }
            scheduleWindowActivation(metaWindow);
        }
    }

    activateDndTarget(zone, first) {
        if (!zone) {
            this.dndTargets.forEach(t => this.deactivateDndTarget(t));
            this.dndTargets = [];
            this.dndTarget = null;
            return;
        }

        const mkZoneActor = props => {
            let actor = new St.Widget({ style_class: "tile-preview" });
            actor.x = props.x ?? 0;
            actor.y = props.y ?? 0;
            actor.width = props.width ?? 0;
            actor.height = props.height ?? 0;
            return actor;
        };

        zone.actor = mkZoneActor({ ...zone.actorParams });

        // deactivate previous target
        this.dndTargets.filter(t => t !== zone).forEach(t => this.deactivateDndTarget(t));
        this.dndTargets = [zone];

        this.dndTarget = zone;
        this.zoneActors.add(zone.actor);
        this.signals.connect(zone.actor, 'destroy', () => {
            this.zoneActors.delete(zone.actor);
        });
        const raise = () => Utils.actor_raise(zone.actor);

        let params = {
            time: getAuxAnimationTime(),
            [zone.originProp]: zone.center - zone.marginA,
            [zone.sizeProp]: zone.marginA + zone.marginB,
            onComplete: raise,
        };

        if (first) {
            params.height = zone.actor.height;
            params.y = zone.actor.y;

            let clone = this.window.clone;
            let space = zone.space;
            let [x, y] = space.globalToScroll(...clone.get_transformed_position());
            zone.actor.set_position(x, y);
            zone.actor.set_size(...clone.get_transformed_size());
        } else {
            zone.actor[zone.sizeProp] = 0;
            zone.actor[zone.originProp] = zone.center;
        }

        Utils.actor_add_child(zone.space.cloneContainer, zone.actor);
        zone.space.hideSelection();
        zone.actor.show();
        raise();
        Easer.addEase(zone.actor, params);
    }

    deactivateDndTarget(zone) {
        if (!zone)
            return;
        if (zone.space?.signals && !zone.space.selectedWindow?.fullscreen)
            zone.space.showSelection();
        const actor = zone.actor;
        if (!actor || !this.zoneActors.has(actor))
            return;
        Easer.addEase(actor, {
            time: getAuxAnimationTime(),
            [zone.originProp]: zone.center,
            [zone.sizeProp]: 0,
            onComplete: () => {
                if (this.zoneActors.delete(actor))
                    actor.destroy();
            },
        });
    }
}

/**
 * Resize grab class currently used to identify window grab type.
 */
export class ResizeGrab {
    end() {

    }
}
