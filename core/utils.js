import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Ripples from 'resource:///org/gnome/shell/ui/ripples.js';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';

import {
    driver as NiriDriver,
    NIRI_PRESETS,
    scaleDurationSec,
} from '../niri/animator.js';
import {
    DEFAULT_DISPLAY_CONFIG_DEBOUNCE_MS,
    createDisplayConfigController,
} from './displayConfigController.js';
import {
    computeMonitorWarpTarget,
    createProgrammaticWarpTracker,
} from './pointerWarpGuard.js';

export let version = Config.PACKAGE_VERSION.split('.').map(Number);

let warpRipple;
let warpTracker = null;

let signals, touchCoords;
let inTouch = false;

export function enable() {
    warpRipple = new Ripples.Ripples(0.5, 0.5, 'ripple-pointer-location');
    warpRipple.addTo(Main.uiGroup);
    warpTracker = createProgrammaticWarpTracker();

    signals = new Signals();
    signals.connect(global.stage, "touch-event", (_actor, event) => {
        switch (event.type()) {
        case Clutter.EventType.TOUCH_BEGIN:
        case Clutter.EventType.TOUCH_UPDATE:
            inTouch = true;
            break;
        case Clutter.EventType.TOUCH_END:
        case Clutter.EventType.TOUCH_CANCEL:
            inTouch = false;
            break;
        default:
            return Clutter.EVENT_PROPAGATE;
        }

        // was one of our touch events
        touchCoords = event.get_coords();
        return Clutter.EVENT_PROPAGATE;
    });
}

export function disable() {
    warpTracker?.reset();
    warpTracker = null;
    warpRipple?.destroy();
    warpRipple = null;
    inTouch = false;
    touchCoords = null;

    signals.destroy();
    signals = null;
}

export function assert(condition, message, ...dump) {
    if (!condition) {
        throw new Error(`${message}\n`, dump);
    }
}

export function print_stacktrace(error) {
    let trace;
    if (!error) {
        trace = new Error().stack.split("\n");
        // Remove _this_ frame
        trace.splice(0, 1);
    } else {
        trace = error.stack.split("\n");
    }
    console.error(`JS ERROR: ${error}\n ${trace.join('\n')}`);
}

export function framestr(rect) {
    return `[ x:${rect.x}, y:${rect.y} w:${rect.width} h:${rect.height} ]`;
}

export function isPointInsideActor(actor, x, y) {
    return (actor.x <= x && x <= actor.x + actor.width) &&
        (actor.y <= y && y <= actor.y + actor.height);
}

export function setBackgroundImage(actor, resource_path) {
    // resource://{resource_path}
    let image = new Clutter.Image();

    let pixbuf = GdkPixbuf.Pixbuf.new_from_resource(resource_path);

    image.set_data(pixbuf.get_pixels(),
        pixbuf.get_has_alpha() ? Cogl.PixelFormat.RGBA_8888
            : Cogl.PixelFormat.RGB_888,
        pixbuf.get_width(),
        pixbuf.get_height(),
        pixbuf.get_rowstride());
    actor.set_content(image);
    actor.content_repeat = Clutter.ContentRepeat.BOTH;
}

/**
 * Internal mode tracking for ActionDispatcher.
 * Tracks whether the dispatcher was requested for keyboard, pointer, or both.
 * Replaces the removed Clutter.GrabState enum (GNOME 50+).
 */
export const DispatcherMode = { NONE: 0, POINTER: 1, KEYBOARD: 2 };

export function is_wayland_compositor() {
    return true;
}

/**
 * Parses a color string into a Cogl.Color.
 * @param {String} colorString
 */
export function color_from_string(colorString) {
    return Cogl.Color.from_string(colorString);
}


// // Debug and development utils

/**
 * Visualize the frame and buffer bounding boxes of a meta window
 */
