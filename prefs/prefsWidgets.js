import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

const GROUP_PLAIN_TITLES = new WeakMap();

/**
 * Tracks signal connections and custom cleanup callbacks for deterministic
 * teardown when the preferences window closes.
 */
export class SignalScope {
    constructor() {
        this._connections = [];
        this._cleanups = [];
    }

    connect(target, signal, handler) {
        const id = target.connect(signal, handler);
        this._connections.push([target, id]);
        return id;
    }

    connectSetting(settings, key, handler) {
        const signal = key ? `changed::${key}` : 'changed';
        return this.connect(settings, signal, handler);
    }

    addCleanup(fn) {
        this._cleanups.push(fn);
    }

    destroy() {
        for (const [target, id] of this._connections)
            target.disconnect(id);
        this._connections = [];

        for (const fn of this._cleanups)
            fn();
        this._cleanups = [];
    }
}

function roundToDigits(value, digits) {
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor;
}

function readTypedSetting(settings, key, valueType) {
    if (valueType === 'boolean')
        return settings.get_boolean(key);
    if (valueType === 'string')
        return settings.get_string(key);
    if (valueType === 'double')
        return settings.get_double(key);
    return settings.get_int(key);
}

function writeTypedSetting(settings, key, valueType, value) {
    if (valueType === 'boolean') {
        if (settings.get_boolean(key) !== value)
            settings.set_boolean(key, value);
        return;
    }
    if (valueType === 'string') {
        if (settings.get_string(key) !== value)
            settings.set_string(key, value);
        return;
    }
    if (valueType === 'double') {
        if (Math.abs(settings.get_double(key) - value) > 1e-6)
            settings.set_double(key, value);
        return;
    }
    if (settings.get_int(key) !== value)
        settings.set_int(key, value);
}

function applyRowText(row, title, subtitle = '') {
    // Assign after use_markup so GObject construct order cannot parse plain '&' as markup.
    row.title = title;
    if (subtitle)
        row.subtitle = subtitle;
    return row;
}

function attachAndRegisterRow(row, options) {
    if (options.expanderRow)
        options.expanderRow.add_row(row);
    else if (options.group)
        options.group.add(row);

    if (options.search && options.searchable !== false) {
        const groupTitle = options.groupTitle !== undefined
            ? options.groupTitle
            : (options.group ? (GROUP_PLAIN_TITLES.get(options.group) ?? options.group.title) : '');
        options.search.register({
            groupTitle,
            title: options.title || '',
            subtitle: options.subtitle || '',
            keywords: options.keywords || [],
            widget: row,
            expanderRow: options.expanderRow || null,
        });
    }

    return row;
}

/**
 * Create an Adw.PreferencesGroup and optionally attach it to a PreferencesPage.
 */
export function createPreferencesGroup(page, {
    title = '',
    description = '',
    useMarkup = false,
    headerSuffix = null,
} = {}) {
    const props = {};
    if (title)
        props.title = useMarkup ? title : GLib.markup_escape_text(title, -1);
    if (description)
        props.description = useMarkup ? description : GLib.markup_escape_text(description, -1);
    if (headerSuffix)
        props.header_suffix = headerSuffix;

    const group = new Adw.PreferencesGroup(props);
    if (title)
        GROUP_PLAIN_TITLES.set(group, title);
    if (page)
        page.add(group);
    return group;
}

/**
 * Create an Adw.SwitchRow optionally bound bidirectionally to a boolean GSettings key.
 */
export function createSwitchRow(options) {
    const {
        title,
        subtitle = '',
        useMarkup = false,
        settings = null,
        key = null,
        inverted = false,
        scope = null,
        onChanged = null,
    } = options;

    const row = applyRowText(new Adw.SwitchRow({ use_markup: useMarkup }), title, subtitle);

    if (settings && key) {
        let syncing = false;
        const syncFromSettings = () => {
            if (syncing)
                return;
            syncing = true;
            const raw = settings.get_boolean(key);
            const active = inverted ? !raw : raw;
            if (row.active !== active)
                row.active = active;
            syncing = false;
        };

        syncFromSettings();
        row.connect('notify::active', () => {
            if (syncing)
                return;
            syncing = true;
            const next = inverted ? !row.active : row.active;
            if (settings.get_boolean(key) !== next)
                settings.set_boolean(key, next);
            syncing = false;
            if (onChanged)
                onChanged(row.active, row);
        });

        if (scope)
            scope.connectSetting(settings, key, syncFromSettings);
    } else if (onChanged) {
        row.connect('notify::active', () => onChanged(row.active, row));
    }

    return attachAndRegisterRow(row, options);
}

