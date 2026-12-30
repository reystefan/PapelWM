import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import { OpenWindowPositions } from '../shared/settings.js';
import {
    ANIMATION_SPEED_PRESETS,
    formatCycleSteps,
    matchAnimationSpeedPreset,
    parseCycleSteps,
} from './prefsValidation.js';
import {
    SignalScope,
    bindSensitivity,
    createActionRow,
    createComboRow,
    createEntryRow,
    createExpanderRow,
    createIconButton,
    createPreferencesGroup,
    createSpinRow,
    createSwitchRow,
    setWidgetError,
} from './prefsWidgets.js';

const OPEN_WINDOW_POSITION_ITEMS = [
    { label: 'To Right', value: OpenWindowPositions.RIGHT },
    { label: 'To Left', value: OpenWindowPositions.LEFT },
    { label: 'Stack Down', value: OpenWindowPositions.DOWN },
    { label: 'Stack Up', value: OpenWindowPositions.UP },
    { label: 'At Start', value: OpenWindowPositions.START },
    { label: 'At End', value: OpenWindowPositions.END },
];

const OPEN_WINDOW_POSITION_OPTIONS = [
    { key: 'open-window-position-option-right', title: 'To Right' },
    { key: 'open-window-position-option-left', title: 'To Left' },
    { key: 'open-window-position-option-down', title: 'Stack Down' },
    { key: 'open-window-position-option-up', title: 'Stack Up' },
    { key: 'open-window-position-option-start', title: 'At Start' },
    { key: 'open-window-position-option-end', title: 'At End' },
];

const FOCUS_MODE_ITEMS = [
    { label: 'Default', value: 0 },
    { label: 'Center', value: 1 },
    { label: 'Edge', value: 2 },
];

const CYCLE_STEPS_TOOLTIP =
    'Semicolon-separated percentages (e.g. 38.195%; 50%; 61.804%) or pixel values (e.g. 600px; 900px). Do not mix units.';

function bindCycleStepsRow({
    group,
    search,
    scope,
    settings,
    key,
    title,
    resetTooltip,
    keywords,
}) {
    let syncing = false;

    const syncFromSettings = row => {
        if (syncing)
            return;
        syncing = true;
        const steps = settings.get_value(key).deep_unpack();
        const formatted = formatCycleSteps(steps);
        if (row.get_text() !== formatted)
            row.set_text(formatted);
        setWidgetError(row, false);
        row.tooltip_text = CYCLE_STEPS_TOOLTIP;
        syncing = false;
    };

    const row = createEntryRow({
        group,
        search,
        title,
        resetTooltip,
        keywords,
        onReset: entryRow => {
            settings.reset(key);
            syncFromSettings(entryRow);
        },
        onChanged: (text, entryRow) => {
            if (syncing)
                return;
            const parsed = parseCycleSteps(text);
            if (!parsed.ok) {
                setWidgetError(entryRow, true, parsed.error);
                return;
            }
            setWidgetError(entryRow, false);
            entryRow.tooltip_text = CYCLE_STEPS_TOOLTIP;
            syncing = true;
            settings.set_value(key, new GLib.Variant('ad', parsed.values));
            syncing = false;
        },
    });

    syncFromSettings(row);
    scope.connectSetting(settings, key, () => syncFromSettings(row));
    return row;
}

/**
 * Build the Tiling preferences page (Placement & Focus, Margins & Gaps,
 * Window Sizing, Selection Border, Animations).
 */
