/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * UnalignedLayoutStrategy derived from GNOME Shell js/ui/workspace.js (Copyright (C) GNOME Shell authors)
 * Copyright (C) 2017-2026 PaperWM contributors
 * Copyright (C) 2026 PapelWM contributors
 */

import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';
import * as Util from 'resource:///org/gnome/shell/misc/util.js';
import * as Params from 'resource:///org/gnome/shell/misc/params.js';

import * as Settings from '../shared/settings.js';
import * as WindowState from '../core/windowState.js';
import * as OverviewDnd from './overviewDnd.js';
import * as OverviewResize from './overviewResize.js';
import * as OverviewSlotMotion from './overviewSlotMotion.js';
import { applySlotOffset } from './overviewMotionMath.js';
import {
    USER_MIN_ZOOM,
    computeEffectiveMaxZoom,
    computeOverviewOriginY,
    computeStripScrollBounds,
} from './overviewScrollMath.js';

/**
 * Gnome 45's UnalignedLayoutStrategy is not exported.  Hence, we recreate this class
 * with modifications to ensure window ordering reflects tiling window order in overview.
 *
 * See https://gitlab.gnome.org/GNOME/gnome-shell/-/blob/gnome-45/js/ui/workspace.js
 */
export class UnalignedLayoutStrategy extends Workspace.LayoutStrategy {
    constructor({ monitor, rowSpacing = 12, columnSpacing = 12, spaceOfWindow = null }) {
        super({ monitor, rowSpacing, columnSpacing });
        this._spaceOfWindow = spaceOfWindow;
    }
    _newRow() {
        // Row properties:
        //
        // * x, y are the position of row, relative to area
        //
        // * width, height are the scaled versions of fullWidth, fullHeight
        //
        // * width also has the spacing in between windows. It's not in
        //   fullWidth, as the spacing is constant, whereas fullWidth is
        //   meant to be scaled
        //
        // * neither height/fullHeight have any sort of spacing or padding
        return {
            x: 0, y: 0,
            width: 0, height: 0,
            fullWidth: 0, fullHeight: 0,
            windows: [],
        };
    }

    // Computes and returns an individual scaling factor for @window,
    // to be applied in addition to the overall layout scale.
    _computeWindowScale(window) {
        // Since we align windows next to each other, the height of the
        // thumbnails is much more important to preserve than the width of
        // them, so two windows with equal height, but maybe differering
        // widths line up.
        let ratio = window.boundingBox.height / this._monitor.height;

        // The purpose of this manipulation here is to prevent windows
        // from getting too small. For something like a calculator window,
        // we need to bump up the size just a bit to make sure it looks
        // good. We'll use a multiplier of 1.5 for this.

        // Map from [0, 1] to [1.5, 1]
        return Util.lerp(1.5, 1, ratio);
    }

    _computeRowSizes(layout) {
        let { rows, scale } = layout;
        for (let i = 0; i < rows.length; i++) {
            let row = rows[i];
            row.width = row.fullWidth * scale + (row.windows.length - 1) * this._columnSpacing;
            row.height = row.fullHeight * scale;
        }
    }

    _keepSameRow(row, window, width, idealRowWidth) {
        // enforce a minimum number of windows per overview row
        if (row.windows.length < Settings.prefs.overview_min_windows_per_row) {
            return true;
        }

        if (row.fullWidth + width <= idealRowWidth)
            return true;

        let oldRatio = row.fullWidth / idealRowWidth;
        let newRatio = (row.fullWidth + width) / idealRowWidth;

        if (Math.abs(1 - newRatio) < Math.abs(1 - oldRatio))
            return true;

        return false;
    }

    computeLayout(windows, layoutParams) {
        layoutParams = Params.parse(layoutParams, {
            numRows: 0,
        });

        if (layoutParams.numRows === 0)
            throw new Error(`${this.constructor.name}: No numRows given in layout params`);

        let numRows = layoutParams.numRows;

        let rows = [];
        let totalWidth = 0;
        for (let i = 0; i < windows.length; i++) {
            let window = windows[i];
            let s = this._computeWindowScale(window);
            totalWidth += window.boundingBox.width * s;
        }

        let idealRowWidth = totalWidth / numRows;

        let sortedWindows = windows.slice();
        // sorting needs to be done here to address moved windows
        sortedWindows.sort((a, b) => sortWindows(a, b, this._spaceOfWindow));

        let windowIdx = 0;
        for (let i = 0; i < numRows; i++) {
            let row = this._newRow();
            rows.push(row);

            for (; windowIdx < sortedWindows.length; windowIdx++) {
                let window = sortedWindows[windowIdx];
                let s = this._computeWindowScale(window);
                let width = window.boundingBox.width * s;
                let height = window.boundingBox.height * s;
                row.fullHeight = Math.max(row.fullHeight, height);

                // either new width is < idealWidth or new width is nearer from idealWidth then oldWidth
                if (this._keepSameRow(row, window, width, idealRowWidth) || (i === numRows - 1)) {
                    row.windows.push(window);
                    row.fullWidth += width;
                } else {
                    break;
                }
            }
        }

        let gridHeight = 0;
        let maxRow;
        for (let i = 0; i < numRows; i++) {
            let row = rows[i];

            if (!maxRow || row.fullWidth > maxRow.fullWidth)
                maxRow = row;
            gridHeight += row.fullHeight;
        }

        return {
            numRows,
            rows,
            maxColumns: maxRow.windows.length,
            gridWidth: maxRow.fullWidth,
            gridHeight,
        };
    }