export function toggleWindowBoxes(metaWindow) {
    metaWindow = metaWindow || global.display.focus_window;

    if (metaWindow._paperDebugBoxes) {
        metaWindow._paperDebugBoxes.forEach(box => {
            box.destroy();
        });
        delete metaWindow._paperDebugBoxes;
        return [];
    }

    const frame = metaWindow.get_frame_rect();
    const inputFrame = metaWindow.get_buffer_rect();
    const actor = metaWindow.get_compositor_private();

    const makeFrameBox = ({ x, y, width, height }, color)  => {
        let frameBox = new St.Widget();
        frameBox.set_position(x, y);
        frameBox.set_size(width, height);
        frameBox.set_style(`border: 2px${color} solid`);
        return frameBox;
    };

    const boxes = [];
    boxes.push(makeFrameBox(frame, "red"));
    boxes.push(makeFrameBox(inputFrame, "blue"));

    if (inputFrame.x !== actor.x || inputFrame.y !== actor.y ||
       inputFrame.width !== actor.width || inputFrame.height !== actor.height) {
        boxes.push(makeFrameBox(actor, "yellow"));
    }

    boxes.forEach(box => global.stage.add_child(box));
    metaWindow._paperDebugBoxes = boxes;
    return boxes;
}

export function isInRect(x, y, r) {
    return r.x <= x && x < r.x + r.width &&
        r.y <= y && y < r.y + r.height;
}

/**
 * Retrieves global pointer coordinates taking into account touch screen events.
 * May not work for continuous tracking, see #766.
 */
export function getPointerCoords() {
    if (inTouch) {
        return touchCoords;
    } else {
        return global.get_pointer();
    }
}

/**
 * Returns monitor a pointer co-ordinates.
 */
export function monitorAtPoint(gx, gy) {
    for (let monitor of Main.layoutManager.monitors) {
        if (isInRect(gx, gy, monitor))
            return monitor;
    }
    return null;
}

/**
 * Returns the monitor current pointer coordinates.
 */
export function monitorAtCurrentPoint() {
    const [gx, gy] = getPointerCoords();
    return monitorAtPoint(gx, gy);
}

/**
 * Warps pointer to the center of a monitor.
 */
export function warpPointerToMonitor(monitor, params = { center: false, ripple: true }) {
    if (!monitor)
        return;

    const center = params?.center ?? false;
    const ripple = params?.ripple ?? true;

    // no need to warp if already on this monitor or a matching warp is in flight
    let currMonitor = monitorAtCurrentPoint();
    if (currMonitor === monitor) {
        return;
    }
    if (warpTracker?.isPendingWarpInRect(monitor, GLib.get_monotonic_time())) {
        return;
    }

    let [x, y] = global.get_pointer();
    const target = computeMonitorWarpTarget({
        pointerX: x,
        pointerY: y,
        fromMonitor: currMonitor,
        toMonitor: monitor,
        center,
    });
    if (target)
        warpPointer(target.x, target.y, ripple);
}

/**
 * Warps pointer to x, y coordinates.
 * Optionally shows a ripple effect after warp.
 */
export function warpPointer(x, y, ripple = true) {
    const seat = global.stage.get_context().get_backend().get_default_seat();
    warpTracker?.beginWarp(x, y, GLib.get_monotonic_time());
    try {
        seat.warp_pointer(x, y);
    } finally {
        warpTracker?.endWarp();
    }
    if (ripple && warpRipple) {
        warpRipple.playAnimation(x, y);
    }
}

/**
 * Consume a pending programmatic pointer warp matching (x, y).
 * @param {number} x
 * @param {number} y
 * @returns {boolean}
 */
export function consumeProgrammaticWarp(x, y) {
    return Boolean(warpTracker?.consumeIfProgrammatic(x, y, GLib.get_monotonic_time()));
}

/**
 * Return current modifiers state (or'ed Clutter.ModifierType.*)
 */
export function getModiferState() {
    let [, , mods] = global.get_pointer();
    return mods;
}

