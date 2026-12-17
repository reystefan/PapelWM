# Contributing

Thank you for contributing to this GNOME Shell 51 (Wayland) fork of PaperWM!

## Architecture Overview

The extension uses pure ESModules (zero legacy `imports.*`) split by responsibility:

- **Entrypoints**: `extension.js` (GNOME Shell process) and `prefs.js` (GTK4/Adwaita preferences process), plus `metadata.json` and `stylesheet.css`.
- **`shared/`**: Data/GSettings helpers shared by both `extension.js` and `prefs.js` (must not import Shell/Clutter/Meta/St or Gtk/Adw):
  - `shared/schema.js` — pure-JS centralized extension slug, GSettings schema IDs, DConf paths, config dir name, and workspace IPC filename.
  - `shared/settings.js`, `shared/workspace.js`, `shared/acceleratorparse.js`, `shared/lib.js`.
- **`core/`**: Pure-JS state/signal primitives and window lifecycle helpers:
  - `core/windowState.js`, `core/signals.js`, `core/utils.js`, `core/windowStabilizer.js`.
- **`niri/`**: Analytical spring motion engine, GPU shaders, and close/resize transitions:
  - `niri/math.js` (pure JS), `niri/shaders.js`, `niri/driver.js`, `niri/windowClose.js`, `niri/manualResize.js`, `niri/animator.js`, `niri/transitions.js`.
- **`overview/`**: 1:1 scrollable Overview strip layout, adaptive zoom, edge fade, interactive mini-minimap, and DnD:
  - `overview/dropTarget.js` (pure JS), `overview/overviewMinimap.js`, `overview/edgeEffects.js`, `overview/dragFeedback.js`, `overview/stripState.js`, `overview/overviewDnd.js`, `overview/overviewLayout.js`.
- **`tiling/`**: Core scrollable tiling engine, scratch layer, move/grab handling, navigator, and app launchers.
- **`ui/`**: Topbar menu/workspace pill, tiling minimap, edge stack overlays, live Alt-Tab, and workspace backgrounds.
- **`shell/`**: Reversible Shell/Mutter monkey patches (`shell/patches.js` with scope tracking), keybindings, gestures, and local pointer watcher.
- **`prefs/`**: GTK4/Adwaita preferences panes and `.ui` templates.
- **`tests/unit/`**: Native Node (`node --test`) unit tests for pure-JS modules (`niri/math.js`, `core/windowState.js`, `core/signals.js`, `overview/dropTarget.js`, `shared/schema.js`).
- **`scripts/`**: Static verification (`scripts/check.sh`, `scripts/check-graph.mjs`).

## Development & Verification Workflow

Run the full check suite before every commit:

```bash
make check
```

`make check` runs 6 gates:
1. `node --check` syntax validation on all runtime `.js` files.
2. `glib-compile-schemas --strict --dry-run` and `xmllint` on `schemas/*.gschema.xml`.
3. `xmllint` (and `gtk4-builder-tool validate` when a display is available) on `prefs/*.ui`.
4. `node scripts/check-graph.mjs`:
   - Dependency cycle ratchet (Tarjan SCC; **0 cycles** permitted in `shared/`, `core/`, `niri/`, `overview/`).
   - Strict process isolation (`prefs.js` cannot transitively import `Meta`/`Shell`/`Clutter`/`St`/`Cogl` or `resource:///org/gnome/shell/`; `extension.js` cannot transitively import `Gtk`/`Gdk`/`Adw`).
   - EGO compliance checks (no `eval(`, `new Function`, `Mainloop`, `ByteArray`, `ExtensionUtils`, or legacy `imports`).
   - Cross-check between `shared/schema.js`, `metadata.json`, and `schemas/*.gschema.xml`.
5. `gnome-extensions pack` dry-run validating that required runtime files are bundled and dev/test files or `gschemas.compiled` are excluded.
6. `node --test tests/unit/*.test.mjs`.

To test runtime changes in an isolated GNOME Shell 51 Wayland session:

```bash
make install
dbus-run-session gnome-shell --devkit --wayland
```

To build a clean `.shell-extension.zip` bundle for EGO:

```bash
make release
```

## EGO Compliance Rules

- Keep `disable()` **100% synchronous** (`async disable()` is rejected by GNOME Shell).
- Never create timers, signals, `Gio.Settings` instances, actors, or `global.*` hooks at module top-level or in `Extension`/`ExtensionPreferences` constructors.
- Clean up every `GLib.timeout_add`/`idle_add`, `Meta.Later` (`later_add`), signal handler, Clutter timeline/effect, and prototype override in `disable()`.
- Keep pure-JS logic (`shared/schema.js`, `core/windowState.js`, `core/signals.js`, `niri/math.js`, `overview/dropTarget.js`) free of `gi://` and `resource://` imports and covered by `node --test`.

## Pre-EGO Final Rebrand Checklist

Before uploading the fork to `extensions.gnome.org`:

1. Update `EXTENSION_SLUG` in `shared/schema.js` to the fork's unique slug.
2. Rename `schemas/org.gnome.shell.extensions.paperwm.gschema.xml` to match `org.gnome.shell.extensions.<slug>.gschema.xml`, and update its internal `id=`, `path=`, and `<child schema=...>` attributes.
3. Update `metadata.json` (`uuid`, `name`, `description`, `url`, `settings-schema`, `version-name`).
4. Update `EXT_ID` and `GSCHEMA_FILES` in `Makefile`.
5. Prefix all **11 `GTypeName`s** with the fork's namespace so GType registration cannot collide if upstream PaperWM is installed:
   - `niri/shaders.js`: `PaperWMNiriOpenCloseEffect`, `PaperWMNiriResizeCropEffect`, `PaperWMNiriOverviewEdgeFadeEffect`
   - `prefs/prefsKeybinding.js`: `Combo`, `Keybinding`, `KeybindingsModel`, `ComboRow`, `KeybindingsRow`, `KeybindingsPane`
   - `prefs/winpropsPane.js`: `WinpropsPane`, `WinpropsRow`
6. Re-run `make check` and `make release`, then inspect `<uuid>.shell-extension.zip` with `unzip -l`.

## Upstream History & Credits

PaperWM was originally created by [@hedning](https://github.com/hedning) and [@olejorgenb](https://github.com/olejorgenb), with community maintenance led by [@smichel17](https://github.com/smichel17), [@jtaala](https://github.com/jtaala), [@thesola10](https://github.com/thesola10), and contributors.
