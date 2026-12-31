/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2017-2026 PaperWM contributors (https://github.com/paperwm/PaperWM)
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Settings from '../shared/settings.js';
import * as Utils from '../core/utils.js';
import { Easer } from '../core/easer.js';
import * as BlurCompat from '../core/blurCompat.js';
import * as OverviewDnd from '../overview/overviewDnd.js';
import * as Background from '../ui/background.js';
import {
    isCustomSpaceBackground,
    resolveSpaceBackgroundPath,
} from './constants.js';
import { ensureViewport } from './viewport.js';

/**
 * Manages a Space's background actor, per-workspace wallpaper loading and
 * crossfade transitions, background input events, and Overview/BlurCompat sync.
 */
export class SpaceBackgroundController {
    constructor(space, getHost) {
        this._space = space;
        this._getHost = getHost;
        this._signals = new Utils.Signals();
        this._boundSettings = null;
        this._globalSettingsConnected = false;

        this.background = null;
        this.metaBackground = null;
        this.usesCustomBackground = false;
        this.color = null;

        this._bgTransitionActor = null;
        this._bgTransitionOldBackground = null;
        this._pendingBackground = null;
        this._pendingBackgroundLoadedId = 0;
        this._metaBackgroundLoadedId = 0;
    }

    connectGlobalSettings() {
        if (this._globalSettingsConnected || !this._signals)
            return;
        this._globalSettingsConnected = true;

        const host = this._getHost();
        const gsettings = host.getGsettings();
        const backgroundSettings = host.getBackgroundSettings();
        const interfaceSettings = host.getInterfaceSettings();
        const onChanged = () => this.updateBackground();

        this._signals.connect(interfaceSettings, 'changed::color-scheme', onChanged);
        this._signals.connect(gsettings, 'changed::default-background', onChanged);
        this._signals.connect(gsettings, 'changed::use-default-background', onChanged);
        this._signals.connect(backgroundSettings, 'changed::picture-uri', onChanged);
        this._signals.connect(backgroundSettings, 'changed::picture-uri-dark', onChanged);
        this._signals.connect(backgroundSettings, 'changed::picture-options', onChanged);
    }

    bindWorkspaceSettings(settings) {
        if (this._boundSettings)
            this._signals.disconnect(this._boundSettings);
        this._boundSettings = settings;

        if (this.background) {
            this._space.updateColor();
            this.updateBackground();
        }
        this._signals.connect(settings, 'changed::color', () => {
            this._space.updateColor();
            this.updateBackground();
        });
        this._signals.connect(settings, 'changed::background', () => {
            this.updateBackground();
        });
    }

    create() {
        const space = this._space;
        const monitor = space.monitor;
        if (!monitor)
            return;

        if (this.background) {
            this._signals.disconnect(this.background);
            this.background.destroy();
            this.background = null;
        }

        const bgActor = new Meta.BackgroundActor({
            name: 'background',
            monitor: monitor.index,
            reactive: true, // Disable the background menu
            meta_display: global.display,
        });
        this.background = bgActor;

        // GNOME 51 assumes a BackgroundActor always has background content
        // when it is painted. Give it a placeholder before adding it to the
        // scene; updateBackground() replaces this with the workspace image.
        const placeholder = new Meta.Background({ meta_display: global.display });
        placeholder.set_color(Utils.color_from_string(this.color ?? '#000000')[1]);
        bgActor.content.set({ background: placeholder });

        space.actor.insert_child_below(bgActor, null);

        // If Clutter tears down the scene tree during Shell shutdown before
        // Space.destroy() runs, disconnect settings signals and pending loads.
        this._signals.connect(bgActor, 'destroy', () => {
            if (this.background !== bgActor)
                return;
            this.background = null;
            this.disconnectLoaded();
            this._cancelPending();
            if (this._bgTransitionActor) {
                this._bgTransitionActor.remove_all_transitions();
                this._bgTransitionActor = null;
            }
            if (this._bgTransitionOldBackground) {
                this._bgTransitionOldBackground.destroy();
                this._bgTransitionOldBackground = null;
            }
            this._signals.destroy();
        });

        this._signals.connect(bgActor, 'button-press-event', (_actor, _event) => {
            const host = this._getHost();
            if (host.getInGrab())
                return;

            const [gx, gy] = global.get_pointer();
            const [, x, y] = space.actor.transform_stage_point(gx, gy);
            const windowAtPoint = !host.isGliding() && space.getWindowAtPoint(x, y);
            if (windowAtPoint)
                ensureViewport(windowAtPoint, space);

            host.getSpaces().selectedSpace = space;
            host.finishNavigation();
        });

        this._signals.connect(bgActor, 'touch-event', () => {
            space.activateWithFocus(space.selectedWindow, false, false);
        });

        this._signals.connect(bgActor, 'scroll-event', (_actor, event) => {
            const host = this._getHost();
            if (!host.getInGrab() && !host.isNavigating())
                return;
            const dir = event.get_scroll_direction();
            if (dir === Clutter.ScrollDirection.SMOOTH)
                return;

            const [gx] = event.get_coords();
            if (!gx)
                return;

            switch (dir) {
            case Clutter.ScrollDirection.LEFT:
            case Clutter.ScrollDirection.UP:
                space.switchLeft(false);
                break;
            case Clutter.ScrollDirection.RIGHT:
            case Clutter.ScrollDirection.DOWN:
                space.switchRight(false);
                break;
            }
        });

        this._signals.connect(bgActor, 'captured-event', (actor, event) => {
            return this._getHost().gesturesHorizontalScroll(space, actor, event);
        });
    }

    updateColor() {
        const space = this._space;
        let color = space.settings.get_string('color');
        if (color === '') {
            const colors = Settings.prefs.workspace_colors;
            const index = space.index % colors.length;
            color = colors[index];
        }
        this.color = color;
        return color;
    }

    resize(width, height) {
        if (this.background)
            this.background.set_size(width, height);
        if (this._bgTransitionActor)
            this._bgTransitionActor.set_size(width, height);
    }

    disconnectLoaded() {
        if (this.metaBackground && this._metaBackgroundLoadedId) {
            this.metaBackground.disconnect(this._metaBackgroundLoadedId);
            this._metaBackgroundLoadedId = 0;
        }
    }

    _cancelTransition() {
        if (this._bgTransitionActor) {
            const transitionActor = this._bgTransitionActor;
            this._bgTransitionActor = null;
            transitionActor.remove_all_transitions();
            const parent = transitionActor.get_parent();
            if (parent)
                parent.remove_child(transitionActor);
            transitionActor.destroy();
        }
        if (this._bgTransitionOldBackground) {
            this._bgTransitionOldBackground.destroy();
            this._bgTransitionOldBackground = null;
        }
    }

    _cancelPending() {
        if (this._pendingBackground) {
            if (this._pendingBackgroundLoadedId) {
                this._pendingBackground.disconnect(this._pendingBackgroundLoadedId);
                this._pendingBackgroundLoadedId = 0;
            }
            this._pendingBackground.destroy();
            this._pendingBackground = null;
        }
        this._pendingBackgroundLoadedId = 0;
    }

    updateBackground() {
        const space = this._space;
        if (!space.monitor || !this.background)
            return;

        const host = this._getHost();
        const gsettings = host.getGsettings();
        const backgroundSettings = host.getBackgroundSettings();
        const interfaceSettings = host.getInterfaceSettings();

        this._cancelTransition();
        this._cancelPending();

        const bgConfig = {
            workspaceBackground: space.settings.get_string('background'),
            defaultBackground: gsettings.get_string('default-background'),
            useGnomeDefault: gsettings.get_boolean('use-default-background'),
            gnomePictureUri: backgroundSettings.get_string('picture-uri'),
            gnomePictureUriDark: backgroundSettings.get_string('picture-uri-dark'),
            colorScheme: interfaceSettings.get_string('color-scheme'),
            gnomePictureOptions: backgroundSettings.get_string('picture-options'),
        };
        const path = resolveSpaceBackgroundPath(bgConfig);
        const customBackground = isCustomSpaceBackground(bgConfig);

        const newMetaBackground = new Background.Background({
            monitorIndex: space.monitor.index,
            layoutManager: Main.layoutManager,
            settings: backgroundSettings,
            file: path ? Gio.File.new_for_commandline_arg(path) : null,
            style: backgroundSettings.get_enum('picture-options'),
        });

        if (!this.metaBackground) {
            this.usesCustomBackground = customBackground;
            this.metaBackground = newMetaBackground;
            this.background.content.set({ background: this.metaBackground });
            if (this.color)
                this.metaBackground.set_color(Utils.color_from_string(this.color)[1]);

            OverviewDnd.syncSpaceBackground(space);
            BlurCompat.syncSpaceBackground(space);
            if (!newMetaBackground.isLoaded) {
                this._metaBackgroundLoadedId = newMetaBackground.connect('loaded', () => {
                    if (this.metaBackground === newMetaBackground && this._metaBackgroundLoadedId) {
                        newMetaBackground.disconnect(this._metaBackgroundLoadedId);
                        this._metaBackgroundLoadedId = 0;
                    }
                    OverviewDnd.syncSpaceBackground(space);
                    BlurCompat.syncSpaceBackground(space);
                });
            }
            return;
        }

        // Crossfade: wait for the new image to finish loading, then fade.
        // Duration and easing match GNOME Shell's own BackgroundManager transition.
        this._pendingBackground = newMetaBackground;

        const applyTransition = () => {
            if (this._pendingBackground !== newMetaBackground)
                return;
            this._pendingBackground = null;

            if (!this.background || !space.monitor)
                return;

            this.disconnectLoaded();
            const oldMetaBackground = this.metaBackground;

            const oldOverlay = new Meta.BackgroundActor({
                name: 'old-background-overlay',
                monitor: space.monitor.index,
                meta_display: global.display,
            });
            oldOverlay.set_size(space.width, space.height);
            oldOverlay.content.set({ background: oldMetaBackground });
            space.actor.insert_child_above(oldOverlay, this.background);

            this.usesCustomBackground = customBackground;
            this.metaBackground = newMetaBackground;
            this.background.content.set({ background: this.metaBackground });
            if (this.color)
                this.metaBackground.set_color(Utils.color_from_string(this.color)[1]);

            OverviewDnd.syncSpaceBackground(space);
            BlurCompat.syncSpaceBackground(space);

            this._bgTransitionActor = oldOverlay;
            this._bgTransitionOldBackground = oldMetaBackground;
            Easer.addEase(oldOverlay, {
                opacity: 0,
                duration: 1000,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    if (this._bgTransitionActor === oldOverlay) {
                        this._bgTransitionActor = null;
                        this._bgTransitionOldBackground = null;
                    }
                    const parent = oldOverlay.get_parent();
                    if (parent)
                        parent.remove_child(oldOverlay);
                    oldOverlay.destroy();
                    oldMetaBackground.destroy();
                },
            });
        };

        if (newMetaBackground.isLoaded) {
            applyTransition();
        } else {
            this._pendingBackgroundLoadedId = newMetaBackground.connect('loaded', () => {
                if (this._pendingBackground === newMetaBackground && this._pendingBackgroundLoadedId) {
                    newMetaBackground.disconnect(this._pendingBackgroundLoadedId);
                    this._pendingBackgroundLoadedId = 0;
                }
                applyTransition();
            });
        }
    }

    destroy() {
        this.disconnectLoaded();
        if (this._signals) {
            this._signals.destroy();
            this._signals = null;
        }
        this._boundSettings = null;
        this._globalSettingsConnected = false;

        this._cancelTransition();
        this._cancelPending();

        if (this.metaBackground) {
            this.metaBackground.destroy();
            this.metaBackground = null;
        }
        if (this.background) {
            this.background.destroy();
            this.background = null;
        }
        this.usesCustomBackground = false;
        this.color = null;
        this._space = null;
        this._getHost = null;
    }
}
