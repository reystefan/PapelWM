# Contributing to PapelWM — Niri Style Animated Tiling

Thank you for contributing to **PapelWM — Niri Style Animated Tiling**, an independent GNOME Shell 51 (Wayland) fork of [PaperWM](https://github.com/paperwm/PaperWM) (GPLv3)!

## Architecture Overview

The extension uses pure ESModules (zero legacy `imports.*`) split by responsibility:

- **Entrypoints**: `extension.js` (GNOME Shell process) and `prefs.js` (GTK4/Adwaita preferences process), plus `metadata.json` and `stylesheet.css`.
- **`shared/`**: Data/GSettings helpers shared by both `extension.js` and `prefs.js` (must not import Shell/Clutter/Meta/St or Gtk/Adw):
  - `shared/schema.js` — pure-JS centralized extension slug, GSettings schema IDs, DConf paths, config dir name, and shared GSettings key names (`PREFS_SELECTED_WORKSPACE_KEY`).
  - `shared/settings.js`, `shared/workspace.js`, `shared/acceleratorparse.js`, `shared/lib.js`.
- **`core/`**: Pure-JS state/signal primitives, window lifecycle helpers, and modular Blur my Shell compatibility:
  - `core/windowState.js`, `core/signals.js`, `core/utils.js`, `core/windowStabilizer.js`.
  - `core/blurCompatParams.js` (pure JS), `core/bmsPipelineDelegate.js`, `core/blurCompat.js` (facade/orchestrator).
  - `core/blur/` (strict DAG, 0 cycles): `blurShaders.js`, `blurEffects.js`, `bmsAdapter.js`, `blurCacheManager.js`, `blurOverview.js`, `blurDesktop.js`.
- **`niri/`**: Analytical spring motion engine, GPU shaders, and modular manual resize transitions:
  - `niri/math.js` (pure JS), `niri/resizeMath.js` (pure JS), `niri/shaders.js`, `niri/driver.js`, `niri/resizeGnomeBackend.js`, `niri/manualResize.js`, `niri/animator.js`, `niri/transitions.js`.
- **`overview/`**: 1:1 scrollable Overview strip layout, adaptive zoom, edge fade, interactive mini-minimap, resize transitions, and DnD:
  - `overview/dropTarget.js` (pure JS), `overview/overviewMotionMath.js` (pure JS), `overview/overviewMinimap.js`, `overview/edgeEffects.js`, `overview/dragFeedback.js`, `overview/stripState.js`, `overview/overviewSlotMotion.js`, `overview/overviewResize.js`, `overview/overviewDnd.js`, `overview/overviewLayout.js`.
- **`tiling/`**: Core scrollable tiling engine split into a facade and focused submodules (`tiling/tiling.js`, `tiling/constants.js` pure JS, `tiling/windowPredicates.js`, `tiling/viewport.js`, `tiling/resizeCommands.js`, `tiling/windowCommands.js`, `tiling/windowLifecycle.js`, `tiling/spaceLayout.js`, `tiling/space.js`, `tiling/spaces.js`), plus `tiling/scratch.js`, `tiling/grab.js`, `tiling/navigator.js`, and `tiling/app.js`.
- **`ui/`**: Topbar menu/workspace pill, tiling minimap, edge stack overlays, live Alt-Tab, and workspace backgrounds.
- **`shell/`**: Reversible Shell/Mutter monkey patches (`shell/patches.js` with scope tracking), keybindings, gestures, and local pointer watcher.
- **`prefs/`**: GTK4/Adwaita preferences panes and `.ui` templates.
- **`tests/unit/`**: Native Node (`node --test`) unit tests for pure-JS modules (`niri/math.js`, `niri/resizeMath.js`, `core/windowState.js`, `core/signals.js`, `core/blurCompatParams.js`, `overview/dropTarget.js`, `overview/overviewMotionMath.js`, `tiling/constants.js`, `shared/schema.js`).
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
   - Non-blocking soft warning for runtime `.js` modules exceeding 700 lines.
5. `gnome-extensions pack` dry-run validating that required runtime files are bundled and dev/test files or `gschemas.compiled` are excluded.
6. `node --test tests/unit/*.test.mjs`.

To test runtime changes in an isolated GNOME Shell 51 Wayland session (isolating `XDG_CONFIG_HOME` avoids sharing `~/.config/glib-2.0/settings/keyfile` across processes under `GSETTINGS_BACKEND=keyfile`):

```bash
make install
rm -rf /tmp/devkit-iso && mkdir -p /tmp/devkit-iso/cfg
XDG_CONFIG_HOME=/tmp/devkit-iso/cfg GSETTINGS_BACKEND=keyfile dbus-run-session gnome-shell --devkit --wayland
```

To build a clean `.shell-extension.zip` bundle for EGO:

```bash
make release
```

## EGO Compliance Rules

- Keep `disable()` **100% synchronous** (`async disable()` is rejected by GNOME Shell).
- Never create timers, signals, `Gio.Settings` instances, actors, or `global.*` hooks at module top-level or in `Extension`/`ExtensionPreferences` constructors.
- Clean up every `GLib.timeout_add`/`idle_add`, `Meta.Later` (`later_add`), signal handler, Clutter timeline/effect, and prototype override in `disable()`.
- Keep pure-JS logic (`shared/schema.js`, `core/windowState.js`, `core/signals.js`, `core/blurCompatParams.js`, `niri/math.js`, `niri/resizeMath.js`, `overview/dropTarget.js`, `overview/overviewMotionMath.js`, `tiling/constants.js`) free of `gi://` and `resource://` imports and covered by `node --test`.

## Extension Identity & GType Invariants

- **Name**: `PapelWM — Niri Style Animated Tiling`
- **UUID**: `papelwm@reystefan.github.com`
- **Slug (`shared/schema.js`)**: `papelwm` (user config dir `~/.config/papelwm/`)
- **GSettings Schema**: `org.gnome.shell.extensions.papelwm` (`schemas/org.gnome.shell.extensions.papelwm.gschema.xml`)
- **All 22 `GTypeName`s (`PapelWM*` prefix)** — must remain explicit, unique, and matched 1:1 with `prefs/*.ui` templates/objects:
  - `core/blur/blurEffects.js` (3): `PapelWMXrayCacheEffect`, `PapelWMPipelineCaptureEffect`, `PapelWMXrayBackdrop`
  - `niri/shaders.js` (1): `PapelWMNiriOverviewEdgeFadeEffect`
  - `ui/background.js` (2): `PapelWMBackground`, `PapelWMBackgroundAnimation`
  - `ui/topbar.js` (7): `PapelWMPopupMenuEntry`, `PapelWMBaseIcon`, `PapelWMFocusIcon`, `PapelWMFocusButton`, `PapelWMOpenPositionIcon`, `PapelWMOpenPositionButton`, `PapelWMWorkspaceMenu`
  - `ui/liveAltTab.js` (1): `PapelWMLiveAltTab`
  - `prefs/prefsKeybinding.js` (6): `PapelWMCombo`, `PapelWMKeybinding`, `PapelWMKeybindingsModel`, `PapelWMComboRow`, `PapelWMKeybindingsRow`, `PapelWMKeybindingsPane`
  - `prefs/winpropsPane.js` (2): `PapelWMWinpropsPane`, `PapelWMWinpropsRow`

## Upstream History & Credits

PaperWM was originally created by [@hedning](https://github.com/hedning) and [@olejorgenb](https://github.com/olejorgenb), with community maintenance led by [@smichel17](https://github.com/smichel17), [@jtaala](https://github.com/jtaala), [@thesola10](https://github.com/thesola10), and contributors.