/**
 * Create an Adw.SpinRow optionally bound bidirectionally to an int or double GSettings key.
 * Pass `scale: 100` with `valueType: 'double'` for 0.0..1.0 percentage settings.
 */
export function createSpinRow(options) {
    const {
        title,
        subtitle = '',
        useMarkup = false,
        lower,
        upper,
        step = 1,
        pageStep = step * 10,
        digits = 0,
        scale = 1,
        valueType = 'int',
        settings = null,
        key = null,
        scope = null,
        onChanged = null,
    } = options;

    const adjustment = new Gtk.Adjustment({
        lower,
        upper,
        step_increment: step,
        page_increment: pageStep,
        value: lower,
    });

    const row = applyRowText(new Adw.SpinRow({
        use_markup: useMarkup,
        adjustment,
        digits,
        numeric: true,
    }), title, subtitle);

    if (settings && key) {
        let syncing = false;
        const storedDigits = digits + (scale > 1 ? 2 : 0);

        const syncFromSettings = () => {
            if (syncing)
                return;
            syncing = true;
            const raw = readTypedSetting(settings, key, valueType);
            const displayValue = roundToDigits(raw * scale, digits);
            const clamped = Math.max(lower, Math.min(upper, displayValue));
            if (Math.abs(row.value - clamped) > 1e-6)
                row.value = clamped;
            syncing = false;
        };

        syncFromSettings();
        row.connect('notify::value', () => {
            if (syncing)
                return;
            syncing = true;
            const next = valueType === 'int'
                ? Math.round(row.value / scale)
                : roundToDigits(row.value / scale, storedDigits);
            writeTypedSetting(settings, key, valueType, next);
            syncing = false;
            if (onChanged)
                onChanged(row.value, row);
        });

        if (scope)
            scope.connectSetting(settings, key, syncFromSettings);
    } else if (onChanged) {
        row.connect('notify::value', () => onChanged(row.value, row));
    }

    return attachAndRegisterRow(row, options);
}

/**
 * Create an Adw.ComboRow from `{ label, value }` items, optionally bound to GSettings.
 */
export function createComboRow(options) {
    const {
        title,
        subtitle = '',
        useMarkup = false,
        items,
        settings = null,
        key = null,
        valueType = 'int',
        scope = null,
        onSelected = null,
    } = options;

    const model = Gtk.StringList.new(items.map(item => item.label));
    const row = applyRowText(new Adw.ComboRow({ use_markup: useMarkup, model }), title, subtitle);

    if (settings && key) {
        let syncing = false;
        const syncFromSettings = () => {
            if (syncing)
                return;
            syncing = true;
            const current = readTypedSetting(settings, key, valueType);
            const idx = items.findIndex(item => item.value === current);
            const targetIdx = idx >= 0 ? idx : 0;
            if (row.selected !== targetIdx)
                row.selected = targetIdx;
            syncing = false;
        };

        syncFromSettings();
        row.connect('notify::selected', () => {
            if (syncing)
                return;
            const chosen = items[row.selected];
            if (!chosen)
                return;
            syncing = true;
            writeTypedSetting(settings, key, valueType, chosen.value);
            syncing = false;
            if (onSelected)
                onSelected(chosen, row.selected, row);
        });

        if (scope)
            scope.connectSetting(settings, key, syncFromSettings);
    } else if (onSelected) {
        row.connect('notify::selected', () => {
            const chosen = items[row.selected];
            if (chosen)
                onSelected(chosen, row.selected, row);
        });
    }

    return attachAndRegisterRow(row, options);
}

/**
 * Create a flat icon button suitable for row suffixes.
 */
