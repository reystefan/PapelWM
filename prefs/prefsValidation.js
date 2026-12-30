/**
 * Pure formatting, parsing, validation, and search helpers for PapelWM preferences.
 *
 * Zero GI/resource imports so this module stays 100% testable in Node and GJS.
 */

export const DEFAULT_CYCLE_STEPS = Object.freeze([0.38195, 0.5, 0.61804]);
export const DEFAULT_CYCLE_STEPS_TEXT = '38.195%; 50%; 61.804%';

export const ANIMATION_SPEED_PRESETS = Object.freeze([
    Object.freeze({ id: 'slow', label: 'Slow', value: 0.65 }),
    Object.freeze({ id: 'default', label: 'Default', value: 1.0 }),
    Object.freeze({ id: 'snappy', label: 'Snappy', value: 1.4 }),
    Object.freeze({ id: 'fast', label: 'Fast', value: 2.0 }),
]);

const PERCENT_TOKEN_RE = /^(\d+(?:\.\d+)?)\s*%$/;
const PIXEL_TOKEN_RE = /^(\d+(?:\.\d+)?)\s*px$/i;
const WINPROP_WIDTH_RE = /^(\d+)\s*(%|px)$/i;
const REGEX_LITERAL_RE = /^\/(.+)\/([igmsuy]*)$/;

/**
 * Format numeric cycle steps from GSettings into semicolon-separated UI text.
 * Values <= 1 are interpreted as ratios (percentages); values > 1 as pixels.
 *
 * @param {number[]} steps
 * @returns {string}
 */
export function formatCycleSteps(steps) {
    if (!Array.isArray(steps) || steps.length === 0)
        return '';

    const validSteps = steps.filter(v => typeof v === 'number' && Number.isFinite(v) && v > 0);
    if (validSteps.length === 0)
        return '';

    const isRatio = validSteps.every(v => v <= 1);
    if (isRatio) {
        return validSteps
            .map(v => `${Number((v * 100).toFixed(4))}%`)
            .join('; ');
    }

    return validSteps
        .map(v => `${Number(v.toFixed(2))}px`)
        .join('; ');
}

/**
 * Parse and validate user-entered cycle steps (e.g. "38.195%; 50%; 61.804%" or "600px; 900px").
 * Mixing percentages and pixels is disallowed; returned values are sorted ascending.
 *
 * @param {string} text
 * @returns {{ ok: true, unit: 'percent' | 'px', values: number[] } | { ok: false, error: string }}
 */
export function parseCycleSteps(text) {
    if (typeof text !== 'string' || text.trim() === '')
        return { ok: false, error: 'Enter one or more semicolon-separated % or px values.' };

    const rawTokens = text.split(';').map(token => token.trim());
    if (rawTokens.some(token => token.length === 0))
        return { ok: false, error: 'Remove empty entries between semicolons.' };

    let sawPercent = false;
    let sawPixels = false;
    const values = [];

    for (const token of rawTokens) {
        const percentMatch = PERCENT_TOKEN_RE.exec(token);
        if (percentMatch) {
            sawPercent = true;
            const num = Number(percentMatch[1]);
            if (!Number.isFinite(num) || num <= 0 || num > 100) {
                return {
                    ok: false,
                    error: 'Percentage values must be greater than 0% and at most 100%.',
                };
            }
            values.push(Number((num / 100).toFixed(6)));
            continue;
        }

        const pixelMatch = PIXEL_TOKEN_RE.exec(token);
        if (pixelMatch) {
            sawPixels = true;
            const num = Number(pixelMatch[1]);
            // Values <= 1 are reserved for ratio representation in GSettings.
            if (!Number.isFinite(num) || num <= 1) {
                return {
                    ok: false,
                    error: 'Pixel values must be greater than 1px.',
                };
            }
            values.push(Number(num.toFixed(2)));
            continue;
        }

        return {
            ok: false,
            error: 'Use semicolon-separated numbers ending in % or px.',
        };
    }

    if (sawPercent && sawPixels) {
        return {
            ok: false,
            error: 'Cannot mix percentage (%) and pixel (px) values.',
        };
    }

    values.sort((a, b) => a - b);
    return {
        ok: true,
        unit: sawPercent ? 'percent' : 'px',
        values,
    };
}

