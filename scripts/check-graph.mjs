#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';

import { SCHEMA_ID } from '../shared/schema.js';

const ROOT = process.cwd();

const EXCLUDED_DIRS = new Set([
    '.git',
    '.context',
    '.github',
    'tests',
    'scripts',
    'examples',
    'config',
    'schemas',
    'resources',
    'media',
    'node_modules',
]);

// Baseline of cyclic dependencies (Tarjan SCC), tightened in Phase 10 after breaking shell/ and topbar cycles.
// Ratchet policy: counts may decrease, never increase.
const CYCLE_BASELINE = Object.freeze({
    maxSccs: 1,
    maxNodes: 5,
    maxEdges: 13,
});

// Refactored/new module directories must remain strictly acyclic (0 SCC participation).
const PROTECTED_PREFIXES = ['motion/', 'overview/', 'core/', 'shared/', 'prefs/', 'shell/'];

// Soft line-count warning for runtime JS modules to flag truly oversized monoliths.
const FILE_LINE_WARNING_THRESHOLD = 1200;
// Excluded because it is an upstream GTK keyval lookup table port.
const FILE_SIZE_WARN_EXCLUDED = new Set(['shared/acceleratorparse.js']);

const BANNED_PATTERNS = [
    { label: 'eval(', regex: /\beval\s*\(/ },
    { label: 'new Function', regex: /\bnew\s+Function\b/ },
    { label: 'Mainloop', regex: /\bMainloop\b/ },
    { label: 'ByteArray', regex: /\bByteArray\b/ },
    { label: 'ExtensionUtils', regex: /\bExtensionUtils\b/ },
];

const PREFS_FORBIDDEN_GI = /^gi:\/\/(Meta|Shell|Clutter|St|Cogl)(\?|$)/;
const PREFS_FORBIDDEN_SHELL_PREFIX = 'resource:///org/gnome/shell/';
const EXTENSION_FORBIDDEN_GI = /^gi:\/\/(Gtk|Gdk|Adw)(\?|$)/;

/**
 * Recursively collect all runtime `.js` files relative to the repository root.
 * @param {string} relDir
 * @param {string[]} out
 */
function collectRuntimeJsFiles(relDir = '', out = []) {
    const absDir = relDir ? path.join(ROOT, relDir) : ROOT;
    const entries = fs.readdirSync(absDir, { withFileTypes: true });
    for (const entry of entries) {
        if (entry.isDirectory()) {
            if (EXCLUDED_DIRS.has(entry.name))
                continue;
            const childRel = relDir ? path.posix.join(relDir, entry.name) : entry.name;
            collectRuntimeJsFiles(childRel, out);
        } else if (entry.isFile() && entry.name.endsWith('.js')) {
            const childRel = relDir ? path.posix.join(relDir, entry.name) : entry.name;
            out.push(childRel);
        }
    }
    return out;
}

/**
 * Strip comments (preserving strings) and produce a code-only projection
 * (with comments, string literals, template text, and regex literals blanked).
 * Preserves newlines so line numbers remain accurate.
 */
function scanJsSource(src) {
    const n = src.length;
    let i = 0;
    let noComments = '';
    let codeOnly = '';
    let lastSigChar = '';
    let lastIdent = '';

    const REGEX_PREV_KEYWORDS = new Set([
        'return', 'throw', 'case', 'delete', 'void', 'typeof',
        'instanceof', 'in', 'of', 'new', 'yield', 'await', 'else', 'do',
    ]);
    const REGEX_PREV_CHARS = new Set([
        '', '(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>',
    ]);

    function canStartRegex() {
        if (REGEX_PREV_KEYWORDS.has(lastIdent))
            return true;
        return REGEX_PREV_CHARS.has(lastSigChar);
    }

    function updateLastToken(ch) {
        if (/\s/.test(ch))
            return;
        lastSigChar = ch;
    }

    while (i < n) {
        const ch = src[i];
        const next = src[i + 1];

        // Line comment
        if (ch === '/' && next === '/') {
            i += 2;
            while (i < n && src[i] !== '\n')
                i++;
            noComments += ' ';
            codeOnly += ' ';
            continue;
        }

        // Block comment
        if (ch === '/' && next === '*') {
            i += 2;
            noComments += ' ';
            codeOnly += ' ';
            while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
                if (src[i] === '\n') {
                    noComments += '\n';
                    codeOnly += '\n';
                }
                i++;
            }
            if (i < n)
                i += 2;
            continue;
        }

        // Single or double quoted string
        if (ch === '"' || ch === "'") {
            const quote = ch;
            let raw = ch;
            let blanked = quote;
            i++;
            while (i < n && src[i] !== quote) {
                if (src[i] === '\\' && i + 1 < n) {
                    const esc = src[i] + src[i + 1];
                    raw += esc;
                    if (src[i + 1] === '\n')
                        blanked += '\n';
                    i += 2;
                } else {
                    if (src[i] === '\n')
                        blanked += '\n';
                    raw += src[i++];
                }
            }
            if (i < n) {
                raw += src[i];
                blanked += quote;
                i++;
            }
            noComments += raw;
            codeOnly += blanked;
            lastIdent = '';
            lastSigChar = quote;
            continue;
        }

        // Template literal (blank static text, keep ${...} expressions)
        if (ch === '`') {
            let raw = '`';
            let blanked = '`';
            i++;
            let exprDepth = 0;
            while (i < n) {
                const tc = src[i];
                if (tc === '\\' && i + 1 < n) {
                    const esc = tc + src[i + 1];
                    raw += esc;
                    if (src[i + 1] === '\n')
                        blanked += '\n';
                    else if (exprDepth > 0)
                        blanked += esc;
                    i += 2;
                    continue;
                }
                if (tc === '`' && exprDepth === 0) {
                    raw += '`';
                    blanked += '`';
                    i++;
                    break;
                }
                if (tc === '$' && src[i + 1] === '{') {
                    exprDepth++;
                    raw += '${';
                    blanked += '${';
                    i += 2;
                    continue;
                }
                if (tc === '}' && exprDepth > 0) {
                    exprDepth--;
                    raw += '}';
                    blanked += '}';
                    i++;
                    continue;
                }
                raw += tc;
                if (exprDepth > 0 || tc === '\n')
                    blanked += tc;
                i++;
            }
            noComments += raw;
            codeOnly += blanked;
            lastIdent = '';
            lastSigChar = '`';
            continue;
        }

        // Regex literal heuristic
        if (ch === '/' && canStartRegex()) {
            let raw = '/';
            let blanked = '/';
            let inClass = false;
            i++;
            while (i < n) {
                const rc = src[i];
                if (rc === '\\' && i + 1 < n) {
                    raw += rc + src[i + 1];
                    i += 2;
                    continue;
                }
                if (rc === '[')
                    inClass = true;
                else if (rc === ']' && inClass)
                    inClass = false;
                else if (rc === '/' && !inClass) {
                    raw += '/';
                    i++;
                    while (i < n && /[a-z]/i.test(src[i]))
                        raw += src[i++];
                    break;
                }
                if (rc === '\n')
                    break;
                raw += rc;
                i++;
            }
            blanked += '/';
            noComments += raw;
            codeOnly += blanked;
            lastIdent = '';
            lastSigChar = '/';
            continue;
        }

        // Identifier tracking for regex vs division disambiguation
        if (/[A-Za-z_$]/.test(ch)) {
            let ident = ch;
            i++;
            while (i < n && /[A-Za-z0-9_$]/.test(src[i]))
                ident += src[i++];
            noComments += ident;
            codeOnly += ident;
            lastIdent = ident;
            lastSigChar = ident[ident.length - 1];
            continue;
        }

        noComments += ch;
        codeOnly += ch;
        if (!/\s/.test(ch)) {
            lastIdent = '';
            updateLastToken(ch);
        }
        i++;
    }

    return { noComments, codeOnly };
}