    computeScaleAndSpace(layout, area) {
        let hspacing = (layout.maxColumns - 1) * this._columnSpacing;
        let vspacing = (layout.numRows - 1) * this._rowSpacing;

        let spacedWidth = area.width - hspacing;
        let spacedHeight = area.height - vspacing;

        let horizontalScale = spacedWidth / layout.gridWidth;
        let verticalScale = spacedHeight / layout.gridHeight;

        // Thumbnails should be less than 70% of the original size
        let scale = Math.min(
            horizontalScale, verticalScale, Settings.prefs.overview_max_window_scale);

        let scaledLayoutWidth = layout.gridWidth * scale + hspacing;
        let scaledLayoutHeight = layout.gridHeight * scale + vspacing;
        let space = (scaledLayoutWidth * scaledLayoutHeight) / (area.width * area.height);

        layout.scale = scale;

        return [scale, space];
    }

    computeWindowSlots(layout, area) {
        this._computeRowSizes(layout);

        let { rows, scale } = layout;

        let slots = [];

        // Do this in three parts.
        let heightWithoutSpacing = 0;
        for (let i = 0; i < rows.length; i++) {
            let row = rows[i];
            heightWithoutSpacing += row.height;
        }

        let verticalSpacing = (rows.length - 1) * this._rowSpacing;
        let additionalVerticalScale = Math.min(1, (area.height - verticalSpacing) / heightWithoutSpacing);

        // keep track how much smaller the grid becomes due to scaling
        // so it can be centered again
        let compensation = 0;
        let y = 0;

        for (let i = 0; i < rows.length; i++) {
            let row = rows[i];

            // If this window layout row doesn't fit in the actual
            // geometry, then apply an additional scale to it.
            let horizontalSpacing = (row.windows.length - 1) * this._columnSpacing;
            let widthWithoutSpacing = row.width - horizontalSpacing;
            let additionalHorizontalScale = Math.min(1, (area.width - horizontalSpacing) / widthWithoutSpacing);

            if (additionalHorizontalScale < additionalVerticalScale) {
                row.additionalScale = additionalHorizontalScale;
                // Only consider the scaling in addition to the vertical scaling for centering.
                compensation += (additionalVerticalScale - additionalHorizontalScale) * row.height;
            } else {
                row.additionalScale = additionalVerticalScale;
                // No compensation when scaling vertically since centering based on a too large
                // height would undo what vertical scaling is trying to achieve.
            }

            row.x = area.x + (Math.max(area.width - (widthWithoutSpacing * row.additionalScale + horizontalSpacing), 0) / 2);
            row.y = area.y + (Math.max(area.height - (heightWithoutSpacing + verticalSpacing), 0) / 2) + y;
            y += row.height * row.additionalScale + this._rowSpacing;
        }

        compensation /= 2;

        for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const rowY = row.y + compensation;
            const rowHeight = row.height * row.additionalScale;

            let x = row.x;
            for (let j = 0; j < row.windows.length; j++) {
                let window = row.windows[j];

                let s = scale * this._computeWindowScale(window) * row.additionalScale;
                let cellWidth = window.boundingBox.width * s;
                let cellHeight = window.boundingBox.height * s;

                s = Math.min(s, Settings.prefs.overview_max_window_scale);
                let cloneWidth = window.boundingBox.width * s;
                const cloneHeight = window.boundingBox.height * s;

                let cloneX = x + (cellWidth - cloneWidth) / 2;
                let cloneY;

                // If there's only one row, align windows vertically centered inside the row
                if (rows.length === 1)
                    cloneY = rowY + (rowHeight - cloneHeight) / 2;
                // If there are multiple rows, align windows to the bottom edge of the row
                else
                    cloneY = rowY + rowHeight - cellHeight;

                // Align with the pixel grid to prevent blurry windows at scale = 1
                cloneX = Math.floor(cloneX);
                cloneY = Math.floor(cloneY);

                slots.push([cloneX, cloneY, cloneWidth, cloneHeight, window]);
                x += cellWidth + this._columnSpacing;
            }
        }
        return slots;
    }
}

