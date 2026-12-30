/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors
 */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { scaleDurationMs } from '../niri/math.js';
import { driver as NiriDriver, animationsAllowed } from '../niri/driver.js';
import { clamp } from './dropTarget.js';
import {
    EDGE_SCROLL_SLIDE_SCALE,
    EDGE_SCROLL_SLIDE_SPRING,
    computeEdgeScrollLayout,
    computeIndicatorX,
    evaluateEdgeScrollHit,
    resolveAvailableScrollDirections,
} from './edgeScrollMath.js';
import { resolveEdgeScrollStyle } from './minimapThemeMath.js';

const FADE_IN_DURATION_MS = 160;
const FADE_OUT_DURATION_MS = 150;
const SLIDE_PROP_LEFT = '_niri_overview_edge_slide_left';
const SLIDE_PROP_RIGHT = '_niri_overview_edge_slide_right';

function resolveMonitorIndexAtStagePoint(stageX, stageY, fallbackIndex = -1) {
    const monitors = Main.layoutManager.monitors;
    if (Array.isArray(monitors)) {
        for (let i = 0; i < monitors.length; i++) {
            const m = monitors[i];
            if (stageX >= m.x && stageX < m.x + m.width &&
                stageY >= m.y && stageY < m.y + m.height) {
                return i;
            }
        }
    }
    return fallbackIndex >= 0 ? fallbackIndex : Main.layoutManager.primaryIndex;
}

function findActiveOverviewWorkspaceForMonitor(monitorIndex) {
    const views = Main.overview?._overview?._controls?._workspacesDisplay?._workspacesViews;
    if (!Array.isArray(views))
        return null;

    for (const view of views) {
        if (!view || view._monitorIndex !== monitorIndex)
            continue;
        const wsView = view._workspacesView ?? view;
        const workspace = wsView.getActiveWorkspace();
        if (!workspace || workspace.monitorIndex !== monitorIndex)
            continue;

        let hasLeftNeighbor = false;
        let hasRightNeighbor = false;
        if (Array.isArray(wsView._workspaces) && wsView._workspaces.length > 1) {
            const vertical = global.workspace_manager.layout_rows === -1;
            if (!vertical) {
                const idx = wsView._workspaces.indexOf(workspace);
                const hasPrev = idx > 0;
                const hasNext = idx >= 0 && idx < wsView._workspaces.length - 1;
                const rtl = wsView.text_direction === Clutter.TextDirection.RTL;
                hasLeftNeighbor = rtl ? hasNext : hasPrev;
                hasRightNeighbor = rtl ? hasPrev : hasNext;
            }
        }

        return { workspace, hasLeftNeighbor, hasRightNeighbor };
    }
    return null;
}

/**
 * Renders and orchestrates non-overlapping left/right auto-scroll pill indicators outside
 * the active Overview workspace wallpaper rectangle during window and dock-app DnD.
 */
export class OverviewEdgeScrollIndicators {
    constructor(host) {
        this._host = host;
        this._layer = null;
        this._layerDestroyId = 0;
        this._activeWorkspace = null;
        this._scrollingWorkspace = null;
        this._syncLaterId = 0;
        this._sides = null;
    }

    getActiveWorkspace() {
        return this._scrollingWorkspace ?? this._activeWorkspace;
    }

    _cancelSyncLater() {
        if (this._syncLaterId !== 0) {
            const id = this._syncLaterId;
            this._syncLaterId = 0;
            global.compositor.get_laters().remove(id);
        }
    }

    _resolveContext(stageX, stageY, preferredWorkspace = null) {
        const workspaceStates = this._host.getWorkspaceStates();
        if (!workspaceStates || !Main.overview.visible || Main.overview.closing ||
            Main.overview.animationInProgress) {
            return null;
        }

        const fallbackMonitor = preferredWorkspace?.monitorIndex ?? Main.layoutManager.primaryIndex;
        const monitorIndex = resolveMonitorIndexAtStagePoint(stageX, stageY, fallbackMonitor);
        const monitorRect = Main.layoutManager.monitors[monitorIndex];
        if (!monitorRect)
            return null;

        const activeInfo = findActiveOverviewWorkspaceForMonitor(monitorIndex);
        if (!activeInfo)
            return null;

        const { workspace, hasLeftNeighbor, hasRightNeighbor } = activeInfo;
        const space = workspace.metaWorkspace
            ? this._host.getSpaceForWorkspace(workspace.metaWorkspace)
            : null;
        if (!space || space.monitor?.index !== monitorIndex ||
            !this._host.isPaperStripWorkspace(workspace)) {
            return null;
        }

        const state = workspaceStates.get(workspace);
        if (!state)
            return null;

        const wallpaperRect = state.getWallpaperStageRect();
        if (!wallpaperRect)
            return null;

        const scaleFactor = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const layout = computeEdgeScrollLayout({
            wallpaperRect,
            monitorRect,
            scaleFactor,
            hasLeftNeighbor,
            hasRightNeighbor,
        });
        const { canScrollLeft, canScrollRight } = resolveAvailableScrollDirections({
            canScroll: state.canScroll(),
            scrollX: state.scrollX,
            minScrollX: state.minScrollX,
            maxScrollX: state.maxScrollX,
        });

        return {
            workspace,
            state,
            wallpaperRect,
            layout,
            canScrollLeft,
            canScrollRight,
        };
    }