export function createIconButton({
    iconName,
    tooltip = '',
    cssClasses = ['flat'],
    onClicked = null,
}) {
    const props = {
        icon_name: iconName,
        valign: Gtk.Align.CENTER,
        css_classes: cssClasses,
    };
    if (tooltip)
        props.tooltip_text = tooltip;

    const button = new Gtk.Button(props);
    if (onClicked)
        button.connect('clicked', () => onClicked(button));
    return button;
}

/**
 * Create an Adw.EntryRow with optional inline reset button and change/apply handlers.
 */
export function createEntryRow(options) {
    const {
        title,
        useMarkup = false,
        text = '',
        showApplyButton = false,
        resetTooltip = 'Reset to default',
        onReset = null,
        onChanged = null,
        onApply = null,
    } = options;

    const row = new Adw.EntryRow({
        use_markup: useMarkup,
        show_apply_button: showApplyButton,
    });
    row.title = title;
    if (text)
        row.set_text(text);

    if (onReset) {
        const resetBtn = createIconButton({
            iconName: 'edit-undo-symbolic',
            tooltip: resetTooltip,
            onClicked: () => onReset(row),
        });
        row.add_suffix(resetBtn);
    }

    if (onChanged)
        row.connect('changed', () => onChanged(row.get_text(), row));
    if (onApply)
        row.connect('apply', () => onApply(row.get_text(), row));

    return attachAndRegisterRow(row, options);
}

/**
 * Create an Adw.ExpanderRow attached to a PreferencesGroup.
 */
export function createExpanderRow(options) {
    const {
        title,
        subtitle = '',
        useMarkup = false,
        expanded = false,
        iconName = '',
    } = options;

    const props = { use_markup: useMarkup, expanded };
    if (iconName)
        props.icon_name = iconName;

    const row = applyRowText(new Adw.ExpanderRow(props), title, subtitle);
    return attachAndRegisterRow(row, options);
}

/**
 * Create an Adw.ActionRow with optional suffixes and activation callback.
 */
export function createActionRow(options) {
    const {
        title,
        subtitle = '',
        useMarkup = false,
        iconName = '',
        activatable = false,
        activatableWidget = null,
        cssClasses = [],
        suffixes = [],
        onActivated = null,
    } = options;

    const props = {
        use_markup: useMarkup,
        activatable: activatable || Boolean(onActivated),
    };
    if (iconName)
        props.icon_name = iconName;
    if (activatableWidget)
        props.activatable_widget = activatableWidget;
    if (cssClasses.length > 0)
        props.css_classes = cssClasses;

    const row = applyRowText(new Adw.ActionRow(props), title, subtitle);
    for (const suffix of suffixes)
        row.add_suffix(suffix);
    if (onActivated)
        row.connect('activated', () => onActivated(row));

    return attachAndRegisterRow(row, options);
}

/**
 * Create an Adw.ButtonRow for prominent group actions.
 */
export function createButtonRow(options) {
    const {
        title,
        useMarkup = false,
        startIconName = '',
        endIconName = '',
        cssClasses = [],
        onActivated = null,
    } = options;

    const props = { use_markup: useMarkup };
    if (startIconName)
        props.start_icon_name = startIconName;
    if (endIconName)
        props.end_icon_name = endIconName;
    if (cssClasses.length > 0)
        props.css_classes = cssClasses;

    const row = new Adw.ButtonRow(props);
    row.title = title;
    if (onActivated)
        row.connect('activated', () => onActivated(row));

    return attachAndRegisterRow(row, options);
}

/**
 * Declaratively keep one or more widgets' sensitivity synchronized with GSettings keys.
 */
export function bindSensitivity(scope, settings, keys, computeSensitive, widgets) {
    const update = () => {
        const sensitive = Boolean(computeSensitive());
        for (const widget of widgets)
            widget.sensitive = sensitive;
    };

    update();
    for (const key of keys)
        scope.connectSetting(settings, key, update);
    return update;
}

/**
 * Toggle the standard Libadwaita `.error` CSS class and optional validation tooltip.
 */
export function setWidgetError(widget, hasError, tooltipText = '') {
    if (hasError) {
        widget.add_css_class('error');
        widget.tooltip_text = tooltipText;
    } else {
        widget.remove_css_class('error');
        widget.tooltip_text = '';
    }
}