export function monitorOfPoint(x, y) {
    // get_monitor_index_for_rect "helpfully" returns the primary monitor index for out of bounds rects..
    for (let monitor of Main.layoutManager.monitors) {
        if ((monitor.x <= x && x <= monitor.x + monitor.width) &&
            (monitor.y <= y && y <= monitor.y + monitor.height))
        {
            return monitor;
        }
    }

    return null;
}

export function actor_raise(actor, above) {
    const parent = actor.get_parent();
    if (!parent) {
        return;
    }
    // needs to be null (not undefined) for valid second argument, and share parent
    above = (above && above.get_parent() === parent) ? above : null;
    parent.set_child_above_sibling(actor, above);
}

export function actor_reparent(actor, newParent) {
    actor_remove_parent(actor);
    newParent.add_child(actor);
}

/**
 * Removes a child from a parent actor.  Checks child
 * exists in parent first.
 * @param {Clutter.Actor} parent
 * @param {Clutter.Actor} child
 */
export function actor_remove_child(parent, child) {
    if (parent.get_children().includes(child)) {
        parent.remove_child(child);
    }
}

/**
 * Removes the parent from this actor (if it has one).
 * @param {Clutter.Actor} actor
 */
export function actor_remove_parent(actor) {
    const parent = actor.get_parent();
    if (parent) {
        parent.remove_child(actor);
    }
}

/**
 * Adds a child from a parent actor.  Checks child if is already
 * attached.
 * @param {Clutter.Actor} parent
 * @param {Clutter.Actor} child
 */
export function actor_add_child(parent, child) {
    // check if already a child of this parent
    if (parent.get_children().includes(child)) {
        return;
    }

    actor_remove_parent(child);
    parent.add_child(child);
}

/**
 * Backwards compatible later_add function.
 */
export function later_add(...args) {
    return global.compositor.get_laters().add(...args);
}

/**
 * Safely remove a compositor later source ID if non-zero.
 */
export function later_remove(id) {
    if (!id)
        return;
    global.compositor.get_laters().remove(id);
}

export function grab_accelerator(keystr, keyBindingFlags = Meta.KeyBindingFlags.NONE) {
    return global.display.grab_accelerator(keystr, keyBindingFlags);
}

/**
 * Convenience method for removing timeout source(s) from Mainloop.
 */
export function timeout_remove(...timeouts) {
    timeouts.forEach(t => {
        if (t) {
            GLib.Source.remove(t);
        }
    });
}

/**
 * Calls a period timeout (GLib.timeout_add) that calls a callback function.
 * Also contains parameters for init (call for initialisation), onContinue (callback when continuing),
 * onComplete (callback when completed last callback).
 * @param {Object} options
 * @param {Number} options.period_ms
 * @param {Number} options.count
 * @param {Function} options.init
 * @param {Function} options.callback
 * @param {Function} options.onContinue
 * @param {Function} options.onComplete
 * @returns GLib timeout id
 */
export function periodic_timeout(options = { }) {
    const operiod = options?.period_ms ?? 1000;
    const ocount = options?.count ?? 1;
    const oinit = options?.init ?? function() {};
    const ocallback = options?.callback ?? function() {};
    const ocontinue = options?.onContinue ?? function() {};
    const ocomplete = options?.onComplete ?? function() {};

    oinit();
    let called = 0;
    return GLib.timeout_add(
        GLib.PRIORITY_DEFAULT,
        operiod,
        () => {
            // check for early exit (if callback returns false)
            if (ocallback() === false) {
                ocomplete();
                return false;
            }

            if (called < ocount) {
                called++;
                ocontinue(called);
                return true;
            }

            ocomplete();
            return false; // on return false destroys timeout
        });
}

export class Signals extends Map {
    static get [Symbol.species]() { return Map; }

    constructor(...args) {
        super(...args);
        this._destroyIds = new Map();
    }

    _getOrCreateSignals(object) {
        let signals = this.get(object);
        if (!signals) {
            signals = [];
            this.set(object, signals);
            if (object instanceof Clutter.Actor) {
                const destroyId = object.connect('destroy', () => {
                    this._destroyIds.delete(object);
                    this.delete(object);
                });
                this._destroyIds.set(object, destroyId);
            }
        }
        return signals;
    }