/**
 * Ensures windows are sorted correctly in overview (correctly being the tiled order in the space).
 */
export function sortWindows(a, b, spaceOfWindow = null) {
    let aw = a.metaWindow;
    let bw = b.metaWindow;
    if (!aw && !bw) {
        return 0;
    }
    if (!aw) {
        return -1;
    }
    if (!bw) {
        return 1;
    }

    if (typeof spaceOfWindow !== 'function') {
        return aw.get_stable_sequence() - bw.get_stable_sequence();
    }

    let spaceA = spaceOfWindow(aw);
    let spaceB = spaceOfWindow(bw);
    let ia = spaceA ? spaceA.indexOf(aw) : -1;
    let ib = spaceB ? spaceB.indexOf(bw) : -1;
    if (ia === -1 && ib === -1) {
        return aw.get_stable_sequence() - bw.get_stable_sequence();
    }
    if (ia === -1) {
        return -1;
    }
    if (ib === -1) {
        return 1;
    }
    return ia - ib;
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
                    const ovTarget = OverviewResize.getActiveTargetSize(metaWindow);
                    const entryW = ovTarget?.width ?? (
                        WindowState.isResizing(metaWindow) && metaWindow._targetWidth > 0
                            ? metaWindow._targetWidth
                            : (((metaWindow.fullscreen || metaWindow._fullscreen_lock)
                                ? metaWindow?._fullscreen_frame?.tiledWidth
                                : null) ?? frame.width)
                    );
                    const entryH = ovTarget?.height ?? (
                        WindowState.isResizing(metaWindow) && metaWindow._targetHeight > 0
                            ? metaWindow._targetHeight
                            : frame.height
                    );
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
                    ...activeWins.map(({ metaWindow }) => {
                        const ovTarget = OverviewResize.getActiveTargetSize(metaWindow);
                        if (ovTarget?.width > 0)
                            return ovTarget.width;
                        return WindowState.isResizing(metaWindow) && metaWindow._targetWidth > 0
                            ? metaWindow._targetWidth
                            : (((metaWindow.fullscreen || metaWindow._fullscreen_lock)
                                ? metaWindow?._fullscreen_frame?.tiledWidth
                                : null) ??
                               metaWindow.get_frame_rect().width);
                    })
                );
                const colWidth = Math.min(Math.max(200, rawMaxW), maxColW);

                const rawHeights = activeWins.map(({ metaWindow }) =>
                    Math.max(120, metaWindow.get_frame_rect().height)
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

            if (!layout.isDraggingThisSpace) {
                const animSize = OverviewResize.getAnimatedEntrySize(entry.preview);
                const drawnW = Math.max(1, (animSize ? animSize.width : bbox.width) * scale);
                const drawnH = Math.max(1, (animSize ? animSize.height : bbox.height) * scale);
                if (animSize)
                    OverviewResize.syncPreviewOverlayScale(entry.preview, scale);

                const { offsetX, offsetY } = OverviewSlotMotion.resolveAndGetOffset(
                    state?.workspace ?? null,
                    entry.preview,
                    cellX,
                    cellY,
                    drawnW,
                    drawnH,
                    scale
                );
                const pos = applySlotOffset(cellX, cellY, offsetX, offsetY, scale);
                slots.push([pos.x, pos.y, drawnW, drawnH, entry.preview]);
                return;
            }

            const cellW = entry.width * scale;
            const cellH = entry.height * scale;
            const fitScaleX = bbox.width > 0 ? cellW / bbox.width : scale;
            const fitScaleY = bbox.height > 0 ? cellH / bbox.height : scale;
            const fitScale = Math.min(fitScaleX, fitScaleY);

            const drawnW = Math.max(1, Math.round(bbox.width * fitScale));
            const drawnH = Math.max(1, Math.round(bbox.height * fitScale));
            const centeredX = Math.round(cellX + (cellW - drawnW) / 2);
            const centeredY = Math.round(cellY + (cellH - drawnH) / 2);

            slots.push([centeredX, centeredY, drawnW, drawnH, entry.preview]);
        };

        for (const col of layout.columns) {
            for (const entry of col.windows)
                pushEntry(entry);
        }
        if (state?.workspace && !layout.isDraggingThisSpace)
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

