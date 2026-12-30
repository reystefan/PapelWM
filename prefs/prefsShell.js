import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import { PrefsSearchController } from './prefsSearch.js';
import { SignalScope } from './prefsWidgets.js';
import { createSidebarHoverController } from './sidebarHoverController.js';

export const DEFAULT_WINDOW_WIDTH = 900;
export const DEFAULT_WINDOW_HEIGHT = 720;
export const COLLAPSE_BREAKPOINT_CONDITION = 'max-width: 680sp';

const SIDEBAR_MIN_WIDTH_SP = 220;
const SIDEBAR_MAX_WIDTH_SP = 260;
const EDGE_TRIGGER_WIDTH_PX = 14;
const SEARCH_STACK_PAGE_NAME = '__papelwm_search_results__';

/**
 * Libadwaita 1.10 preferences window shell built on public Adw.PreferencesWindow APIs.
 *
 * Hosts a collapsible Adw.OverlaySplitView with an Adw.Sidebar, an Adw.Breakpoint
 * at 680sp, hover-activated edge/button reveal in collapsed mode, and an integrated
 * global search controller across all registered settings rows.
 */
export class PrefsShell {
    constructor(window, {
        title = 'PapelWM',
        width = DEFAULT_WINDOW_WIDTH,
        height = DEFAULT_WINDOW_HEIGHT,
    } = {}) {
        this._window = window;
        this._scope = new SignalScope();
        this._hoverTimerIds = new Set();
        this._pagesById = new Map();
        this._pageOrder = [];
        this._activePageId = null;
        this._syncingSidebarUi = false;
        this._syncingSelection = false;
        this._syncingSearchUi = false;

        this._configureWindow(title, width, height);
        this._buildSidebarPane(title);
        this._buildContentPane();
        this._buildSplitView(title);
        this._setupHoverController();
        this._setupBreakpoint();
        this._setupShortcuts();
    }

    _configureWindow(title, width, height) {
        // ExtensionPrefsDialog validates that PreferencesWindow has a visible_page.
        this._window.add(new Adw.PreferencesPage({ title }));
        this._window.set_search_enabled(false);
        this._window.set_can_navigate_back(false);
        this._window.set_default_size(width, height);
    }

    _buildSidebarPane(title) {
        this._sidebarHeaderBar = new Adw.HeaderBar({
            title_widget: new Adw.WindowTitle({ title }),
            show_end_title_buttons: false,
        });

        this._sidebarSearchButton = new Gtk.ToggleButton({
            icon_name: 'system-search-symbolic',
            tooltip_text: 'Search Preferences (Ctrl+F)',
        });
        this._sidebarHeaderBar.pack_end(this._sidebarSearchButton);

        this._sidebar = new Adw.Sidebar({
            mode: Adw.SidebarMode.SIDEBAR,
        });
        this._sidebar.connect('notify::selected', () => this._onSidebarSelectionChanged());
        this._sidebar.connect('activated', (_sidebar, index) => this._onSidebarItemActivated(index));

        this._sidebarToolbarView = new Adw.ToolbarView();
        this._sidebarToolbarView.add_top_bar(this._sidebarHeaderBar);
        this._sidebarToolbarView.set_content(this._sidebar);
    }

