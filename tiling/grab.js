import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import * as Utils from '../core/utils.js';
import { DispatcherMode, Easer } from '../core/utils.js';
import * as WindowState from '../core/windowState.js';
import * as Tiling from './tiling.js';
import * as Navigator from './navigator.js';
import * as Scratch from './scratch.js';
import * as Gestures from '../shell/gestures.js';

export let grabbed = false;

/**
 * Sets the cursor type to Grabbing or Default.
 */
function setCursorGrabbing(cursorType) {
    global.stage.set_cursor_type(cursorType ? Clutter.CursorType.GRABBING : Clutter.CursorType.DEFAULT);
}

let dragDriftTimeout;
let activeMoveGrab = null;
const pendingGrabCleanups = new Set();
const activeLaterIds = new Set();
const activeEndEases = new Set();

function sendMutterGrabEscape() {
    let time = Clutter.get_current_event_time();
    // Fakes an 'Escape' keypress to break Mutter's Wayland grab (works for both Touch and Pointer)
    getVirtualKeyboard().notify_keyval(time, Clutter.KEY_Escape, Clutter.KeyState.PRESSED);
    getVirtualKeyboard().notify_keyval(time, Clutter.KEY_Escape, Clutter.KeyState.RELEASED);
}

function cancelPendingGrabCleanups(targetWindow = null, forceEscape = false) {
    for (const entry of [...pendingGrabCleanups]) {
        if (targetWindow === null || entry.metaWindow === targetWindow) {
            entry.cancel(forceEscape);
        }
    }
}

export function abortActiveGrab() {
    if (activeMoveGrab) {
        activeMoveGrab.abort();
    }
}

/**
 * Cancels Mutter's suspended Wayland grab via virtual Escape and, for tiled drops,
 * defers applying target dimensions until after Mutter's grab-op-end revert settles.
 */
function scheduleMutterGrabCancel(metaWindow, isTiledDrop) {
    let idleLaterId = 0;
    let grabEndSignalId = 0;
    let fallbackTimeoutId = 0;
    let redrawLaterId = 0;
    let cancelled = false;
    let triggered = false;
    let escapeSent = false;

    const entry = {
        metaWindow,
        cancel(forceEscape = false) {
            if (cancelled)
                return;
            cancelled = true;
            const laters = global.compositor.get_laters();
            if (idleLaterId) {
                laters.remove(idleLaterId);
                idleLaterId = 0;
            }
            if (redrawLaterId) {
                laters.remove(redrawLaterId);
                redrawLaterId = 0;
            }
            if (grabEndSignalId) {
                global.display.disconnect(grabEndSignalId);
                grabEndSignalId = 0;
            }
            if (fallbackTimeoutId) {
                Utils.timeout_remove(fallbackTimeoutId);
                fallbackTimeoutId = 0;
            }
            WindowState.setEndingGrab(metaWindow, false);
            pendingGrabCleanups.delete(entry);
            if (forceEscape && !escapeSent) {
                escapeSent = true;
                sendMutterGrabEscape();
            }
        },
    };

    const onGrabEnded = () => {
        if (cancelled || triggered)
            return;
        triggered = true;
        if (grabEndSignalId) {
            global.display.disconnect(grabEndSignalId);
            grabEndSignalId = 0;
        }
        if (fallbackTimeoutId) {
            Utils.timeout_remove(fallbackTimeoutId);
            fallbackTimeoutId = 0;
        }
        redrawLaterId = Utils.later_add(Meta.LaterType.BEFORE_REDRAW, () => {
            redrawLaterId = 0;
            pendingGrabCleanups.delete(entry);
            WindowState.setEndingGrab(metaWindow, false);
            if (cancelled || WindowState.isUnmanaging(metaWindow) || metaWindow.get_compositor_private() === null)
                return;
            const curSpace = Tiling.spaces?.spaceOfWindow(metaWindow);
            if (curSpace && curSpace.indexOf(metaWindow) !== -1) {
                const f = metaWindow.get_frame_rect();
                const tw = metaWindow._targetWidth;
                const th = metaWindow._targetHeight;
                if (typeof tw === 'number' && tw > 0 &&
                    typeof th === 'number' && th > 0 &&
                    !metaWindow.fullscreen && !Tiling.isMaximized(metaWindow) &&
                    !WindowState.isStabilizing(metaWindow) && !WindowState.isResizing(metaWindow) &&
                    (f.width !== tw || f.height !== th)) {
                    metaWindow.move_resize_frame(true, f.x, f.y, tw, th);
                }
                curSpace.moveDone();
            }
        });
    };

    pendingGrabCleanups.add(entry);
    idleLaterId = Utils.later_add(Meta.LaterType.IDLE, () => {
        idleLaterId = 0;
        if (cancelled)
            return;

        if (isTiledDrop) {
            grabEndSignalId = global.display.connect('grab-op-end', (_display, w) => {
                if (w === metaWindow)
                    onGrabEnded();
            });
            fallbackTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
                fallbackTimeoutId = 0;
                onGrabEnded();
                return GLib.SOURCE_REMOVE;
            });
        } else {
            pendingGrabCleanups.delete(entry);
        }

        escapeSent = true;
        sendMutterGrabEscape();
    });
}

