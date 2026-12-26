/**
 * Centralized extension identity, GSettings schema IDs, DConf paths,
 * user config directory name, and shared GSettings key names.
 *
 * Pure ES module (zero `gi://` or `resource://` imports) so it can be shared
 * safely across `extension.js`, `prefs.js`, runtime modules, and `node --test`.
 */

export const EXTENSION_SLUG = 'papelwm';

export const SCHEMA_ID = `org.gnome.shell.extensions.${EXTENSION_SLUG}`;
export const KEYBINDINGS_SCHEMA_ID = `${SCHEMA_ID}.keybindings`;
export const WORKSPACE_LIST_SCHEMA_ID = `${SCHEMA_ID}.workspacelist`;
export const WORKSPACE_SCHEMA_ID = `${SCHEMA_ID}.workspace`;

export const SCHEMA_BASE_PATH = `/org/gnome/shell/extensions/${EXTENSION_SLUG}/`;
export const WORKSPACES_BASE_PATH = `${SCHEMA_BASE_PATH}workspaces/`;

export const CONFIG_DIR_NAME = EXTENSION_SLUG;
export const PREFS_SELECTED_WORKSPACE_KEY = 'prefs-selected-workspace';
export const RESTORE_SESSION_LAYOUT_KEY = 'restore-session-layout';

/**
 * Build the relocatable DConf path for an individual workspace settings instance.
 *
 * @param {string} uuid
 * @returns {string}
 */
export function workspaceSettingsPath(uuid) {
    if (typeof uuid !== 'string' || uuid.trim() === '' || uuid.includes('/'))
        throw new Error(`Invalid workspace UUID for settings path: ${String(uuid)}`);
    return `${WORKSPACES_BASE_PATH}${uuid}/`;
}