    _buildContentPane() {
        this._contentTitle = new Adw.WindowTitle({ title: '' });
        this._contentHeaderBar = new Adw.HeaderBar({
            title_widget: this._contentTitle,
            show_start_title_buttons: false,
        });

        this._sidebarToggleButton = new Gtk.ToggleButton({
            icon_name: 'sidebar-show-symbolic',
            tooltip_text: 'Toggle Sidebar (F9)',
            visible: false,
        });
        this._sidebarToggleButton.connect('toggled', () => {
            if (this._syncingSidebarUi)
                return;
            this._hoverController.onManualToggle(this._sidebarToggleButton.active);
        });
        this._contentHeaderBar.pack_start(this._sidebarToggleButton);

        this._contentSearchButton = new Gtk.ToggleButton({
            icon_name: 'system-search-symbolic',
            tooltip_text: 'Search Preferences (Ctrl+F)',
            visible: false,
        });
        this._contentHeaderBar.pack_end(this._contentSearchButton);

        this._search = new PrefsSearchController({
            onModeChanged: enabled => this._syncSearchButtons(enabled),
            onShowResults: count => this._showSearchResultsView(count),
            onRestorePage: () => this._restoreActivePageView(),
            onActivateResult: entry => this._activateSearchResult(entry),
        });
        this._connectSearchButtons();

        this._contentStack = new Gtk.Stack({
            transition_type: Gtk.StackTransitionType.CROSSFADE,
            transition_duration: 150,
            hexpand: true,
            vexpand: true,
        });
        this._contentStack.add_named(this._search.resultsView, SEARCH_STACK_PAGE_NAME);

        this._contentToolbarView = new Adw.ToolbarView();
        this._contentToolbarView.add_top_bar(this._contentHeaderBar);
        this._contentToolbarView.add_top_bar(this._search.searchBar);
        this._contentToolbarView.set_content(this._contentStack);

        this._edgeHoverStrip = new Gtk.Box({
            halign: Gtk.Align.START,
            vexpand: true,
            width_request: EDGE_TRIGGER_WIDTH_PX,
            visible: false,
        });

        this._contentOverlay = new Gtk.Overlay({
            child: this._contentToolbarView,
        });
        this._contentOverlay.add_overlay(this._edgeHoverStrip);
        this._contentOverlay.set_measure_overlay(this._edgeHoverStrip, false);
    }

    _connectSearchButtons() {
        const onSearchToggle = sourceButton => {
            if (this._syncingSearchUi)
                return;
            if (sourceButton.active)
                this.openSearch();
            else
                this.closeSearch();
        };

        this._sidebarSearchButton.connect('toggled', () => onSearchToggle(this._sidebarSearchButton));
        this._contentSearchButton.connect('toggled', () => onSearchToggle(this._contentSearchButton));
    }

    _buildSplitView(title) {
        this._splitView = new Adw.OverlaySplitView({
            collapsed: false,
            show_sidebar: true,
            pin_sidebar: false,
            enable_show_gesture: true,
            enable_hide_gesture: true,
            min_sidebar_width: SIDEBAR_MIN_WIDTH_SP,
            max_sidebar_width: SIDEBAR_MAX_WIDTH_SP,
            sidebar_width_unit: Adw.LengthUnit.SP,
            sidebar: this._sidebarToolbarView,
            content: this._contentOverlay,
        });

        this._splitView.connect('notify::collapsed', () => this._onSplitViewCollapsedChanged());
        this._splitView.connect('notify::show-sidebar', () => this._onSplitViewShowSidebarChanged());

        this._rootNavPage = new Adw.NavigationPage({
            title,
            can_pop: false,
            child: this._splitView,
        });
        this._window.push_subpage(this._rootNavPage);
    }