/**
 * Parse and validate a winprop `preferredWidth` field (empty, "50%", or "800px").
 * Uses integer values matching `shared/settings.js:defwinprop`.
 *
 * @param {string | null | undefined} text
 * @returns {{ ok: true, empty: boolean, value: string | null, numeric?: number, unit?: '%' | 'px' } | { ok: false, error: string }}
 */
export function parseWinpropPreferredWidth(text) {
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (trimmed === '')
        return { ok: true, empty: true, value: null };

    const match = WINPROP_WIDTH_RE.exec(trimmed);
    if (!match) {
        return {
            ok: false,
            error: 'Use an integer ending in % (1–100%) or px (e.g. 50% or 800px).',
        };
    }

    const numeric = Number(match[1]);
    const unit = match[2].toLowerCase() === 'px' ? 'px' : '%';
    if (!Number.isFinite(numeric) || numeric <= 0) {
        return {
            ok: false,
            error: 'Preferred width must be greater than 0.',
        };
    }

    if (unit === '%' && numeric > 100) {
        return {
            ok: false,
            error: 'Percentage width cannot exceed 100%.',
        };
    }

    return {
        ok: true,
        empty: false,
        value: `${numeric}${unit}`,
        numeric,
        unit,
    };
}

/**
 * Validate a winprop `wm_class` or `title` pattern (plain string or `/regex/flags`).
 *
 * @param {string | null | undefined} text
 * @returns {{ ok: true, isRegex: boolean } | { ok: false, error: string }}
 */
export function validateWinpropPattern(text) {
    const value = typeof text === 'string' ? text : '';
    const match = REGEX_LITERAL_RE.exec(value);
    if (!match)
        return { ok: true, isRegex: false };

    try {
        // Validate user-entered regex syntax before saving to GSettings.
        // eslint-disable-next-line no-new
        new RegExp(match[1], match[2]);
        return { ok: true, isRegex: true };
    } catch (error) {
        return {
            ok: false,
            error: error instanceof Error ? error.message : 'Invalid regular expression.',
        };
    }
}

/**
 * Check whether a winprop rule defines at least a `wm_class` or a `title`.
 *
 * @param {{ wm_class?: string, title?: string } | null | undefined} winprop
 * @returns {boolean}
 */
export function hasWinpropMatcher(winprop) {
    if (!winprop || typeof winprop !== 'object')
        return false;
    const wmClass = typeof winprop.wm_class === 'string' ? winprop.wm_class.trim() : '';
    const title = typeof winprop.title === 'string' ? winprop.title.trim() : '';
    return wmClass.length > 0 || title.length > 0;
}

/**
 * Derive a display title for a winprop row.
 *
 * @param {{ wm_class?: string, title?: string } | null | undefined} winprop
 * @returns {string}
 */
export function formatWinpropTitle(winprop) {
    if (winprop && typeof winprop.wm_class === 'string' && winprop.wm_class.trim() !== '')
        return winprop.wm_class.trim();
    if (winprop && typeof winprop.title === 'string' && winprop.title.trim() !== '')
        return winprop.title.trim();
    return 'New Rule';
}

/**
 * Build a concise summary subtitle listing all active properties of a winprop rule.
 *
 * @param {{
 *   scratch_layer?: boolean,
 *   preferredWidth?: string,
 *   spaceIndex?: number,
 *   focus?: boolean,
 * } | null | undefined} winprop
 * @param {string[]} [workspaces]
 * @returns {string}
 */