    _stopScrollOnWorkspace(workspace, { unfreezeIfIdle = false } = {}) {
        const state = workspace ? this._host.getWorkspaceStates()?.get(workspace) : null;
        if (!state)
            return;
        state.stopEdgeAutoScroll();
        if (unfreezeIfIdle && !this._host.isDragActive()) {
            state.unfreezeZoom();
            state.syncMinimapInteractivity();
        }
    }

    _syncAtPoint(stageX, stageY, { preferredWorkspace = null, immediate = false } = {}) {
        if (!this._host.isDragActive()) {
            this.onDragEnded(immediate);
            return false;
        }

        const ctx = this._resolveContext(stageX, stageY, preferredWorkspace);
        if (!ctx) {
            if (this._scrollingWorkspace) {
                this._stopScrollOnWorkspace(this._scrollingWorkspace);
                this._scrollingWorkspace = null;
            }
            this.hide(immediate);
            return false;
        }

        const { workspace, state, wallpaperRect, layout, canScrollLeft, canScrollRight } = ctx;
        if (this._scrollingWorkspace && this._scrollingWorkspace !== workspace)
            this._stopScrollOnWorkspace(this._scrollingWorkspace);

        if (!canScrollLeft && !canScrollRight) {
            state.stopEdgeAutoScroll();
            this._scrollingWorkspace = null;
            this.hide(immediate);
            return false;
        }

        this._scrollingWorkspace = workspace;
        const hit = evaluateEdgeScrollHit({
            stageX,
            stageY,
            wallpaperRect,
            layout,
            canScrollLeft,
            canScrollRight,
        });

        if (hit.dir !== 0) {
            state.freezeZoom();
            state.syncMinimapInteractivity();
            state.clearDropTargetForEdgeScroll();
            state.updateExternalEdgeAutoScroll({
                dir: hit.dir,
                speedFraction: hit.speedFraction,
                onScrollChanged: () => this._syncAfterTick(workspace),
            });
            this.update({
                workspace,
                layout,
                canScrollLeft,
                canScrollRight,
                activeDir: hit.dir,
                slideProgress: hit.slideProgress,
                immediate,
            });
            return true;
        }

        state.stopEdgeAutoScroll();
        this.update({
            workspace,
            layout,
            canScrollLeft,
            canScrollRight,
            activeDir: 0,
            slideProgress: 0,
            immediate,
        });
        return false;
    }

    _syncAfterTick(workspace) {
        if (!this._host || !this._host.isDragActive()) {
            this.onDragEnded(false);
            return;
        }
        const [stageX, stageY] = this._host.getPointerCoordsAndMods();
        this._syncAtPoint(stageX, stageY, { preferredWorkspace: workspace });
    }

    scheduleSync(workspace = null) {
        if (!this._host.isDragActive() || this._syncLaterId !== 0)
            return;
        if (workspace && this._scrollingWorkspace && this._scrollingWorkspace !== workspace)
            return;
        this._syncLaterId = this._host.laterAdd(Meta.LaterType.BEFORE_REDRAW, () => {
            this._syncLaterId = 0;
            if (!this._host || !this._host.isDragActive())
                return GLib.SOURCE_REMOVE;
            const [stageX, stageY] = this._host.getPointerCoordsAndMods();
            this._syncAtPoint(stageX, stageY, { preferredWorkspace: workspace });
            return GLib.SOURCE_REMOVE;
        });
    }

    onDragStarted(preferredWorkspace = null) {
        if (!this._host.isDragActive())
            return;
        const [stageX, stageY] = this._host.getPointerCoordsAndMods();
        this._syncAtPoint(stageX, stageY, { preferredWorkspace });
        this.scheduleSync(preferredWorkspace);
    }

