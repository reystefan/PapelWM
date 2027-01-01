# Contributing to PapelWM — Niri Style Animated Tiling

Thank you for contributing to **PapelWM — Niri Style Animated Tiling**, an independent GNOME Shell 51 (Wayland) fork of [PaperWM](https://github.com/paperwm/PaperWM) (GPLv3)!

## Architecture Overview

The extension uses pure ESModules (zero legacy `imports.*`) split by responsibility:

- **Entrypoints**: `extension.js` (GNOME Shell process) and `prefs.js` (GTK4/Adwaita preferences process), plus `metadata.json` and `stylesheet.css`.
- **`shared/`**: Data/GSettings helpers shared by both `extension.js` and `prefs.js` (must not import Shell/Clutter/Meta/St or Gtk/Adw):
  - `shared/schema.js` — pure-JS centralized extension slug, GSettings schema IDs, DConf paths, config dir name, and shared GSettings key names (`PREFS_SELECTED_WORKSPACE_KEY`).
  - `shared/settings.js`, `shared/workspace.js`, `shared/acceleratorparse.js`, `shared/lib.js`.
- **`core/`**: Pure-JS state/signal/multimonitor helpers, window lifecycle helpers, Overview introspection, and modular Blur my Shell compatibility:
  - `core/windowState.js` (pure JS), `core/signals.js` (pure JS), `core/displayConfigController.js` (pure JS), `core/pointerWarpGuard.js` (pure JS), `core/sessionSnapshot.js` (pure JS), `core/windowStabilizerGuards.js` (pure JS), `core/utils.js`, `core/easer.js`, `core/displayConfig.js`, `core/pointerWarp.js`, `core/overviewIntrospection.js`, `core/windowStabilizer.js`, `core/windowStabilizerReveal.js`.
  - `core/blurCompat.js` (facade/orchestrator) and `core/blur/` (strict DAG, 0 cycles): `blurCompatParams.js` (pure JS), `blurOverviewCacheMath.js` (pure JS), `blurStaticSyncMath.js` (pure JS), `bmsPipelineDelegate.js`, `blurShaders.js`, `blurEffects.js`, `bmsAdapter.js`, `bmsStaticSync.js`, `blurCacheManager.js`, `blurOverviewCache.js`, `blurOverview.js`, `blurDesktop.js`.
- **`motion/`**: Analytical spring motion engine, GPU shaders, and unified commit-first resize transitions:
  - `motion/math.js` (pure JS), `motion/resizeMath.js` (pure JS), `motion/shaders.js`, `motion/driver.js`, `motion/resizeGnomeBackend.js`, `motion/resizeSession.js`, `motion/manualResize.js`, `motion/animator.js`, `motion/transitions.js`.
- **`overview/`**: 1:1 scrollable Overview strip layout, adaptive zoom, edge fade, theme-adaptive interactive mini-minimap, per-workspace backgrounds, resize transitions, `WorkspaceThumbnail` sync, and window/app DnD (strict DAG, 0 cycles):
  - Facade & shared runtime (`overview/`): `overview/overviewDnd.js` (facade/orchestrator), `overview/thumbnailSync.js`, `overview/overviewBackground.js`, `overview/overviewBackgroundMath.js` (pure JS), `overview/overviewMotionMath.js` (pure JS), `overview/overviewSlotMotion.js`, `overview/overviewResize.js`.
  - Strip subdomain (`overview/strip/`): `overview/strip/overviewLayout.js`, `overview/strip/unalignedLayout.js`, `overview/strip/overviewScrollMath.js` (pure JS), `overview/strip/stripState.js`, `overview/strip/stripScrollController.js`, `overview/strip/edgeEffects.js`, `overview/strip/edgeFadeMath.js` (pure JS).
  - DnD subdomain (`overview/dnd/`): `overview/dnd/overviewWindowDnd.js`, `overview/dnd/overviewAppDnd.js`, `overview/dnd/appDropQueue.js` (pure JS), `overview/dnd/dropTarget.js` (pure JS), `overview/dnd/dragFeedback.js`, `overview/dnd/edgeScrollMath.js` (pure JS), `overview/dnd/edgeScrollIndicators.js`.
  - Minimap subdomain (`overview/minimap/`): `overview/minimap/overviewMinimap.js`, `overview/minimap/overviewMinimapMath.js` (pure JS), `overview/minimap/overviewMinimapTiles.js`, `overview/minimap/overviewMinimapTooltip.js`, `overview/minimap/minimapTheme.js`, `overview/minimap/minimapThemeMath.js` (pure JS).
- **`tiling/`**: Core scrollable tiling engine split into a facade and focused submodules (`tiling/tiling.js`, `tiling/constants.js` pure JS, `tiling/driftMath.js` pure JS, `tiling/windowPredicates.js`, `tiling/viewport.js`, `tiling/resizeCommands.js`, `tiling/windowCommands.js`, `tiling/windowGeometry.js`, `tiling/windowLifecycle.js`, `tiling/windowInsertion.js`, `tiling/spaceLayout.js`, `tiling/spaceFrames.js`, `tiling/spaceNavigation.js`, `tiling/spaceDrift.js`, `tiling/spaceBackground.js`, `tiling/spaceChrome.js`, `tiling/space.js`, `tiling/saveState.js`, `tiling/workspaceNavigation.js`, `tiling/pendingWindowCreation.js`, `tiling/spaces.js`), plus `tiling/scratch.js`, `tiling/grabMath.js` (pure JS), `tiling/grabDrop.js`, `tiling/grab.js`, `tiling/navigator.js`, and `tiling/app.js`.
- **`ui/`**: Topbar coordination (`ui/topbar.js`), topbar panel widgets (`ui/topbarWidgets.js`), tiling minimap, edge stack overlays, live Alt-Tab, and workspace backgrounds.
- **`shell/`**: Strict DAG (`0` cycles, protected in `check-graph.mjs`) covering scope-aware monkey-patch registry (`shell/overrideRegistry.js`, pure JS), Mutter runtime settings backup/restore guard (`shell/mutterSettingsGuard.js`), GNOME Shell monkey patches (`shell/patches.js`), keybinding registration/dispatch engine (`shell/keybindingsRegistry.js`), action catalog (`shell/keybindings.js`), touchpad/touch gestures (`shell/gestures.js`), and local pointer watcher (`shell/pointerwatcher.js`).
- **`prefs/`**: Programmatic Libadwaita 1.10 preferences UI (strict DAG, 0 cycles, 0 `.ui` files, every module `< 500` lines):
  - Pure-JS helpers: `prefs/prefsValidation.js`, `prefs/sidebarHoverController.js`.
  - Shell, search & widget helpers: `prefs/prefsWidgets.js`, `prefs/prefsSearch.js`, `prefs/prefsShell.js`.
  - 7 pages & rows: `prefs/tilingPage.js`, `prefs/interfacePage.js`, `prefs/navigationPage.js`, `prefs/workspacesPage.js`, `prefs/keybindingsModel.js`, `prefs/keybindingsRow.js`, `prefs/keybindingsPage.js`, `prefs/winpropsRow.js`, `prefs/winpropsPage.js`, `prefs/aboutPage.js`.
- **`tests/unit/`**: Native Node (`node --test`) unit tests for pure-JS modules (`shared/schema.js`, `core/windowState.js`, `core/signals.js`, `core/blur/blurCompatParams.js`, `core/blur/blurOverviewCacheMath.js`, `core/blur/blurStaticSyncMath.js`, `core/displayConfigController.js`, `core/pointerWarpGuard.js`, `core/sessionSnapshot.js`, `core/windowStabilizerGuards.js`, `motion/math.js`, `motion/resizeMath.js`, `overview/overviewBackgroundMath.js`, `overview/overviewMotionMath.js`, `overview/strip/overviewScrollMath.js`, `overview/strip/edgeFadeMath.js`, `overview/dnd/dropTarget.js`, `overview/dnd/appDropQueue.js`, `overview/dnd/edgeScrollMath.js`, `overview/minimap/overviewMinimapMath.js`, `overview/minimap/minimapThemeMath.js`, `prefs/prefsValidation.js`, `prefs/sidebarHoverController.js`, `shell/overrideRegistry.js`, `tiling/constants.js`, `tiling/driftMath.js` via `tests/unit/driftMath.test.mjs`, `tiling/grabMath.js`).
- **`scripts/`**: Static verification (`scripts/check.sh`, `scripts/check-graph.mjs`).

## Development & Verification Workflow

Run the full check suite before every commit:

```bash
make check
```

`make check` runs 6 gates:
1. `node --check` syntax validation on all runtime `.js` files.
2. `glib-compile-schemas --strict --dry-run` and `xmllint` on `schemas/*.gschema.xml`.
3. `xmllint` (and `gtk4-builder-tool validate` when a display is available) if any `prefs/*.ui` files are present (skipped with `0` `.ui` files).
4. `node scripts/check-graph.mjs`:
   - Dependency cycle ratchet (Tarjan SCC; **0 cycles** permitted in `shared/`, `core/`, `motion/`, `overview/`, `prefs/`, `shell/`).
   - Strict process isolation (`prefs.js` cannot transitively import `Meta`/`Shell`/`Clutter`/`St`/`Cogl` or `resource:///org/gnome/shell/`; `extension.js` cannot transitively import `Gtk`/`Gdk`/`Adw`).
   - EGO compliance checks (no `eval(`, `new Function`, `Mainloop`, `ByteArray`, `ExtensionUtils`, or legacy `imports`).
   - Cross-check between `shared/schema.js`, `metadata.json`, and `schemas/*.gschema.xml`.
   - Non-blocking soft warning for runtime `.js` modules exceeding 1200 lines.
5. `gnome-extensions pack` dry-run validating that required runtime files are bundled and dev/test files or `gschemas.compiled` are excluded.
6. `node --test tests/unit/*.test.mjs`.

To test runtime changes in an isolated GNOME Shell 51 Wayland session, run `dbus-run-session` with an isolated `XDG_CONFIG_HOME` (and optionally `XDG_DATA_HOME` with a symlink to the repo). This spawns an isolated `ca.desrt.dconf` daemon persisting only to `$XDG_CONFIG_HOME/dconf/user` with atomic per-key writes and never touches `~/.config/dconf/user` on the host — avoid `GSETTINGS_BACKEND=keyfile`, because `GKeyfileSettingsBackend` rewrites the whole file without locking or per-key merging across concurrent processes (`gnome-shell`, `Extension Manager`, `Nautilus` file dialogs):

```bash
make install
rm -rf /tmp/devkit-iso && mkdir -p /tmp/devkit-iso/cfg
XDG_CONFIG_HOME=/tmp/devkit-iso/cfg dbus-run-session gnome-shell --devkit --wayland
```

To build a clean `.shell-extension.zip` bundle for EGO:

```bash
make release
```

## EGO Compliance Rules

- Keep `disable()` **100% synchronous** (`async disable()` is rejected by GNOME Shell).
- Never create timers, signals, `Gio.Settings` instances, actors, or `global.*` hooks at module top-level or in `Extension`/`ExtensionPreferences` constructors.
- Clean up every `GLib.timeout_add`/`idle_add`, `Meta.Later` (`later_add`), signal handler, Clutter timeline/effect, and prototype override in `disable()`.
- Keep pure-JS logic (`shared/schema.js`, `core/windowState.js`, `core/signals.js`, `core/blur/blurCompatParams.js`, `core/blur/blurOverviewCacheMath.js`, `core/blur/blurStaticSyncMath.js`, `core/displayConfigController.js`, `core/pointerWarpGuard.js`, `core/sessionSnapshot.js`, `core/windowStabilizerGuards.js`, `motion/math.js`, `motion/resizeMath.js`, `overview/overviewBackgroundMath.js`, `overview/overviewMotionMath.js`, `overview/strip/overviewScrollMath.js`, `overview/strip/edgeFadeMath.js`, `overview/dnd/dropTarget.js`, `overview/dnd/appDropQueue.js`, `overview/dnd/edgeScrollMath.js`, `overview/minimap/overviewMinimapMath.js`, `overview/minimap/minimapThemeMath.js`, `prefs/prefsValidation.js`, `prefs/sidebarHoverController.js`, `shell/overrideRegistry.js`, `tiling/constants.js`, `tiling/driftMath.js`, `tiling/grabMath.js`) free of `gi://` and `resource://` imports and covered by `node --test`.

## Extension Identity & GType Invariants

- **Name**: `PapelWM — Niri Style Animated Tiling`
- **UUID**: `papelwm@reystefan.github.com`
- **Slug (`shared/schema.js`)**: `papelwm` (user config dir `~/.config/papelwm/`)
- **GSettings Schema**: `org.gnome.shell.extensions.papelwm` (`schemas/org.gnome.shell.extensions.papelwm.gschema.xml`)
- **All 20 `GTypeName`s (`PapelWM*` prefix)** — must remain explicit and unique:
  - `core/blur/blurEffects.js` (3): `PapelWMXrayCacheEffect`, `PapelWMPipelineCaptureEffect`, `PapelWMXrayBackdrop`
  - `motion/shaders.js` (1): `PapelWMOverviewEdgeFadeEffect`
  - `ui/background.js` (2): `PapelWMBackground`, `PapelWMBackgroundAnimation`
  - `ui/topbarWidgets.js` (7): `PapelWMPopupMenuEntry`, `PapelWMBaseIcon`, `PapelWMFocusIcon`, `PapelWMFocusButton`, `PapelWMOpenPositionIcon`, `PapelWMOpenPositionButton`, `PapelWMWorkspaceMenu`
  - `ui/liveAltTab.js` (1): `PapelWMLiveAltTab`
  - `prefs/keybindingsModel.js` (3): `PapelWMCombo`, `PapelWMKeybinding`, `PapelWMKeybindingsModel`
  - `prefs/keybindingsRow.js` (2): `PapelWMComboRow`, `PapelWMKeybindingsRow`
  - `prefs/winpropsRow.js` (1): `PapelWMWinpropsRow`

## Upstream History & Credits

PaperWM was originally created by [@hedning](https://github.com/hedning) and [@olejorgenb](https://github.com/olejorgenb), with community maintenance led by [@smichel17](https://github.com/smichel17), [@jtaala](https://github.com/jtaala), [@thesola10](https://github.com/thesola10), and contributors.
