import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {
    SignalScope,
    bindSensitivity,
    createActionRow,
    createEntryRow,
    createIconButton,
    createPreferencesGroup,
    createSwitchRow,
} from './prefsWidgets.js';

const FALLBACK_WORKSPACE_COLOR = '#314E6C';

function isDialogCancelled(error) {
    return error instanceof GLib.Error && (
        error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) ||
        error.matches(Gtk.DialogError, Gtk.DialogError.DISMISSED)
    );
}

function openGnomeBackgroundSettings({ window, cancellable, onError }) {
    if (!cancellable || cancellable.is_cancelled())
        return;

    const params = new GLib.Variant('(sava{sv})', [
        'launch-panel',
        [new GLib.Variant('(sav)', ['background', []])],
        {},
    ]);

    Gio.DBus.session.call(
        'org.gnome.Settings',
        '/org/gnome/Settings',
        'org.freedesktop.Application',
        'ActivateAction',
        params,
        null,
        Gio.DBusCallFlags.NONE,
        -1,
        cancellable,
        (connection, res) => {
            try {
                connection.call_finish(res);
            } catch (error) {
                if (isDialogCancelled(error) || cancellable.is_cancelled())
                    return;

                const desktopInfo = GioUnix.DesktopAppInfo.new('gnome-background-panel.desktop');
                if (desktopInfo) {
                    try {
                        const launchContext = window.get_display()?.get_app_launch_context() ?? null;
                        if (desktopInfo.launch([], launchContext))
                            return;
                    } catch (launchError) {
                        console.error(launchError);
                    }
                } else {
                    console.error(error);
                }
                onError();
            }
        }
    );
}

function pickWallpaperFile({ window, cancellable, title, currentPath, onPicked, onError }) {
    const imageFilter = new Gtk.FileFilter({ name: 'Images' });
    imageFilter.add_pixbuf_formats();
    const filters = Gio.ListStore.new(Gtk.FileFilter.$gtype);
    filters.append(imageFilter);

    const dialog = new Gtk.FileDialog({
        title,
        modal: true,
        filters,
        default_filter: imageFilter,
    });
    if (currentPath) {
        const currentFile = Gio.File.new_for_path(currentPath);
        if (currentFile.query_exists(null))
            dialog.set_initial_file(currentFile);
    }

    dialog.open(window, cancellable, (source, res) => {
        try {
            const file = source.open_finish(res);
            if (!file)
                return;
            const path = file.get_path();
            if (path)
                onPicked(path);
            else if (onError)
                onError();
        } catch (error) {
            if (isDialogCancelled(error))
                return;
            console.error(error);
            if (onError)
                onError();
        }
    });
}

function createWallpaperRow({
    group,
    search,
    title,
    emptyLabel,
    clearTooltip,
    keywords,
    onChoose,
    onClear,
}) {
    const chooseBtn = new Gtk.Button({ label: 'Choose…', valign: Gtk.Align.CENTER });
    const clearBtn = createIconButton({
        iconName: 'edit-clear-symbolic',
        tooltip: clearTooltip,
        onClicked: onClear,
    });
    chooseBtn.connect('clicked', onChoose);

    const row = createActionRow({
        group,
        search,
        title,
        subtitle: emptyLabel,
        activatableWidget: chooseBtn,
        suffixes: [chooseBtn, clearBtn],
        keywords,
    });

    const syncPath = path => {
        row.subtitle = path ? GLib.filename_display_basename(path) : emptyLabel;
        row.tooltip_text = path;
        clearBtn.sensitive = path !== '';
    };

    return { row, syncPath };
}

/**
 * Build the Workspaces preferences page (All Workspaces, Per Workspace).
 */