export function enable() {

}

export function disable() {
    abortActiveGrab();
    for (const actor of [...activeEndEases]) {
        activeEndEases.delete(actor);
        Easer.removeEase(actor);
    }
    activeEndEases.clear();
    cancelPendingGrabCleanups(null, true);
    for (const id of activeLaterIds) {
        Utils.later_remove(id);
    }
    activeLaterIds.clear();
    grabbed = null;
    Utils.timeout_remove(dragDriftTimeout);
    dragDriftTimeout = null;
    virtualKeyboard = null;
}

/**
 * Returns a virtual keyboard used to escape a Mutter drag operation.
 * @returns Clutter.VirtualInputDevice
 */
let virtualKeyboard;
export function getVirtualKeyboard() {
    if (!virtualKeyboard) {
        virtualKeyboard = (global.stage.get_context?.().get_backend() ??
            Clutter.get_default_backend())
            .get_default_seat()
            .create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    }
    return virtualKeyboard;
}

export class MoveGrab {
    constructor(metaWindow, type, space) {
        this.window = metaWindow;
        this.type = type;
        this.signals = new Utils.Signals();

        this.dragDriftPx = 12;

        this.initialSpace = space || Tiling.spaces.spaceOfWindow(metaWindow);
        this.zoneActors = new Set();

        // save whether this was tiled window at start of grab
        this.wasTiled = !(this.initialSpace.isFloating(metaWindow) ||
            Scratch.isScratchWindow(metaWindow));

        this.dndTargets = [];
        this._mutterGrabActive = false;
    }

    begin({ center } = {}) {
        this.center = center;
        if (grabbed)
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
        let [gx, gy] = Utils.getPointerCoords();

        let px = (gx - actor.x) / actor.width;
        let py = (gy - actor.y) / actor.height;
        actor.set_pivot_point(px, py);

        let [x, y] = space.globalToScroll(gx, gy);
        if (clone.get_parent() === this.initialSpace.cloneContainer) {
            this.pointerOffset = [x - clone.x, y - clone.y];
            px = (x - clone.x) / clone.width;
            py = (y - clone.y) / clone.height;
        } else {
            this.pointerOffset = [gx - frame.x, gy - frame.y];
            clone.x = frame.x;
            clone.y = frame.y;
            px = (gx - clone.x) / clone.width;
            py = (gy - clone.y) / clone.height;
        }
        !center && clone.set_pivot_point(px, py);
        center && clone.set_pivot_point(0, 0);

        this.signals.connect(this.actor, "button-release-event", this.end.bind(this));
        this.signals.connect(this.actor, "touch-event", (act, evt) => {
            if (evt.type() === Clutter.EventType.TOUCH_END) {
                this.end();
            }
            else {
                this.motion(act, evt);
            }
        });
        this.signals.connect(this.actor, "motion-event", this.motion.bind(this));
        this.signals.connect(global.display, "window-entered-monitor",
            this.beginDnD.bind(this)
        );
        this.signals.connect(global.display, "grab-op-end", (_display, w) => {
            if (w === this.window) {
                this._mutterGrabActive = false;
            }
        });

        this.scrollAnchor = x;
        space.startAnimate();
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
        Utils.actor_reparent(clone, Main.uiGroup);
        clone.x = Math.round(point.x);
        clone.y = Math.round(point.y);
        let newScale = clone.scale_x * space.actor.scale_x;
        clone.set_scale(newScale, newScale);

        let params = { time: Settings.prefs.animation_time, scale_x: 0.5, scale_y: 0.5, opacity: 240 };
        if (center) {
            this.pointerOffset = [0, 0];
            clone.set_pivot_point(0, 0);
            params.x = gx;
            params.y = gy;
        }

        clone.__oldOpacity = clone.opacity;
        Easer.addEase(clone, params);

        this.signals.connect(global.stage, "button-press-event", this.end.bind(this));

        let monitor = Utils.monitorAtPoint(gx, gy);
        let onSame = monitor === space.monitor;

        let [x] = space.globalToViewport(gx, gy);
        if (!this.center && onSame && single && space[i]) {
            Tiling.move_to(space, space[i][0], { x: x + Settings.prefs.window_gap / 2 });
        } else if (!this.center && onSame && single && space[i - 1]) {
            Tiling.move_to(space, space[i - 1][0], { x: x - space[i - 1][0].clone.width - Settings.prefs.window_gap / 2 });
        } else if (!this.center && onSame && space.length === 0) {
            space.targetX = x;
            space.cloneContainer.x = x;
        }

        let [sx, sy] = space.globalToScroll(gx, gy, { useTarget: true });

        Tiling.spaces.forEach(space => {
            this.signals.connect(space.background, "motion-event", this.spaceMotion.bind(this, space));
        });
        this.selectDndZone(space, sx, sy, single && onSame);
    }

