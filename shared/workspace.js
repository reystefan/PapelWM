import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    WORKSPACE_LIST_SCHEMA_ID,
    WORKSPACE_SCHEMA_ID,
    workspaceSettingsPath,
} from './schema.js';

/**
 * Workspace related utility functions used by other modules.
 */

export class WorkspaceSettings {
    constructor(extension) {
        this.workspaceSettingsCache = {};
        this.schemaSource = Gio.SettingsSchemaSource.new_from_directory(
            GLib.build_filenamev([extension.path, "schemas"]),
            Gio.SettingsSchemaSource.get_default(),
            false
        );

        this.workspaceList = new Gio.Settings({
            settings_schema: this.getSchemaSource().lookup(WORKSPACE_LIST_SCHEMA_ID, true),
        });
    }

    getSchemaSource() {
        return this.schemaSource;
    }

    getWorkspaceName(settings, index) {
        let name = settings.get_string('name') ?? `Workspace ${index + 1}`;
        if (!name || name === '') {
            name = `Workspace ${index + 1}`;
        }
        return name;
    }

    getWorkspaceList() {
        return this.workspaceList;
    }

    /**
     * Returns list of ordered workspace UUIDs.
     */
    getListUUID() {
        return this.getWorkspaceList().get_strv('list');
    }

    getWorkspaceSettings(index) {
        let list = this.getListUUID();
        for (let uuid of list) {
            let settings = this.getWorkspaceSettingsByUUID(uuid);
            if (settings.get_int('index') === index) {
                return [uuid, settings];
            }
        }
        return this.getNewWorkspaceSettings(index);
    }

    getNewWorkspaceSettings(index) {
        let uuid = GLib.uuid_string_random();
        let settings = this.getWorkspaceSettingsByUUID(uuid);
        let list = this.getListUUID();
        list.push(uuid);
        this.getWorkspaceList().set_strv('list', list);
        settings.set_int('index', index);
        return [uuid, settings];
    }

    getWorkspaceSettingsByUUID(uuid) {
        if (!this.workspaceSettingsCache[uuid]) {
            let settings = new Gio.Settings({
                settings_schema: this.getSchemaSource().lookup(WORKSPACE_SCHEMA_ID, true),
                path: workspaceSettingsPath(uuid),
            });
            this.workspaceSettingsCache[uuid] = settings;
        }
        return this.workspaceSettingsCache[uuid];
    }
}
