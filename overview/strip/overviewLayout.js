/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * UnalignedLayoutStrategy derived from GNOME Shell js/ui/workspace.js (Copyright (C) GNOME Shell authors)
 * Copyright (C) 2017-2026 PaperWM contributors
 * Copyright (C) 2026 PapelWM contributors
 */

import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';

import * as Settings from '../../shared/settings.js';
import * as WindowState from '../../core/windowState.js';
import * as OverviewDnd from '../overviewDnd.js';
import * as OverviewResize from '../overviewResize.js';
import * as OverviewSlotMotion from '../overviewSlotMotion.js';
import { applySlotOffset } from '../overviewMotionMath.js';
import {
    USER_MIN_ZOOM,
    computeEffectiveMaxZoom,
    computeOverviewOriginY,
    computeStripScrollBounds,
} from './overviewScrollMath.js';
export { UnalignedLayoutStrategy, sortWindows } from './unalignedLayout.js';

function resolveWindowTiledWidth(metaWindow, fallbackWidth) {
    const ovTarget = OverviewResize.getActiveTargetSize(metaWindow);
    if (ovTarget?.width > 0)
        return ovTarget.width;
    if (WindowState.isResizing(metaWindow) && metaWindow._targetWidth > 0)
        return metaWindow._targetWidth;
    if (metaWindow.fullscreen || metaWindow._fullscreen_lock) {
        const tiledWidth = metaWindow._fullscreen_frame?.tiledWidth;
        if (tiledWidth !== undefined && tiledWidth !== null)
            return tiledWidth;
    }
    return fallbackWidth;
}

function resolveWindowTiledHeight(metaWindow, fallbackHeight) {
    const ovTarget = OverviewResize.getActiveTargetSize(metaWindow);
    if (ovTarget?.height > 0)
        return ovTarget.height;
    if (WindowState.isResizing(metaWindow) && metaWindow._targetHeight > 0)
        return metaWindow._targetHeight;
    return fallbackHeight;
}

/**
 * Layout strategy projecting the 2D [[MetaWindow]] Space strip 1:1 into GNOME Shell 51's
 * Overview using the Workspace card's exact workarea scale and PaperWM clone coordinates.
 */
export class StripLayoutStrategy extends Workspace.LayoutStrategy {
    constructor({ monitor, space, layoutManager, rowSpacing = 12, columnSpacing = 12, centerFocusMode = 1 }) {
        super({ monitor, rowSpacing, columnSpacing });
        this.isPaperStripLayout = true;
        this._space = space;
        this._layoutManager = layoutManager;
        this._centerFocusMode = centerFocusMode;
    }

