import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import { CONFIG_DIR_NAME } from '../shared/schema.js';
import {
    SignalScope,
    bindSensitivity,
    createActionRow,
    createComboRow,
    createPreferencesGroup,
    createSpinRow,
    createSwitchRow,
} from './prefsWidgets.js';

const SCRATCH_OVERVIEW_ITEMS = [
    { label: 'Always', value: 'always' },
    { label: 'Only scratch windows', value: 'only' },
    { label: 'Never', value: 'never' },
];

const WORKSPACE_INDICATOR_ITEMS = [
    { label: 'PapelWM Workspace Menu', value: true },
    { label: 'GNOME Workspace Pill', value: false },
];

function createBlurCompatErrorRow() {
    const icon = new Gtk.Image({
        icon_name: 'dialog-warning-symbolic',
        valign: Gtk.Align.START,
        margin_top: 2,
        css_classes: ['error'],
    });

    const heading = new Gtk.Label({
        label: 'Blur my Shell compatibility disabled automatically',
        wrap: true,
        xalign: 0,
        css_classes: ['error', 'heading'],
    });

    const body = new Gtk.Label({
        label: 'An error occurred while running Blur my Shell compatibility, so it was turned off to keep PapelWM working safely. ' +
            'Re-enabling it now may not work and could cause bugs. Waiting for a future update or fix is recommended.',
        wrap: true,
        xalign: 0,
        css_classes: ['error', 'caption'],
    });

    const textBox = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 2,
        hexpand: true,
    });
    textBox.append(heading);
    textBox.append(body);

    const bannerBox = new Gtk.Box({
        orientation: Gtk.Orientation.HORIZONTAL,
        spacing: 12,
        margin_start: 12,
        margin_end: 12,
        margin_top: 8,
        margin_bottom: 8,
        css_classes: ['papelwm-compat-error-banner'],
    });
    bannerBox.append(icon);
    bannerBox.append(textBox);

    return new Adw.PreferencesRow({
        activatable: false,
        focusable: false,
        visible: false,
        child: bannerBox,
    });
}

function ensureUserStylesheetFile(extensionPath) {
    const configDir = Gio.File.new_for_path(
        GLib.build_filenamev([GLib.get_user_config_dir(), CONFIG_DIR_NAME])
    );
    if (!configDir.query_exists(null))
        configDir.make_directory_with_parents(null);

    const userCssFile = configDir.get_child('user.css');
    if (!userCssFile.query_exists(null)) {
        const template = Gio.File.new_for_path(
            GLib.build_filenamev([extensionPath, 'config', 'user.css'])
        );
        if (template.query_exists(null))
            template.copy(userCssFile, Gio.FileCopyFlags.NONE, null, null);
    }

    return userCssFile;
}

/**
 * Build the Interface preferences page (GNOME Overview, Top Bar,
 * Compatibility, Custom Styling).
 */
