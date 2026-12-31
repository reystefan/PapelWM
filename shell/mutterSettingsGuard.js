/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2017-2026 PaperWM contributors (https://github.com/paperwm/PaperWM)
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Gio from 'gi://Gio';

/**
 * Manages temporary Mutter boolean GSettings overrides during runtime.
 * Original user values are backed up to PapelWM's schema (`restore-<key>`)
 * before mutating `org.gnome.mutter` so crash recovery restores user settings
 * cleanly on the next `disable()`.
 */

let runtimeDisables = [];
let defaultBackupSettings = null;

/**
 * Saves the original boolean value to PapelWM's backup schema and applies
 * `disableValue` to `schemaSettings`.
 * @param {Gio.Settings} schemaSettings
 * @param {string} key
 * @param {boolean} disableValue
 * @param {Gio.Settings} [backupSettings]
 */
export function saveRuntimeDisable(schemaSettings, key, disableValue, backupSettings = defaultBackupSettings) {
    const origValue = schemaSettings.get_boolean(key);
    schemaSettings.set_boolean(key, disableValue);

    const pkey = `restore-${key}`;

    // Non-empty backup means a previous session exited before restoring; preserve it.
    if (backupSettings.get_string(pkey) === '') {
        backupSettings.set_string(pkey, origValue.toString());
    }

    const restore = (targetSettings = schemaSettings, targetBackup = backupSettings) => {
        const value = targetBackup.get_string(pkey);
        if (value === '') {
            return;
        }

        const bvalue = value === 'true';
        targetSettings.set_boolean(key, bvalue);
        targetBackup.set_string(pkey, '');
    };

    runtimeDisables.push(restore);
}

/**
 * Back up and disable incompatible Mutter runtime behaviours using batched
 * `delay()`/`apply()` instances so writes remain atomic under dconf.
 * @param {Gio.Settings} gsettings
 */
export function setupRuntimeDisables(gsettings) {
    defaultBackupSettings = gsettings;
    runtimeDisables = [];

    // Use short-lived Gio.Settings instances because delay() permanently enables
    // delay_apply even after apply().
    const mutterBatch = new Gio.Settings({ schema_id: 'org.gnome.mutter' });
    const backupBatch = new Gio.Settings({ settings_schema: gsettings.settings_schema });
    mutterBatch.delay();
    backupBatch.delay();

    saveRuntimeDisable(mutterBatch, 'attach-modal-dialogs', false, backupBatch);
    saveRuntimeDisable(mutterBatch, 'workspaces-only-on-primary', false, backupBatch);
    saveRuntimeDisable(mutterBatch, 'edge-tiling', false, backupBatch);
    saveRuntimeDisable(mutterBatch, 'auto-maximize', false, backupBatch);

    backupBatch.apply();
    mutterBatch.apply();
}

/**
 * Restore all Mutter settings overridden by `setupRuntimeDisables()`.
 */
export function restoreRuntimeDisables() {
    if (!defaultBackupSettings) {
        runtimeDisables = [];
        return;
    }

    const mutterBatch = new Gio.Settings({ schema_id: 'org.gnome.mutter' });
    const backupBatch = new Gio.Settings({ settings_schema: defaultBackupSettings.settings_schema });
    mutterBatch.delay();
    backupBatch.delay();

    runtimeDisables.forEach(restore => {
        restore(mutterBatch, backupBatch);
    });

    mutterBatch.apply();
    backupBatch.apply();

    runtimeDisables = [];
    defaultBackupSettings = null;
}
