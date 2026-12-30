import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {
    createActionRow,
    createButtonRow,
    createExpanderRow,
    createPreferencesGroup,
} from './prefsWidgets.js';

const DEFAULT_REPO_URL = 'https://github.com/reystefan/PapelWM';

function isCancelledError(error) {
    return error instanceof GLib.Error && (
        error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) ||
        error.matches(Gtk.DialogError, Gtk.DialogError.DISMISSED)
    );
}

function createHeaderGroup(version) {
    const icon = new Gtk.Image({
        icon_name: 'view-grid-symbolic',
        pixel_size: 48,
        css_classes: ['accent'],
    });

    const titleLabel = new Gtk.Label({
        label: 'PapelWM',
        css_classes: ['title-1'],
    });

    const subtitleLabel = new Gtk.Label({
        label: 'Niri Style Animated Tiling',
        css_classes: ['dim-label'],
    });

    const versionLabel = new Gtk.Label({
        label: `Version ${version}`,
        css_classes: ['caption', 'dim-label'],
        margin_top: 4,
    });

    const headerBox = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 4,
        halign: Gtk.Align.CENTER,
        margin_top: 8,
        margin_bottom: 4,
    });
    headerBox.append(icon);
    headerBox.append(titleLabel);
    headerBox.append(subtitleLabel);
    headerBox.append(versionLabel);

    const group = new Adw.PreferencesGroup();
    group.add(headerBox);
    return group;
}

function formatSystemInfoText(state) {
    const lines = [
        `Distribution: ${state.distribution}`,
        `GNOME Shell: ${state.gnomeVersion}`,
        `Display server: ${state.displayServer}`,
        `PapelWM version: ${state.papelwmVersion}`,
    ];

    if (state.extensions === null) {
        lines.push('Enabled extensions: Loading...');
    } else if (state.extensions === 'unavailable') {
        lines.push('Enabled extensions: Unknown');
    } else if (state.extensions.length > 0) {
        lines.push('Enabled extensions:');
        for (const uuid of state.extensions)
            lines.push(`- ${uuid}`);
    } else {
        lines.push('Enabled extensions: None');
    }

    return lines.join('\n');
}

/**
 * Build the About preferences page (Header, Project links, System Information,
 * async D-Bus queries with Gio.Cancellable, and clipboard copy action).
 */