    _setupHoverController() {
        this._hoverController = createSidebarHoverController({
            initialCollapsed: this._splitView.collapsed,
            initialShowSidebar: this._splitView.show_sidebar,
            scheduleTimer: (delayMs, callback) => {
                const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
                    this._hoverTimerIds.delete(id);
                    callback();
                    return GLib.SOURCE_REMOVE;
                });
                this._hoverTimerIds.add(id);
                return id;
            },
            clearTimer: id => {
                if (this._hoverTimerIds.delete(id))
                    GLib.Source.remove(id);
            },
            setShowSidebar: show => {
                this._syncingSidebarUi = true;
                if (this._splitView.show_sidebar !== show)
                    this._splitView.show_sidebar = show;
                if (this._sidebarToggleButton.active !== show)
                    this._sidebarToggleButton.active = show;
                this._syncingSidebarUi = false;
            },
            onStateChange: state => {
                this._edgeHoverStrip.visible = state.edgeTriggerVisible;
            },
        });

        const sidebarMotion = new Gtk.EventControllerMotion();
        this._scope.connect(sidebarMotion, 'enter', () => this._hoverController.onSidebarEnter());
        this._scope.connect(sidebarMotion, 'leave', () => this._hoverController.onSidebarLeave());
        this._sidebarToolbarView.add_controller(sidebarMotion);

        const sidebarFocus = new Gtk.EventControllerFocus();
        this._scope.connect(sidebarFocus, 'enter', () => this._hoverController.setFocusLocked(true));
        this._scope.connect(sidebarFocus, 'leave', () => this._hoverController.setFocusLocked(false));
        this._sidebarToolbarView.add_controller(sidebarFocus);

        const toggleMotion = new Gtk.EventControllerMotion();
        this._scope.connect(toggleMotion, 'enter', () => this._hoverController.onTriggerEnter('button'));
        this._scope.connect(toggleMotion, 'leave', () => this._hoverController.onTriggerLeave('button'));
        this._sidebarToggleButton.add_controller(toggleMotion);

        const edgeMotion = new Gtk.EventControllerMotion();
        this._scope.connect(edgeMotion, 'enter', () => this._hoverController.onTriggerEnter('edge'));
        this._scope.connect(edgeMotion, 'leave', () => this._hoverController.onTriggerLeave('edge'));
        this._edgeHoverStrip.add_controller(edgeMotion);
    }

    _setupBreakpoint() {
        const condition = Adw.BreakpointCondition.parse(COLLAPSE_BREAKPOINT_CONDITION);
        this._breakpoint = Adw.Breakpoint.new(condition);
        this._scope.connect(this._breakpoint, 'apply', () => {
            this._splitView.collapsed = true;
        });
        this._scope.connect(this._breakpoint, 'unapply', () => {
            this._splitView.collapsed = false;
        });
        this._window.add_breakpoint(this._breakpoint);
    }

    _setupShortcuts() {
        this._shortcutController = new Gtk.ShortcutController({
            scope: Gtk.ShortcutScope.MANAGED,
        });

        this._shortcutController.add_shortcut(new Gtk.Shortcut({
            trigger: Gtk.ShortcutTrigger.parse_string('<Control>f'),
            action: Gtk.CallbackAction.new(() => {
                this.openSearch();
                return true;
            }),
        }));

        this._shortcutController.add_shortcut(new Gtk.Shortcut({
            trigger: Gtk.ShortcutTrigger.parse_string('F9'),
            action: Gtk.CallbackAction.new(() => {
                if (!this._splitView.collapsed)
                    return false;
                this._hoverController.onManualToggle(!this._splitView.show_sidebar);
                return true;
            }),
        }));

        this._window.add_controller(this._shortcutController);
    }

    _syncSearchButtons(active) {
        this._syncingSearchUi = true;
        if (this._sidebarSearchButton.active !== active)
            this._sidebarSearchButton.active = active;
        if (this._contentSearchButton.active !== active)
            this._contentSearchButton.active = active;
        this._syncingSearchUi = false;
    }

    _onSplitViewCollapsedChanged() {
        const collapsed = this._splitView.collapsed;
        this._sidebarToggleButton.visible = collapsed;
        this._contentSearchButton.visible = collapsed;
        this._contentHeaderBar.show_start_title_buttons = collapsed;
        this._hoverController.setCollapsed(collapsed);

        this._syncingSidebarUi = true;
        this._sidebarToggleButton.active = this._splitView.show_sidebar;
        this._syncingSidebarUi = false;
    }

    _onSplitViewShowSidebarChanged() {
        if (this._syncingSidebarUi)
            return;
        const shown = this._splitView.show_sidebar;
        this._hoverController.syncShowSidebar(shown);

        this._syncingSidebarUi = true;
        this._sidebarToggleButton.active = shown;
        this._syncingSidebarUi = false;
    }

    _onSidebarSelectionChanged() {
        if (this._syncingSelection)
            return;
        const pageId = this._pageOrder[this._sidebar.selected];
        if (pageId)
            this._showPage(pageId);
    }

    _onSidebarItemActivated(index) {
        const pageId = this._pageOrder[index];
        if (pageId)
            this._showPage(pageId);
        this._hoverController.onItemActivated();
    }

    _showPage(pageId) {
        const page = this._pagesById.get(pageId);
        if (!page)
            return;
        this._activePageId = pageId;
        if (this._search.isActive)
            this._search.close();
        this._restoreActivePageView();
    }

    _showSearchResultsView(count) {
        this._contentStack.set_visible_child_name(SEARCH_STACK_PAGE_NAME);
        this._contentTitle.title = 'Search Results';
        this._contentTitle.subtitle = count === 1 ? '1 match' : `${count} matches`;
    }

    _restoreActivePageView() {
        if (!this._activePageId)
            return;
        const page = this._pagesById.get(this._activePageId);
        if (!page)
            return;
        this._contentStack.set_visible_child_name(page.id);
        this._contentTitle.title = page.title;
        this._contentTitle.subtitle = '';
    }

    _activateSearchResult(entry) {
        this.closeSearch();
        this.selectPage(entry.pageId);

        if (entry.expanderRow)
            entry.expanderRow.expanded = true;

        if (entry.widget)
            this._search.focusTarget(entry.widget);
    }

    /**
     * Add a named section containing one or more pages to the sidebar and content stack.
     *
     * @param {string} sectionTitle
     * @param {Array<{ id: string, title: string, iconName?: string, subtitle?: string, widget: Gtk.Widget }>} pages
     */
    addSection(sectionTitle, pages) {
        const section = new Adw.SidebarSection(sectionTitle ? { title: sectionTitle } : {});

        for (const page of pages) {
            const itemProps = { title: page.title };
            if (page.iconName)
                itemProps.icon_name = page.iconName;
            if (page.subtitle)
                itemProps.subtitle = page.subtitle;

            section.append(new Adw.SidebarItem(itemProps));

            const index = this._pageOrder.length;
            this._pageOrder.push(page.id);
            this._pagesById.set(page.id, {
                id: page.id,
                title: page.title,
                widget: page.widget,
                index,
            });
            this._contentStack.add_named(page.widget, page.id);
        }

        this._sidebar.append(section);

        if (this._activePageId === null && this._pageOrder.length > 0)
            this.selectPage(this._pageOrder[0]);
    }

    selectPage(pageId) {
        const page = this._pagesById.get(pageId);
        if (!page)
            return;

        this._syncingSelection = true;
        if (this._sidebar.selected !== page.index)
            this._sidebar.set_selected(page.index);
        this._syncingSelection = false;

        this._showPage(pageId);
    }

    createSearchRegistrar(pageId, pageTitle) {
        return {
            register: entry => this.registerSearchEntry({
                ...entry,
                pageId,
                pageTitle,
            }),
            clear: () => this.clearSearchEntriesForPage(pageId),
        };
    }

    registerSearchEntry(entry) {
        this._search.registerEntry(entry);
    }

    clearSearchEntriesForPage(pageId) {
        this._search.clearEntriesForPage(pageId);
    }

    openSearch() {
        if (this._splitView.collapsed && this._splitView.show_sidebar)
            this._hoverController.onManualToggle(false);
        this._search.open();
        this._syncSearchButtons(true);
    }

    closeSearch() {
        this._search.close();
        this._syncSearchButtons(false);
    }

    showToast(title, timeout = 3) {
        this._window.add_toast(new Adw.Toast({ title, timeout }));
    }

    get activePageId() {
        return this._activePageId;
    }

    get splitView() {
        return this._splitView;
    }

    get sidebar() {
        return this._sidebar;
    }

    get searchBar() {
        return this._search.searchBar;
    }

    get searchEntry() {
        return this._search.searchEntry;
    }

    get hoverController() {
        return this._hoverController;
    }

    destroy() {
        this._search.destroy();
        this._hoverController.destroy();
        for (const id of this._hoverTimerIds)
            GLib.Source.remove(id);
        this._hoverTimerIds.clear();

        this._scope.destroy();
        if (this._shortcutController && this._window)
            this._window.remove_controller(this._shortcutController);

        this._pagesById.clear();
        this._pageOrder = [];
        this._activePageId = null;

        this._search = null;
        this._shortcutController = null;
        this._breakpoint = null;
        this._hoverController = null;
        this._rootNavPage = null;
        this._splitView = null;
        this._sidebar = null;
        this._sidebarHeaderBar = null;
        this._sidebarToolbarView = null;
        this._sidebarSearchButton = null;
        this._contentOverlay = null;
        this._edgeHoverStrip = null;
        this._contentToolbarView = null;
        this._contentHeaderBar = null;
        this._contentTitle = null;
        this._sidebarToggleButton = null;
        this._contentSearchButton = null;
        this._contentStack = null;
        this._window = null;
    }
}
