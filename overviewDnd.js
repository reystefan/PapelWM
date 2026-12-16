import Clutter from 'gi://Clutter';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';

import { NiriAnimator, OverviewLayout, Patches, Tiling, Utils } from './imports.js';

const { NIRI_PRESETS } = NiriAnimator;

const OVERVIEW_SCROLL_PROP = '_niri_overview_scroll';
const WHEEL_SCROLL_STEP_PX = 140;
const OVERVIEW_STRIP_PADDING_X = 24;

let signals = null;
let stSettings = null;
let reducedMotionSignalId = 0;
let enableAnimationsSignalId = 0;
let cursorTracker = null;

/** @type {Map<Workspace.Workspace, WorkspaceStripState>} */
let workspaceStates = null;

/** @type {Array<[object, string]>} */
let installedOverrides = null;

function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
}

/**
 * Evaluate whether Overview strip animations are permitted under GNOME Shell 51 settings.
 * @returns {boolean}
 */
export function shouldAnimate() {
    return NiriAnimator.animationsAllowed();
}

/**
 * Read pointer coordinates and modifier mask via Meta.CursorTracker (GNOME Shell 51).
 */
function getPointerCoordsAndMods() {
    const tracker = cursorTracker ?? global.backend?.get_cursor_tracker?.();
    if (tracker?.get_pointer) {
        const [point, mods] = tracker.get_pointer();
        if (point)
            return [point.x, point.y, mods ?? 0];
    }
    return global.get_pointer();
}

function isPaperStripLayout(layoutManager) {
    return Boolean(
        layoutManager &&
        layoutManager._layoutStrategy instanceof OverviewLayout.StripLayoutStrategy
    );
}

/**
 * Per-Workspace Overview strip state managing coordinates, clipping, and smooth scrolling.
 */
class WorkspaceStripState {
    constructor(workspace) {
        this.workspace = workspace;
        this.metaWorkspace = workspace.metaWorkspace;
        this.monitorIndex = workspace.monitorIndex;

        // Geometry populated by StripLayoutStrategy.computeWindowSlots()
        this.area = { x: 0, y: 0, width: 0, height: 0 };
        this.scale = 1.0;
        this.originX = 0;
        this.originY = 0;
        this.totalStripWidth = 0;
        this.workAreaHeight = 0;
        this.maxScrollX = 0;
        this.scrollInitialized = false;
        this.virtualColumns = [];
        this.windowOffsets = new Map();

        // Scroll state driven by NiriAnimator.driver
        this.scrollX = 0;
        this._scrollTarget = 0;
        this._panStartScrollX = 0;

        // Container clip state
        this._clipApplied = false;
        this._clipDesired = false;
        this._updatingClip = false;

        // Clutter 51 input controllers and signal handles
        this._scrollController = null;
        this._panGesture = null;
        this._destroyId = 0;
        this._stateValueId = 0;
        this._allocationId = 0;
        this._hasClipId = 0;

        this._attachControllers();
        this._attachClipSignals();
    }

    _attachControllers() {
        const host = this.workspace;
        if (!host)
            return;

        if (Clutter.ScrollController && Clutter.ScrollControllerFlags) {
            const flags =
                Clutter.ScrollControllerFlags.SCROLL_HORIZONTAL |
                Clutter.ScrollControllerFlags.SCROLL_VERTICAL;
            this._scrollController = new Clutter.ScrollController({ flags });
            this._scrollController.connect(
                'scroll',
                (_controller, _sprite, _source, dx, dy) => this._onScrollController(dx, dy)
            );
            host.add_action(this._scrollController);
        }

        if (Clutter.PanGesture) {
            this._panGesture = new Clutter.PanGesture({
                pan_axis: Clutter.PanAxis.X,
                begin_threshold: 4,
                required_button: Clutter.BUTTON_SECONDARY ?? 3,
            });

            this._panGesture.connect('may-recognize', () => {
                return Boolean(Main.overview.visible && this.maxScrollX > 0);
            });
            this._panGesture.connect('recognize', () => {
                this.stopScroll();
                this._panStartScrollX = this.scrollX;
            });
            this._panGesture.connect('pan-update', gesture => {
                const delta = gesture.get_accumulated_delta();
                if (!delta)
                    return;
                const stripDelta = -delta.get_x() / Math.max(0.1, this.scale);
                this.setScrollImmediate(this._panStartScrollX + stripDelta);
            });
            host.add_action(this._panGesture);
        }

        this._destroyId = host.connect('destroy', () => {
            this.destroy();
            workspaceStates?.delete(host);
        });
    }

