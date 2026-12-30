import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import { filterSearchEntries } from './prefsValidation.js';
import { SignalScope } from './prefsWidgets.js';

const SEARCH_HIGHLIGHT_CSS_CLASS = 'papelwm-search-highlight';
const SEARCH_HIGHLIGHT_MS = 1200;

/**
 * Global preferences search bar, results list, and target focus highlighter.
 */
export class PrefsSearchController {
    constructor({
        onModeChanged,
        onShowResults,
        onRestorePage,
        onActivateResult,
    }) {
        this._onModeChanged = onModeChanged;
        this._onShowResults = onShowResults;
        this._onRestorePage = onRestorePage;
        this._onActivateResult = onActivateResult;

        this._scope = new SignalScope();
        this._entries = [];
        this._resultRows = [];
        this._currentResults = [];
        this._focusIdleId = 0;
        this._highlightTimeoutId = 0;
        this._highlightedWidget = null;

        this._searchEntry = new Gtk.SearchEntry({
            placeholder_text: 'Search preferences…',
            hexpand: true,
        });
        this._searchBar = new Gtk.SearchBar({
            child: this._searchEntry,
            show_close_button: true,
        });
        this._searchBar.connect_entry(this._searchEntry);

        this._resultsGroup = new Adw.PreferencesGroup();
        const resultsPage = new Adw.PreferencesPage();
        resultsPage.add(this._resultsGroup);

        const emptyStatus = new Adw.StatusPage({
            icon_name: 'system-search-symbolic',
            title: 'No Results Found',
            description: 'Try a different search term.',
        });

        this._resultsView = new Gtk.Stack();
        this._resultsView.add_named(resultsPage, 'results');
        this._resultsView.add_named(emptyStatus, 'empty');

        this._connectSignals();
    }

    _connectSignals() {
        this._scope.connect(this._searchBar, 'notify::search-mode-enabled', () => {
            const enabled = this._searchBar.search_mode_enabled;
            this._onModeChanged(enabled);
            if (!enabled) {
                if (this._searchEntry.get_text() !== '')
                    this._searchEntry.set_text('');
                this._currentResults = [];
                this._clearResultRows();
                this._onRestorePage();
            }
        });

        this._scope.connect(this._searchEntry, 'search-changed', () => {
            this._updateResults(this._searchEntry.get_text());
        });

        this._scope.connect(this._searchEntry, 'stop-search', () => {
            this.close();
        });

        this._scope.connect(this._searchEntry, 'activate', () => {
            // Flush pending search-changed debounce when the user hits Enter immediately.
            this._updateResults(this._searchEntry.get_text());
            if (this._currentResults.length > 0)
                this._onActivateResult(this._currentResults[0]);
        });
    }

    _clearResultRows() {
        for (const row of this._resultRows)
            this._resultsGroup.remove(row);
        this._resultRows = [];
    }

    _updateResults(query) {
        const trimmed = query.trim();
        if (trimmed === '') {
            this._currentResults = [];
            this._clearResultRows();
            this._onRestorePage();
            return;
        }

        const results = filterSearchEntries(this._entries, trimmed);
        this._currentResults = results;
        this._clearResultRows();
        this._onShowResults(results.length);

        if (results.length === 0) {
            this._resultsView.set_visible_child_name('empty');
            return;
        }

        for (const entry of results) {
            const row = new Adw.ActionRow({
                use_markup: false,
                activatable: true,
            });
            row.title = entry.title;
            if (entry.subtitle)
                row.subtitle = entry.subtitle;
            const location = entry.groupTitle
                ? `${entry.pageTitle} · ${entry.groupTitle}`
                : entry.pageTitle;
            if (location) {
                row.add_suffix(new Gtk.Label({
                    label: location,
                    valign: Gtk.Align.CENTER,
                    css_classes: ['dim-label', 'caption'],
                }));
            }
            row.add_suffix(new Gtk.Image({
                icon_name: 'go-next-symbolic',
                valign: Gtk.Align.CENTER,
                css_classes: ['dim-label'],
            }));
            row.connect('activated', () => this._onActivateResult(entry));
            this._resultsGroup.add(row);
            this._resultRows.push(row);
        }

        this._resultsView.set_visible_child_name('results');
    }

    registerEntry(entry) {
        this._entries.push(entry);
    }

    clearEntriesForPage(pageId) {
        this._entries = this._entries.filter(entry => entry.pageId !== pageId);
    }

    open() {
        this._searchBar.search_mode_enabled = true;
        this._searchEntry.grab_focus();
    }

    close() {
        this._searchBar.search_mode_enabled = false;
    }

    focusTarget(widget) {
        if (this._focusIdleId) {
            GLib.Source.remove(this._focusIdleId);
            this._focusIdleId = 0;
        }
        this._focusIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._focusIdleId = 0;
            widget.grab_focus();

            if (this._highlightedWidget) {
                this._highlightedWidget.remove_css_class(SEARCH_HIGHLIGHT_CSS_CLASS);
                this._highlightedWidget = null;
            }
            widget.add_css_class(SEARCH_HIGHLIGHT_CSS_CLASS);
            this._highlightedWidget = widget;

            if (this._highlightTimeoutId) {
                GLib.Source.remove(this._highlightTimeoutId);
                this._highlightTimeoutId = 0;
            }
            this._highlightTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SEARCH_HIGHLIGHT_MS, () => {
                this._highlightTimeoutId = 0;
                if (this._highlightedWidget) {
                    this._highlightedWidget.remove_css_class(SEARCH_HIGHLIGHT_CSS_CLASS);
                    this._highlightedWidget = null;
                }
                return GLib.SOURCE_REMOVE;
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    get searchBar() {
        return this._searchBar;
    }

    get searchEntry() {
        return this._searchEntry;
    }

    get resultsView() {
        return this._resultsView;
    }

    get isActive() {
        return this._searchBar.search_mode_enabled;
    }

    destroy() {
        this._scope.destroy();
        if (this._focusIdleId) {
            GLib.Source.remove(this._focusIdleId);
            this._focusIdleId = 0;
        }
        if (this._highlightTimeoutId) {
            GLib.Source.remove(this._highlightTimeoutId);
            this._highlightTimeoutId = 0;
        }
        if (this._highlightedWidget) {
            this._highlightedWidget.remove_css_class(SEARCH_HIGHLIGHT_CSS_CLASS);
            this._highlightedWidget = null;
        }

        this._clearResultRows();
        this._scope = null;
        this._entries = [];
        this._currentResults = [];
        this._resultsGroup = null;
        this._resultsView = null;
        this._searchBar = null;
        this._searchEntry = null;
        this._onModeChanged = null;
        this._onShowResults = null;
        this._onRestorePage = null;
        this._onActivateResult = null;
    }
}
