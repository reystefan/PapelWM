import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import { PREFS_SELECTED_WORKSPACE_KEY } from './shared/schema.js';
import { WorkspaceSettings } from './shared/workspace.js';
import { createAboutPage } from './prefs/aboutPage.js';
import { createInterfacePage } from './prefs/interfacePage.js';
import { createNavigationPage } from './prefs/navigationPage.js';
import { KeybindingsPane } from './prefs/prefsKeybinding.js';
import { PrefsShell } from './prefs/prefsShell.js';
import { compareWinprops } from './prefs/prefsValidation.js';
import { createTilingPage } from './prefs/tilingPage.js';
import { WinpropsPane } from './prefs/winpropsPane.js';
import { createWorkspacesPage } from './prefs/workspacesPage.js';

function createLegacyKeybindingsPage(extension, search) {
    const pane = new KeybindingsPane();
    // Clear legacy 580px width_request from the .ui template so the collapsible layout stays responsive.
    pane.set_size_request(-1, -1);
    pane.init(extension);

    const group = new Adw.PreferencesGroup();
    group.add(pane);

    const page = new Adw.PreferencesPage({
        title: 'Keybindings',
        icon_name: 'input-keyboard-symbolic',
    });
    page.add(group);

    search.register({
        groupTitle: '',
        title: 'Keybindings',
        subtitle: 'Configure keyboard shortcuts and resolve shortcut conflicts',
        keywords: ['keybindings', 'shortcuts', 'hotkeys', 'keys', 'bindings'],
        widget: pane,
    });

    return {
        page,
        destroy() {
            pane.destroy();
        },
    };
}

function createLegacyWinpropsPage(settings, workspaces, search) {
    const pane = new WinpropsPane();
    // Clear legacy 580px width_request from the .ui template so the collapsible layout stays responsive.
    pane.set_size_request(-1, -1);
    pane.setWorkspaces(workspaces);

    const winprops = settings.get_value('winprops')
        .deep_unpack()
        .map(raw => JSON.parse(raw))
        .sort(compareWinprops);
    pane.addWinprops(winprops);

    const changedId = pane.connect('changed', () => {
        const serialized = pane.rows
            .filter(row => row.checkHasWmClassOrTitle())
            .map(row => JSON.stringify(row.winprop));
        settings.set_value('winprops', new GLib.Variant('as', serialized));
    });

    const group = new Adw.PreferencesGroup();
    group.add(pane);

    const page = new Adw.PreferencesPage({
        title: 'Winprops',
        icon_name: 'preferences-system-windows-symbolic',
    });
    page.add(group);

    search.register({
        groupTitle: '',
        title: 'Winprops',
        subtitle: 'Per-window rules for scratch layer, preferred width, workspace, and focus',
        keywords: ['winprops', 'rules', 'wm_class', 'title', 'scratch', 'window'],
        widget: pane,
    });

    return {
        page,
        setWorkspaces(names) {
            pane.setWorkspaces(names);
        },
        destroy() {
            pane.disconnect(changedId);
        },
    };
}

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
        const keybindings = createLegacyKeybindingsPage(
            this,
            shell.createSearchRegistrar('keybindings', 'Keybindings')
        );
        winprops = createLegacyWinpropsPage(
            settings,
            workspaces.getWorkspaceNames(),
            shell.createSearchRegistrar('winprops', 'Winprops')
        );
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

        const pageControllers = [tiling, iface, navigation, workspaces, keybindings, winprops, about];
        window._papelwmPrefs = { shell, pages: pageControllers };

        window.connect('close-request', () => {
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