    _attachClipSignals() {
        const container = this.workspace?._container;
        const lm = container?.layout_manager;
        const stateAdj = lm?._stateAdjustment;
        if (!container || !lm)
            return;

        if (stateAdj) {
            this._stateValueId = stateAdj.connect('notify::value', () => {
                if (!this.workspace)
                    return;
                if (isPaperStripLayout(lm) && stateAdj.value > 0.01) {
                    this._clipDesired = true;
                    this.applyOverviewClip(container.allocation);
                    if (!lm._layoutFrozen && lm._layout)
                        lm._lastBox = null;
                } else {
                    this.clearOverviewClip();
                }
            });
        }

        this._allocationId = container.connect('notify::allocation', () => {
            if (!this.workspace)
                return;
            this.syncOverviewClip();
        });

        this._hasClipId = container.connect('notify::has-clip', () => {
            if (this._updatingClip || !this._clipDesired || !this.workspace)
                return;
            if (!container.has_clip &&
                Main.overview.visible &&
                isPaperStripLayout(lm) &&
                (lm._stateAdjustment?.value ?? 0) > 0.01) {
                this.applyOverviewClip(container.allocation);
            }
        });
    }

    _onScrollController(dx, dy) {
        if (!Main.overview.visible || this.maxScrollX <= 0)
            return Clutter.EVENT_PROPAGATE;

        const [, , mods] = getPointerCoordsAndMods();
        const shiftHeld = (mods & Clutter.ModifierType.SHIFT_MASK) !== 0;

        let scrollDelta = 0;
        if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 0.001) {
            scrollDelta = dx * WHEEL_SCROLL_STEP_PX;
        } else if (shiftHeld && Math.abs(dy) > 0.001) {
            scrollDelta = dy * WHEEL_SCROLL_STEP_PX;
        } else {
            // Propagate plain vertical wheel so native Overview workspace switching works
            return Clutter.EVENT_PROPAGATE;
        }