/**
 * Extract relative and external module specifiers from comment-free JS source.
 */
function extractImports(file, noComments) {
    const relative = new Set();
    const external = new Set();
    const missing = [];

    const importRe = /(?:^|[\n;{}])\s*(?:import|export)\s+(?:[^;]*?\bfrom\s+)?(["'])([^"']+)\1|\bimport\s*\(\s*(["'])([^"']+)\3\s*\)/g;
    let match;
    while ((match = importRe.exec(noComments)) !== null) {
        const spec = match[2] || match[4];
        if (!spec)
            continue;
        if (spec.startsWith('./') || spec.startsWith('../')) {
            const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
            const absTarget = path.resolve(ROOT, resolved);
            const relFromRoot = path.relative(ROOT, absTarget).split(path.sep).join('/');
            if (!fs.existsSync(absTarget) || !fs.statSync(absTarget).isFile() || relFromRoot.startsWith('..')) {
                missing.push({ from: file, spec, resolved });
            } else {
                relative.add(relFromRoot);
            }
        } else {
            external.add(spec);
        }
    }

    return {
        relative: [...relative].sort(),
        external: [...external].sort(),
        missing,
    };
}

/**
 * Run Tarjan's strongly connected components algorithm on a directed graph.
 */
function findCyclicSccs(graph) {
    let index = 0;
    const stack = [];
    const onStack = new Set();
    const indices = new Map();
    const lowlink = new Map();
    const sccs = [];

    function strongconnect(v) {
        indices.set(v, index);
        lowlink.set(v, index);
        index++;
        stack.push(v);
        onStack.add(v);

        for (const w of (graph.get(v) || [])) {
            if (!graph.has(w))
                continue;
            if (!indices.has(w)) {
                strongconnect(w);
                lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
            } else if (onStack.has(w)) {
                lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
            }
        }

        if (lowlink.get(v) === indices.get(v)) {
            const comp = [];
            let w;
            do {
                w = stack.pop();
                onStack.delete(w);
                comp.push(w);
            } while (w !== v);

            const isSelfLoop = comp.length === 1 && (graph.get(v) || []).includes(v);
            if (comp.length > 1 || isSelfLoop)
                sccs.push(comp.sort());
        }
    }

    for (const v of graph.keys()) {
        if (!indices.has(v))
            strongconnect(v);
    }

    let internalEdges = 0;
    let totalNodes = 0;
    for (const comp of sccs) {
        totalNodes += comp.length;
        const memberSet = new Set(comp);
        for (const u of comp) {
            for (const v of (graph.get(u) || [])) {
                if (memberSet.has(v))
                    internalEdges++;
            }
        }
    }

    return { sccs, totalNodes, internalEdges };
}

/**
 * BFS from entryFile returning reachable external imports with sample import chains.
 */
function collectReachableExternalImports(entryFile, graph, externalImports) {
    const visited = new Set([entryFile]);
    const parent = new Map([[entryFile, null]]);
    const queue = [entryFile];
    const found = new Map(); // spec -> chain string[]

    function buildChain(node) {
        const chain = [];
        let cur = node;
        while (cur !== null) {
            chain.push(cur);
            cur = parent.get(cur) ?? null;
        }
        return chain.reverse();
    }

    while (queue.length > 0) {
        const u = queue.shift();
        for (const spec of (externalImports.get(u) || [])) {
            if (!found.has(spec))
                found.set(spec, buildChain(u));
        }
        for (const v of (graph.get(u) || [])) {
            if (!visited.has(v)) {
                visited.add(v);
                parent.set(v, u);
                queue.push(v);
            }
        }
    }

    return { visitedCount: visited.size, found };
}

function countLines(src) {
    if (src.length === 0)
        return 0;
    return src.split('\n').length - (src.endsWith('\n') ? 1 : 0);
}

function getLineNumber(text, index) {
    let line = 1;
    for (let i = 0; i < index; i++) {
        if (text[i] === '\n')
            line++;
    }
    return line;
}

/**
 * Extract a balanced `{ ... }` block starting at `openIndex` in comment-free JS,
 * keeping only depth-1 content so nested subobjects cannot spoof top-level keys.
 */
function extractTopLevelObjectText(src, openIndex) {
    let i = openIndex;
    let depth = 0;
    let topLevel = '';
    const n = src.length;

    while (i < n) {
        const ch = src[i];
        if (ch === "'" || ch === '"' || ch === '`') {
            const quote = ch;
            let lit = ch;
            i++;
            while (i < n && src[i] !== quote) {
                if (src[i] === '\\' && i + 1 < n) {
                    lit += src[i] + src[i + 1];
                    i += 2;
                } else {
                    lit += src[i++];
                }
            }
            if (i < n)
                lit += src[i++];
            if (depth === 1)
                topLevel += lit;
            continue;
        }

        if (ch === '{') {
            depth++;
            if (depth === 1)
                topLevel += ch;
            i++;
            continue;
        }

        if (ch === '}') {
            if (depth === 1) {
                topLevel += ch;
                return { topLevel, closed: true };
            }
            depth--;
            i++;
            continue;
        }

        if (depth === 1)
            topLevel += ch;
        i++;
    }

    return { topLevel, closed: false };
}

/**
 * Enforce explicit, valid, unique `GTypeName` on every `GObject.registerClass` call.
 */
function validateGObjectGTypeNames(file, noComments, seenGTypeNames, errors) {
    const registerRe = /\bGObject\s*\.\s*registerClass\s*\(/g;
    let match;
    while ((match = registerRe.exec(noComments)) !== null) {
        const line = getLineNumber(noComments, match.index);
        let idx = match.index + match[0].length;
        while (idx < noComments.length && /\s/.test(noComments[idx]))
            idx++;

        if (noComments[idx] !== '{') {
            errors.push(`${file}:${line}: GObject.registerClass(...) must pass an explicit metadata object with GTypeName`);
            continue;
        }

        const { topLevel, closed } = extractTopLevelObjectText(noComments, idx);
        if (!closed) {
            errors.push(`${file}:${line}: Unterminated metadata object in GObject.registerClass(...)`);
            continue;
        }

        const gtypeMatch = /(?:^|[{,\s])GTypeName\s*:\s*(['"])([^'"]*)\1/.exec(topLevel);
        if (!gtypeMatch) {
            errors.push(`${file}:${line}: GObject.registerClass(...) is missing an explicit GTypeName string literal`);
            continue;
        }

        const gtypeName = gtypeMatch[2];
        if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(gtypeName)) {
            errors.push(`${file}:${line}: Invalid GTypeName "${gtypeName}"`);
            continue;
        }

        const location = `${file}:${line}`;
        if (seenGTypeNames.has(gtypeName)) {
            errors.push(
                `${location}: Duplicate GTypeName "${gtypeName}" (already declared at ${seenGTypeNames.get(gtypeName)})`
            );
            continue;
        }

        seenGTypeNames.set(gtypeName, location);
    }
}

function validateMetadata(errors) {
    const metadataPath = path.join(ROOT, 'metadata.json');
    if (!fs.existsSync(metadataPath)) {
        errors.push('metadata.json is missing');
        return null;
    }

    let meta;
    try {
        meta = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
    } catch (e) {
        errors.push(`metadata.json is not valid JSON: ${e.message}`);
        return null;
    }

    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
        errors.push('metadata.json must be a JSON object');
        return null;
    }

    for (const field of ['uuid', 'name', 'description']) {
        if (typeof meta[field] !== 'string' || meta[field].trim() === '')
            errors.push(`metadata.json missing non-empty string field "${field}"`);
    }

    if ('settings-schema' in meta) {
        if (typeof meta['settings-schema'] !== 'string' || meta['settings-schema'].trim() === '') {
            errors.push('metadata.json "settings-schema" must be a non-empty string');
        } else {
            const schemaId = meta['settings-schema'];
            if (schemaId !== SCHEMA_ID) {
                errors.push(
                    `metadata.json "settings-schema" ("${schemaId}") does not match shared/schema.js SCHEMA_ID ("${SCHEMA_ID}")`
                );
            }
            const gschemaPath = path.join(ROOT, 'schemas', `${schemaId}.gschema.xml`);
            if (!fs.existsSync(gschemaPath)) {
                errors.push(`Missing GSettings XML file for "${schemaId}": schemas/${schemaId}.gschema.xml`);
            } else {
                const xml = fs.readFileSync(gschemaPath, 'utf8');
                if (!xml.includes(`id="${schemaId}"`) && !xml.includes(`id='${schemaId}'`)) {
                    errors.push(`schemas/${schemaId}.gschema.xml does not declare schema id="${schemaId}"`);
                }
            }
        }
    } else {
        errors.push('metadata.json missing "settings-schema" field');
    }

    if (!Array.isArray(meta['shell-version']) || meta['shell-version'].length === 0) {
        errors.push('metadata.json "shell-version" must be a non-empty array');
    } else {
        for (const ver of meta['shell-version']) {
            if (typeof ver !== 'string' || !/^\d+$/.test(ver) || Number(ver) < 45) {
                errors.push(
                    `metadata.json "shell-version" entry "${String(ver)}" must be an integer major version string >= 45`
                );
            }
        }
    }

    return meta;
}

function main() {
    const errors = [];
    const runtimeFiles = collectRuntimeJsFiles().sort();

    if (!runtimeFiles.includes('extension.js'))
        errors.push('Missing entrypoint extension.js');
    if (!runtimeFiles.includes('prefs.js'))
        errors.push('Missing entrypoint prefs.js');

    const graph = new Map();
    const externalImports = new Map();
    const seenGTypeNames = new Map();
    const oversizedWarnings = [];

    for (const file of runtimeFiles) {
        const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
        const lineCount = countLines(src);
        if (!FILE_SIZE_WARN_EXCLUDED.has(file) && lineCount > FILE_LINE_WARNING_THRESHOLD)
            oversizedWarnings.push({ file, lineCount });
        const { noComments, codeOnly } = scanJsSource(src);

        // 1. Relative import resolution
        const { relative, external, missing } = extractImports(file, noComments);
        graph.set(file, relative);
        externalImports.set(file, external);
        for (const m of missing)
            errors.push(`Unresolved relative import in ${m.from}: "${m.spec}" -> ${m.resolved}`);

        // 4a. Banned EGO APIs
        for (const { label, regex } of BANNED_PATTERNS) {
            const match = regex.exec(codeOnly);
            if (match) {
                const line = getLineNumber(codeOnly, match.index);
                errors.push(`Banned EGO construct "${label}" in ${file}:${line}`);
            }
        }

        // 4b. Legacy GJS `imports` detection
        const legacyRe = /(?<![.\w$])imports(?:\s*\.|\s*\[)|\b(?:const|let|var)\s+[^=;]*=\s*imports\b/g;
        let lm;
        while ((lm = legacyRe.exec(codeOnly)) !== null) {
            const line = getLineNumber(codeOnly, lm.index);
            errors.push(`Disallowed legacy "imports" usage in ${file}:${line} (${lm[0].trim()})`);
        }

        // 4c. Explicit and unique GTypeName on every GObject.registerClass
        validateGObjectGTypeNames(file, noComments, seenGTypeNames, errors);
    }

    // 2. Cycle detection & ratchet
    const { sccs, totalNodes, internalEdges } = findCyclicSccs(graph);
    if (sccs.length > CYCLE_BASELINE.maxSccs) {
        errors.push(
            `Cyclic SCC count ${sccs.length} exceeds baseline ${CYCLE_BASELINE.maxSccs}`
        );
    }
    if (totalNodes > CYCLE_BASELINE.maxNodes) {
        errors.push(
            `Nodes in cyclic SCCs (${totalNodes}) exceed baseline ${CYCLE_BASELINE.maxNodes}`
        );
    }
    if (internalEdges > CYCLE_BASELINE.maxEdges) {
        errors.push(
            `Internal edges in cyclic SCCs (${internalEdges}) exceed baseline ${CYCLE_BASELINE.maxEdges}`
        );
    }

    let protectedCycleNodes = 0;
    for (const comp of sccs) {
        for (const node of comp) {
            if (PROTECTED_PREFIXES.some(prefix => node.startsWith(prefix))) {
                protectedCycleNodes++;
                errors.push(`Protected module "${node}" participates in a dependency cycle: [${comp.join(', ')}]`);
            }
        }
    }

    // 3. EGO process isolation
    let prefsInfo = { visitedCount: 0, found: new Map() };
    if (graph.has('prefs.js')) {
        prefsInfo = collectReachableExternalImports('prefs.js', graph, externalImports);
        for (const [spec, chain] of prefsInfo.found.entries()) {
            if (PREFS_FORBIDDEN_GI.test(spec) || spec.startsWith(PREFS_FORBIDDEN_SHELL_PREFIX)) {
                errors.push(
                    `EGO isolation violation from prefs.js: forbidden import "${spec}" via ${chain.join(' -> ')}`
                );
            }
        }
    }

    let extInfo = { visitedCount: 0, found: new Map() };
    if (graph.has('extension.js')) {
        extInfo = collectReachableExternalImports('extension.js', graph, externalImports);
        for (const [spec, chain] of extInfo.found.entries()) {
            if (EXTENSION_FORBIDDEN_GI.test(spec)) {
                errors.push(
                    `EGO isolation violation from extension.js: forbidden import "${spec}" via ${chain.join(' -> ')}`
                );
            }
        }
    }

    // 4c. Ensure shared/schema.js stays pure JS (zero GI/resource imports)
    const schemaExternals = externalImports.get('shared/schema.js') || [];
    if (schemaExternals.length > 0) {
        errors.push(
            `shared/schema.js must remain pure JS with zero external imports (found: ${schemaExternals.join(', ')})`
        );
    }

    // 4d. metadata.json & GSettings schema cross-validation
    const meta = validateMetadata(errors);

    if (errors.length > 0) {
        console.error('check-graph FAILED:');
        for (const err of errors)
            console.error(`  - ${err}`);
        process.exit(1);
    }

    console.log(
        `check-graph OK: ${runtimeFiles.length} runtime JS files | ` +
        `SCCs=${sccs.length}/${CYCLE_BASELINE.maxSccs} ` +
        `(nodes=${totalNodes}/${CYCLE_BASELINE.maxNodes}, edges=${internalEdges}/${CYCLE_BASELINE.maxEdges}) | ` +
        `protected-cycles=${protectedCycleNodes} | ` +
        `prefs-graph=${prefsInfo.visitedCount} files, ext-graph=${extInfo.visitedCount} files | ` +
        `gtypes=${seenGTypeNames.size} | ` +
        `legacy-imports=0 | ` +
        `size-warnings=${oversizedWarnings.length} | ` +
        `metadata.json shell-version=[${meta['shell-version'].join(', ')}]`
    );

    if (oversizedWarnings.length > 0) {
        oversizedWarnings.sort((a, b) => b.lineCount - a.lineCount || a.file.localeCompare(b.file));
        console.warn(`[WARN] Runtime JS files over ${FILE_LINE_WARNING_THRESHOLD} lines (consider splitting by responsibility):`);
        for (const { file, lineCount } of oversizedWarnings)
            console.warn(`  - ${file}: ${lineCount} lines`);
    }
}

main();
