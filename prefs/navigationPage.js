import Adw from 'gi://Adw';
import GLib from 'gi://GLib';

import {
    SignalScope,
    bindSensitivity,
    createComboRow,
    createExpanderRow,
    createPreferencesGroup,
    createSpinRow,
    createSwitchRow,
} from './prefsWidgets.js';

const FINGER_COUNT_ITEMS = [
    { label: 'Disabled', value: 0 },
    { label: '3 Fingers', value: 3 },
    { label: '4 Fingers', value: 4 },
];

function bindVector2SpinPair({ scope, settings, key, xRow, yRow }) {
    let syncing = false;

    const syncFromSettings = () => {
        if (syncing)
            return;
        syncing = true;
        const [xVal = 0, yVal = 0] = settings.get_value(key).deep_unpack();
        if (Math.abs(xRow.value - xVal) > 1e-6)
            xRow.value = xVal;
        if (Math.abs(yRow.value - yVal) > 1e-6)
            yRow.value = yVal;
        syncing = false;
    };

    const writeToSettings = () => {
        if (syncing)
            return;
        syncing = true;
        const nextX = Math.round(xRow.value * 10) / 10;
        const nextY = Math.round(yRow.value * 10) / 10;
        settings.set_value(key, new GLib.Variant('ad', [nextX, nextY]));
        syncing = false;
    };

    syncFromSettings();
    xRow.connect('notify::value', writeToSettings);
    yRow.connect('notify::value', writeToSettings);
    scope.connectSetting(settings, key, syncFromSettings);
}

/**
 * Build the Navigation preferences page (Touchpad Gestures, Tiling Edge Previews,
 * Keyboard Minimap & Switcher, Viewport Drift).
 */
