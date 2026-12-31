/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2017-2026 PaperWM contributors (https://github.com/paperwm/PaperWM)
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Clutter from 'gi://Clutter';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Utils from '../core/utils.js';
import { Easer, getAuxAnimationTime } from '../core/easer.js';
import { switchToNextFocusMode } from './windowCommands.js';

const BORDER_WIDTH = 8;

/**
 * Manages a Space's duplicated topbar chrome (workspace indicator/label,
 * focus-mode icon, workspace border, and window position bar + backdrop)
 * and its visibility/settings.
 */
export class SpaceChromeController {
    constructor(space, getHost) {
        this._space = space;
        this._getHost = getHost;
        this._signals = new Utils.Signals();
        this._boundSettings = null;
        this._defaultShowTopBarSignalId = 0;

        this.showTopBar = true;
        this.showPositionBar = true;

        const host = getHost();
        this.focusModeIcon = host.createFocusIcon({
            name: 'panel',
            style_class: 'space-focus-mode-icon',
        })
            .setClickFunction(() => {
                switchToNextFocusMode(space);
            })
            .setVisible(false);

        const workspaceIndicator = new St.Widget({
            reactive: true,
            name: 'panel',
            style_class: 'space-workspace-indicator',
        });
        this._signals.connect(workspaceIndicator, 'destroy', () => {
            if (this.workspaceIndicator !== workspaceIndicator)
                return;
            this._signals.destroy();
        });
        this._signals.connect(workspaceIndicator, 'button-press-event', () => Main.overview.toggle());
        this._signals.connect(workspaceIndicator, 'scroll-event', (_actor, event) => {
            const currentHost = this._getHost();
            const direction = event.get_scroll_direction();
            switch (direction) {
            case Clutter.ScrollDirection.DOWN:
                currentHost.getSpaces().selectSequenceSpace(Meta.MotionDirection.DOWN);
                currentHost.getNavigator().finish();
                return Clutter.EVENT_STOP;
            case Clutter.ScrollDirection.UP:
                currentHost.getSpaces().selectSequenceSpace(Meta.MotionDirection.UP);
                currentHost.getNavigator().finish();
                return Clutter.EVENT_STOP;
            default:
                return Clutter.EVENT_STOP;
            }
        });
        this.workspaceIndicator = workspaceIndicator;

        const workspaceLabel = new St.Label();
        workspaceIndicator.add_child(workspaceLabel);
        workspaceLabel.hide();
        this.workspaceLabel = workspaceLabel;

        space.actor.add_child(workspaceIndicator);
        space.actor.add_child(this.focusModeIcon);

        this.windowPositionBarBackdrop = new St.Widget({
            name: 'windowPositionBarBackdrop',
            style_class: 'papelwm-window-position-bar-backdrop',
            reactive: true,
        });
        this._signals.connect(this.windowPositionBarBackdrop, 'scroll-event', (_actor, event) => {
            this._getHost().topBarScrollAction(event);
        });

        this.windowPositionBar = new St.Widget({
            name: 'windowPositionBar',
            style_class: 'papelwm-window-position-bar tile-preview',
        });
        this.windowPositionBar.hide();

        this.border = new St.Widget({ name: 'border' });
        this.border.hide();
    }

    attachBorder(actor) {
        actor.add_child(this.border);
    }

    setBorderColor(color) {
        this.border.set_style(
            `border: ${BORDER_WIDTH}px ${color}; border-radius: ${BORDER_WIDTH}px;`
        );
    }

    updateBorderGeometry(monitor) {
        // Border width is CSS px, scaled by St.ThemeContext rather than per-monitor geometry_scale.
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        this.border.set_position(-BORDER_WIDTH * scale, -BORDER_WIDTH * scale);
        this.border.set_size(
            monitor.width + scale * BORDER_WIDTH * 2,
            monitor.height + scale * BORDER_WIDTH * 2
        );
    }

    bindWorkspaceSettings(settings) {
        const host = this._getHost();
        const gsettings = host.getGsettings();

        if (this._boundSettings)
            this._signals.disconnect(this._boundSettings);
        if (this._defaultShowTopBarSignalId) {
            this._signals.disconnect(gsettings, this._defaultShowTopBarSignalId);
            this._defaultShowTopBarSignalId = 0;
        }
        this._boundSettings = settings;

        this.updateName();
        this._signals.connect(settings, 'changed::name', () => this.updateName());

        this.updateShowTopBar();
        this._defaultShowTopBarSignalId = this._signals.connect(
            gsettings, 'changed::default-show-top-bar', () => this.showTopBarChanged()
        );
        this._signals.connect(settings, 'changed::show-top-bar', () => {
            this.showTopBarChanged();
            this._space.layout(false);
        });

        this.updateShowPositionBar();
        this._signals.connect(settings, 'changed::show-position-bar', () => {
            this.showPositionBarChanged();
            this._space.layout(false);
        });
    }

    syncBackdropHeight(height) {
        this.windowPositionBarBackdrop.height = height;
    }

    syncBackdropWidth(width) {
        this.windowPositionBarBackdrop.width = width;
    }

    _getShowTopBarSetting() {
        const value = this._getHost().getGsettings().get_boolean('default-show-top-bar');
        const userValue = this._space.settings ? this._space.settings.get_boolean('show-top-bar') : true;
        return value && userValue;
    }

    updateShowTopBar() {
        this.showTopBar = this._getShowTopBarSetting();
        if (this._space._populated)
            this._getHost().fixTopBar();
    }

    showTopBarChanged() {
        this._reattachPositionBar();
        this.updateShowTopBar();
    }

    _reattachPositionBar() {
        Utils.actor_remove_child(this._space.actor, this.windowPositionBarBackdrop);
        Utils.actor_remove_child(this._space.actor, this.windowPositionBar);

        if (this._getShowPositionBar()) {
            Utils.actor_add_child(this._space.actor, this.windowPositionBarBackdrop);
            Utils.actor_add_child(this._space.actor, this.windowPositionBar);
        }
    }

    _getShowPositionBar() {
        const value = this._getHost().getGsettings().get_boolean('show-window-position-bar');
        const userValue = this._space.settings ? this._space.settings.get_boolean('show-position-bar') : true;
        return value && userValue;
    }

    updateShowPositionBar() {
        this.showPositionBar = this._getShowPositionBar();
        this._getHost().fixTopbarStyle();
    }

    showPositionBarChanged() {
        this._reattachPositionBar();
        this.updateShowPositionBar();
        this.setSpaceTopbarElementsVisible(true);
    }

    updateName() {
        const host = this._getHost();
        const space = this._space;
        const name = host.getWorkspaceSettings().getWorkspaceName(space.settings, space.index);
        Meta.prefs_change_workspace_name(space.index, name);
        this.workspaceLabel.text = name;
        space.name = name;

        const spaces = host.getSpaces();
        if (spaces && (spaces.isActiveSpace(space) || spaces.isSpaceVisible(space)))
            host.updateWorkspaceIndicator(space.index);
    }

    enableWindowPositionBar(enable = true) {
        const add = enable && this.showPositionBar;
        if (add) {
            Utils.actor_add_child(this._space.actor, this.windowPositionBarBackdrop);
            Utils.actor_add_child(this._space.actor, this.windowPositionBar);
            this.updateWindowPositionBar();
        } else {
            Utils.actor_remove_child(this._space.actor, this.windowPositionBarBackdrop);
            Utils.actor_remove_child(this._space.actor, this.windowPositionBar);
        }
    }

    updateWindowPositionBar() {
        const space = this._space;
        if (!this.showPositionBar || !space.monitor)
            return;

        if (!space.hasTopBar) {
            Utils.actor_raise(this.workspaceIndicator);
            this.workspaceLabel.show();
        }

        const cols = space.length;
        if (cols <= 1) {
            this.windowPositionBar.hide();
            return;
        }
        this.windowPositionBar.show();

        const width = space.monitor.width;
        this.windowPositionBarBackdrop.width = width;
        const segments = width / cols;
        this.windowPositionBar.width = segments;
        this.windowPositionBar.height = this._getHost().getPanelBoxHeight();

        const windex = space.indexOf(space.selectedWindow);
        this.windowPositionBar.x = windex * segments;
    }

    /**
     * Controls visibility of topbar elements duplicated inside each Space
     * (shown on secondary monitors and during workspace preview animations).
     */
    setSpaceTopbarElementsVisible(visible = false, { force = false } = {}) {
        const setVisible = v => {
            if (v) {
                this.updateSpaceIconPositions();
                this.showWorkspaceIndicator(true, force);
                this.showFocusModeIcon(true, force);
            } else {
                this.showWorkspaceIndicator(false, force);
                this.showFocusModeIcon(false, force);
            }
        };

        if (!this.showPositionBar || this._space.selectedWindow?.fullscreen) {
            setVisible(false);
            this.enableWindowPositionBar(false);
            return;
        }

        const host = this._getHost();
        const inPreview = host.getInPreview();
        if (this._space.hasTopBar && inPreview)
            host.setTopbarTransparentStyle();

        if (!this._space.hasTopBar)
            visible = true;
        else if (!inPreview)
            visible = false;

        setVisible(visible);
    }

    updateSpaceIconPositions() {
        const host = this._getHost();
        const vertex = new Graphene.Point3D({ x: 0, y: 0 });
        const labelPosition = host.getTopbarMenuLabel().apply_relative_transform_to_point(Main.panel, vertex);
        if (Number.isFinite(labelPosition.x) && Number.isFinite(labelPosition.y))
            this.workspaceLabel.set_position(labelPosition.x, labelPosition.y);

        if (host.getGsettings().get_boolean('show-workspace-indicator')) {
            const focusPosition = host.getTopbarFocusButton().apply_relative_transform_to_point(Main.panel, vertex);
            if (Number.isFinite(focusPosition.x) && Number.isFinite(focusPosition.y))
                this.focusModeIcon.set_position(focusPosition.x, focusPosition.y);
        } else {
            // Using GNOME activities pill: place focus icon at the leading edge.
            this.focusModeIcon.set_position(0, 0);
        }
    }

    showWorkspaceIndicator(show = true, force = false) {
        this.updateName();
        if (show && this._getHost().getGsettings().get_boolean('show-workspace-indicator')) {
            if (!force && this.workspaceIndicator.is_visible())
                return;

            Utils.actor_raise(this.workspaceIndicator);
            this.workspaceIndicator.opacity = 0;
            this.workspaceIndicator.show();
            Easer.addEase(this.workspaceIndicator, {
                opacity: 255,
                time: getAuxAnimationTime(),
            });
        } else {
            if (!force && !this.workspaceIndicator.is_visible())
                return;

            Easer.addEase(this.workspaceIndicator, {
                opacity: 0,
                time: getAuxAnimationTime(),
                onComplete: () => this.workspaceIndicator.hide(),
            });
        }
    }

    showFocusModeIcon(show = true, force = false) {
        if (show && this._getHost().getGsettings().get_boolean('show-focus-mode-icon')) {
            if (!force && this.focusModeIcon.is_visible())
                return;

            Utils.actor_raise(this.focusModeIcon);
            this.focusModeIcon.opacity = 0;
            this.focusModeIcon.show();
            Easer.addEase(this.focusModeIcon, {
                opacity: 255,
                time: getAuxAnimationTime(),
            });
        } else {
            if (!force && !this.focusModeIcon.is_visible())
                return;

            Easer.addEase(this.focusModeIcon, {
                opacity: 0,
                time: getAuxAnimationTime(),
                onComplete: () => this.focusModeIcon.hide(),
            });
        }
    }

    destroy() {
        if (this._signals) {
            this._signals.destroy();
            this._signals = null;
        }
        this._boundSettings = null;
        this._defaultShowTopBarSignalId = 0;

        if (this.windowPositionBar) {
            this.windowPositionBar.get_parent()?.remove_child(this.windowPositionBar);
            this.windowPositionBar.destroy();
            this.windowPositionBar = null;
        }
        if (this.windowPositionBarBackdrop) {
            this.windowPositionBarBackdrop.get_parent()?.remove_child(this.windowPositionBarBackdrop);
            this.windowPositionBarBackdrop.destroy();
            this.windowPositionBarBackdrop = null;
        }
        if (this.workspaceIndicator) {
            Easer.removeEase(this.workspaceIndicator);
            this.workspaceIndicator.get_parent()?.remove_child(this.workspaceIndicator);
            this.workspaceIndicator.destroy();
            this.workspaceIndicator = null;
            this.workspaceLabel = null;
        }
        if (this.focusModeIcon) {
            Easer.removeEase(this.focusModeIcon);
            this.focusModeIcon.get_parent()?.remove_child(this.focusModeIcon);
            this.focusModeIcon.destroy();
            this.focusModeIcon = null;
        }
        if (this.border) {
            Easer.removeEase(this.border);
            this.border.get_parent()?.remove_child(this.border);
            this.border.destroy();
            this.border = null;
        }
        this._space = null;
        this._getHost = null;
    }
}