    computeLayout(windows, _layoutParams = {}) {
        const space = this._space;
        const draggedWindow = OverviewDnd.getActiveDraggedWindow();
        const draggedPreview = OverviewDnd.getActiveDraggedPreview();
        const gap = Settings.prefs?.window_gap ?? this._columnSpacing;
        if (!this._monitor || !Main.layoutManager.monitors.includes(this._monitor)) {
            return {
                columns: [],
                floatingEntries: [],
                totalStripWidth: 0,
                workArea: { x: 0, y: 0, width: 1, height: 1 },
                workAreaOffsetX: 0,
                workAreaOffsetY: 0,
                stripTopY: 0,
                workAreaHeight: 1,
                isDraggingThisSpace: false,
                numRows: 1,
                rows: [],
            };
        }
        const workArea = Main.layoutManager.getWorkAreaForMonitor(this._monitor.index);
        const workAreaOffsetX = workArea.x - this._monitor.x;
        const workAreaOffsetY = workArea.y - this._monitor.y;
        const vMarginTop = Settings.prefs?.vertical_margin ?? 0;
        const vMarginBottom = Settings.prefs?.vertical_margin_bottom ?? 0;
        const availH = Math.max(200, workArea.height - vMarginTop - vMarginBottom);
        const maxColW = Math.max(
            240,
            workArea.width - 2 * (Settings.prefs?.minimum_margin ?? 0)
        );

        const previewByWin = new Map();
        for (const preview of windows) {
            if (preview?.metaWindow)
                previewByWin.set(preview.metaWindow, preview);
        }

        const isDraggingThisSpace = Boolean(
            draggedPreview &&
            draggedWindow &&
            previewByWin.get(draggedWindow) === draggedPreview &&
            (space.indexOf(draggedWindow) !== -1 || space.isFloating(draggedWindow))
        );

        const columns = [];
        const placed = new Set();
        let cursorX = gap;

        for (let colIdx = 0; colIdx < space.length; colIdx++) {
            const rawCol = space[colIdx];
            const activeWins = [];

            for (let rowIdx = 0; rowIdx < rawCol.length; rowIdx++) {
                const mw = rawCol[rowIdx];
                if (!mw)
                    continue;
                const preview = previewByWin.get(mw);
                if (preview && preview !== draggedPreview) {
                    activeWins.push({ metaWindow: mw, preview });
                    placed.add(mw);
                }
            }

            if (activeWins.length === 0)
                continue;

            const hasCloneTargets = activeWins.every(({ metaWindow }) =>
                Number.isFinite(metaWindow.clone?.targetX) &&
                Number.isFinite(metaWindow.clone?.targetY)
            );

            if (!isDraggingThisSpace && hasCloneTargets) {
                const winEntries = [];
                for (let i = 0; i < activeWins.length; i++) {
                    const { metaWindow, preview } = activeWins[i];
                    const frame = metaWindow.get_frame_rect();
                    const entryW = resolveWindowTiledWidth(metaWindow, frame.width);
                    const entryH = resolveWindowTiledHeight(metaWindow, frame.height);
                    winEntries.push({
                        metaWindow,
                        preview,
                        x: metaWindow.clone.targetX,
                        y: (this._monitor.y - workArea.y) + metaWindow.clone.targetY,
                        width: Math.max(1, entryW),
                        height: Math.max(1, entryH),
                    });
                }

                const colX = winEntries[0].x;
                const colWidth = Math.max(...winEntries.map(e => e.width));
                columns.push({
                    spaceColIndex: colIdx,
                    x: colX,
                    width: colWidth,
                    height: availH,
                    windows: winEntries,
                });
                cursorX = Math.max(cursorX, colX + colWidth + gap);
            } else {
                const rawMaxW = Math.max(
                    ...activeWins.map(({ metaWindow }) =>
                        resolveWindowTiledWidth(metaWindow, metaWindow.get_frame_rect().width)
                    )
                );
                const colWidth = Math.min(Math.max(200, rawMaxW), maxColW);

                const rawHeights = activeWins.map(({ metaWindow }) =>
                    Math.max(120, resolveWindowTiledHeight(metaWindow, metaWindow.get_frame_rect().height))
                );
                const sumRawH = rawHeights.reduce((a, b) => a + b, 0);
                const totalGapsH = gap * Math.max(0, activeWins.length - 1);
                const usableH = Math.max(120, availH - totalGapsH);

                let cursorY = vMarginTop;
                const winEntries = [];
                for (let i = 0; i < activeWins.length; i++) {
                    const h = sumRawH > 0
                        ? (rawHeights[i] / sumRawH) * usableH
                        : usableH / activeWins.length;
                    winEntries.push({
                        metaWindow: activeWins[i].metaWindow,
                        preview: activeWins[i].preview,
                        x: cursorX,
                        y: cursorY,
                        width: colWidth,
                        height: h,
                    });
                    cursorY += h + gap;
                }

                columns.push({
                    spaceColIndex: colIdx,
                    x: cursorX,
                    width: colWidth,
                    height: availH,
                    windows: winEntries,
                });
                cursorX += colWidth + gap;
            }
        }

        const lastCol = columns.length > 0 ? columns[columns.length - 1] : null;
        const tiledStripWidth = lastCol ? Math.max(0, lastCol.x + lastCol.width + gap) : 0;
        const stripTopY = columns[0]?.windows[0]?.y ?? vMarginTop;

        // Pin Scratch / floating windows at their real desktop coordinates (not on the scrolled strip)
        const floatingEntries = [];
        for (const preview of windows) {
            const mw = preview?.metaWindow;
            if (!mw || preview === draggedPreview || placed.has(mw))
                continue;
            const bbox = preview?.boundingBox ?? mw.get_frame_rect();
            floatingEntries.push({
                metaWindow: mw,
                preview,
                x: bbox.x - workArea.x,
                y: bbox.y - workArea.y,
                width: bbox.width,
                height: bbox.height,
                isFloating: true,
            });
        }

        return {
            columns,
            floatingEntries,
            totalStripWidth: tiledStripWidth,
            workArea,
            workAreaOffsetX,
            workAreaOffsetY,
            stripTopY,
            workAreaHeight: availH,
            isDraggingThisSpace,
            numRows: 1,
            rows: [],
        };
    }