export function createTilingPage({ settings, search }) {
    const scope = new SignalScope();
    const page = new Adw.PreferencesPage({
        title: 'Tiling',
        icon_name: 'view-grid-symbolic',
    });

    const placementGroup = createPreferencesGroup(page, {
        title: 'Placement & Focus',
    });

    createComboRow({
        group: placementGroup,
        search,
        scope,
        settings,
        key: 'open-window-position',
        valueType: 'int',
        title: 'New window position',
        subtitle: 'Where newly opened tiled windows are inserted in the strip',
        items: OPEN_WINDOW_POSITION_ITEMS,
        keywords: ['open', 'position', 'insert', 'stack', 'right', 'left', 'start', 'end', 'down', 'up'],
    });

    const positionOptionsExpander = createExpanderRow({
        group: placementGroup,
        search,
        title: 'Quick-cycle position options',
        subtitle: 'Positions available when cycling from the Top Bar button or shortcut',
        keywords: ['open-window-position', 'cycle', 'positions', 'top bar'],
    });

    for (const option of OPEN_WINDOW_POSITION_OPTIONS) {
        createSwitchRow({
            group: placementGroup,
            expanderRow: positionOptionsExpander,
            search,
            scope,
            settings,
            key: option.key,
            title: option.title,
            keywords: ['open-window-position', 'position', 'cycle', option.title.toLowerCase()],
        });
    }

    createComboRow({
        group: placementGroup,
        search,
        scope,
        settings,
        key: 'default-focus-mode',
        valueType: 'int',
        title: 'Default focus mode',
        subtitle: 'Horizontal alignment mode applied to new workspaces',
        items: FOCUS_MODE_ITEMS,
        keywords: ['focus', 'center', 'edge', 'alignment', 'workspace'],
    });

    const marginsGroup = createPreferencesGroup(page, {
        title: 'Margins & Gaps',
    });

    createSpinRow({
        group: marginsGroup,
        search,
        scope,
        settings,
        key: 'window-gap',
        valueType: 'int',
        lower: 0,
        upper: 99,
        step: 1,
        pageStep: 10,
        title: 'Gap between windows (px)',
        subtitle: 'Horizontal and vertical spacing between tiled windows',
        keywords: ['gap', 'spacing', 'padding', 'pixels'],
    });

    createSpinRow({
        group: marginsGroup,
        search,
        scope,
        settings,
        key: 'horizontal-margin',
        valueType: 'int',
        lower: 0,
        upper: 100,
        step: 1,
        pageStep: 10,
        title: 'Horizontal margin (px)',
        subtitle: 'Minimum margin from the left and right monitor edges',
        keywords: ['margin', 'horizontal', 'edge', 'monitor'],
    });

    createSpinRow({
        group: marginsGroup,
        search,
        scope,
        settings,
        key: 'vertical-margin',
        valueType: 'int',
        lower: 0,
        upper: 100,
        step: 1,
        pageStep: 10,
        title: 'Top margin (px)',
        keywords: ['margin', 'vertical', 'top'],
    });

    createSpinRow({
        group: marginsGroup,
        search,
        scope,
        settings,
        key: 'vertical-margin-bottom',
        valueType: 'int',
        lower: 0,
        upper: 100,
        step: 1,
        pageStep: 10,
        title: 'Bottom margin (px)',
        keywords: ['margin', 'vertical', 'bottom'],
    });

    const sizingGroup = createPreferencesGroup(page, {
        title: 'Window Sizing',
        description: 'Cycle presets accept semicolon-separated percentages (e.g. 50%) or pixel values (e.g. 800px), without mixing units.',
    });

    createSpinRow({
        group: sizingGroup,
        search,
        scope,
        settings,
        key: 'maximize-width-percent',
        valueType: 'double',
        scale: 100,
        lower: 50,
        upper: 100,
        step: 1,
        pageStep: 10,
        digits: 0,
        title: 'Maximized width (%)',
        subtitle: 'Workspace width used by the horizontal maximize shortcut (Super+F)',
        keywords: ['maximize', 'width', 'percent', 'super+f'],
    });

    createSwitchRow({
        group: sizingGroup,
        search,
        scope,
        settings,
        key: 'maximize-within-tiling',
        title: 'Maximize within tiling',
        subtitle: 'Keep window maximize requests (such as header bar double-click) inside tiling margins',
        keywords: ['maximize', 'tiling', 'double-click', 'header'],
    });

    bindCycleStepsRow({
        group: sizingGroup,
        search,
        scope,
        settings,
        key: 'cycle-width-steps',
        title: 'Cycle width presets',
        resetTooltip: 'Reset width presets to default',
        keywords: ['cycle', 'width', 'steps', 'useful', 'presets', 'resize'],
    });

    bindCycleStepsRow({
        group: sizingGroup,
        search,
        scope,
        settings,
        key: 'cycle-height-steps',
        title: 'Cycle height presets',
        resetTooltip: 'Reset height presets to default',
        keywords: ['cycle', 'height', 'steps', 'useful', 'presets', 'resize'],
    });

    const borderGroup = createPreferencesGroup(page, {
        title: 'Selection Border',
    });

    createSpinRow({
        group: borderGroup,
        search,
        scope,
        settings,
        key: 'selection-border-size',
        valueType: 'int',
        lower: 0,
        upper: 50,
        step: 1,
        pageStep: 5,
        title: 'Border size (px)',
        subtitle: 'Thickness of the focused window border (0 hides the border)',
        keywords: ['border', 'selection', 'focus', 'highlight', 'thickness'],
    });

    const radiusTopRow = createSpinRow({
        group: borderGroup,
        search,
        scope,
        settings,
        key: 'selection-border-radius-top',
        valueType: 'int',
        lower: 0,
        upper: 50,
        step: 1,
        pageStep: 5,
        title: 'Top corner radius (px)',
        keywords: ['border', 'radius', 'corners', 'top', 'rounded'],
    });

    const radiusBottomRow = createSpinRow({
        group: borderGroup,
        search,
        scope,
        settings,
        key: 'selection-border-radius-bottom',
        valueType: 'int',
        lower: 0,
        upper: 50,
        step: 1,
        pageStep: 5,
        title: 'Bottom corner radius (px)',
        keywords: ['border', 'radius', 'corners', 'bottom', 'rounded'],
    });

    bindSensitivity(
        scope,
        settings,
        ['selection-border-size'],
        () => settings.get_int('selection-border-size') > 0,
        [radiusTopRow, radiusBottomRow]
    );

    const animationsGroup = createPreferencesGroup(page, {
        title: 'Animations',
        description: 'Scales spring physics and transition durations while respecting GNOME Reduce Animation.',
    });

    const presetGroup = new Adw.ToggleGroup({
        valign: Gtk.Align.CENTER,
    });
    for (const preset of ANIMATION_SPEED_PRESETS) {
        presetGroup.add(new Adw.Toggle({
            name: preset.id,
            label: preset.label,
            tooltip: `${preset.value}× speed`,
        }));
    }

    createActionRow({
        group: animationsGroup,
        search,
        title: 'Animation speed preset',
        subtitle: 'Quick presets for spring and transition speed',
        suffixes: [presetGroup],
        keywords: ['animation', 'speed', 'spring', 'slow', 'snappy', 'fast', 'niri'],
    });

    const speedSpinRow = createSpinRow({
        group: animationsGroup,
        search,
        scope,
        settings,
        key: 'animation-speed',
        valueType: 'double',
        lower: 0.25,
        upper: 3.0,
        step: 0.05,
        pageStep: 0.25,
        digits: 2,
        title: 'Speed multiplier',
        subtitle: 'Fine-tune animation speed from 0.25× (slower) to 3.00× (faster)',
        keywords: ['animation', 'speed', 'multiplier', 'spring', 'duration', 'motion'],
    });

    const resetSpeedBtn = createIconButton({
        iconName: 'edit-undo-symbolic',
        tooltip: 'Reset animation speed to 1.00×',
        onClicked: () => settings.reset('animation-speed'),
    });
    speedSpinRow.add_suffix(resetSpeedBtn);

    let syncingPreset = false;
    const syncSpeedWidgets = () => {
        if (syncingPreset)
            return;
        syncingPreset = true;
        const speed = settings.get_double('animation-speed');
        const presetId = matchAnimationSpeedPreset(speed);
        if (presetGroup.active_name !== presetId)
            presetGroup.active_name = presetId;
        resetSpeedBtn.sensitive = Math.abs(speed - 1.0) > 0.005;
        syncingPreset = false;
    };

    syncSpeedWidgets();
    scope.connectSetting(settings, 'animation-speed', syncSpeedWidgets);
    presetGroup.connect('notify::active-name', () => {
        if (syncingPreset || !presetGroup.active_name)
            return;
        const chosen = ANIMATION_SPEED_PRESETS.find(item => item.id === presetGroup.active_name);
        if (!chosen)
            return;
        if (Math.abs(settings.get_double('animation-speed') - chosen.value) > 1e-6)
            settings.set_double('animation-speed', chosen.value);
    });

    return {
        page,
        destroy() {
            scope.destroy();
        },
    };
}
