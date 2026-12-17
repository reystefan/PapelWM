#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

echo "[1/5] Checking JS syntax with node --check..."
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

echo "[2/5] Validating GSettings schemas..."
glib-compile-schemas --strict --dry-run schemas/
xmllint --noout schemas/*.gschema.xml
echo "  -> schemas OK"

echo "[3/5] Validating GTK4 .ui files..."
xmllint --noout prefs/*.ui
echo "  -> xmllint OK"

if command -v gtk4-builder-tool >/dev/null 2>&1 && { [[ -n "${DISPLAY:-}" ]] || [[ -n "${WAYLAND_DISPLAY:-}" ]]; }; then
    ui_skipped=0
    for ui in prefs/*.ui; do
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

echo "[4/5] Running static graph and EGO compliance checks..."
node scripts/check-graph.mjs

echo "[5/5] Running native unit tests..."
node --test tests/unit/*.test.mjs

echo "ALL CHECKS PASSED"