    computeScaleAndSpace(layout, area) {
        const scale = area.width / Math.max(1, layout.workArea.width);
        const freeSpace = Math.max(0, area.width - layout.totalStripWidth * scale);
        return [scale, freeSpace];
    }

    computeWindowSlots(layout, area) {
        const baseScale = area.width / Math.max(1, layout.workArea.width);
        const adaptiveEnabled = Settings.prefs?.overview_adaptive_zoom !== false;
        const showMinimap = Settings.prefs?.overview_show_minimap !== false;
        const scaleFactor = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const samplePreview = this._layoutManager?._sortedWindows?.[0] ?? null;
        const [topOversize, bottomOversize] = samplePreview ? samplePreview.chromeHeights() : [0, 0];
        const [, bottomOverlap] = samplePreview ? samplePreview.overlapHeights() : [0, 0];
        const [leftOversize, rightOversize] = samplePreview ? samplePreview.chromeWidths() : [0, 0];
        const effectiveMaxZoom = computeEffectiveMaxZoom({
            areaHeight: area.height,
            workAreaHeight: layout.workArea.height,
            baseScale,
            topOversize,
            bottomOversize,
            bottomOverlap,
            showMinimap,
            scaleFactor,
            totalStripWidth: layout.totalStripWidth,
            workAreaWidth: layout.workArea.width,
            leftChromeInset: leftOversize,
            rightChromeInset: rightOversize,
        });
        const minZoom = Math.max(
            USER_MIN_ZOOM,
            Math.min(effectiveMaxZoom, Settings.prefs?.overview_min_zoom ?? 0.55)
        );
        let targetAutoZoom = effectiveMaxZoom;
        if (adaptiveEnabled && layout.columns.length > 1 && layout.totalStripWidth > 0) {
            const usableWidth = Math.max(1, area.width - leftOversize - rightOversize);
            const fitZoom = usableWidth / (layout.totalStripWidth * baseScale);
            if (fitZoom < effectiveMaxZoom)
                targetAutoZoom = Math.max(minZoom, fitZoom);
        }

        const state = OverviewDnd.getStateForLayout(this._layoutManager);
        const zoomFactor = state ? state.syncZoomFactor(targetAutoZoom, effectiveMaxZoom) : targetAutoZoom;
        const scale = baseScale * zoomFactor;
        const originX = area.x + (this._monitor.x - layout.workArea.x) * scale;
        const currentSpaceScrollX = -(this._space?.targetX ?? 0);
        const centerFocusMode = Boolean(this._space?.focusMode === this._centerFocusMode);

        const { minScrollX, maxScrollX } = computeStripScrollBounds({
            totalStripWidth: layout.totalStripWidth,
            workAreaWidth: layout.workArea.width,
            workAreaOffsetX: layout.workAreaOffsetX,
            zoomFactor,
            currentSpaceScrollX,
            userScrolled: Boolean(state?._userScrolled),
            centerFocusMode,
            firstCol: layout.columns[0] ?? null,
            lastCol: layout.columns[layout.columns.length - 1] ?? null,
            scale,
            leftChromeInset: leftOversize,
            rightChromeInset: rightOversize,
        });

        const originY = computeOverviewOriginY({
            areaY: area.y,
            areaHeight: area.height,
            workAreaHeight: layout.workArea.height,
            scale,
            topOversize,
            bottomOversize,
            bottomOverlap,
            showMinimap,
            scrollSpan: Math.max(0, maxScrollX - minScrollX),
            scaleFactor,
        });

        let scrollX = currentSpaceScrollX;
        if (state) {
            state.area = { x: area.x, y: area.y, width: area.width, height: area.height };
            state.baseScale = baseScale;
            state.scale = scale;
            state.zoomFactor = zoomFactor;
            state.maxZoom = effectiveMaxZoom;
            state.leftChromeInset = leftOversize;
            state.rightChromeInset = rightOversize;
            state.originX = originX;
            state.originY = originY;
            state.workAreaWidth = layout.workArea.width;
            state.workAreaOffsetX = layout.workAreaOffsetX;
            state.stripTopY = layout.stripTopY;
            state.totalStripWidth = layout.totalStripWidth;
            state.workAreaHeight = layout.workAreaHeight;
            state.centerFocusMode = centerFocusMode;
            state.minScrollX = minScrollX;
            state.maxScrollX = maxScrollX;
            state.virtualColumns = layout.columns;
            state.floatingEntries = layout.floatingEntries;
            state.syncInitialScrollFromSpace(this._space);
            state.clampScrollBounds();
            scrollX = Math.max(minScrollX, Math.min(state.scrollX, maxScrollX));
            state.scrollX = scrollX;
        }

        const liveWindows = this._layoutManager?._windows ?? null;
        const slots = [];
        const pushEntry = entry => {
            if (liveWindows && !liveWindows.has(entry.preview))
                return;
            const offset = state?.windowOffsets?.get(entry.metaWindow);
            const ox = offset?.x ?? 0;
            const oy = offset?.y ?? 0;

            const cellX = originX + (entry.x + ox - scrollX) * scale;
            const cellY = originY + (entry.y + oy) * scale;
            const bbox = entry.preview?.boundingBox ?? entry.metaWindow.get_frame_rect();

            const animSize = OverviewResize.getAnimatedEntrySize(entry.preview);
            let drawnW;
            let drawnH;
            let targetX;
            let targetY;

            if (!layout.isDraggingThisSpace) {
                drawnW = Math.max(1, (animSize ? animSize.width : bbox.width) * scale);
                drawnH = Math.max(1, (animSize ? animSize.height : bbox.height) * scale);
                if (animSize)
                    OverviewResize.syncPreviewOverlayScale(entry.preview, scale);
                targetX = cellX;
                targetY = cellY;
            } else if (animSize) {
                const cellW = entry.width * scale;
                const cellH = entry.height * scale;
                drawnW = Math.max(1, animSize.width * scale);
                drawnH = Math.max(1, animSize.height * scale);
                OverviewResize.syncPreviewOverlayScale(entry.preview, scale);
                targetX = cellX + Math.max(0, cellW - drawnW) / 2;
                targetY = cellY + Math.max(0, cellH - drawnH) / 2;
            } else {
                const cellW = entry.width * scale;
                const cellH = entry.height * scale;
                const fitScaleX = bbox.width > 0 ? cellW / bbox.width : scale;
                const fitScaleY = bbox.height > 0 ? cellH / bbox.height : scale;
                const fitScale = Math.min(scale, fitScaleX, fitScaleY);

                drawnW = Math.max(1, bbox.width * fitScale);
                drawnH = Math.max(1, bbox.height * fitScale);
                targetX = cellX + Math.max(0, cellW - drawnW) / 2;
                targetY = cellY + Math.max(0, cellH - drawnH) / 2;
            }

            const { offsetX, offsetY } = OverviewSlotMotion.resolveAndGetOffset(
                state?.workspace ?? null,
                entry.preview,
                targetX,
                targetY,
                drawnW,
                drawnH,
                scale
            );
            const pos = applySlotOffset(targetX, targetY, offsetX, offsetY, scale);
            slots.push([pos.x, pos.y, drawnW, drawnH, entry.preview]);
        };

        for (const col of layout.columns) {
            for (const entry of col.windows)
                pushEntry(entry);
        }
        if (state?.workspace)
            OverviewSlotMotion.clearPendingSnapshot(state.workspace);
        for (const entry of layout.floatingEntries) {
            if (liveWindows && !liveWindows.has(entry.preview))
                continue;
            slots.push([
                area.x + entry.x * baseScale,
                area.y + entry.y * baseScale,
                Math.max(1, entry.width * baseScale),
                Math.max(1, entry.height * baseScale),
                entry.preview,
            ]);
        }

        return slots;
    }
}