    spaceMotion(space, _background, _event) {
        let [gx, gy] = global.get_pointer();
        let [sx, sy] = space.globalToScroll(gx, gy, { useTarget: true });
        this.selectDndZone(space, sx, sy);
    }

    /** x,y in scroll cooridinates */
    selectDndZone(space, x, y, initial = false) {
        const gap = Settings.prefs.window_gap;
        const halfGap = gap / 2;
        const columnZoneMarginViz = 100 + halfGap;
        const columnZoneMargin = space.length > 0 ? columnZoneMarginViz : Math.round(space.width / 4);
        const rowZoneMargin = 250 + halfGap;

        let target = null;
        const tilingHeight = space.height - Main.layoutManager.panelBox.height;

        let fakeClone = {
            targetX: null,
            targetY: 0,
            width: columnZoneMargin,
            height: tilingHeight,
        };
        if (space.length > 0) {
            const lastClone = space[space.length - 1][0].clone;
            fakeClone.targetX = lastClone.x + lastClone.width + gap;
        } else {
            let [sx] = space.viewportToScroll(Math.round(space.width / 2), 0);
            fakeClone.targetX = sx + halfGap;
        }

        const columns = [...space, [{ clone: fakeClone }]];
        for (let j = 0; j < columns.length; j++) {
            const column = columns[j];
            const metaWindow = column[0];
            const clone = metaWindow.clone;

            // FIXME: Non-uniform column width
            const colX = clone.targetX;
            const colW = clone.width;

            // Fast forward if pointer is not inside the column or the column zone
            if (x < colX - gap - columnZoneMargin) {
                continue;
            }
            if (colX + colW < x) {
                continue;
            }

            const cx = colX - halfGap;
            const l = cx - columnZoneMargin;
            const r = cx + columnZoneMargin;
            if (l <= x && x <= r) {
                target = {
                    position: [j],
                    center: cx,
                    originProp: "x",
                    sizeProp: "width",
                    marginA: columnZoneMarginViz,
                    marginB: columnZoneMarginViz,
                    space,
                    actorParams: {
                        y: Main.layoutManager.panelBox.height,
                        height: tilingHeight,
                    },
                };
                break;
            }

            // Must be strictly within the column to tile vertically
            if (x < colX)
                continue;

            // vertically tiled
            for (let i = 0; i < column.length + 1; i++) {
                let clone;
                if (i < column.length) {
                    clone = column[i].clone;
                } else {
                    let lastClone = column[i - 1].clone;
                    clone = {
                        targetX: lastClone.targetX,
                        targetY: lastClone.targetY + lastClone.height + gap,
                        width: lastClone.width,
                        height: 0,
                    };
                }
                const isFirst = i === 0;
                const isLast = i === column.length;
                const cy = clone.targetY - halfGap;
                const t = cy - rowZoneMargin;
                const b = cy + rowZoneMargin;
                if (t <= y && y <= b) {
                    target = {
                        position: [j, i],
                        center: cy,
                        originProp: "y",
                        sizeProp: "height",
                        marginA: isFirst ? 0 : rowZoneMargin,
                        marginB: isLast  ? 0 : rowZoneMargin,
                        space,
                        actorParams: {
                            x: clone.targetX,
                            width: clone.width,
                        },
                    };
                    break;
                }
            }
        }

        const sameTarget = (a, b) => {
            if (a === b) {
                return true;
            }
            if (!a || !b) {
                return false;
            }
            if (a.space !== b.space) {
                return false;
            }
            if (a.position.length !== b.position.length) {
                return false;
            }
            return a.position[0] === b.position[0] &&
                a.position[1] === b.position[1];
        };

        if (!sameTarget(target, this.dndTarget)) {
            this.activateDndTarget(target, initial);
        }
    }