    _untrackDestroy(object) {
        const destroyId = this._destroyIds.get(object);
        if (destroyId) {
            this._destroyIds.delete(object);
            this._disconnect(object, destroyId);
        }
    }

    connectOneShot(object, signal, handler) {
        let id = this.connect(object, signal, (...args) => {
            this.disconnect(object, id);
            return handler(...args);
        });
    }

    connect(object, signal, handler) {
        let id = object.connect(signal, handler);
        let signals = this._getOrCreateSignals(object);
        signals.push(id);
        return id;
    }

    disconnect(object, id = null) {
        let ids = this.get(object);
        if (!ids)
            return;

        if (id === null) {
            this._untrackDestroy(object);
            this.delete(object);
            ids.forEach(signalId => this._disconnect(object, signalId));
        } else {
            let i = ids.indexOf(id);
            if (i > -1) {
                ids.splice(i, 1);
                if (ids.length === 0) {
                    this._untrackDestroy(object);
                    this.delete(object);
                }
                this._disconnect(object, id);
            }
        }
    }

    _disconnect(object, id) {
        if (object instanceof Meta.WindowActor && object.is_destroyed())
            return;
        object.disconnect(id);
    }

    destroy() {
        for (let [object, signals] of [...this.entries()]) {
            this._untrackDestroy(object);
            this.delete(object);
            signals.forEach(id => this._disconnect(object, id));
        }
    }
}

export const DEFAULT_AUX_ANIMATION_SEC = 0.25;

export function getAuxAnimationTime(baseSec = DEFAULT_AUX_ANIMATION_SEC) {
    return scaleDurationSec(baseSec, NiriDriver.getAnimationSpeed());
}

/**
 * Note the name 'Tweener' used previously was just a legacy name, we're actually using
 * Widget.ease here.  This was renamed to avoid confusion with the deprecated `Tweener`
 * module.
 */
