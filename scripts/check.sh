#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

echo "[1/6] Checking JS syntax with node --check..."
JS_RUNTIME_FILES=()
while IFS= read -r -d '' f; do
    JS_RUNTIME_FILES+=( "${f#./}" )
done < <(find . \
    \( -path './.git' -o -path './.context' -o -path './.github' -o -path './tests' \
       -o -path './scripts' -o -path './examples' -o -path './config' -o -path './schemas' \
       -o -path './resources' -o -path './media' -o -path './node_modules' \) -prune \
    -o -type f -name '*.js' -print0 | sort -z)
for file in "${JS_RUNTIME_FILES[@]}"; do
    node --check "$file"
done
echo "  -> ${#JS_RUNTIME_FILES[@]} files syntax OK"

echo "[2/6] Validating GSettings schemas..."
glib-compile-schemas --strict --dry-run schemas/
xmllint --noout schemas/*.gschema.xml
echo "  -> schemas OK"

echo "[3/6] Validating GTK4 .ui files..."
shopt -s nullglob
UI_FILES=(prefs/*.ui)
shopt -u nullglob
if [[ ${#UI_FILES[@]} -eq 0 ]]; then
    echo "  -> no .ui files (skipped)"
else
    xmllint --noout "${UI_FILES[@]}"
    echo "  -> xmllint OK"

    if command -v gtk4-builder-tool >/dev/null 2>&1 && { [[ -n "${DISPLAY:-}" ]] || [[ -n "${WAYLAND_DISPLAY:-}" ]]; }; then
        ui_skipped=0
        for ui in "${UI_FILES[@]}"; do
            set +e
            out=$(gtk4-builder-tool validate "$ui" 2>&1)
            rc=$?
            set -e
            if [[ $rc -ne 0 ]]; then
                if [[ "$out" == *"Could not initialize windowing system"* ]] || [[ "$out" == *"Cannot open display"* ]]; then
                    echo "  -> [WARN] gtk4-builder-tool validate skipped: no accessible graphical windowing system ($out)"
                    ui_skipped=1
                    break
                fi
                echo "$out" >&2
                exit $rc
            fi
        done
        if [[ $ui_skipped -eq 0 ]]; then
            echo "  -> gtk4-builder-tool validate OK"
        fi
    else
        echo "  -> [WARN] gtk4-builder-tool validate skipped: no active DISPLAY or WAYLAND_DISPLAY"
    fi
fi

echo "[4/6] Running static graph and EGO compliance checks..."
node scripts/check-graph.mjs

echo "[5/6] Validating gnome-extensions pack bundle..."
if ! command -v gnome-extensions >/dev/null 2>&1; then
    echo "Missing required command: gnome-extensions" >&2
    exit 1
fi
if ! command -v unzip >/dev/null 2>&1; then
    echo "Missing required command: unzip" >&2
    exit 1
fi
EXT_META_INFO=$(node -e 'const m=JSON.parse(require("fs").readFileSync("metadata.json","utf8")); process.stdout.write(`${m.uuid}\n${m["settings-schema"]}`);')
EXT_UUID=$(printf '%s\n' "$EXT_META_INFO" | sed -n '1p')
SCHEMA_ID=$(printf '%s\n' "$EXT_META_INFO" | sed -n '2p')
PACK_TMPDIR=$(mktemp -d)
trap 'rm -rf "$PACK_TMPDIR"' EXIT
gnome-extensions pack --force -o "$PACK_TMPDIR" \
    --schema="schemas/${SCHEMA_ID}.gschema.xml" \
    --extra-source=shared \
    --extra-source=core \
    --extra-source=tiling \
    --extra-source=motion \
    --extra-source=overview \
    --extra-source=ui \
    --extra-source=shell \
    --extra-source=prefs \
    --extra-source=resources \
    --extra-source=config \
    --extra-source=LICENSE \
    --extra-source=NOTICE \
    .
BUNDLE_PATH="${PACK_TMPDIR}/${EXT_UUID}.shell-extension.zip"
if [[ ! -f "$BUNDLE_PATH" ]]; then
    echo "Expected bundle not produced: $BUNDLE_PATH" >&2
    exit 1
fi
unzip -Z1 "$BUNDLE_PATH" | node -e '
const fs = require("fs");
const entries = new Set(fs.readFileSync(0, "utf8").split(/\r?\n/).filter(Boolean));
const schemaId = process.argv[1];
const required = [
    "metadata.json",
    "extension.js",
    "prefs.js",
    "stylesheet.css",
    "LICENSE",
    "NOTICE",
    "shared/schema.js",
    "core/windowStabilizer.js",
    "core/windowStabilizerReveal.js",
    "motion/animator.js",
    "motion/transitions.js",
    "tiling/grab.js",
    "tiling/grabDrop.js",
    "overview/overviewDnd.js",
    "overview/thumbnailSync.js",
    "overview/strip/overviewLayout.js",
    "overview/strip/stripState.js",
    "overview/dnd/overviewWindowDnd.js",
    "overview/dnd/overviewAppDnd.js",
    "overview/minimap/overviewMinimap.js",
    "overview/minimap/minimapTheme.js",
    "shell/overrideRegistry.js",
    "shell/mutterSettingsGuard.js",
    "shell/keybindingsRegistry.js",
    "ui/topbarWidgets.js",
    "config/user.css",
    "prefs/prefsShell.js",
    "prefs/prefsWidgets.js",
    "prefs/tilingPage.js",
    "prefs/interfacePage.js",
    "prefs/navigationPage.js",
    "prefs/workspacesPage.js",
    "prefs/keybindingsModel.js",
    "prefs/keybindingsRow.js",
    "prefs/keybindingsPage.js",
    "prefs/winpropsRow.js",
    "prefs/winpropsPage.js",
    "prefs/aboutPage.js",
    "resources/prefs.css",
    `schemas/${schemaId}.gschema.xml`,
];
const forbidden = [
    /^(tests|scripts|docs|\.context|\.git|\.github|examples|media|node_modules)\//,
    /(^|\/)(Makefile|lib\.mk|virtTiling\.js)$/,
    /\.sh$/,
    /^config\/user\.js$/,
    /^schemas\/gschemas\.compiled$/,
    /^resources\/logo\.png$/,
];
const errors = [];
for (const req of required) {
    if (!entries.has(req))
        errors.push(`Missing required bundle entry: ${req}`);
}
for (const entry of entries) {
    if (forbidden.some(re => re.test(entry)))
        errors.push(`Forbidden entry in bundle: ${entry}`);
}
if (errors.length > 0) {
    for (const err of errors)
        console.error(err);
    process.exit(1);
}
console.log(`  -> bundle OK (${entries.size} entries, ${pathSummary()})`);
function pathSummary() {
    return `schemas/${schemaId}.gschema.xml present; no compiled schemas or dev files`;
}
' "$SCHEMA_ID"
rm -rf "$PACK_TMPDIR"
trap - EXIT

echo "[6/6] Running native unit tests..."
node --test tests/unit/*.test.mjs

echo "ALL CHECKS PASSED"
