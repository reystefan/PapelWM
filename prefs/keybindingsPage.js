import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';

import { KEYBINDINGS_SCHEMA_ID } from '../shared/schema.js';
import {
    KEYBINDING_SECTIONS,
    KeybindingsModel,
} from './keybindingsModel.js';
import { KeybindingsRow } from './keybindingsRow.js';
import { normalizeSearchQuery } from './prefsValidation.js';
import {
    SignalScope,
    createPreferencesGroup,
} from './prefsWidgets.js';

/**
 * Build the Keybindings preferences page with local filtering and 4 Libadwaita groups.
 */
export function createKeybindingsPage({ extension, search }) {
    const scope = new SignalScope();
    let settings = extension.getSettings(KEYBINDINGS_SCHEMA_ID);
    let model = new KeybindingsModel();
    model.init(settings);

    const page = new Adw.PreferencesPage({
        title: 'Keybindings',
        icon_name: 'input-keyboard-symbolic',
    });

    const filterGroup = createPreferencesGroup(page);
    const searchEntry = new Gtk.SearchEntry({
        placeholder_text: 'Filter shortcuts by action or key…',
        hexpand: true,
    });
    filterGroup.add(searchEntry);

    const sectionGroups = new Map();
    const sectionRows = new Map();
    const rowsByAction = new Map();
    let expandedRow = null;

    for (const { id, title } of KEYBINDING_SECTIONS) {
        const group = createPreferencesGroup(page, { title });
        sectionGroups.set(id, { group, title });
        sectionRows.set(id, []);
    }

    const emptyGroup = createPreferencesGroup(page);
    emptyGroup.visible = false;
    const noMatchStatus = new Adw.StatusPage({
        icon_name: 'system-search-symbolic',
        title: 'No Matching Shortcuts',
        description: 'Try a different action name or key combination.',
        css_classes: ['compact'],
    });
    emptyGroup.add(noMatchStatus);

    function handleRowExpanded(row) {
        if (row.expanded) {
            if (expandedRow && expandedRow !== row)
                expandedRow.expanded = false;
            expandedRow = row;
        } else if (expandedRow === row) {
            expandedRow = null;
        }
    }

    function navigateToAction(action) {
        const targetRow = rowsByAction.get(action);
        if (!targetRow)
            return;

        if (!targetRow.visible && searchEntry.get_text() !== '')
            searchEntry.set_text('');

        targetRow.expanded = true;
        targetRow.grab_focus();
    }

    for (const keybinding of model.bindings) {
        const sectionInfo = sectionGroups.get(keybinding.section);
        const row = new KeybindingsRow({
            keybindings: model,
            keybinding,
        });

        scope.connect(row, 'notify::expanded', () => handleRowExpanded(row));
        scope.connect(row, 'collision-activated', (_row, binding) => {
            navigateToAction(binding.action);
        });

        sectionInfo.group.add(row);
        sectionRows.get(keybinding.section).push(row);
        rowsByAction.set(keybinding.action, row);

        if (search) {
            search.register({
                groupTitle: sectionInfo.title,
                title: keybinding.description,
                subtitle: keybinding.label,
                keywords: ['keybinding', 'shortcut', keybinding.action, sectionInfo.title],
                widget: row,
                expanderRow: row,
            });
        }
    }

    function applyFilter() {
        const terms = normalizeSearchQuery(searchEntry.get_text());
        let totalVisible = 0;

        for (const { id, title } of KEYBINDING_SECTIONS) {
            const { group } = sectionGroups.get(id);
            const rows = sectionRows.get(id);
            let groupVisible = 0;

            for (const row of rows) {
                const kb = row.keybinding;
                let matches = true;
                if (terms.length > 0) {
                    const haystack = `${kb.description} ${kb.action} ${kb.label} ${title}`.toLowerCase();
                    matches = terms.every(term => haystack.includes(term));
                }
                row.visible = matches;
                if (matches)
                    groupVisible++;
            }

            group.visible = groupVisible > 0;
            totalVisible += groupVisible;
        }

        emptyGroup.visible = totalVisible === 0;
    }

    scope.connect(searchEntry, 'changed', () => applyFilter());
    scope.connect(searchEntry, 'stop-search', () => {
        if (searchEntry.get_text() !== '')
            searchEntry.set_text('');
    });

    return {
        page,
        get model() {
            return model;
        },
        get searchEntry() {
            return searchEntry;
        },
        getRowForAction(action) {
            return rowsByAction.get(action) || null;
        },
        navigateToAction,
        destroy() {
            if (search && search.clear)
                search.clear();
            scope.destroy();
            for (const row of rowsByAction.values())
                row.cleanup();
            rowsByAction.clear();
            sectionRows.clear();
            sectionGroups.clear();
            expandedRow = null;
            if (model) {
                model.destroy();
                model = null;
            }
            settings = null;
        },
    };
}
