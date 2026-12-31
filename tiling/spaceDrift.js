/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2017-2026 PaperWM contributors (https://github.com/paperwm/PaperWM)
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import { DispatcherMode } from '../core/utils.js';
import { Easer } from '../core/easer.js';
import {
    getMonitorScaleFactor,
    snapToPhysicalPixel,
} from './constants.js';
import {
    MAX_DRIFT_DT_MS,
    computeDriftBounds,
    stepDriftPosition,
    selectDriftColumn,
} from './driftMath.js';
import { sortWindows } from './windowPredicates.js';
import { animateDown, updateSelection } from './viewport.js';

/**
 * Drives continuous keyboard-triggered horizontal drift along a Space strip,
 * advancing frame-by-frame via a Clutter.Timeline and keeping column selection
 * monotonic with `driftMath`.
 */
export class SpaceDriftController {
    constructor(space, getHost) {
        this._space = space;
        this._getHost = getHost;
        this._timeline = null;
        this._frameId = 0;
        this._lastTickUs = 0;
        this._x = 0;
        this._speed = 0;
        this._direction = 0;
        this._actionName = null;
        this._dispatcher = null;
        this._keyReleaseHandler = null;
    }

    get active() {
        return this._timeline !== null;
    }

    start(direction) {
        const space = this._space;
        const speedMagnitude = Settings.prefs.drift_speed;
        if (!Number.isFinite(speedMagnitude) || speedMagnitude <= 0 ||
            space.length === 0 || !space.monitor || Main.overview.visible) {
            return;
        }

        const speed = direction * speedMagnitude;
        const actionName = direction < 0 ? 'drift-left' : 'drift-right';

        if (this._timeline) {
            this._speed = speed;
            this._direction = direction;
            this._actionName = actionName;
            return;
        }

        const host = this._getHost();
        host.stopActiveDrift();
        Easer.removeEase(space.cloneContainer);
        space.startAnimate();

        this._x = space.cloneContainer.x;
        space.targetX = space.cloneContainer.x;
        this._speed = speed;
        this._direction = direction;
        this._actionName = actionName;
        this._lastTickUs = GLib.get_monotonic_time();

        if (host.isNavigating()) {
            const dispatcher = host.getActionDispatcher(DispatcherMode.KEYBOARD);
            const onKeyRelease = (_event, releasedAction) => {
                // Ignore stale release of the opposite drift key during roll-over.
                if ((releasedAction === 'drift-left' || releasedAction === 'drift-right') &&
                    releasedAction !== this._actionName) {
                    return;
                }
                this.stop();
            };
            this._dispatcher = dispatcher;
            this._keyReleaseHandler = onKeyRelease;
            dispatcher.addKeyReleaseCallback(onKeyRelease);
        }

        host.setActiveDriftSpace(space);

        this._timeline = new Clutter.Timeline({
            actor: global.stage,
            duration: 1000,
            repeat_count: -1,
        });
        this._frameId = this._timeline.connect('new-frame', () => this._tick());
        this._timeline.start();
    }

    stop() {
        const timeline = this._timeline;
        if (timeline) {
            this._timeline = null;
            if (this._frameId !== 0) {
                const frameId = this._frameId;
                this._frameId = 0;
                timeline.disconnect(frameId);
            }
            timeline.stop();
        }

        if (this._dispatcher && this._keyReleaseHandler)
            this._dispatcher.removeKeyReleaseCallback(this._keyReleaseHandler);
        this._dispatcher = null;
        this._keyReleaseHandler = null;

        this._lastTickUs = 0;
        this._speed = 0;
        this._direction = 0;
        this._actionName = null;

        const host = this._getHost();
        if (host)
            host.clearActiveDriftSpace(this._space);
    }

    _tick() {
        const space = this._space;
        if (!space.signals || !space.monitor || !space.cloneContainer ||
            space.length === 0 || Main.overview.visible) {
            this.stop();
            return;
        }

        const nowUs = GLib.get_monotonic_time();
        const dtMs = (nowUs - this._lastTickUs) / 1000;
        this._lastTickUs = nowUs;

        const workArea = space.workArea();
        const columns = [];
        for (let i = 0; i < space.length; i++) {
            const column = space[i];
            const firstClone = column.find(w => w.clone)?.clone;
            if (!firstClone)
                continue;
            const width = column.reduce(
                (maxW, w) => Math.max(maxW, w.clone ? w.clone.width : 0),
                firstClone.width
            );
            columns.push({
                index: i,
                targetX: firstClone.targetX,
                width,
            });
        }

        const bounds = computeDriftBounds({
            columns,
            workAreaX: workArea.x,
            workAreaWidth: workArea.width,
            focusMode: space.focusMode,
            horizontalMargin: Settings.prefs.horizontal_margin,
        });
        if (!bounds) {
            this.stop();
            return;
        }

        const nextX = stepDriftPosition({
            currentX: this._x,
            speedPxPerMs: this._speed,
            dtMs,
            bounds,
            maxDtMs: MAX_DRIFT_DT_MS,
        });
        this._x = nextX;

        const scaleFactor = getMonitorScaleFactor(space.monitor, Main.layoutManager.monitors);
        const snappedX = snapToPhysicalPixel(nextX, scaleFactor);
        space.cloneContainer.x = snappedX;
        space.targetX = snappedX;

        const currentSpaceColIndex = space.selectedWindow ? space.indexOf(space.selectedWindow) : -1;
        const currentColumnPos = currentSpaceColIndex !== -1
            ? columns.findIndex(col => col.index === currentSpaceColIndex)
            : -1;
        const nextColumnPos = selectDriftColumn({
            columns,
            targetX: snappedX,
            workAreaX: workArea.x,
            workAreaWidth: workArea.width,
            direction: this._direction,
            currentColIndex: currentColumnPos,
            focusMode: space.focusMode,
        });
        if (nextColumnPos < 0 || nextColumnPos >= columns.length)
            return;

        const nextSpaceColIndex = columns[nextColumnPos].index;
        const column = space[nextSpaceColIndex];
        let nextSelected;
        if (space.selectedWindow && column.includes(space.selectedWindow)) {
            nextSelected = space.selectedWindow;
        } else {
            const stacked = sortWindows(space, column);
            nextSelected = stacked[stacked.length - 1] ?? column[0];
        }

        if (nextSelected && nextSelected !== space.selectedWindow) {
            const prevSelected = space.selectedWindow;
            if (prevSelected?.fullscreen && !nextSelected.fullscreen)
                animateDown(prevSelected);
            space.selectedWindow = nextSelected;
            updateSelection(space, nextSelected);
            space.emit('select');
        }
    }

    destroy() {
        this.stop();
        this._space = null;
        this._getHost = null;
    }
}