    _dragDrfit(space, dx, xfunc) {
        // only dift is more than one tiled window
        if (space.getWindows().filter(w => Tiling.isTiled(w)).length <= 0) {
            return;
        }

        Utils.timeout_remove(dragDriftTimeout);
        dragDriftTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1, () => {
            const [px] = global.get_pointer();
            if (xfunc(px)) {
                dragDriftTimeout = null;
                return GLib.SOURCE_REMOVE;
            }
            if (space !== Tiling?.spaces?.activeSpace) {
                dragDriftTimeout = null;
                return GLib.SOURCE_REMOVE;
            }
            Gestures.update(space, dx, 1);
            return GLib.SOURCE_CONTINUE;
        });
    }

    motion(_actor, event) {
        const metaWindow = this.window;
        let [gx, gy] = global.get_pointer();

        // drift move
        const monitor = Utils.monitorAtPoint(gx, gy);
        if (gx >= monitor.x && gx <= monitor.x + this.dragDriftPx) {
            this._dragDrfit(
                this.initialSpace,
                -1 * Settings.prefs.drag_drift_speed, x => x > monitor.x + this.dragDriftPx
            );
        }
        if (gx <= monitor.x + monitor.width && gx >= monitor.x + monitor.width - this.dragDriftPx) {
            this._dragDrfit(
                this.initialSpace,
                Settings.prefs.drag_drift_speed, x => x < monitor.x + monitor.width - this.dragDriftPx
            );
        }

        if (event.type() === Clutter.EventType.TOUCH_UPDATE) {
            [gx, gy] = event.get_coords();
            // We update global pointer to match touch event
            Utils.warpPointer(gx, gy, false);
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
            if (tx) {
                tx.set_to(gx - dx);
                ty.set_to(gy - dy);
            } else {
                clone.x = gx - dx;
                clone.y = gy - dy;
            }
            return;
        }

        if (monitor !== this.initialSpace.monitor) {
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
        this.window = null;

        this.zoneActors.forEach(actor => {
            Easer.removeEase(actor);
            actor.destroy();
        });
        this.zoneActors.clear();
        this.dndTargets = [];

        if (metaWindow) {
            const actor = metaWindow.get_compositor_private();
            const clone = metaWindow.clone;
            if (clone) {
                Easer.removeEase(clone);
                clone.opacity = clone.__oldOpacity ?? 255;
                clone.set_scale(1, 1);
                clone.set_pivot_point(0, 0);
            }
            if (actor && !actor.is_destroyed()) {
                Easer.removeEase(actor);
                actor.opacity = 255;
                actor.set_scale(1, 1);
                actor.set_pivot_point(0, 0);
            }
            WindowState.setEndingGrab(metaWindow, false);
        }

        Tiling.setInGrab(false);
        if (this.dispatcher) {
            Navigator.dismissDispatcher(DispatcherMode.POINTER);
            this.dispatcher = null;
        }
        setCursorGrabbing(false);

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

        const isTiledDrop = Boolean(
            clone && (
                (this.dnd && this.dndTarget) ||
                (!this.dnd && this.initialSpace.indexOf(metaWindow) !== -1)
            )
        );
        if (needsMutterGrabCancel && isTiledDrop) {
            WindowState.setEndingGrab(metaWindow, true);
        }

        this.zoneActors.forEach(actor => {
            Easer.removeEase(actor);
            actor.destroy();
        });
        this.zoneActors.clear();
        let params = {
            time: Settings.prefs.animation_time,
            scale_x: 1,
            scale_y: 1,
            opacity: clone?.__oldOpacity ?? 255,
        };

        if (clone && this.dnd) {
            const dndTarget = this.dndTarget;
            if (dndTarget) {
                const space = dndTarget.space;
                space.showSelection();

                if (Scratch.isScratchWindow(metaWindow)) {
                    Scratch.unmakeScratch(metaWindow);
                }

                // Remember the global coordinates of the clone
                let [x] = clone.get_position();
                space.addWindow(metaWindow, ...dndTarget.position);

                let [sx, sy] = space.globalToScroll(gx, gy);
                let [dx, dy] = this.pointerOffset;
                clone.x = sx - dx;
                clone.y = sy - dy;
                let newScale = clone.scale_x / space.actor.scale_x;
                clone.set_scale(newScale, newScale);

                actor.set_scale(1, 1);
                actor.set_pivot_point(0, 0);

                // Tiling.animateWindow(metaWindow);
                activeEndEases.add(clone);
                params.onStopped = () => {
                    if (!activeEndEases.delete(clone) || metaWindow.clone !== clone)
                        return;
                    space.moveDone();
                    clone.set_pivot_point(0, 0);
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
            }
            else if (clone) {
                metaWindow.move_frame(true, clone.x, clone.y);
                Scratch.makeScratch(metaWindow);
                this.initialSpace.moveDone();
                this.initialSpace.showSelection();

                actor.set_scale(clone.scale_x, clone.scale_y);
                actor.opacity = clone.opacity;

                clone.opacity = clone.__oldOpacity || 255;
                clone.set_scale(1, 1);
                clone.set_pivot_point(0, 0);

                const halftime = 0.5 * Settings.prefs.animation_time;
                params.time = halftime;
                activeEndEases.add(actor);
                params.onStopped = isFinished => {
                    if (!activeEndEases.delete(actor) || !isFinished)
                        return;
                    activeEndEases.add(actor);
                    Easer.addEase(actor, {
                        time: halftime,
                        onStopped: finished => {
                            if (!activeEndEases.delete(actor) || !finished)
                                return;
                            Scratch.unmakeScratch(metaWindow);
                        },
                    });
                };
                Easer.addEase(actor, params);
            }

            Navigator.getNavigator().accept();
        }
        else if (
            clone &&
            this.initialSpace.indexOf(metaWindow) !== -1) {
            let space = this.initialSpace;
            space.targetX = space.cloneContainer.x;

            actor.set_scale(1, 1);
            actor.set_pivot_point(0, 0);

            Tiling.animateWindow(metaWindow);
            activeEndEases.add(clone);
            params.onStopped = () => {
                if (!activeEndEases.delete(clone) || metaWindow.clone !== clone)
                    return;
                space.moveDone();
                clone.set_pivot_point(0, 0);
            };
            Easer.addEase(clone, params);

            Tiling.ensureViewport(metaWindow, space);
            Navigator.getNavigator().accept();
        }

        // NOTE: we reset window here so `window-added` will handle the window,
        // and layout will work correctly etc.
        this.window = null;

        if (!this.dnd || !this.dndTarget || this.dndTarget.space !== this.initialSpace) {
            this.initialSpace.layout();
        }
        // ensure window is properly activated after layout/ensureViewport tweens
        const activateLaterId = Utils.later_add(Meta.LaterType.IDLE, () => {
            activeLaterIds.delete(activateLaterId);
            if (!WindowState.isUnmanaging(metaWindow) && metaWindow?.get_workspace())
                Main.activateWindow(metaWindow);
            return GLib.SOURCE_REMOVE;
        });
        activeLaterIds.add(activateLaterId);

        // // Make sure the window is on the correct workspace.
        // // If the window is transient this will take care of its parent too.
        Tiling.setInGrab(false);
        if (this.dispatcher) {
            Navigator.dismissDispatcher(DispatcherMode.POINTER);
        }

        setCursorGrabbing(false);

        /**
         * Gnome 44 removed the ability to manually end_grab_op.
         * Previously we would end the grab_op before doing
         * PaperWM grabs.  In 44, we can't do this so the grab op
         * may still be in progress, which is okay, but won't be ended
         * until we "click out".  We do this here if needed.
         */
        if (needsMutterGrabCancel) {
            scheduleMutterGrabCancel(metaWindow, isTiledDrop);
        }
    }

    activateDndTarget(zone, first) {
        if (!zone) {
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
            time: Settings.prefs.animation_time,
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

        // zone.space.cloneContainer.add_child(zone.actor);
        Utils.actor_add_child(zone.space.cloneContainer, zone.actor);
        zone.space.hideSelection();
        zone.actor.show();
        raise();
        Easer.addEase(zone.actor, params);
    }

    deactivateDndTarget(zone) {
        if (zone) {
            zone.space.showSelection();
            Easer.addEase(zone.actor, {
                time: Settings.prefs.animation_time,
                [zone.originProp]: zone.center,
                [zone.sizeProp]: 0,
                onComplete: () => {
                    zone.actor.destroy();
                    this.zoneActors.delete(zone.actor);
                },
            });
        }
    }
}

/**
 * Resize grab class currently used to identify window grab type.
 */
export class ResizeGrab {
    end() {

    }
}
