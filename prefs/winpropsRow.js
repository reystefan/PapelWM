import Adw from 'gi://Adw';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';

import {
    formatWinpropSubtitle,
    formatWinpropTitle,
    hasWinpropMatcher,
    parseWinpropPreferredWidth,
    validateWinpropPattern,
} from './prefsValidation.js';
import { setWidgetError } from './prefsWidgets.js';

function formatWorkspaceOption(name, index) {
    const defaultLabel = `Workspace ${index + 1}`;
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed || trimmed === defaultLabel)
        return defaultLabel;
    return `${index + 1}: ${trimmed}`;
}

export const WinpropsRow = GObject.registerClass({
    GTypeName: 'PapelWMWinpropsRow',
    Signals: {
        'changed': {},
        'row-deleted': {},
    },
}, class WinpropsRow extends Adw.ExpanderRow {
    constructor({ winprop = {}, workspaces = [] } = {}) {
        super({
            use_markup: false,
            title_lines: 1,
            subtitle_lines: 2,
        });

        this._winprop = { ...winprop };
        this._workspaces = [...workspaces];
        this._syncingSpace = false;

        this._buildRows();
        this._validateMatchers();
        this._validatePreferredWidth();
        this._syncHeader();
    }

    _buildRows() {
        this._wmClassRow = new Adw.EntryRow({ use_markup: false });
        this._wmClassRow.title = 'Window class (wm_class)';
        this._wmClassRow.tooltip_text =
            'Match by window class string or JS regex literal (e.g. /.*terminal.*/i).';
        if (this._winprop.wm_class)
            this._wmClassRow.set_text(this._winprop.wm_class);
        this._wmClassRow.connect('changed', () => this._onMatcherChanged());
        this.add_row(this._wmClassRow);

        this._titleRow = new Adw.EntryRow({ use_markup: false });
        this._titleRow.title = 'Window title';
        this._titleRow.tooltip_text =
            'Match by window title string or JS regex literal (e.g. /Picture-in-Picture/i).';
        if (this._winprop.title)
            this._titleRow.set_text(this._winprop.title);
        this._titleRow.connect('changed', () => this._onMatcherChanged());
        this.add_row(this._titleRow);

        this._scratchRow = new Adw.SwitchRow({
            use_markup: false,
            active: Boolean(this._winprop.scratch_layer),
        });
        this._scratchRow.title = 'Open on scratch layer';
        this._scratchRow.subtitle = 'Float matching windows on the scratch layer instead of tiling';
        this._scratchRow.connect('notify::active', () => this._onScratchChanged());
        this.add_row(this._scratchRow);

        this._preferredWidthRow = new Adw.EntryRow({ use_markup: false });
        this._preferredWidthRow.title = 'Preferred width (% or px)';
        this._preferredWidthRow.tooltip_text =
            'Initial window width, e.g. 50% or 800px. Ignored on the scratch layer.';
        if (this._winprop.preferredWidth)
            this._preferredWidthRow.set_text(this._winprop.preferredWidth);
        this._preferredWidthRow.connect('changed', () => this._onPreferredWidthChanged());
        this.add_row(this._preferredWidthRow);

        this._spaceModel = Gtk.StringList.new([]);
        this._spaceRow = new Adw.ComboRow({
            use_markup: false,
            model: this._spaceModel,
        });
        this._spaceRow.title = 'Insert into workspace';
        this._spaceRow.subtitle =
            'Move newly opened tiled windows to this workspace (ignored on scratch layer)';
        this._spaceRow.connect('notify::selected', () => this._onWorkspaceChanged());
        this.add_row(this._spaceRow);

        this._focusRow = new Adw.SwitchRow({
            use_markup: false,
            active: this._winprop.focus ?? true,
        });
        this._focusRow.title = 'Focus window when opened';
        this._focusRow.subtitle =
            'Switch to the target workspace and focus matching windows (requires a target workspace)';
        this._focusRow.connect('notify::active', () => this._onFocusChanged());
        this.add_row(this._focusRow);

        this._deleteRow = new Adw.ButtonRow({
            use_markup: false,
            start_icon_name: 'user-trash-symbolic',
            css_classes: ['destructive-action'],
        });
        this._deleteRow.title = 'Delete Rule';
        this._deleteRow.connect('activated', () => this.emit('row-deleted'));
        this.add_row(this._deleteRow);

        this._rebuildWorkspaceModel();
    }

    _syncRowSensitivity() {
        const onScratch = this._scratchRow.active;
        const hasTargetWorkspace = !onScratch && this._spaceRow.selected > 0;
        this._preferredWidthRow.sensitive = !onScratch;
        this._spaceRow.sensitive = !onScratch;
        this._focusRow.sensitive = hasTargetWorkspace;
    }

    _rebuildWorkspaceModel() {
        const storedIndex = typeof this._winprop.spaceIndex === 'number' &&
            Number.isInteger(this._winprop.spaceIndex) &&
            this._winprop.spaceIndex >= 0
            ? this._winprop.spaceIndex
            : -1;
        const count = Math.max(this._workspaces.length, storedIndex + 1);
        const labels = ['Current workspace'];
        for (let i = 0; i < count; i++)
            labels.push(formatWorkspaceOption(this._workspaces[i], i));

        this._syncingSpace = true;
        this._spaceModel.splice(0, this._spaceModel.get_n_items(), labels);
        this._spaceRow.selected = storedIndex + 1;
        this._syncingSpace = false;
        this._syncRowSensitivity();
    }

    _validateMatchers() {
        const wmClassText = this._wmClassRow.get_text();
        const titleText = this._titleRow.get_text();
        const wmClassResult = validateWinpropPattern(wmClassText);
        const titleResult = validateWinpropPattern(titleText);
        const hasMatcher = wmClassText.trim().length > 0 || titleText.trim().length > 0;

        if (!wmClassResult.ok)
            setWidgetError(this._wmClassRow, true, wmClassResult.error);
        else if (!hasMatcher)
            setWidgetError(this._wmClassRow, true, 'Enter a window class or a window title.');
        else
            setWidgetError(this._wmClassRow, false);

        if (!titleResult.ok)
            setWidgetError(this._titleRow, true, titleResult.error);
        else if (!hasMatcher)
            setWidgetError(this._titleRow, true, 'Enter a window class or a window title.');
        else
            setWidgetError(this._titleRow, false);

        return { wmClassText, titleText, wmClassResult, titleResult };
    }

    _onMatcherChanged() {
        const { wmClassText, titleText, wmClassResult, titleResult } = this._validateMatchers();
        let updated = false;

        if (wmClassResult.ok) {
            if (wmClassText.trim() === '') {
                if ('wm_class' in this._winprop) {
                    delete this._winprop.wm_class;
                    updated = true;
                }
            } else if (this._winprop.wm_class !== wmClassText) {
                this._winprop.wm_class = wmClassText;
                updated = true;
            }
        }

        if (titleResult.ok) {
            if (titleText.trim() === '') {
                if ('title' in this._winprop) {
                    delete this._winprop.title;
                    updated = true;
                }
            } else if (this._winprop.title !== titleText) {
                this._winprop.title = titleText;
                updated = true;
            }
        }

        this._syncHeader();
        if (updated)
            this.emit('changed');
    }

    _validatePreferredWidth() {
        const parsed = parseWinpropPreferredWidth(this._preferredWidthRow.get_text());
        if (!parsed.ok) {
            setWidgetError(this._preferredWidthRow, true, parsed.error);
            return parsed;
        }
        setWidgetError(this._preferredWidthRow, false);
        return parsed;
    }

    _onPreferredWidthChanged() {
        const parsed = this._validatePreferredWidth();
        if (!parsed.ok)
            return;

        if (parsed.empty) {
            if ('preferredWidth' in this._winprop) {
                delete this._winprop.preferredWidth;
                this._syncHeader();
                this.emit('changed');
            }
            return;
        }

        if (this._winprop.preferredWidth !== parsed.value) {
            this._winprop.preferredWidth = parsed.value;
            this._syncHeader();
            this.emit('changed');
        }
    }

    _onScratchChanged() {
        const active = this._scratchRow.active;
        if (active)
            this._winprop.scratch_layer = true;
        else
            delete this._winprop.scratch_layer;

        this._syncRowSensitivity();
        this._syncHeader();
        this.emit('changed');
    }

    _onWorkspaceChanged() {
        if (this._syncingSpace)
            return;

        const selected = this._spaceRow.selected;
        if (selected === 0)
            delete this._winprop.spaceIndex;
        else
            this._winprop.spaceIndex = selected - 1;

        this._syncRowSensitivity();
        this._syncHeader();
        this.emit('changed');
    }

    _onFocusChanged() {
        this._winprop.focus = this._focusRow.active;
        this._syncHeader();
        this.emit('changed');
    }

    _syncHeader() {
        this.title = formatWinpropTitle(this._winprop);
        this.subtitle = formatWinpropSubtitle(this._winprop, this._workspaces);
    }

    get winprop() {
        return this._winprop;
    }

    setWorkspaces(workspaces) {
        this._workspaces = [...workspaces];
        this._rebuildWorkspaceModel();
        this._syncHeader();
    }

    isValidForSave() {
        return hasWinpropMatcher(this._winprop);
    }

    matchesTerms(terms) {
        if (terms.length === 0)
            return true;
        const haystack = [
            this._winprop.wm_class || '',
            this._winprop.title || '',
            this.subtitle || '',
        ].join(' ').toLowerCase();
        return terms.every(term => haystack.includes(term));
    }

    focusPrimaryEntry() {
        this._wmClassRow.grab_focus();
    }
});