export function createAboutPage({ extension, window, shell, search }) {
    let cancellable = new Gio.Cancellable();
    let extensionRows = [];

    const repoUrl = extension.metadata.url || DEFAULT_REPO_URL;
    const version = extension.metadata['version-name'] || 'Unknown';
    const distribution = `${GLib.get_os_info('NAME') ?? 'Unknown'} ${GLib.get_os_info('VERSION') ?? ''}`.trim();

    let state = {
        distribution,
        gnomeVersion: 'Loading…',
        displayServer: 'Wayland',
        papelwmVersion: version,
        extensions: null,
    };

    const page = new Adw.PreferencesPage({
        title: 'About',
        icon_name: 'help-about-symbolic',
    });
    page.add(createHeaderGroup(version));

    const openUri = uri => {
        if (!cancellable)
            return;
        const launcher = new Gtk.UriLauncher({ uri });
        launcher.launch(window, cancellable, (source, res) => {
            try {
                source.launch_finish(res);
            } catch (error) {
                if (isCancelledError(error))
                    return;
                console.error(error);
                if (cancellable && !cancellable.is_cancelled())
                    shell.showToast('Could not open link');
            }
        });
    };

    const projectGroup = createPreferencesGroup(page, {
        title: 'Project',
    });

    createActionRow({
        group: projectGroup,
        search,
        title: 'GitHub Repository',
        subtitle: repoUrl,
        activatable: true,
        suffixes: [new Gtk.Image({
            icon_name: 'external-link-symbolic',
            valign: Gtk.Align.CENTER,
            css_classes: ['dim-label'],
        })],
        keywords: ['github', 'repository', 'source', 'project', 'about'],
        onActivated: () => openUri(repoUrl),
    });

    createActionRow({
        group: projectGroup,
        search,
        title: 'Report an Issue',
        subtitle: `${repoUrl}/issues`,
        activatable: true,
        suffixes: [new Gtk.Image({
            icon_name: 'external-link-symbolic',
            valign: Gtk.Align.CENTER,
            css_classes: ['dim-label'],
        })],
        keywords: ['issue', 'bug', 'report', 'github', 'support'],
        onActivated: () => openUri(`${repoUrl}/issues`),
    });

    createActionRow({
        group: projectGroup,
        search,
        title: 'License',
        subtitle: 'GPL-3.0-or-later',
        cssClasses: ['property'],
        keywords: ['license', 'gpl', 'legal'],
    });

    const systemGroup = createPreferencesGroup(page, {
        title: 'System Information',
    });

    createActionRow({
        group: systemGroup,
        search,
        title: 'Distribution',
        subtitle: state.distribution,
        cssClasses: ['property'],
        keywords: ['system', 'distribution', 'os', 'linux'],
    });

    const gnomeShellRow = createActionRow({
        group: systemGroup,
        search,
        title: 'GNOME Shell',
        subtitle: state.gnomeVersion,
        cssClasses: ['property'],
        keywords: ['system', 'gnome', 'shell', 'version'],
    });

    createActionRow({
        group: systemGroup,
        search,
        title: 'Display Server',
        subtitle: state.displayServer,
        cssClasses: ['property'],
        keywords: ['system', 'wayland', 'display', 'server'],
    });

    createActionRow({
        group: systemGroup,
        search,
        title: 'PapelWM Version',
        subtitle: state.papelwmVersion,
        cssClasses: ['property'],
        keywords: ['version', 'papelwm', 'about'],
    });

    const extensionsExpander = createExpanderRow({
        group: systemGroup,
        search,
        title: 'Enabled Extensions',
        subtitle: 'Loading…',
        keywords: ['extensions', 'enabled', 'system', 'diagnostics'],
    });

    createButtonRow({
        group: systemGroup,
        search,
        title: 'Copy System Information',
        startIconName: 'edit-copy-symbolic',
        keywords: ['copy', 'clipboard', 'system', 'bug', 'debug', 'diagnostics'],
        onActivated: () => {
            if (!state)
                return;
            const clipboard = Gdk.Display.get_default()?.get_clipboard();
            if (!clipboard) {
                shell.showToast('Clipboard unavailable');
                return;
            }
            const text = formatSystemInfoText(state);
            clipboard.set_content(Gdk.ContentProvider.new_for_value(text));
            shell.showToast('System information copied to clipboard');
        },
    });

    const setExtensionRows = uuids => {
        for (const row of extensionRows)
            extensionsExpander.remove(row);
        extensionRows = [];

        if (uuids === 'unavailable') {
            extensionsExpander.subtitle = 'Unavailable';
            extensionsExpander.enable_expansion = false;
            return;
        }

        if (uuids.length === 0) {
            extensionsExpander.subtitle = 'None';
            extensionsExpander.enable_expansion = false;
            return;
        }

        extensionsExpander.subtitle = uuids.length === 1
            ? '1 active extension'
            : `${uuids.length} active extensions`;
        extensionsExpander.enable_expansion = true;

        for (const uuid of uuids) {
            const row = new Adw.ActionRow({ use_markup: false });
            row.title = uuid;
            extensionsExpander.add_row(row);
            extensionRows.push(row);
        }
    };

    Gio.DBus.session.call(
        'org.gnome.Shell',
        '/org/gnome/Shell',
        'org.freedesktop.DBus.Properties',
        'Get',
        new GLib.Variant('(ss)', ['org.gnome.Shell', 'ShellVersion']),
        null,
        Gio.DBusCallFlags.NONE,
        -1,
        cancellable,
        (connection, res) => {
            try {
                const reply = connection.call_finish(res);
                if (!cancellable || cancellable.is_cancelled() || !state)
                    return;
                const [verVariant] = reply.deep_unpack();
                state.gnomeVersion = verVariant.deep_unpack();
                gnomeShellRow.subtitle = state.gnomeVersion;
            } catch (error) {
                if (isCancelledError(error))
                    return;
                if (state) {
                    state.gnomeVersion = 'Unknown';
                    gnomeShellRow.subtitle = state.gnomeVersion;
                }
            }
        }
    );

    Gio.DBus.session.call(
        'org.gnome.Shell',
        '/org/gnome/Shell',
        'org.gnome.Shell.Extensions',
        'ListExtensions',
        null,
        new GLib.VariantType('(a{sa{sv}})'),
        Gio.DBusCallFlags.NONE,
        -1,
        cancellable,
        (connection, res) => {
            try {
                const reply = connection.call_finish(res);
                if (!cancellable || cancellable.is_cancelled() || !state)
                    return;
                const [extMap] = reply.deep_unpack();
                const activeUuids = Object.keys(extMap)
                    .filter(uuid => extMap[uuid].state.deep_unpack() === 1)
                    .sort((a, b) => a.localeCompare(b));
                state.extensions = activeUuids;
                setExtensionRows(activeUuids);
            } catch (error) {
                if (isCancelledError(error))
                    return;
                if (state) {
                    state.extensions = 'unavailable';
                    setExtensionRows('unavailable');
                }
            }
        }
    );

    return {
        page,
        destroy() {
            if (cancellable) {
                cancellable.cancel();
                cancellable = null;
            }
            extensionRows = [];
            state = null;
        },
    };
}