export function createWorkspacesPage({
    settings,
    window,
    shell,
    workspaceSettings,
    initialWorkspace = 0,
    onWorkspacesChanged = null,
    search,
}) {
    const scope = new SignalScope();
    let wsScope = new SignalScope();
    let cancellable = new Gio.Cancellable();
    let wmSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.wm.preferences' });

    const page = new Adw.PreferencesPage({ title: 'Workspaces', icon_name: 'view-list-symbolic' });
    const nWorkspaces = workspaceSettings.getWorkspaceList().get_strv('list').length;
    const wsSettingsList = Array.from(
        { length: nWorkspaces },
        (_, i) => workspaceSettings.getWorkspaceSettings(i)[1]
    );
    const getWorkspaceNames = () => wsSettingsList.map(
        (wsSettings, index) => workspaceSettings.getWorkspaceName(wsSettings, index)
    );

    const allGroup = createPreferencesGroup(page, { title: 'All Workspaces' });

    const useDefaultBgRow = createSwitchRow({
        group: allGroup,
        search,
        scope,
        settings,
        key: 'use-default-background',
        title: 'Use GNOME desktop wallpaper',
        subtitle: 'Fall back to the system wallpaper when a workspace has no custom wallpaper',
        keywords: ['background', 'wallpaper', 'gnome', 'default'],
    });

    useDefaultBgRow.add_suffix(createIconButton({
        iconName: 'org.gnome.Settings-symbolic',
        tooltip: 'Open GNOME Background Settings',
        onClicked: () => {
            openGnomeBackgroundSettings({
                window,
                cancellable,
                onError: () => {
                    if (cancellable && !cancellable.is_cancelled())
                        shell.showToast('Could not open GNOME Background Settings');
                },
            });
        },
    }));

    const defaultBg = createWallpaperRow({
        group: allGroup,
        search,
        title: 'Default PapelWM wallpaper',
        emptyLabel: 'None selected',
        clearTooltip: 'Clear default wallpaper',
        keywords: ['default', 'background', 'wallpaper', 'image'],
        onClear: () => settings.reset('default-background'),
        onChoose: () => {
            if (!cancellable)
                return;
            pickWallpaperFile({
                window,
                cancellable,
                title: 'Select Default Wallpaper',
                currentPath: settings.get_string('default-background'),
                onPicked: path => settings.set_string('default-background', path),
                onError: () => shell.showToast('Could not select default wallpaper'),
            });
        },
    });
    defaultBg.syncPath(settings.get_string('default-background'));
    scope.connectSetting(settings, 'default-background', () => {
        defaultBg.syncPath(settings.get_string('default-background'));
    });

    bindSensitivity(
        scope,
        settings,
        ['use-default-background'],
        () => !settings.get_boolean('use-default-background'),
        [defaultBg.row]
    );

    const resetNamesBtn = new Gtk.Button({
        label: 'Reset…',
        valign: Gtk.Align.CENTER,
        css_classes: ['destructive-action'],
        sensitive: nWorkspaces > 0,
    });

    createActionRow({
        group: allGroup,
        search,
        title: 'Reset all workspace names',
        subtitle: 'Clear all custom workspace names and restore default labels',
        activatableWidget: resetNamesBtn,
        suffixes: [resetNamesBtn],
        keywords: ['workspace', 'reset', 'names', 'clear'],
    });

    const perWsGroup = createPreferencesGroup(page, {
        title: 'Per Workspace',
        description: 'Customize individual workspace names, accent colors, wallpapers, and bars.',
    });

    let currentIndex = nWorkspaces > 0
        ? Math.max(0, Math.min(initialWorkspace, nWorkspaces - 1))
        : -1;
    let syncingSelector = false;
    let syncingWs = false;

    const wsModel = Gtk.StringList.new(getWorkspaceNames());
    const selectorRow = new Adw.ComboRow({
        use_markup: false,
        model: wsModel,
        sensitive: nWorkspaces > 0,
    });
    selectorRow.title = 'Configure workspace';
    selectorRow.subtitle = nWorkspaces > 0
        ? 'Select a workspace to edit its settings'
        : 'Enable PapelWM in GNOME Shell to initialize workspace profiles';
    perWsGroup.add(selectorRow);
    if (search) {
        search.register({
            groupTitle: 'Per Workspace',
            title: 'Configure workspace',
            subtitle: 'Select a workspace to edit its settings',
            keywords: ['workspace', 'select', 'per workspace'],
            widget: selectorRow,
        });
    }

    const nameRow = createEntryRow({
        group: perWsGroup,
        search,
        title: 'Workspace name',
        keywords: ['workspace', 'name', 'rename', 'label'],
        onChanged: text => {
            if (syncingWs || currentIndex < 0)
                return;
            const wsSettings = wsSettingsList[currentIndex];
            syncingWs = true;
            if (wsSettings.get_string('name') !== text)
                wsSettings.set_string('name', text);
            syncingWs = false;
            updateSelectorLabel(currentIndex);
        },
    });

    const colorButton = new Gtk.ColorDialogButton({
        dialog: new Gtk.ColorDialog({ title: 'Workspace Color', with_alpha: false }),
        valign: Gtk.Align.CENTER,
    });
    const resetColorBtn = createIconButton({
        iconName: 'edit-undo-symbolic',
        tooltip: 'Reset to palette color',
        onClicked: () => {
            if (currentIndex >= 0)
                wsSettingsList[currentIndex].reset('color');
        },
    });

    const colorRow = createActionRow({
        group: perWsGroup,
        search,
        title: 'Color',
        subtitle: 'Border highlight and fallback background color',
        activatableWidget: colorButton,
        suffixes: [colorButton, resetColorBtn],
        keywords: ['workspace', 'color', 'palette', 'border'],
    });

    const wsWallpaper = createWallpaperRow({
        group: perWsGroup,
        search,
        title: 'Wallpaper',
        emptyLabel: 'Using default wallpaper',
        clearTooltip: 'Clear workspace wallpaper',
        keywords: ['workspace', 'wallpaper', 'background', 'image'],
        onClear: () => {
            if (currentIndex >= 0)
                wsSettingsList[currentIndex].reset('background');
        },
        onChoose: () => {
            if (!cancellable || currentIndex < 0)
                return;
            const wsSettings = wsSettingsList[currentIndex];
            pickWallpaperFile({
                window,
                cancellable,
                title: 'Select Workspace Wallpaper',
                currentPath: wsSettings.get_string('background'),
                onPicked: path => wsSettings.set_string('background', path),
                onError: () => shell.showToast('Could not select workspace wallpaper'),
            });
        },
    });

    const showTopBarRow = createSwitchRow({
        group: perWsGroup,
        search,
        title: 'Show GNOME Top Bar',
        subtitle: 'Display the GNOME Top Bar on this workspace',
        keywords: ['workspace', 'top bar', 'panel', 'show', 'hide'],
        onChanged: active => {
            if (syncingWs || currentIndex < 0)
                return;
            const wsSettings = wsSettingsList[currentIndex];
            if (wsSettings.get_boolean('show-top-bar') !== active)
                wsSettings.set_boolean('show-top-bar', active);
        },
    });

    const showPositionBarRow = createSwitchRow({
        group: perWsGroup,
        search,
        title: 'Show Window Position Bar',
        subtitle: 'Display the PapelWM Window Position Bar on this workspace',
        keywords: ['workspace', 'position bar', 'top bar', 'show', 'hide'],
        onChanged: active => {
            if (syncingWs || currentIndex < 0)
                return;
            const wsSettings = wsSettingsList[currentIndex];
            if (wsSettings.get_boolean('show-position-bar') !== active)
                wsSettings.set_boolean('show-position-bar', active);
        },
    });

    const perWsRows = [nameRow, colorRow, wsWallpaper.row, showTopBarRow, showPositionBarRow];
    for (const row of perWsRows)
        row.sensitive = nWorkspaces > 0;

    function updateSelectorLabel(index) {
        if (index < 0 || index >= wsSettingsList.length)
            return;
        const displayName = workspaceSettings.getWorkspaceName(wsSettingsList[index], index);
        syncingSelector = true;
        wsModel.splice(index, 1, [displayName]);
        if (selectorRow.selected !== currentIndex)
            selectorRow.selected = currentIndex;
        syncingSelector = false;
        if (onWorkspacesChanged)
            onWorkspacesChanged(getWorkspaceNames());
    }

    function syncWorkspaceColor(wsSettings, index) {
        const customColor = wsSettings.get_string('color');
        const palette = settings.get_strv('workspace-colors');
        const fallback = palette.length > 0 ? palette[index % palette.length] : FALLBACK_WORKSPACE_COLOR;
        const rgba = new Gdk.RGBA();
        if (!rgba.parse(customColor || fallback))
            rgba.parse(FALLBACK_WORKSPACE_COLOR);

        syncingWs = true;
        colorButton.set_rgba(rgba);
        resetColorBtn.sensitive = customColor !== '';
        syncingWs = false;
    }

    function bindWorkspace(index) {
        wsScope.destroy();
        wsScope = new SignalScope();
        if (index < 0 || index >= wsSettingsList.length) {
            currentIndex = -1;
            return;
        }

        currentIndex = index;
        const wsSettings = wsSettingsList[index];

        const syncName = () => {
            if (syncingWs)
                return;
            syncingWs = true;
            const stored = wsSettings.get_string('name');
            if (nameRow.get_text() !== stored)
                nameRow.set_text(stored);
            syncingWs = false;
            updateSelectorLabel(index);
        };

        const syncBars = () => {
            syncingWs = true;
            const showTop = wsSettings.get_boolean('show-top-bar');
            const showPos = wsSettings.get_boolean('show-position-bar');
            if (showTopBarRow.active !== showTop)
                showTopBarRow.active = showTop;
            if (showPositionBarRow.active !== showPos)
                showPositionBarRow.active = showPos;
            syncingWs = false;
        };

        syncName();
        syncWorkspaceColor(wsSettings, index);
        wsWallpaper.syncPath(wsSettings.get_string('background'));
        syncBars();

        wsScope.connectSetting(wsSettings, 'name', syncName);
        wsScope.connectSetting(wsSettings, 'color', () => syncWorkspaceColor(wsSettings, index));
        wsScope.connectSetting(wsSettings, 'background', () => {
            wsWallpaper.syncPath(wsSettings.get_string('background'));
        });
        wsScope.connectSetting(wsSettings, 'show-top-bar', syncBars);
        wsScope.connectSetting(wsSettings, 'show-position-bar', syncBars);
    }

    colorButton.connect('notify::rgba', () => {
        if (syncingWs || currentIndex < 0)
            return;
        const wsSettings = wsSettingsList[currentIndex];
        const nextColor = colorButton.get_rgba().to_string();
        if (wsSettings.get_string('color') !== nextColor)
            wsSettings.set_string('color', nextColor);
    });

    selectorRow.connect('notify::selected', () => {
        if (syncingSelector || selectorRow.selected >= wsSettingsList.length)
            return;
        bindWorkspace(selectorRow.selected);
    });

    scope.connectSetting(settings, 'workspace-colors', () => {
        if (currentIndex >= 0)
            syncWorkspaceColor(wsSettingsList[currentIndex], currentIndex);
    });

    resetNamesBtn.connect('clicked', () => {
        if (!cancellable || wsSettingsList.length === 0)
            return;
        const dialog = new Adw.AlertDialog({
            heading: 'Reset All Workspace Names?',
            body: 'Custom names for every workspace will be cleared and restored to default numbered names.',
        });
        dialog.add_response('cancel', 'Cancel');
        dialog.add_response('reset', 'Reset Names');
        dialog.set_response_appearance('reset', Adw.ResponseAppearance.DESTRUCTIVE);
        dialog.default_response = 'cancel';
        dialog.close_response = 'cancel';

        dialog.choose(window, cancellable, (source, res) => {
            let response;
            try {
                response = source.choose_finish(res);
            } catch (error) {
                if (isDialogCancelled(error))
                    return;
                console.error(error);
                return;
            }
            if (response !== 'reset' || !wmSettings)
                return;

            wmSettings.set_strv('workspace-names', []);
            for (const wsSettings of wsSettingsList)
                wsSettings.reset('name');

            const names = getWorkspaceNames();
            syncingSelector = true;
            wsModel.splice(0, wsModel.get_n_items(), names);
            selectorRow.selected = 0;
            syncingSelector = false;

            bindWorkspace(0);
            if (onWorkspacesChanged)
                onWorkspacesChanged(names);
            shell.showToast('Workspace names reset');
        });
    });

    function syncWorkspaceList() {
        const count = workspaceSettings.getWorkspaceList().get_strv('list').length;
        if (count <= wsSettingsList.length)
            return;

        const wasEmpty = wsSettingsList.length === 0;
        syncingSelector = true;
        for (let i = wsSettingsList.length; i < count; i++) {
            const [, wsSettings] = workspaceSettings.getWorkspaceSettings(i);
            wsSettingsList.push(wsSettings);
            wsModel.append(workspaceSettings.getWorkspaceName(wsSettings, i));
        }
        syncingSelector = false;

        if (wasEmpty) {
            resetNamesBtn.sensitive = true;
            selectorRow.sensitive = true;
            selectorRow.subtitle = 'Select a workspace to edit its settings';
            for (const row of perWsRows)
                row.sensitive = true;
        }

        if (onWorkspacesChanged)
            onWorkspacesChanged(getWorkspaceNames());
    }

    function selectWorkspace(index) {
        syncWorkspaceList();
        if (wsSettingsList.length === 0)
            return;
        const clamped = Math.max(0, Math.min(index, wsSettingsList.length - 1));
        syncingSelector = true;
        selectorRow.selected = clamped;
        syncingSelector = false;
        bindWorkspace(clamped);
    }

    if (nWorkspaces > 0)
        selectWorkspace(currentIndex);

    return {
        page,
        getWorkspaceNames,
        selectWorkspace,
        destroy() {
            if (cancellable) {
                cancellable.cancel();
                cancellable = null;
            }
            wsScope.destroy();
            scope.destroy();
            wmSettings = null;
        },
    };
}