        const container = this.workspace?._container;
        const baseTarget = NiriAnimator.driver.isAnimating(container, OVERVIEW_SCROLL_PROP)
            ? this._scrollTarget
            : this.scrollX;
        const nextTarget = clamp(baseTarget + scrollDelta, 0, this.maxScrollX);
        this.animateScrollTo(nextTarget);
        return Clutter.EVENT_STOP;
    }

    animateScrollTo(target, { initialVelocity } = {}) {
        const container = this.workspace?._container;
        if (!container)
            return;

        const clamped = clamp(target, 0, this.maxScrollX);
        this._scrollTarget = clamped;

        NiriAnimator.driver.animateSpring(
            container,
            OVERVIEW_SCROLL_PROP,
            clamped,
            NIRI_PRESETS.horizontalViewMovement,
            {
                from: this.scrollX,
                initialVelocity,
                onUpdate: val => {
                    if (!this.workspace)
                        return;
                    this.scrollX = clamp(val, 0, this.maxScrollX);
                    invalidateStripSlots(this.workspace);
                },
                onComplete: () => {
                    if (!this.workspace)
                        return;
                    this.scrollX = clamp(this._scrollTarget, 0, this.maxScrollX);
                    invalidateStripSlots(this.workspace);
                },
            }
        );
    }

    stopScroll() {
        const container = this.workspace?._container;
        if (container)
            NiriAnimator.driver.cancelProperty(container, OVERVIEW_SCROLL_PROP);
        this._scrollTarget = this.scrollX;
    }

    setScrollImmediate(x) {
        const clamped = clamp(x, 0, this.maxScrollX);
        const container = this.workspace?._container;
        if (container)
            NiriAnimator.driver.cancelProperty(container, OVERVIEW_SCROLL_PROP);
        this.scrollX = clamped;
        this._scrollTarget = clamped;
        if (this.workspace)
            invalidateStripSlots(this.workspace);
    }

    clampScrollBounds() {
        this.scrollX = clamp(this.scrollX, 0, this.maxScrollX);
        this._scrollTarget = clamp(this._scrollTarget, 0, this.maxScrollX);
    }

    syncInitialScrollFromSpace(space) {
        if (this.scrollInitialized || !space)
            return;
        // In PaperWM, space.targetX is <= 0 as the strip advances to the right
        const initialX = clamp(-(space.targetX ?? 0), 0, this.maxScrollX);
        this.scrollInitialized = true;
        const container = this.workspace?._container;
        if (container)
            NiriAnimator.driver.cancelProperty(container, OVERVIEW_SCROLL_PROP);
        this.scrollX = initialX;
        this._scrollTarget = initialX;
    }

    ensureWindowVisibleInStrip(metaWindow, animate = true) {
        for (const col of this.virtualColumns) {
            if (!col.windows.some(w => w.metaWindow === metaWindow))
                continue;

            const visibleStripWidth = Math.max(
                1,
                (this.area.width - 2 * OVERVIEW_STRIP_PADDING_X) / Math.max(0.1, this.scale)
            );
            let targetScroll = this.scrollX;
            if (col.x < this.scrollX)
                targetScroll = col.x;
            else if (col.x + col.width > this.scrollX + visibleStripWidth)
                targetScroll = col.x + col.width - visibleStripWidth;

            targetScroll = clamp(targetScroll, 0, this.maxScrollX);
            if (animate)
                this.animateScrollTo(targetScroll);
            else
                this.setScrollImmediate(targetScroll);
            return;
        }
    }

    workspaceToStrip(xWs, yWs) {
        const safeScale = Math.max(0.05, this.scale);
        return [
            (xWs - this.originX) / safeScale + this.scrollX,
            (yWs - this.originY) / safeScale,
        ];
    }

    stripToWorkspaceRect(rect) {
        return {
            x: Math.round(this.originX + (rect.x - this.scrollX) * this.scale),
            y: Math.round(this.originY + rect.y * this.scale),
            width: Math.max(6, Math.round(rect.width * this.scale)),
            height: Math.max(6, Math.round(rect.height * this.scale)),
        };
    }

    applyOverviewClip(box) {
        const container = this.workspace?._container;
        if (!container || !box)
            return;
        const w = Math.max(0, (box.x2 ?? 0) - (box.x1 ?? 0));
        const h = Math.max(0, (box.y2 ?? 0) - (box.y1 ?? 0));
        if (w <= 0 || h <= 0)
            return;

        this._clipDesired = true;
        this._updatingClip = true;
        try {
            container.set_clip(0, 0, w, h);
            this._clipApplied = true;
        } finally {
            this._updatingClip = false;
        }
    }

    clearOverviewClip() {
        this._clipDesired = false;
        const container = this.workspace?._container;
        if (this._clipApplied && container) {
            this._updatingClip = true;
            try {
                container.remove_clip();
                this._clipApplied = false;
            } finally {
                this._updatingClip = false;
            }
        }
    }

    syncOverviewClip(fallbackBox = null) {
        const container = this.workspace?._container;
        const lm = container?.layout_manager;
        if (!container || !lm)
            return;

        if (isPaperStripLayout(lm) &&
            Main.overview.visible &&
            (lm._stateAdjustment?.value ?? 0) > 0.01) {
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

    settleMotionNow() {
        this.setScrollImmediate(this._scrollTarget);
    }

    destroy() {
        this.stopScroll();
        this.clearOverviewClip();

        const container = this.workspace?._container;
        const stateAdj = container?.layout_manager?._stateAdjustment;

        if (stateAdj && this._stateValueId !== 0) {
            try {
                stateAdj.disconnect(this._stateValueId);
            } catch (e) {
                // Adjustment may already be disposed
            }
            this._stateValueId = 0;
        }

        if (container) {
            if (this._allocationId !== 0) {
                try {
                    container.disconnect(this._allocationId);
                } catch (e) {
                    // Container may already be disposed
                }
                this._allocationId = 0;
            }
            if (this._hasClipId !== 0) {
                try {
                    container.disconnect(this._hasClipId);
                } catch (e) {
                    // Container may already be disposed
                }
                this._hasClipId = 0;
            }
        }

        if (this.workspace) {
            if (this._scrollController) {
                try {
                    this.workspace.remove_action(this._scrollController);
                } catch (e) {
                    // Workspace may already be disposed
                }
            }
            if (this._panGesture) {
                try {
                    this.workspace.remove_action(this._panGesture);
                } catch (e) {
                    // Workspace may already be disposed
                }
            }
            if (this._destroyId !== 0) {
                try {
                    this.workspace.disconnect(this._destroyId);
                } catch (e) {
                    // Workspace may already be disposed
                }
                this._destroyId = 0;
            }
        }

        this._scrollController = null;
        this._panGesture = null;
        this.windowOffsets.clear();
        this.virtualColumns = [];
        this.workspace = null;
    }
}

export function getOrCreateWorkspaceState(workspace) {
    if (!workspaceStates || !workspace)
        return null;
    let state = workspaceStates.get(workspace);
    if (!state) {
        state = new WorkspaceStripState(workspace);
        workspaceStates.set(workspace, state);
    }
    return state;
}

export function getStateForLayout(layoutManager) {
    if (!workspaceStates || !layoutManager)
        return null;
    const container = layoutManager._container;
    const ws = container?.get_parent?.();
    if (ws && ws instanceof Workspace.Workspace)
        return getOrCreateWorkspaceState(ws);

    for (const [workspace, state] of workspaceStates) {
        if (workspace?._container?.layout_manager === layoutManager)
            return state;
    }
    return null;
}

export function getActiveDraggedWindow() {
    return null;
}

/**
 * Lightweight slot invalidation: clears _lastBox without touching _needsLayout
 * unless rebuildTopology is true, avoiding GNOME Shell's 200 ms animateAllocation.
 */
export function invalidateStripSlots(workspace, rebuildTopology = false) {
    const lm = workspace?._container?.layout_manager;
    if (!lm || !lm._layoutStrategy)
        return;
    if (rebuildTopology)
        lm._needsLayout = true;
    else if (!lm._layout)
        return;
    lm._lastBox = null;
    lm.layout_changed();
}

function installPrototypeOverride(cls, methodName, fn) {
    if (typeof cls?.prototype?.[methodName] !== 'function')
        return;
    Patches.registerOverridePrototype(cls, methodName, fn);
    Patches.enableOverride(cls.prototype, methodName);
    installedOverrides.push([cls.prototype, methodName]);
}

export function enable(_extension) {
    signals = new Utils.Signals();
    workspaceStates = new Map();
    installedOverrides = [];
    cursorTracker = global.backend?.get_cursor_tracker?.() ?? null;

    stSettings = St.Settings.get();
    if (stSettings) {
        const onMotionSettingChanged = () => {
            if (!shouldAnimate() && workspaceStates) {
                for (const st of workspaceStates.values())
                    st.settleMotionNow();
            }
        };
        reducedMotionSignalId = stSettings.connect('notify::reduced-motion', onMotionSettingChanged);
        enableAnimationsSignalId = stSettings.connect('notify::enable-animations', onMotionSettingChanged);
    }

    // Intercept _getWindowSlots (GJS ignores post-registerClass vfunc_allocate overrides)
    installPrototypeOverride(Workspace.WorkspaceLayout, '_getWindowSlots', function(containerBox) {
        const orig = Patches.getSavedPrototype(Workspace.WorkspaceLayout, '_getWindowSlots');
        const rawBox = containerBox ? {
            x1: containerBox.x1,
            y1: containerBox.y1,
            x2: containerBox.x2,
            y2: containerBox.y2,
        } : null;

        const slots = orig.call(this, containerBox);

        if (isPaperStripLayout(this)) {
            const state = getStateForLayout(this);
            state?.syncOverviewClip(rawBox);
        }

        return slots;
    });

    signals.connect(Main.overview, 'showing', () => {
        if (!workspaceStates)
            return;
        for (const state of workspaceStates.values())
            state.scrollInitialized = false;
    });

    signals.connect(Main.overview, 'hiding', () => {
        if (!workspaceStates)
            return;
        for (const state of workspaceStates.values()) {
            state.stopScroll();
            state.clearOverviewClip();
            const space = Tiling.spaces?.spaceOf(state.metaWorkspace);
            if (space && space.monitor?.index === state.monitorIndex && state.maxScrollX > 0) {
                const desiredTargetX = -Math.round(state.scrollX);
                if (!space.selectedWindow) {
                    space.targetX = desiredTargetX;
                    space.cloneContainer.x = desiredTargetX;
                }
            }
        }
    });

    signals.connect(Main.overview, 'hidden', () => {
        if (!workspaceStates)
            return;
        for (const state of workspaceStates.values()) {
            state.stopScroll();
            state.clearOverviewClip();
            state.scrollInitialized = false;
        }
    });
}

/**
 * Synchronous disable required by GNOME Shell 51: cancels active NiriAnimator tracks,
 * removes Clutter controllers, clears container clips, and unregisters overrides.
 */
export function disable() {
    if (stSettings) {
        if (reducedMotionSignalId !== 0) {
            stSettings.disconnect(reducedMotionSignalId);
            reducedMotionSignalId = 0;
        }
        if (enableAnimationsSignalId !== 0) {
            stSettings.disconnect(enableAnimationsSignalId);
            enableAnimationsSignalId = 0;
        }
        stSettings = null;
    }

    if (signals) {
        signals.destroy();
        signals = null;
    }

    if (workspaceStates) {
        for (const state of workspaceStates.values())
            state.destroy();
        workspaceStates.clear();
        workspaceStates = null;
    }

    if (installedOverrides) {
        for (const [proto, methodName] of [...installedOverrides].reverse())
            Patches.unregisterOverride(proto, methodName);
        installedOverrides = null;
    }

    cursorTracker = null;
}
