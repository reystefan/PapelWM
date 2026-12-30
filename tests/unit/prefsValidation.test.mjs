import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    ANIMATION_SPEED_PRESETS,
    DEFAULT_CYCLE_STEPS,
    DEFAULT_CYCLE_STEPS_TEXT,
    compareWinprops,
    filterSearchEntries,
    formatCycleSteps,
    formatWinpropSubtitle,
    formatWinpropTitle,
    hasWinpropMatcher,
    matchAnimationSpeedPreset,
    normalizeSearchQuery,
    parseCycleSteps,
    parseWinpropPreferredWidth,
    validateWinpropPattern,
} from '../../prefs/prefsValidation.js';

describe('prefs/prefsValidation — cycle steps', () => {
    it('formats default ratio steps cleanly without float artifacts', () => {
        assert.equal(formatCycleSteps(DEFAULT_CYCLE_STEPS), DEFAULT_CYCLE_STEPS_TEXT);
        assert.equal(formatCycleSteps([0.29, 0.5, 0.7]), '29%; 50%; 70%');
    });

    it('formats pixel steps cleanly', () => {
        assert.equal(formatCycleSteps([600, 900, 1200]), '600px; 900px; 1200px');
        assert.equal(formatCycleSteps([640.5, 1024]), '640.5px; 1024px');
    });

    it('returns empty string for empty or invalid step arrays', () => {
        assert.equal(formatCycleSteps([]), '');
        assert.equal(formatCycleSteps([NaN, -5, 0]), '');
        assert.equal(formatCycleSteps(null), '');
    });

    it('parses percentage steps and sorts ascending', () => {
        const res = parseCycleSteps('61.804%; 38.195%; 50%');
        assert.equal(res.ok, true);
        assert.equal(res.unit, 'percent');
        assert.deepEqual(res.values, [0.38195, 0.5, 0.61804]);
    });

    it('parses pixel steps case-insensitively and sorts ascending', () => {
        const res = parseCycleSteps('1200PX; 600 px; 900px');
        assert.equal(res.ok, true);
        assert.equal(res.unit, 'px');
        assert.deepEqual(res.values, [600, 900, 1200]);
    });

    it('rejects mixed % and px values', () => {
        const res = parseCycleSteps('50%; 800px');
        assert.equal(res.ok, false);
        assert.match(res.error, /mix/i);
    });

    it('rejects out-of-range percentages, tiny pixel values, and malformed tokens', () => {
        assert.equal(parseCycleSteps('').ok, false);
        assert.equal(parseCycleSteps('   ').ok, false);
        assert.equal(parseCycleSteps('50%; ').ok, false);
        assert.equal(parseCycleSteps('50%; ; 75%').ok, false);
        assert.equal(parseCycleSteps('0%').ok, false);
        assert.equal(parseCycleSteps('105%').ok, false);
        assert.equal(parseCycleSteps('1px').ok, false);
        assert.equal(parseCycleSteps('0px').ok, false);
        assert.equal(parseCycleSteps('50abc%').ok, false);
        assert.equal(parseCycleSteps('50').ok, false);
    });
});

