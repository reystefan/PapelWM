/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors
 */

import Graphene from 'gi://Graphene';
import Shell from 'gi://Shell';
import St from 'gi://St';

import { clamp } from '../dnd/dropTarget.js';
import {
    MINIMAP_BASE_ICON_SIZE,
    alignLocalPointToPhysicalGrid,
    computeMinimapIconState,
    computeMinimapSettledIconLogicalSize,
    computeMinimapTileRect,
    isTileVisibleInViewport,
} from './overviewMinimapMath.js';

/**
 * Rebuild minimap window tile widgets and native-resolution app icons for the strip topology.
 */
export function buildMinimapWindowItems({
    columnsBox,
    virtualColumns,
    spanMin,
    totalSpan,
    stripTop,
    workH,
    selectedWin,
    scaleFactor,
    expandedLayout = null,
    themeApplier,
    palette,
    isExpanded,
}) {
    columnsBox.destroy_all_children();
    const items = [];

    const tracker = Shell.WindowTracker.get_default();
    const hasExpandedLayout = Boolean(
        expandedLayout && expandedLayout.expandedInnerW > 0 && expandedLayout.expandedInnerH > 0
    );
    const colCount = virtualColumns.length;

    for (let colIndex = 0; colIndex < colCount; colIndex++) {
        const col = virtualColumns[colIndex];
        const normX = clamp((col.x - spanMin) / totalSpan, 0, 1);
        const normW = clamp(col.width / totalSpan, 0, 1);
        const rowCount = col.windows.length;
        const isStacked = rowCount > 1;

        for (let rowIndex = 0; rowIndex < rowCount; rowIndex++) {
            const winEntry = col.windows[rowIndex];
            const metaWindow = winEntry.metaWindow;
            const isSelected = metaWindow === selectedWin;
            const normY = clamp((winEntry.y - stripTop) / workH, 0, 1);
            const normH = clamp(winEntry.height / workH, 0, 1);

            const winWidget = new St.Widget({
                style_class: isSelected
                    ? 'papelwm-overview-minimap-window papelwm-overview-minimap-window-selected'
                    : 'papelwm-overview-minimap-window',
                reactive: false,
                clip_to_allocation: true,
            });

            let iconLogicalSize = MINIMAP_BASE_ICON_SIZE;
            if (hasExpandedLayout) {
                const settledRect = computeMinimapTileRect({
                    normX, normW, normY, normH,
                    colIndex, colCount, isStacked, rowIndex, rowCount,
                    padX: expandedLayout.expandedPad,
                    padTop: expandedLayout.expandedPad,
                    innerW: expandedLayout.expandedInnerW,
                    innerH: expandedLayout.expandedInnerH,
                    scaleFactor,
                    expandProgress: 1,
                });
                iconLogicalSize = computeMinimapSettledIconLogicalSize({
                    tileW: settledRect.width,
                    tileH: settledRect.height,
                    scaleFactor,
                });
            }
            const iconPx = Math.round(iconLogicalSize * scaleFactor);

            const app = tracker.get_window_app(metaWindow);
            const iconActor = app ? app.create_icon_texture(iconLogicalSize) : null;
            if (iconActor) {
                iconActor.add_style_class_name('papelwm-overview-minimap-icon');
                iconActor.reactive = false;
                iconActor.pivot_point = new Graphene.Point({ x: 0.5, y: 0.5 });
                iconActor.set_size(iconPx, iconPx);
                iconActor.opacity = 0;
                iconActor.hide();
                winWidget.add_child(iconActor);
            }

            columnsBox.add_child(winWidget);
            const item = {
                metaWindow, app, spaceColIndex: col.spaceColIndex,
                colIndex, colCount, normX, normW, normY, normH,
                isStacked, rowIndex, rowCount, isSelected,
                isVisibleInViewport: false, isHovered: false,
                widget: winWidget, iconActor, iconLogicalSize, iconPx,
                appliedStyle: null, rectX: 0, rectY: 0, rectW: 0, rectH: 0,
            };
            themeApplier.syncTile(item, palette, isExpanded);
            items.push(item);
        }
    }

    return items;
}

