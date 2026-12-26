import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
    EXTENSION_SLUG,
    SCHEMA_ID,
    KEYBINDINGS_SCHEMA_ID,
    WORKSPACE_LIST_SCHEMA_ID,
    WORKSPACE_SCHEMA_ID,
    SCHEMA_BASE_PATH,
    WORKSPACES_BASE_PATH,
    CONFIG_DIR_NAME,
    PREFS_SELECTED_WORKSPACE_KEY,
    RESTORE_SESSION_LAYOUT_KEY,
    workspaceSettingsPath,
} from '../../shared/schema.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

describe('shared/schema', () => {
    it('exports consistent EGO-compliant schema IDs, paths, and filenames', () => {
        assert.equal(EXTENSION_SLUG, 'papelwm');
        assert.match(EXTENSION_SLUG, /^[a-z0-9-]+$/);
        assert.equal(SCHEMA_ID, `org.gnome.shell.extensions.${EXTENSION_SLUG}`);
        assert.equal(KEYBINDINGS_SCHEMA_ID, `${SCHEMA_ID}.keybindings`);
        assert.equal(WORKSPACE_LIST_SCHEMA_ID, `${SCHEMA_ID}.workspacelist`);
        assert.equal(WORKSPACE_SCHEMA_ID, `${SCHEMA_ID}.workspace`);
        assert.equal(SCHEMA_BASE_PATH, `/org/gnome/shell/extensions/${EXTENSION_SLUG}/`);
        assert.equal(WORKSPACES_BASE_PATH, `${SCHEMA_BASE_PATH}workspaces/`);
        assert.equal(CONFIG_DIR_NAME, EXTENSION_SLUG);
        assert.equal(PREFS_SELECTED_WORKSPACE_KEY, 'prefs-selected-workspace');
        assert.equal(RESTORE_SESSION_LAYOUT_KEY, 'restore-session-layout');
    });

    it('builds valid workspaceSettingsPath values and rejects invalid UUIDs', () => {
        const uuid = '123e4567-e89b-12d3-a456-426614174000';
        assert.equal(workspaceSettingsPath(uuid), `${WORKSPACES_BASE_PATH}${uuid}/`);

        for (const bad of ['', '   ', null, undefined, 123, 'foo/bar', '../escape']) {
            assert.throws(() => workspaceSettingsPath(bad), /Invalid workspace UUID/);
        }
    });

    it('matches metadata.json and GSettings XML schema definitions', () => {
        const metadata = JSON.parse(fs.readFileSync(path.join(ROOT, 'metadata.json'), 'utf8'));
        assert.equal(metadata['settings-schema'], SCHEMA_ID);

        const xmlPath = path.join(ROOT, 'schemas', `${SCHEMA_ID}.gschema.xml`);
        assert.equal(fs.existsSync(xmlPath), true, `Missing schema file ${xmlPath}`);
        const xml = fs.readFileSync(xmlPath, 'utf8');

        assert.match(xml, new RegExp(`<schema[^>]*id="${SCHEMA_ID}"[^>]*path="${SCHEMA_BASE_PATH}"`));
        assert.match(xml, new RegExp(`<schema[^>]*id="${KEYBINDINGS_SCHEMA_ID}"[^>]*path="${SCHEMA_BASE_PATH}keybindings/"`));
        assert.match(xml, new RegExp(`<schema[^>]*id="${WORKSPACE_LIST_SCHEMA_ID}"[^>]*path="${WORKSPACES_BASE_PATH}"`));
        assert.match(xml, new RegExp(`<schema[^>]*id="${WORKSPACE_SCHEMA_ID}"`));
        assert.match(xml, new RegExp(`<key[^>]*type="i"[^>]*name="${PREFS_SELECTED_WORKSPACE_KEY}"`));
        assert.match(xml, new RegExp(`<key[^>]*type="s"[^>]*name="${RESTORE_SESSION_LAYOUT_KEY}"`));
    });
});