describe('prefs/prefsValidation — winprops', () => {
    it('accepts empty preferredWidth', () => {
        assert.deepEqual(parseWinpropPreferredWidth(''), { ok: true, empty: true, value: null });
        assert.deepEqual(parseWinpropPreferredWidth('   '), { ok: true, empty: true, value: null });
        assert.deepEqual(parseWinpropPreferredWidth(null), { ok: true, empty: true, value: null });
    });

    it('validates integer % and px preferredWidth values', () => {
        assert.deepEqual(parseWinpropPreferredWidth('50%'), {
            ok: true,
            empty: false,
            value: '50%',
            numeric: 50,
            unit: '%',
        });
        assert.deepEqual(parseWinpropPreferredWidth(' 800 PX '), {
            ok: true,
            empty: false,
            value: '800px',
            numeric: 800,
            unit: 'px',
        });
        assert.equal(parseWinpropPreferredWidth('100%').ok, true);
    });

    it('rejects invalid preferredWidth formats and bounds', () => {
        assert.equal(parseWinpropPreferredWidth('0%').ok, false);
        assert.equal(parseWinpropPreferredWidth('101%').ok, false);
        assert.equal(parseWinpropPreferredWidth('0px').ok, false);
        assert.equal(parseWinpropPreferredWidth('50.5%').ok, false);
        assert.equal(parseWinpropPreferredWidth('500').ok, false);
        assert.equal(parseWinpropPreferredWidth('abcpx').ok, false);
    });

    it('validates plain and regex winprop patterns', () => {
        assert.deepEqual(validateWinpropPattern('org.gnome.Nautilus'), { ok: true, isRegex: false });
        assert.deepEqual(validateWinpropPattern('/firefox|zen/i'), { ok: true, isRegex: true });
        assert.equal(validateWinpropPattern('/[unterminated/i').ok, false);
    });

    it('checks matcher presence and derives title', () => {
        assert.equal(hasWinpropMatcher({}), false);
        assert.equal(hasWinpropMatcher({ wm_class: '  ', title: '' }), false);
        assert.equal(hasWinpropMatcher({ wm_class: 'Alacritty' }), true);
        assert.equal(hasWinpropMatcher({ title: 'Picture-in-Picture' }), true);

        assert.equal(formatWinpropTitle({ wm_class: 'Alacritty', title: 'Shell' }), 'Alacritty');
        assert.equal(formatWinpropTitle({ title: 'Picture-in-Picture' }), 'Picture-in-Picture');
        assert.equal(formatWinpropTitle({}), 'New Rule');
    });

    it('formats active winprop subtitle summary matching runtime behavior', () => {
        assert.equal(
            formatWinpropSubtitle({ scratch_layer: true, focus: true }),
            'Scratch Layer'
        );
        assert.equal(
            formatWinpropSubtitle({ scratch_layer: true, preferredWidth: '50%', spaceIndex: 0, focus: false }, ['Main']),
            'Scratch Layer'
        );
        assert.equal(
            formatWinpropSubtitle({ preferredWidth: '50%', spaceIndex: 1 }),
            '50% · Workspace 2'
        );
        assert.equal(
            formatWinpropSubtitle({ preferredWidth: '800px', spaceIndex: 1, focus: false }, ['Main', 'Code']),
            '800px · Code · No Focus'
        );
        assert.equal(
            formatWinpropSubtitle({ spaceIndex: 0, focus: true }, ['Main']),
            'Main · Focus'
        );
        assert.equal(
            formatWinpropSubtitle({ scratch_layer: false, spaceIndex: 0 }, ['Main']),
            'Main'
        );
        assert.equal(
            formatWinpropSubtitle({ preferredWidth: '50%', focus: true }),
            '50%'
        );
        assert.equal(
            formatWinpropSubtitle({ focus: false }),
            'No properties set'
        );
        assert.equal(formatWinpropSubtitle({}), 'No properties set');
    });

    it('sorts winprops ignoring regex slashes', () => {
        const list = [
            { wm_class: '/zen/i' },
            { title: 'Alpha' },
            { wm_class: 'firefox' },
        ];
        list.sort(compareWinprops);
        assert.deepEqual(list.map(formatWinpropTitle), ['Alpha', 'firefox', '/zen/i']);
    });
});

describe('prefs/prefsValidation — animation speed presets & search', () => {
    it('matches animation speed presets within tolerance', () => {
        assert.equal(ANIMATION_SPEED_PRESETS.length, 4);
        assert.equal(matchAnimationSpeedPreset(0.65), 'slow');
        assert.equal(matchAnimationSpeedPreset(1.0), 'default');
        assert.equal(matchAnimationSpeedPreset(1.402), 'snappy');
        assert.equal(matchAnimationSpeedPreset(2.0), 'fast');
        assert.equal(matchAnimationSpeedPreset(1.25), null);
        assert.equal(matchAnimationSpeedPreset(NaN), null);
    });

    it('normalizes search queries into lowercase terms', () => {
        assert.deepEqual(normalizeSearchQuery('  Blur   My  Shell '), ['blur', 'my', 'shell']);
        assert.deepEqual(normalizeSearchQuery('   '), []);
        assert.deepEqual(normalizeSearchQuery(null), []);
    });

    it('filters and ranks global search entries across title, keywords, subtitle, group, and page', () => {
        const entries = [
            {
                pageId: 'interface',
                pageTitle: 'Interface',
                groupTitle: 'Compatibility',
                title: 'Blur my Shell Compatibility',
                subtitle: 'Keep blurred windows visible during animations',
                keywords: ['blur', 'bms', 'xray'],
            },
            {
                pageId: 'tiling',
                pageTitle: 'Tiling',
                groupTitle: 'Animations',
                title: 'Animation Speed',
                subtitle: 'Controls spring and transition speed',
                keywords: ['spring', 'niri', 'velocity'],
            },
            {
                pageId: 'tiling',
                pageTitle: 'Tiling',
                groupTitle: 'Margins & Gaps',
                title: 'Window Gap',
                subtitle: 'Space between adjacent tiled windows',
                keywords: ['spacing', 'margin'],
            },
        ];

        assert.deepEqual(filterSearchEntries(entries, ''), []);

        const animResults = filterSearchEntries(entries, 'anim');
        assert.equal(animResults.length, 2);
        // Title prefix match ("Animation Speed") outranks subtitle match ("...during animations").
        assert.equal(animResults[0].title, 'Animation Speed');
        assert.equal(animResults[1].title, 'Blur my Shell Compatibility');

        const multiTerm = filterSearchEntries(entries, 'bms compat');
        assert.equal(multiTerm.length, 1);
        assert.equal(multiTerm[0].pageId, 'interface');

        assert.deepEqual(filterSearchEntries(entries, 'nonexistent'), []);
    });
});