export function createInterfacePage({ settings, extension, window, shell, search }) {
    const scope = new SignalScope();
    let cancellable = new Gio.Cancellable();

    const page = new Adw.PreferencesPage({
        title: 'Interface',
        icon_name: 'preferences-desktop-display-symbolic',
    });

    const overviewGroup = createPreferencesGroup(page, {
        title: 'GNOME Overview',
    });

    let syncingScratch = false;
    const scratchOverviewRow = createComboRow({
        group: overviewGroup,
        search,
        title: 'Scratch windows in Overview',
        subtitle: 'Controls whether floating scratch windows appear in GNOME Overview',
        items: SCRATCH_OVERVIEW_ITEMS,
        keywords: ['overview', 'scratch', 'floating', 'only', 'never'],
        onSelected: chosen => {
            if (syncingScratch)
                return;
            syncingScratch = true;
            const onlyScratch = chosen.value === 'only';
            const disableScratch = chosen.value === 'never';
            if (settings.get_boolean('only-scratch-in-overview') !== onlyScratch)
                settings.set_boolean('only-scratch-in-overview', onlyScratch);
            if (settings.get_boolean('disable-scratch-in-overview') !== disableScratch)
                settings.set_boolean('disable-scratch-in-overview', disableScratch);
            syncingScratch = false;
        },
    });

    const syncScratchOverview = () => {
        if (syncingScratch)
            return;
        syncingScratch = true;
        let targetIdx = 0;
        if (settings.get_boolean('only-scratch-in-overview'))
            targetIdx = 1;
        else if (settings.get_boolean('disable-scratch-in-overview'))
            targetIdx = 2;
        if (scratchOverviewRow.selected !== targetIdx)
            scratchOverviewRow.selected = targetIdx;
        syncingScratch = false;
    };
    syncScratchOverview();
    scope.connectSetting(settings, 'only-scratch-in-overview', syncScratchOverview);
    scope.connectSetting(settings, 'disable-scratch-in-overview', syncScratchOverview);

    const adaptiveZoomRow = createSwitchRow({
        group: overviewGroup,
        search,
        scope,
        settings,
        key: 'overview-adaptive-zoom',
        title: 'Adaptive strip zoom',
        subtitle: 'Automatically zoom out the Overview strip when columns overflow',
        keywords: ['overview', 'zoom', 'adaptive', 'strip', 'overflow'],
    });

    const minZoomRow = createSpinRow({
        group: overviewGroup,
        search,
        scope,
        settings,
        key: 'overview-min-zoom',
        valueType: 'double',
        scale: 100,
        lower: 35,
        upper: 100,
        step: 5,
        pageStep: 10,
        digits: 0,
        title: 'Minimum adaptive zoom (%)',
        subtitle: 'Lowest zoom floor applied when fitting overflowing columns',
        keywords: ['overview', 'zoom', 'minimum', 'floor', 'strip'],
    });

    const edgeFadeRow = createSwitchRow({
        group: overviewGroup,
        search,
        scope,
        settings,
        key: 'overview-edge-fade',
        title: 'Fade overflowing edge previews',
        subtitle: 'Apply a smooth edge fade to previews extending beyond the workspace card',
        keywords: ['overview', 'fade', 'edge', 'shader', 'overflow'],
    });

    const showMinimapRow = createSwitchRow({
        group: overviewGroup,
        search,
        scope,
        settings,
        key: 'overview-show-minimap',
        title: 'Show interactive strip minimap',
        subtitle: 'Display an expandable column minimap along the bottom of scrollable Overview cards',
        keywords: ['overview', 'minimap', 'scrollbar', 'strip'],
    });

    const appDropRow = createSwitchRow({
        group: overviewGroup,
        search,
        scope,
        settings,
        key: 'overview-app-drop-positioning',
        title: 'Choose window position on dock app drop',
        subtitle: 'Show column and vertical stack drop targets when dragging apps from the dock',
        keywords: ['overview', 'dock', 'dash', 'drag', 'drop', 'app'],
    });

    bindSensitivity(
        scope,
        settings,
        ['only-scratch-in-overview'],
        () => !settings.get_boolean('only-scratch-in-overview'),
        [adaptiveZoomRow, edgeFadeRow, showMinimapRow, appDropRow]
    );
    bindSensitivity(
        scope,
        settings,
        ['only-scratch-in-overview', 'overview-adaptive-zoom'],
        () => !settings.get_boolean('only-scratch-in-overview') &&
            settings.get_boolean('overview-adaptive-zoom'),
        [minZoomRow]
    );

    const topBarGroup = createPreferencesGroup(page, {
        title: 'Top Bar',
    });

    createSwitchRow({
        group: topBarGroup,
        search,
        scope,
        settings,
        key: 'default-show-top-bar',
        title: 'Show GNOME Top Bar by default',
        subtitle: 'Default visibility for workspaces (can also be overridden per workspace)',
        keywords: ['top bar', 'panel', 'show', 'hide', 'default'],
    });

    createSwitchRow({
        group: topBarGroup,
        search,
        scope,
        settings,
        key: 'disable-topbar-styling',
        inverted: true,
        title: 'Enable PapelWM Top Bar styling',
        subtitle: 'Required for the Window Position Bar overlay on the GNOME Top Bar',
        keywords: ['top bar', 'styling', 'theme', 'position bar'],
    });

    createComboRow({
        group: topBarGroup,
        search,
        scope,
        settings,
        key: 'show-workspace-indicator',
        valueType: 'boolean',
        title: 'Workspace indicator style',
        subtitle: 'Choose between PapelWM workspace menu or the native GNOME workspace pill',
        items: WORKSPACE_INDICATOR_ITEMS,
        keywords: ['top bar', 'workspace', 'indicator', 'pill', 'menu'],
    });

    createSwitchRow({
        group: topBarGroup,
        search,
        scope,
        settings,
        key: 'show-window-position-bar',
        title: 'Show Window Position Bar',
        subtitle: 'Display a colored bar in the Top Bar showing tiled window positions',
        keywords: ['top bar', 'position bar', 'indicator', 'windows'],
    });

    createSwitchRow({
        group: topBarGroup,
        search,
        scope,
        settings,
        key: 'show-focus-mode-icon',
        title: 'Show focus mode icon',
        subtitle: 'Display the active window focus mode button in the Top Bar',
        keywords: ['top bar', 'focus mode', 'icon'],
    });

    createSwitchRow({
        group: topBarGroup,
        search,
        scope,
        settings,
        key: 'show-open-position-icon',
        title: 'Show new window position icon',
        subtitle: 'Display the button to view and cycle where new windows open',
        keywords: ['top bar', 'open position', 'icon'],
    });

    createSwitchRow({
        group: topBarGroup,
        search,
        scope,
        settings,
        key: 'topbar-mouse-scroll-enable',
        title: 'Scroll on Top Bar to switch windows',
        subtitle: 'Use the mouse wheel over the Top Bar to move focus left or right',
        keywords: ['top bar', 'scroll', 'mouse', 'wheel', 'switch'],
    });

    const compatGroup = createPreferencesGroup(page, {
        title: 'Compatibility',
    });

    let updatingBlurCompatUi = false;
    const blurCompatRow = createSwitchRow({
        group: compatGroup,
        search,
        title: 'Blur my Shell animation compatibility',
        subtitle: 'Keeps application blur visible during strip, workspace, and resize animations using a cached blurred background',
        keywords: ['blur', 'blur my shell', 'bms', 'xray', 'compatibility'],
        onChanged: state => {
            if (updatingBlurCompatUi)
                return;
            if (state && settings.get_boolean('blur-my-shell-compat-failed'))
                settings.set_boolean('blur-my-shell-compat-failed', false);
            if (settings.get_boolean('blur-my-shell-compat') !== state)
                settings.set_boolean('blur-my-shell-compat', state);
        },
    });

    const blurCompatFailedRow = createBlurCompatErrorRow();
    compatGroup.add(blurCompatFailedRow);

    const blurAutoRadiusRow = createSwitchRow({
        group: compatGroup,
        search,
        scope,
        settings,
        key: 'blur-my-shell-auto-corner-radius',
        title: 'Sync corner radius from Blur my Shell',
        subtitle: 'Automatically inherit rounded corner radius and corner mask from Blur my Shell',
        keywords: ['blur', 'corner', 'radius', 'rounded', 'auto'],
    });

    const blurCornerRadiusRow = createSpinRow({
        group: compatGroup,
        search,
        scope,
        settings,
        key: 'blur-my-shell-corner-radius',
        valueType: 'int',
        lower: 0,
        upper: 32,
        step: 1,
        pageStep: 4,
        title: 'Manual blur corner radius (px)',
        subtitle: 'Rounded corner radius used when automatic sync is disabled (0 = rectangular)',
        keywords: ['blur', 'corner', 'radius', 'manual', 'pixels'],
    });

    const updateBlurCompatUi = () => {
        if (updatingBlurCompatUi)
            return;
        updatingBlurCompatUi = true;
        const compatEnabled = settings.get_boolean('blur-my-shell-compat');
        const compatFailed = settings.get_boolean('blur-my-shell-compat-failed');
        const autoRadius = settings.get_boolean('blur-my-shell-auto-corner-radius');
        if (blurCompatRow.active !== compatEnabled)
            blurCompatRow.active = compatEnabled;
        blurCompatFailedRow.visible = compatFailed;
        blurAutoRadiusRow.sensitive = compatEnabled;
        blurCornerRadiusRow.sensitive = compatEnabled && !autoRadius;
        updatingBlurCompatUi = false;
    };

    updateBlurCompatUi();
    scope.connectSetting(settings, 'blur-my-shell-compat', updateBlurCompatUi);
    scope.connectSetting(settings, 'blur-my-shell-auto-corner-radius', updateBlurCompatUi);
    scope.connectSetting(settings, 'blur-my-shell-compat-failed', updateBlurCompatUi);

    const stylingGroup = createPreferencesGroup(page, {
        title: 'Custom Styling',
    });

    const openStylesheetButton = new Gtk.Button({
        label: 'Open Stylesheet',
        valign: Gtk.Align.CENTER,
    });
    scope.connect(openStylesheetButton, 'clicked', () => {
        if (!cancellable)
            return;
        let userCssFile;
        try {
            userCssFile = ensureUserStylesheetFile(extension.path);
        } catch (error) {
            console.error(error);
            shell.showToast('Could not prepare user.css');
            return;
        }

        const launcher = new Gtk.FileLauncher({ file: userCssFile });
        launcher.launch(window, cancellable, (source, res) => {
            try {
                source.launch_finish(res);
            } catch (error) {
                if (error instanceof GLib.Error &&
                    (error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) ||
                        error.matches(Gtk.DialogError, Gtk.DialogError.DISMISSED)))
                    return;
                console.error(error);
                if (cancellable && !cancellable.is_cancelled())
                    shell.showToast('Could not open user.css');
            }
        });
    });

    createActionRow({
        group: stylingGroup,
        search,
        title: 'User stylesheet (user.css)',
        subtitle: `Customize PapelWM styles in ~/.config/${CONFIG_DIR_NAME}/user.css. Disable and re-enable PapelWM to reload changes.`,
        activatableWidget: openStylesheetButton,
        suffixes: [openStylesheetButton],
        keywords: ['css', 'style', 'stylesheet', 'user.css', 'theme', 'custom'],
    });

    return {
        page,
        destroy() {
            if (cancellable) {
                cancellable.cancel();
                cancellable = null;
            }
            scope.destroy();
        },
    };
}
