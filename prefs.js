import Gdk from 'gi://Gdk';
import Gtk from 'gi://Gtk';

import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import { PREFS_SELECTED_WORKSPACE_KEY } from './shared/schema.js';
import { WorkspaceSettings } from './shared/workspace.js';
import { createAboutPage } from './prefs/aboutPage.js';
import { createInterfacePage } from './prefs/interfacePage.js';
import { createKeybindingsPage } from './prefs/keybindingsPage.js';
import { createNavigationPage } from './prefs/navigationPage.js';
import { PrefsShell } from './prefs/prefsShell.js';
import { createTilingPage } from './prefs/tilingPage.js';
import { createWinpropsPage } from './prefs/winpropsPage.js';
import { createWorkspacesPage } from './prefs/workspacesPage.js';

export default class PapelWMPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const display = Gdk.Display.get_default();
        const provider = new Gtk.CssProvider();
        provider.load_from_path(`${this.path}/resources/prefs.css`);
        if (display) {
            Gtk.StyleContext.add_provider_for_display(
                display,
                provider,
                Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION
            );
        }

        const settings = this.getSettings();
        const requestedWorkspace = settings.get_int(PREFS_SELECTED_WORKSPACE_KEY);
        let selectedWorkspace = null;
        if (requestedWorkspace >= 0) {
            selectedWorkspace = requestedWorkspace;
            settings.reset(PREFS_SELECTED_WORKSPACE_KEY);
        }

        const shell = new PrefsShell(window, { title: 'PapelWM' });
        const workspaceSettings = new WorkspaceSettings(this);

        let winprops = null;
        const tiling = createTilingPage({
            settings,
            search: shell.createSearchRegistrar('tiling', 'Tiling'),
        });
        const iface = createInterfacePage({
            settings,
            extension: this,
            window,
            shell,
            search: shell.createSearchRegistrar('interface', 'Interface'),
        });
        const navigation = createNavigationPage({
            settings,
            search: shell.createSearchRegistrar('navigation', 'Navigation'),
        });
        const workspaces = createWorkspacesPage({
            settings,
            window,
            shell,
            workspaceSettings,
            initialWorkspace: selectedWorkspace ?? 0,
            onWorkspacesChanged: names => {
                if (winprops)
                    winprops.setWorkspaces(names);
            },
            search: shell.createSearchRegistrar('workspaces', 'Workspaces'),
        });
        const keybindings = createKeybindingsPage({
            extension: this,
            search: shell.createSearchRegistrar('keybindings', 'Keybindings'),
        });
        winprops = createWinpropsPage({
            settings,
            workspaces: workspaces.getWorkspaceNames(),
            search: shell.createSearchRegistrar('winprops', 'Winprops'),
        });
        const about = createAboutPage({
            extension: this,
            window,
            shell,
            search: shell.createSearchRegistrar('about', 'About'),
        });

        shell.addSection('Behavior & Layout', [
            { id: 'tiling', title: 'Tiling', iconName: 'view-grid-symbolic', widget: tiling.page },
            {
                id: 'interface',
                title: 'Interface',
                iconName: 'preferences-desktop-display-symbolic',
                widget: iface.page,
            },
            { id: 'navigation', title: 'Navigation', iconName: 'input-touchpad-symbolic', widget: navigation.page },
            { id: 'workspaces', title: 'Workspaces', iconName: 'view-list-symbolic', widget: workspaces.page },
        ]);
        shell.addSection('Customization', [
            { id: 'keybindings', title: 'Keybindings', iconName: 'input-keyboard-symbolic', widget: keybindings.page },
            {
                id: 'winprops',
                title: 'Winprops',
                iconName: 'preferences-system-windows-symbolic',
                widget: winprops.page,
            },
        ]);
        shell.addSection('Info', [
            { id: 'about', title: 'About', iconName: 'help-about-symbolic', widget: about.page },
        ]);

        if (selectedWorkspace !== null)
            shell.selectPage('workspaces');

        const selectedWsSignalId = settings.connect(
            `changed::${PREFS_SELECTED_WORKSPACE_KEY}`,
            () => {
                const requested = settings.get_int(PREFS_SELECTED_WORKSPACE_KEY);
                if (requested < 0)
                    return;
                settings.reset(PREFS_SELECTED_WORKSPACE_KEY);
                workspaces.selectWorkspace(requested);
                shell.selectPage('workspaces');
                window.present();
            }
        );

        const pageControllers = [tiling, iface, navigation, workspaces, keybindings, winprops, about];
        window._papelwmPrefs = { shell, pages: pageControllers };

        const closeRequestId = window.connect('close-request', () => {
            window.disconnect(closeRequestId);
            settings.disconnect(selectedWsSignalId);
            for (const controller of pageControllers)
                controller.destroy();
            shell.destroy();
            window._papelwmPrefs = null;
            if (display)
                Gtk.StyleContext.remove_provider_for_display(display, provider);
            return false;
        });
    }
}