export function createNavigationPage({ settings, search }) {
    const scope = new SignalScope();
    const page = new Adw.PreferencesPage({
        title: 'Navigation',
        icon_name: 'input-touchpad-symbolic',
    });

    const gesturesGroup = createPreferencesGroup(page, {
        title: 'Touchpad Gestures',
    });

    createSwitchRow({
        group: gesturesGroup,
        search,
        scope,
        settings,
        key: 'gesture-enabled',
        title: 'Enable touchpad gestures',
        subtitle: 'Use PapelWM multi-finger swipes instead of default GNOME touchpad gestures',
        keywords: ['touchpad', 'gesture', 'swipe', 'trackpad'],
    });

    const horizontalFingersRow = createComboRow({
        group: gesturesGroup,
        search,
        scope,
        settings,
        key: 'gesture-horizontal-fingers',
        valueType: 'int',
        title: 'Horizontal strip swipe',
        subtitle: 'Fingers required to swipe left or right across tiled windows',
        items: FINGER_COUNT_ITEMS,
        keywords: ['touchpad', 'gesture', 'horizontal', 'fingers', 'swipe'],
    });

    const workspaceFingersRow = createComboRow({
        group: gesturesGroup,
        search,
        scope,
        settings,
        key: 'gesture-workspace-fingers',
        valueType: 'int',
        title: 'Workspace switch swipe',
        subtitle: 'Fingers required to swipe vertically between workspaces',
        items: FINGER_COUNT_ITEMS,
        keywords: ['touchpad', 'gesture', 'workspace', 'vertical', 'fingers', 'swipe'],
    });

    const tuningExpander = createExpanderRow({
        group: gesturesGroup,
        search,
        title: 'Swipe sensitivity & friction',
        subtitle: 'Fine-tune horizontal and vertical touchpad swipe response',
        keywords: ['touchpad', 'swipe', 'sensitivity', 'friction'],
    });

    const hSensitivityRow = createSpinRow({
        group: gesturesGroup,
        expanderRow: tuningExpander,
        search,
        lower: 0.0,
        upper: 10.0,
        step: 0.1,
        pageStep: 1.0,
        digits: 1,
        title: 'Horizontal sensitivity',
        keywords: ['swipe', 'sensitivity', 'horizontal', 'touchpad'],
    });

    const vSensitivityRow = createSpinRow({
        group: gesturesGroup,
        expanderRow: tuningExpander,
        search,
        lower: 0.0,
        upper: 10.0,
        step: 0.1,
        pageStep: 1.0,
        digits: 1,
        title: 'Vertical sensitivity',
        keywords: ['swipe', 'sensitivity', 'vertical', 'touchpad'],
    });

    const hFrictionRow = createSpinRow({
        group: gesturesGroup,
        expanderRow: tuningExpander,
        search,
        lower: 0.0,
        upper: 10.0,
        step: 0.1,
        pageStep: 1.0,
        digits: 1,
        title: 'Horizontal friction',
        keywords: ['swipe', 'friction', 'horizontal', 'touchpad'],
    });

    const vFrictionRow = createSpinRow({
        group: gesturesGroup,
        expanderRow: tuningExpander,
        search,
        lower: 0.0,
        upper: 10.0,
        step: 0.1,
        pageStep: 1.0,
        digits: 1,
        title: 'Vertical friction',
        keywords: ['swipe', 'friction', 'vertical', 'touchpad'],
    });

    bindVector2SpinPair({
        scope,
        settings,
        key: 'swipe-sensitivity',
        xRow: hSensitivityRow,
        yRow: vSensitivityRow,
    });
    bindVector2SpinPair({
        scope,
        settings,
        key: 'swipe-friction',
        xRow: hFrictionRow,
        yRow: vFrictionRow,
    });

    bindSensitivity(
        scope,
        settings,
        ['gesture-enabled'],
        () => settings.get_boolean('gesture-enabled'),
        [horizontalFingersRow, workspaceFingersRow, tuningExpander]
    );

    const edgeGroup = createPreferencesGroup(page, {
        title: 'Tiling Edge Previews',
    });

    createSwitchRow({
        group: edgeGroup,
        search,
        scope,
        settings,
        key: 'edge-preview-enable',
        title: 'Enable edge previews',
        subtitle: 'Show previews along monitor edges for partially hidden adjacent windows',
        keywords: ['edge', 'preview', 'monitor', 'adjacent'],
    });

    const edgeScaleRow = createSpinRow({
        group: edgeGroup,
        search,
        scope,
        settings,
        key: 'edge-preview-scale',
        valueType: 'double',
        scale: 100,
        lower: 0,
        upper: 95,
        step: 1,
        pageStep: 10,
        digits: 0,
        title: 'Edge preview scale (%)',
        subtitle: 'Preview width as a percentage of the adjacent window size',
        keywords: ['edge', 'preview', 'scale', 'size'],
    });

    const edgeClickRow = createSwitchRow({
        group: edgeGroup,
        search,
        scope,
        settings,
        key: 'edge-preview-click-enable',
        title: 'Click to activate',
        subtitle: 'Focus the adjacent window when clicking its edge preview',
        keywords: ['edge', 'preview', 'click', 'activate'],
    });

    const edgeTimeoutEnableRow = createSwitchRow({
        group: edgeGroup,
        search,
        scope,
        settings,
        key: 'edge-preview-timeout-enable',
        title: 'Hover to activate',
        subtitle: 'Focus the adjacent window after hovering at the monitor edge',
        keywords: ['edge', 'preview', 'hover', 'timeout', 'activate'],
    });

    const edgeTimeoutRow = createSpinRow({
        group: edgeGroup,
        search,
        scope,
        settings,
        key: 'edge-preview-timeout',
        valueType: 'int',
        lower: 0,
        upper: 10000,
        step: 100,
        pageStep: 1000,
        title: 'Hover timeout (ms)',
        subtitle: 'Delay before activating an edge window on pointer hover',
        keywords: ['edge', 'hover', 'timeout', 'milliseconds', 'delay'],
    });

    const edgeContinualRow = createSwitchRow({
        group: edgeGroup,
        search,
        scope,
        settings,
        key: 'edge-preview-timeout-continual',
        title: 'Continual hover activation',
        subtitle: 'Keep stepping through windows while the pointer remains at the edge',
        keywords: ['edge', 'hover', 'continual', 'timeout'],
    });

    bindSensitivity(
        scope,
        settings,
        ['edge-preview-enable'],
        () => settings.get_boolean('edge-preview-enable'),
        [edgeScaleRow, edgeClickRow, edgeTimeoutEnableRow]
    );
    bindSensitivity(
        scope,
        settings,
        ['edge-preview-enable', 'edge-preview-timeout-enable'],
        () => settings.get_boolean('edge-preview-enable') &&
            settings.get_boolean('edge-preview-timeout-enable'),
        [edgeTimeoutRow, edgeContinualRow]
    );

    const minimapGroup = createPreferencesGroup(page, {
        title: 'Keyboard Minimap & Switcher',
    });

    createSpinRow({
        group: minimapGroup,
        search,
        scope,
        settings,
        key: 'minimap-scale',
        valueType: 'double',
        scale: 100,
        lower: 0,
        upper: 95,
        step: 1,
        pageStep: 10,
        digits: 0,
        title: 'Keyboard minimap scale (%)',
        subtitle: 'Shown while holding Super to navigate windows. Set to 0% to hide.',
        keywords: ['minimap', 'scale', 'super', 'navigate', 'keyboard'],
    });

    // Keep dimming opacity editable even at 0% minimap scale because ui/minimap.js applies shade independently.
    createSpinRow({
        group: minimapGroup,
        search,
        scope,
        settings,
        key: 'minimap-shade-opacity',
        valueType: 'int',
        lower: 0,
        upper: 255,
        step: 1,
        pageStep: 10,
        title: 'Navigation dimming opacity',
        subtitle: 'Opacity (0–255) of the shade over non-selected windows during navigation',
        keywords: ['minimap', 'shade', 'dimming', 'opacity'],
    });

    createSpinRow({
        group: minimapGroup,
        search,
        scope,
        settings,
        key: 'window-switcher-preview-scale',
        valueType: 'double',
        scale: 100,
        lower: 5,
        upper: 95,
        step: 1,
        pageStep: 10,
        digits: 0,
        title: 'Window switcher preview scale (%)',
        subtitle: 'Preview scale used by the live Alt+Tab / Super+Tab window switcher',
        keywords: ['switcher', 'alt+tab', 'super+tab', 'preview', 'scale'],
    });

    const driftGroup = createPreferencesGroup(page, {
        title: 'Viewport Drift',
    });

    createSpinRow({
        group: driftGroup,
        search,
        scope,
        settings,
        key: 'drift-speed',
        valueType: 'int',
        lower: 0,
        upper: 15,
        step: 1,
        pageStep: 5,
        title: 'Keyboard drift speed (px/ms)',
        subtitle: 'Scroll speed when using viewport drift shortcuts',
        keywords: ['drift', 'viewport', 'scroll', 'speed', 'keyboard'],
    });

    createSpinRow({
        group: driftGroup,
        search,
        scope,
        settings,
        key: 'drag-drift-speed',
        valueType: 'int',
        lower: 0,
        upper: 15,
        step: 1,
        pageStep: 5,
        title: 'Window drag drift speed (px/ms)',
        subtitle: 'Scroll speed when dragging a window against a monitor edge',
        keywords: ['drift', 'drag', 'edge', 'speed', 'mouse'],
    });

    return {
        page,
        destroy() {
            scope.destroy();
        },
    };
}