export let Easer = {
    /**
     * Safer time setting to essentiall disable easer animation.
     * Setting to values lower than this can have some side-effects
     * like "jumpy" three-finger left/right swiping etc.
     */
    ANIMATION_SAFE_TIME: 0.03,

    /**
     * Can set animation to instant time.  Used for to override animation
     * time to effectively "disable" an animation.  Setting to 0 can have
     * some side-effects and cause race aconditions
     */
    ANIMATION_INSTANT_TIME: 0.0001,

    addEase(actor, params) {
        if (!actor || !params)
            return;

        const {
            time,
            duration,
            mode,
            instant,
            transition: _transition,
            onComplete,
            onStopped,
            niriPreset,
            initialVelocities,
            snapToPixel,
            scaleFactor,
            ...numericProps
        } = params;

        const propKeys = Object.keys(numericProps);
        const isInstant = instant === true || time === 0 || duration === 0;
        const spatialOnly = propKeys.length > 0 && propKeys.every(k =>
            k === 'x' || k === 'y' || k === 'scale_x' || k === 'scale_y'
        );

        if ((niriPreset || spatialOnly) && propKeys.length > 0) {
            if (isInstant) {
                for (const [k, v] of Object.entries(numericProps)) {
                    NiriDriver.cancelProperty(actor, k);
                    actor.remove_transition(k.replaceAll('_', '-'));
                    actor[k] = v;
                }
                onStopped?.(true);
                onComplete?.();
                return;
            }

            this.springTo(actor, numericProps, niriPreset || NIRI_PRESETS.windowMovement, {
                initialVelocities,
                snapToPixel,
                scaleFactor,
                onComplete,
                onStopped,
            });
            return;
        }

        // Cancel conflicting spatial spring tracks when a mixed/legacy Clutter ease takes over
        for (const k of propKeys) {
            if (k === 'x' || k === 'y' || k === 'scale_x' || k === 'scale_y')
                NiriDriver.cancelProperty(actor, k);
        }

        const easeParams = { ...numericProps };
        if (time !== undefined) {
            easeParams.duration = this._safeDuration(time, instant);
        } else if (duration !== undefined) {
            easeParams.duration = duration;
        } else if (instant === true) {
            easeParams.duration = this._safeDuration(0, true);
        }

        easeParams.mode = mode ?? Clutter.AnimationMode.EASE_IN_OUT_QUAD;
        if (onComplete)
            easeParams.onComplete = onComplete;
        if (onStopped)
            easeParams.onStopped = onStopped;

        actor.ease(easeParams);
    },

    springTo(actor, props, preset = NIRI_PRESETS.windowMovement, options = {}) {
        if (!actor)
            return;

        const entries = Object.entries(props);
        if (entries.length === 0) {
            options.onStopped?.(true);
            options.onComplete?.();
            return;
        }

        let pending = entries.length;
        let stoppedFired = false;

        const onOneDone = () => {
            pending--;
            if (pending === 0) {
                if (!stoppedFired) {
                    stoppedFired = true;
                    options.onStopped?.(true);
                }
                options.onComplete?.();
            }
        };

        const onOneStop = () => {
            if (!stoppedFired) {
                stoppedFired = true;
                options.onStopped?.(false);
            }
        };

        for (const [prop, target] of entries) {
            const v0 = options.initialVelocities?.[prop];
            NiriDriver.animateSpring(actor, prop, target, preset, {
                initialVelocity: v0,
                snapToPixel: options.snapToPixel ?? (prop === 'x' || prop === 'y'),
                scaleFactor: options.scaleFactor ?? 1.0,
                onComplete: onOneDone,
                onStop: onOneStop,
            });
        }
    },

    /**
     * Returns a safe animation time to avoid timing
     * race conditions etc.
     */
    _safeDuration(time, instant) {
        let duration = Math.max(time, this.ANIMATION_SAFE_TIME);
        if (instant === true) {
            duration = this.ANIMATION_INSTANT_TIME;
        }

        return duration * 1000;
    },

    removeEase(actor) {
        if (!actor)
            return;
        NiriDriver.cancelActor(actor);
        actor.remove_all_transitions();
    },

    isEasing(actor) {
        if (!actor)
            return false;
        return Boolean(
            NiriDriver.isAnimating(actor) ||
            actor.get_transition('x') ||
            actor.get_transition('y') ||
            actor.get_transition('scale-x') ||
            actor.get_transition('scale-y')
        );
    },

    getTarget(actor, prop) {
        const niriTarget = NiriDriver.getTarget(actor, prop);
        if (niriTarget !== undefined)
            return niriTarget;
        return actor?.get_transition(prop.replaceAll('_', '-'))?.get_interval()?.final;
    },
};

export class DisplayConfig {
    static get proxyWrapper() {
        return Gio.DBusProxy.makeProxyWrapper('<node>\
        <interface name="org.gnome.Mutter.DisplayConfig">\
            <method name="GetCurrentState">\
            <arg name="serial" direction="out" type="u" />\
            <arg name="monitors" direction="out" type="a((ssss)a(siiddada{sv})a{sv})" />\
            <arg name="logical_monitors" direction="out" type="a(iiduba(ssss)a{sv})" />\
            <arg name="properties" direction="out" type="a{sv}" />\
            </method>\
            <signal name="MonitorsChanged" />\
        </interface>\
    </node>');
    }