export function formatWinpropSubtitle(winprop, workspaces = []) {
    if (!winprop || typeof winprop !== 'object')
        return 'No properties set';

    if (winprop.scratch_layer)
        return 'Scratch Layer';

    const parts = [];
    if (typeof winprop.preferredWidth === 'string' && winprop.preferredWidth.trim() !== '')
        parts.push(winprop.preferredWidth.trim());

    const hasTargetWorkspace =
        typeof winprop.spaceIndex === 'number' &&
        Number.isInteger(winprop.spaceIndex) &&
        winprop.spaceIndex >= 0;
    if (hasTargetWorkspace) {
        const wsName = Array.isArray(workspaces) ? workspaces[winprop.spaceIndex] : '';
        parts.push(wsName && wsName.trim() !== '' ? wsName.trim() : `Workspace ${winprop.spaceIndex + 1}`);

        if (winprop.focus === true)
            parts.push('Focus');
        else if (winprop.focus === false)
            parts.push('No Focus');
    }

    return parts.length > 0 ? parts.join(' · ') : 'No properties set';
}

/**
 * Deterministic comparator for sorting winprop rules in Preferences.
 *
 * @param {{ wm_class?: string, title?: string }} a
 * @param {{ wm_class?: string, title?: string }} b
 * @returns {number}
 */
export function compareWinprops(a, b) {
    const keyOf = wp => {
        const raw = (wp && (wp.wm_class || wp.title)) || '';
        return String(raw).replaceAll('/', '');
    };
    return keyOf(a).localeCompare(keyOf(b));
}

/**
 * Find the matching animation-speed preset id for a numeric speed, or null if custom.
 *
 * @param {number} speed
 * @param {number} [tolerance]
 * @returns {string | null}
 */
export function matchAnimationSpeedPreset(speed, tolerance = 0.005) {
    if (typeof speed !== 'number' || !Number.isFinite(speed))
        return null;

    for (const preset of ANIMATION_SPEED_PRESETS) {
        if (Math.abs(preset.value - speed) <= tolerance)
            return preset.id;
    }
    return null;
}

/**
 * Split and normalize a preferences search query into lowercase terms.
 *
 * @param {string | null | undefined} query
 * @returns {string[]}
 */
export function normalizeSearchQuery(query) {
    if (typeof query !== 'string')
        return [];
    return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * Filter and rank registered preferences search entries against a user query.
 * Every whitespace-separated query term must match at least one indexed field.
 *
 * @template {{
 *   pageId: string,
 *   pageTitle?: string,
 *   groupTitle?: string,
 *   title?: string,
 *   subtitle?: string,
 *   keywords?: string[] | string,
 * }} T
 * @param {T[]} entries
 * @param {string} query
 * @returns {T[]}
 */
export function filterSearchEntries(entries, query) {
    const terms = normalizeSearchQuery(query);
    if (terms.length === 0 || !Array.isArray(entries) || entries.length === 0)
        return [];

    const scored = [];
    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const title = (entry.title || '').toLowerCase();
        const subtitle = (entry.subtitle || '').toLowerCase();
        const groupTitle = (entry.groupTitle || '').toLowerCase();
        const pageTitle = (entry.pageTitle || '').toLowerCase();
        const keywords = Array.isArray(entry.keywords)
            ? entry.keywords.join(' ').toLowerCase()
            : (entry.keywords || '').toLowerCase();

        let score = 0;
        let matchedAll = true;
        for (const term of terms) {
            if (title.startsWith(term)) {
                score += 100;
            } else if (title.includes(term)) {
                score += 60;
            } else if (keywords.includes(term)) {
                score += 40;
            } else if (subtitle.includes(term)) {
                score += 30;
            } else if (groupTitle.includes(term) || pageTitle.includes(term)) {
                score += 15;
            } else {
                matchedAll = false;
                break;
            }
        }

        if (matchedAll)
            scored.push({ entry, score, index: i });
    }

    scored.sort((a, b) => (b.score - a.score) || (a.index - b.index));
    return scored.map(item => item.entry);
}