    onDragEnded(immediate = false) {
        this._cancelSyncLater();
        if (this._scrollingWorkspace) {
            const prevWs = this._scrollingWorkspace;
            this._scrollingWorkspace = null;
            this._stopScrollOnWorkspace(prevWs, { unfreezeIfIdle: true });
        }
        this.hide(immediate);
    }

    onWorkspaceDestroyed(workspace) {
        if (this._scrollingWorkspace === workspace || this._activeWorkspace === workspace) {
            this._cancelSyncLater();
            this._scrollingWorkspace = null;
            this.hide(true);
        }
    }

    handleDragMotion(dragEvent) {
        return this._syncAtPoint(dragEvent.x, dragEvent.y);
    }

    isPointerInActiveZone() {
        if (!this._host.isDragActive())
            return false;
        const [stageX, stageY] = this._host.getPointerCoordsAndMods();
        const ctx = this._resolveContext(stageX, stageY, this._scrollingWorkspace);
        if (!ctx)
            return false;
        const hit = evaluateEdgeScrollHit({
            stageX,
            stageY,
            wallpaperRect: ctx.wallpaperRect,
            layout: ctx.layout,
            canScrollLeft: ctx.canScrollLeft,
            canScrollRight: ctx.canScrollRight,
        });
        return hit.dir !== 0;
    }