    constructor({ debounceMs = DEFAULT_DISPLAY_CONFIG_DEBOUNCE_MS } = {}) {
        this._proxyCancellable = new Gio.Cancellable();
        this._requestCancellable = null;
        this._debounceTimeoutId = 0;
        this._controller = createDisplayConfigController({
            debounceMs,
            scheduleTimer: (delayMs, callback) => {
                if (this._debounceTimeoutId) {
                    GLib.Source.remove(this._debounceTimeoutId);
                    this._debounceTimeoutId = 0;
                }
                this._debounceTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
                    this._debounceTimeoutId = 0;
                    callback();
                    return GLib.SOURCE_REMOVE;
                });
                return this._debounceTimeoutId;
            },
            clearTimer: id => {
                if (id)
                    GLib.Source.remove(id);
                if (this._debounceTimeoutId === id)
                    this._debounceTimeoutId = 0;
            },
            dispatchRequest: (_token, done) => this._dispatchGetCurrentState(done),
            onError: error => console.error(error),
        });

        this.proxy = new DisplayConfig.proxyWrapper(
            Gio.DBus.session,
            'org.gnome.Mutter.DisplayConfig',
            '/org/gnome/Mutter/DisplayConfig',
            (_proxy, error) => {
                if (error && !this._isCancelledError(error))
                    console.error(error);
            },
            this._proxyCancellable
        );
    }

    _isCancelledError(error) {
        return error instanceof GLib.Error &&
            error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
    }

    _applyMonitorsState(state) {
        const gnomeMonitors = this.gnomeMonitors;
        if (!Array.isArray(state) || !gnomeMonitors || gnomeMonitors.length === 0)
            return;

        const [, monitors] = state;
        if (!Array.isArray(monitors))
            return;

        for (const monitor of monitors) {
            const [specs] = monitor;
            const [connector] = specs;
            const gnomeIndex = this.monitorManager.get_monitor_for_connector(connector);
            const gnomeMonitor = gnomeMonitors.find(m => m.index === gnomeIndex);
            if (gnomeMonitor)
                gnomeMonitor.connector = connector;
        }
    }

    _dispatchGetCurrentState(done) {
        if (!this.proxy) {
            done({ ok: false, cancelled: true, error: null });
            return null;
        }

        const cancellable = new Gio.Cancellable();
        this._requestCancellable = cancellable;

        this.proxy.GetCurrentStateRemote((state, error) => {
            if (this._requestCancellable === cancellable)
                this._requestCancellable = null;

            if (cancellable.is_cancelled() || !this.proxy) {
                done({ ok: false, cancelled: true, error: null });
                return;
            }

            if (error) {
                done({
                    ok: false,
                    cancelled: this._isCancelledError(error),
                    error,
                });
                return;
            }

            this._applyMonitorsState(state);
            done({ ok: true, cancelled: false, error: null });
        }, cancellable);

        return () => {
            cancellable.cancel();
            if (this._requestCancellable === cancellable)
                this._requestCancellable = null;
        };
    }

    /**
     * Upgrades Main.layoutManager.monitors by adding a dbus monitor connector
     * (e.g. "eDP-1" or "DP-1", etc.). Used for stable restoring of monitor
     * layouts with debouncing, generation tracking, and cancellation.
     */
    upgradeGnomeMonitors(callback = () => {}, options = {}) {
        if (!this.proxy || !this._controller)
            return;
        this._controller.request(callback, options);
    }

    /**
     * Cancels any pending debounced or in-flight DisplayConfig D-Bus call.
     */
    cancelPending() {
        this._controller?.cancelAll();
        if (this._debounceTimeoutId) {
            GLib.Source.remove(this._debounceTimeoutId);
            this._debounceTimeoutId = 0;
        }
        this._requestCancellable = null;
    }

    /**
     * Downgrades Main.layoutManager.monitors to default gnome state (without "connector"
     * information).
     */
    downgradeGnomeMonitors() {
        this.gnomeMonitors.forEach(m => {
            delete m.connector;
        });
    }

    destroy() {
        this.cancelPending();
        this._controller = null;
        if (this._proxyCancellable) {
            this._proxyCancellable.cancel();
            this._proxyCancellable = null;
        }
        this.downgradeGnomeMonitors();
        this.proxy = null;
    }

    get monitorManager() {
        return global.backend.get_monitor_manager();
    }

    get gnomeMonitors() {
        return Main.layoutManager.monitors;
    }
}