/**
 * Position and resize existing minimap window tiles and fade their app icons in place
 * during scroll and expansion frames without allocating new actors.
 */
export function layoutMinimapWindowItems({
    items,
    layout,
    scaleFactor,
    physicalScale = 1,
    trackStageOrigin = null,
    expandProgress,
    isExpanded,
    themeApplier,
    palette,
}) {
    for (const item of items) {
        const rect = computeMinimapTileRect({
            normX: item.normX, normW: item.normW,
            normY: item.normY, normH: item.normH,
            colIndex: item.colIndex, colCount: item.colCount,
            isStacked: item.isStacked, rowIndex: item.rowIndex, rowCount: item.rowCount,
            padX: layout.padX, padTop: layout.padTop,
            innerW: layout.innerW, innerH: layout.innerH,
            scaleFactor, expandProgress,
        });
        item.rectX = rect.x;
        item.rectY = rect.y;
        item.rectW = rect.width;
        item.rectH = rect.height;
        item.widget.set_position(rect.x, rect.y);
        item.widget.set_size(rect.width, rect.height);

        const inViewport = isTileVisibleInViewport({
            tileLeft: rect.x, tileWidth: rect.width,
            thumbLeft: layout.thumbInnerLeft, thumbWidth: layout.thumbInnerW,
        });
        if (inViewport !== item.isVisibleInViewport) {
            item.isVisibleInViewport = inViewport;
            if (inViewport)
                item.widget.add_style_class_name('papelwm-overview-minimap-window-visible');
            else
                item.widget.remove_style_class_name('papelwm-overview-minimap-window-visible');
            themeApplier.syncTile(item, palette, isExpanded);
        }

        if (item.iconActor) {
            const settledRect = expandProgress >= 0.999
                ? rect
                : computeMinimapTileRect({
                    normX: item.normX, normW: item.normW,
                    normY: item.normY, normH: item.normH,
                    colIndex: item.colIndex, colCount: item.colCount,
                    isStacked: item.isStacked, rowIndex: item.rowIndex, rowCount: item.rowCount,
                    padX: layout.expandedPad, padTop: layout.expandedPad,
                    innerW: layout.expandedInnerW, innerH: layout.expandedInnerH,
                    scaleFactor, expandProgress: 1,
                });
            const settledLogicalSize = computeMinimapSettledIconLogicalSize({
                tileW: settledRect.width,
                tileH: settledRect.height,
                scaleFactor,
            });
            const settledIconPx = Math.round(settledLogicalSize * scaleFactor);
            if (settledLogicalSize !== item.iconLogicalSize || settledIconPx !== item.iconPx) {
                item.iconLogicalSize = settledLogicalSize;
                item.iconPx = settledIconPx;
                item.iconActor.icon_size = settledLogicalSize;
                item.iconActor.set_size(settledIconPx, settledIconPx);
            }

            const iconState = computeMinimapIconState({
                tileW: rect.width, tileH: rect.height,
                expandProgress, scaleFactor, iconPx: item.iconPx,
            });
            if (iconState.visible) {
                const iconPos = trackStageOrigin
                    ? alignLocalPointToPhysicalGrid({
                        localX: iconState.x,
                        localY: iconState.y,
                        parentStageX: trackStageOrigin.x + rect.x,
                        parentStageY: trackStageOrigin.y + rect.y,
                        physicalScale,
                    })
                    : { x: iconState.x, y: iconState.y };
                item.iconActor.set_position(iconPos.x, iconPos.y);
                item.iconActor.set_scale(iconState.scale, iconState.scale);
                item.iconActor.opacity = iconState.opacity;
                item.iconActor.show();
            } else {
                item.iconActor.opacity = 0;
                item.iconActor.hide();
            }
        }
    }
}
