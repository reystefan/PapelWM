import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {
    compareWinprops,
    normalizeSearchQuery,
} from './prefsValidation.js';
import {
    SignalScope,
    createPreferencesGroup,
} from './prefsWidgets.js';
import { WinpropsRow } from './winpropsRow.js';

function parseStoredWinprops(settings) {
    const rawItems = settings.get_value('winprops').deep_unpack();
    const parsed = [];
    for (const raw of rawItems) {
        try {
            const obj = JSON.parse(raw);
            if (obj && typeof obj === 'object' && !Array.isArray(obj))
                parsed.push(obj);
        } catch (error) {
            console.warn(`Ignoring malformed winprop entry: ${error.message}`);
        }
    }
    return parsed.sort(compareWinprops);
}

/**
 * Build the Winprops preferences page using native Libadwaita rows and status pages.
 */
export function createWinpropsPage({ settings, workspaces = [], search }) {
    const scope = new SignalScope();
    let currentWorkspaces = [...workspaces];
    let rows = [];
    let expandedRow = null;
    let syncingSettings = false;

    const page = new Adw.PreferencesPage({
        title: 'Winprops',
        icon_name: 'preferences-system-windows-symbolic',
    });

    const addButton = new Gtk.Button({
        child: new Adw.ButtonContent({
            icon_name: 'list-add-symbolic',
            label: 'Add Rule',
        }),
        valign: Gtk.Align.CENTER,
        css_classes: ['suggested-action'],
    });

    const headerGroup = createPreferencesGroup(page, {
        title: 'Window Rules',
        description: 'Apply custom rules to newly opened windows matching a class or title.',
        headerSuffix: addButton,
    });

    const searchEntry = new Gtk.SearchEntry({
        placeholder_text: 'Filter rules by class, title, or property…',
        hexpand: true,
    });
    headerGroup.add(searchEntry);

    const rulesGroup = createPreferencesGroup(page);

    const listBox = new Gtk.ListBox({
        selection_mode: Gtk.SelectionMode.NONE,
        css_classes: ['boxed-list'],
    });

    const emptyAddButton = new Gtk.Button({
        label: 'Add Rule',
        halign: Gtk.Align.CENTER,
        css_classes: ['pill', 'suggested-action'],
    });
    const emptyStatus = new Adw.StatusPage({
        icon_name: 'preferences-system-windows-symbolic',
        title: 'No Window Rules',
        description: 'Add a rule to assign windows to the scratch layer, a workspace, or a preferred width.',
        child: emptyAddButton,
        css_classes: ['compact'],
    });

    const noMatchStatus = new Adw.StatusPage({
        icon_name: 'system-search-symbolic',
        title: 'No Matching Rules',
        description: 'Try a different search filter or clear the filter box.',
        css_classes: ['compact'],
    });

    const contentStack = new Gtk.Stack({ vhomogeneous: false });
    contentStack.add_named(listBox, 'list');
    contentStack.add_named(emptyStatus, 'empty');
    contentStack.add_named(noMatchStatus, 'no-match');
    rulesGroup.add(contentStack);

    function syncGlobalSearch() {
        if (!search)
            return;
        if (search.clear)
            search.clear();

        search.register({
            groupTitle: 'Window Rules',
            title: 'Window Rules (Winprops)',
            subtitle: 'Per-window rules for scratch layer, preferred width, workspace, and focus',
            keywords: ['winprops', 'rules', 'wm_class', 'title', 'scratch', 'window', 'preferred width'],
            widget: addButton,
        });

        for (const row of rows) {
            if (!row.isValidForSave())
                continue;
            const wp = row.winprop;
            search.register({
                groupTitle: 'Window Rules',
                title: row.title,
                subtitle: row.subtitle,
                keywords: ['winprop', 'rule', wp.wm_class || '', wp.title || ''],
                widget: row,
                expanderRow: row,
            });
        }
    }

    function saveWinprops() {
        const serialized = rows
            .filter(row => row.isValidForSave())
            .map(row => JSON.stringify(row.winprop));

        syncingSettings = true;
        settings.set_value('winprops', new GLib.Variant('as', serialized));
        syncingSettings = false;
        syncGlobalSearch();
    }

    function updateFilter() {
        const hasRules = rows.length > 0;
        searchEntry.sensitive = hasRules;

        if (!hasRules) {
            contentStack.set_visible_child_name('empty');
            return;
        }

        const terms = normalizeSearchQuery(searchEntry.get_text());
        let visibleCount = 0;
        for (const row of rows) {
            const visible = row.matchesTerms(terms);
            row.visible = visible;
            if (visible)
                visibleCount++;
        }

        contentStack.set_visible_child_name(visibleCount > 0 ? 'list' : 'no-match');
    }

    function handleRowExpanded(row) {
        if (row.expanded) {
            if (expandedRow && expandedRow !== row)
                expandedRow.expanded = false;
            expandedRow = row;
        } else if (expandedRow === row) {
            expandedRow = null;
        }
    }

    function removeRow(row) {
        if (expandedRow === row)
            expandedRow = null;
        listBox.remove(row);
        const index = rows.indexOf(row);
        if (index >= 0)
            rows.splice(index, 1);
        updateFilter();
        saveWinprops();
    }

    function createRow(winprop, prepend = false) {
        const row = new WinpropsRow({
            winprop,
            workspaces: currentWorkspaces,
        });

        row.connect('notify::expanded', () => handleRowExpanded(row));
        row.connect('changed', () => {
            updateFilter();
            saveWinprops();
        });
        row.connect('row-deleted', () => removeRow(row));

        if (prepend) {
            rows.unshift(row);
            listBox.prepend(row);
        } else {
            rows.push(row);
            listBox.append(row);
        }
        return row;
    }

    function clearRows() {
        expandedRow = null;
        for (const row of rows)
            listBox.remove(row);
        rows = [];
    }

    function loadFromSettings() {
        clearRows();
        for (const winprop of parseStoredWinprops(settings))
            createRow(winprop, false);
        updateFilter();
        syncGlobalSearch();
    }

    function addRule() {
        if (searchEntry.get_text() !== '')
            searchEntry.set_text('');
        const row = createRow({}, true);
        row.expanded = true;
        updateFilter();
        row.focusPrimaryEntry();
        return row;
    }

    scope.connect(addButton, 'clicked', () => addRule());
    scope.connect(emptyAddButton, 'clicked', () => addRule());
    scope.connect(searchEntry, 'changed', () => updateFilter());
    scope.connect(searchEntry, 'stop-search', () => {
        if (searchEntry.get_text() !== '')
            searchEntry.set_text('');
    });
    scope.connectSetting(settings, 'winprops', () => {
        if (!syncingSettings)
            loadFromSettings();
    });

    loadFromSettings();

    return {
        page,
        addRule,
        getRows: () => [...rows],
        get searchEntry() {
            return searchEntry;
        },
        get contentStack() {
            return contentStack;
        },
        setWorkspaces(names) {
            currentWorkspaces = [...names];
            for (const row of rows)
                row.setWorkspaces(currentWorkspaces);
            updateFilter();
            syncGlobalSearch();
        },
        destroy() {
            if (search && search.clear)
                search.clear();
            scope.destroy();
            clearRows();
        },
    };
}