    _createSideEntry(side) {
        const isLeft = side === 'left';
        const icon = new St.Icon({
            name: isLeft
                ? 'papelwm-overview-edge-scroll-icon-left'
                : 'papelwm-overview-edge-scroll-icon-right',
            style_class: 'papelwm-overview-edge-scroll-icon',
            icon_name: isLeft
                ? 'carousel-arrow-previous-symbolic'
                : 'carousel-arrow-next-symbolic',
            reactive: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const actor = new St.Bin({
            name: isLeft
                ? 'papelwm-overview-edge-scroll-left'
                : 'papelwm-overview-edge-scroll-right',
            style_class: isLeft
                ? 'papelwm-overview-edge-scroll papelwm-overview-edge-scroll-left'
                : 'papelwm-overview-edge-scroll papelwm-overview-edge-scroll-right',
            reactive: false,
            visible: false,
            opacity: 0,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            child: icon,
        });

        return {
            side,
            actor,
            icon,
            propName: isLeft ? SLIDE_PROP_LEFT : SLIDE_PROP_RIGHT,
            visible: false,
            active: false,
            slideProgress: 0,
            slideTarget: 0,
            sideLayout: null,
            iconLogicalSize: 0,
            appliedContainerStyle: null,
            appliedIconStyle: null,
        };
    }

    _ensureActors() {
        if (this._layer && this._sides)
            return true;

        const overviewGroup = Main.layoutManager.overviewGroup;
        if (!overviewGroup)
            return false;

        this._layer = new Clutter.Actor({
            name: 'papelwm-overview-edge-scroll-layer',
            reactive: false,
            visible: true,
        });
        Shell.util_set_hidden_from_pick(this._layer, true);
        this._layerDestroyId = this._layer.connect('destroy', () => {
            this._layer = null;
            this._layerDestroyId = 0;
            this._sides = null;
            this._activeWorkspace = null;
        });

        overviewGroup.add_child(this._layer);
        const overviewActor = Main.overview._overview;
        if (overviewActor && overviewActor.get_parent() === overviewGroup)
            overviewGroup.set_child_above_sibling(this._layer, overviewActor);

        const left = this._createSideEntry('left');
        const right = this._createSideEntry('right');
        this._layer.add_child(left.actor);
        this._layer.add_child(right.actor);
        this._sides = { left, right };
        this.applyTheme(this._host.getMinimapPalette());
        return true;
    }

    _syncLayerStacking() {
        const overviewGroup = Main.layoutManager.overviewGroup;
        const overviewActor = Main.overview._overview;
        if (!this._layer || !overviewGroup || this._layer.get_parent() !== overviewGroup)
            return;
        if (overviewActor && overviewActor.get_parent() === overviewGroup &&
            this._layer.get_previous_sibling() !== overviewActor) {
            overviewGroup.set_child_above_sibling(this._layer, overviewActor);
        }
    }

    _applySideTheme(entry, palette) {
        const style = resolveEdgeScrollStyle(palette, { isActive: entry.active });
        const containerStyle = style?.container ?? null;
        const iconStyle = style?.icon ?? null;
        if (containerStyle !== entry.appliedContainerStyle) {
            entry.appliedContainerStyle = containerStyle;
            entry.actor.set_style(containerStyle);
        }
        if (iconStyle !== entry.appliedIconStyle) {
            entry.appliedIconStyle = iconStyle;
            entry.icon.set_style(iconStyle);
        }
    }

    applyTheme(palette = null) {
        if (!this._sides)
            return;
        const resolved = palette ?? this._host.getMinimapPalette();
        this._applySideTheme(this._sides.left, resolved);
        this._applySideTheme(this._sides.right, resolved);
    }

    _applySideGeometry(entry, sideLayout) {
        entry.sideLayout = sideLayout;
        if (!sideLayout)
            return;

        const x = computeIndicatorX(sideLayout, entry.slideProgress);
        entry.actor.set_position(x, sideLayout.y);
        entry.actor.set_size(sideLayout.width, sideLayout.height);

        if (entry.iconLogicalSize !== sideLayout.iconLogicalSize) {
            entry.iconLogicalSize = sideLayout.iconLogicalSize;
            entry.icon.icon_size = sideLayout.iconLogicalSize;
        }
    }

    _setSideActive(entry, isActive, palette) {
        const nextActive = Boolean(isActive);
        if (entry.active === nextActive)
            return;
        entry.active = nextActive;
        if (nextActive)
            entry.actor.add_style_class_name('active');
        else
            entry.actor.remove_style_class_name('active');
        this._applySideTheme(entry, palette);
    }

    _animateSideSlide(entry, targetProgress, { immediate = false } = {}) {
        const target = clamp(targetProgress, 0, 1);
        const sameTarget = Math.abs(target - entry.slideTarget) < 1e-4;
        entry.slideTarget = target;

        if (immediate || !animationsAllowed()) {
            NiriDriver.cancelProperty(entry.actor, entry.propName);
            entry.slideProgress = target;
            if (entry.sideLayout) {
                entry.actor.set_position(
                    computeIndicatorX(entry.sideLayout, entry.slideProgress),
                    entry.sideLayout.y
                );
            }
            return;
        }

        if (sameTarget &&
            (NiriDriver.isAnimating(entry.actor, entry.propName) ||
             Math.abs(entry.slideProgress - target) < 1e-4)) {
            return;
        }

        NiriDriver.animateSpring(
            entry.actor,
            entry.propName,
            target * EDGE_SCROLL_SLIDE_SCALE,
            EDGE_SCROLL_SLIDE_SPRING,
            {
                from: entry.slideProgress * EDGE_SCROLL_SLIDE_SCALE,
                onUpdate: val => {
                    if (!this._sides)
                        return;
                    entry.slideProgress = clamp(val / EDGE_SCROLL_SLIDE_SCALE, 0, 1);
                    if (entry.sideLayout) {
                        entry.actor.set_position(
                            computeIndicatorX(entry.sideLayout, entry.slideProgress),
                            entry.sideLayout.y
                        );
                    }
                },
                onComplete: () => {
                    if (!this._sides)
                        return;
                    entry.slideProgress = entry.slideTarget;
                    if (entry.sideLayout) {
                        entry.actor.set_position(
                            computeIndicatorX(entry.sideLayout, entry.slideProgress),
                            entry.sideLayout.y
                        );
                    }
                },
            }
        );
    }

    _updateSide(entry, {
        shouldShow,
        sideLayout,
        isActive,
        slideProgress,
        workspaceSwitched,
        immediate,
        palette,
    }) {
        if (workspaceSwitched) {
            NiriDriver.cancelProperty(entry.actor, entry.propName);
            entry.slideProgress = 0;
            entry.slideTarget = 0;
        }

        if (shouldShow && sideLayout) {
            const wasVisible = entry.visible;
            entry.visible = true;
            this._setSideActive(entry, isActive, palette);
            this._applySideGeometry(entry, sideLayout);
            this._animateSideSlide(entry, slideProgress, {
                immediate: immediate || workspaceSwitched || (!wasVisible && !entry.actor.visible),
            });

            if (immediate || !animationsAllowed()) {
                entry.actor.remove_transition('opacity');
                entry.actor.opacity = 255;
                entry.actor.show();
            } else if (!wasVisible || !entry.actor.visible) {
                entry.actor.remove_transition('opacity');
                if (!entry.actor.visible) {
                    entry.actor.opacity = 0;
                    entry.actor.show();
                }
                entry.actor.ease({
                    opacity: 255,
                    duration: scaleDurationMs(FADE_IN_DURATION_MS, NiriDriver.getAnimationSpeed()),
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            }
            return;
        }

        const wasVisible = entry.visible;
        entry.visible = false;
        this._setSideActive(entry, false, palette);
        if (sideLayout)
            entry.sideLayout = sideLayout;

        if (immediate || workspaceSwitched || !animationsAllowed() || !entry.actor.visible) {
            NiriDriver.cancelProperty(entry.actor, entry.propName);
            entry.slideProgress = 0;
            entry.slideTarget = 0;
            entry.actor.remove_all_transitions();
            entry.actor.opacity = 0;
            entry.actor.hide();
            return;
        }

        // Keep an active fade-out running across subsequent sync/dragMotion calls
        if (!wasVisible) {
            if (entry.actor.get_transition('opacity'))
                return;
            NiriDriver.cancelProperty(entry.actor, entry.propName);
            entry.slideProgress = 0;
            entry.slideTarget = 0;
            entry.actor.opacity = 0;
            entry.actor.hide();
            return;
        }

        this._animateSideSlide(entry, 0, { immediate: false });
        entry.actor.remove_transition('opacity');
        entry.actor.ease({
            opacity: 0,
            duration: scaleDurationMs(FADE_OUT_DURATION_MS, NiriDriver.getAnimationSpeed()),
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (!this._sides || entry.visible)
                    return;
                NiriDriver.cancelProperty(entry.actor, entry.propName);
                entry.slideProgress = 0;
                entry.slideTarget = 0;
                entry.actor.hide();
            },
        });
    }

    /**
     * Synchronize visibility, geometry, active highlight, and slide displacement for both sides.
     */
    update({
        workspace,
        layout,
        canScrollLeft = false,
        canScrollRight = false,
        activeDir = 0,
        slideProgress = 0,
        immediate = false,
    }) {
        const showLeft = Boolean(canScrollLeft && layout?.left);
        const showRight = Boolean(canScrollRight && layout?.right);

        if (!workspace || (!showLeft && !showRight)) {
            this.hide(immediate);
            return;
        }

        if (!this._ensureActors())
            return;

        this._syncLayerStacking();
        const workspaceSwitched = this._activeWorkspace !== null && this._activeWorkspace !== workspace;
        this._activeWorkspace = workspace;
        const palette = this._host.getMinimapPalette();

        this._updateSide(this._sides.left, {
            shouldShow: showLeft,
            sideLayout: layout.left,
            isActive: showLeft && activeDir === -1,
            slideProgress: showLeft && activeDir === -1 ? slideProgress : 0,
            workspaceSwitched,
            immediate,
            palette,
        });
        this._updateSide(this._sides.right, {
            shouldShow: showRight,
            sideLayout: layout.right,
            isActive: showRight && activeDir === 1,
            slideProgress: showRight && activeDir === 1 ? slideProgress : 0,
            workspaceSwitched,
            immediate,
            palette,
        });
    }

    hide(immediate = false) {
        this._activeWorkspace = null;
        if (!this._sides)
            return;
        const palette = this._host.getMinimapPalette();
        for (const entry of [this._sides.left, this._sides.right]) {
            this._updateSide(entry, {
                shouldShow: false,
                sideLayout: entry.sideLayout,
                isActive: false,
                slideProgress: 0,
                workspaceSwitched: false,
                immediate,
                palette,
            });
        }
    }

    settleMotionNow() {
        if (!this._sides)
            return;
        for (const entry of [this._sides.left, this._sides.right]) {
            NiriDriver.cancelProperty(entry.actor, entry.propName);
            entry.actor.remove_all_transitions();
            entry.slideProgress = entry.visible ? entry.slideTarget : 0;
            if (entry.visible && entry.sideLayout) {
                entry.actor.set_position(
                    computeIndicatorX(entry.sideLayout, entry.slideProgress),
                    entry.sideLayout.y
                );
                entry.actor.opacity = 255;
                entry.actor.show();
            } else {
                entry.slideProgress = 0;
                entry.slideTarget = 0;
                entry.actor.opacity = 0;
                entry.actor.hide();
            }
        }
    }

    destroy() {
        this._cancelSyncLater();
        this._scrollingWorkspace = null;
        this._activeWorkspace = null;
        if (this._sides) {
            for (const entry of [this._sides.left, this._sides.right]) {
                NiriDriver.cancelProperty(entry.actor, entry.propName);
                entry.actor.remove_all_transitions();
            }
            this._sides = null;
        }
        if (this._layer) {
            const layer = this._layer;
            this._layer = null;
            if (this._layerDestroyId !== 0) {
                const id = this._layerDestroyId;
                this._layerDestroyId = 0;
                layer.disconnect(id);
            }
            layer.destroy();
        }
        this._host = null;
    }
}
