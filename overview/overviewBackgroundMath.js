/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

/**
 * Pure background selection helpers for Overview workspace cards
 * (zero GI or GNOME Shell imports).
 */

/**
 * Decide which background source an Overview workspace card should display.
 * @param {{
 *   hasMetaWorkspace: boolean,
 *   hasWorkspaceSpaceBg: boolean,
 *   hasMonitorActiveSpaceBg: boolean,
 * }} state
 * @returns {'workspace-space' | 'monitor-active-space' | 'native'}
 */
export function resolveOverviewCardBackgroundSource(state) {
    if (!state || typeof state !== 'object')
        return 'native';

    if (state.hasMetaWorkspace) {
        if (state.hasWorkspaceSpaceBg)
            return 'workspace-space';
        if (state.hasMonitorActiveSpaceBg)
            return 'monitor-active-space';
        return 'native';
    }

    return state.hasMonitorActiveSpaceBg ? 'monitor-active-space' : 'native';
}

/**
 * Select the target Meta.Background for an Overview card, or `null` when
 * the card should keep GNOME Shell's native desktop background.
 * @param {{
 *   metaWorkspace: object | null | undefined,
 *   workspaceSpaceBg: object | null | undefined,
 *   monitorActiveSpaceBg: object | null | undefined,
 * }} params
 * @returns {object | null}
 */
export function selectOverviewCardBackground({
    metaWorkspace = null,
    workspaceSpaceBg = null,
    monitorActiveSpaceBg = null,
} = {}) {
    const source = resolveOverviewCardBackgroundSource({
        hasMetaWorkspace: Boolean(metaWorkspace),
        hasWorkspaceSpaceBg: Boolean(workspaceSpaceBg),
        hasMonitorActiveSpaceBg: Boolean(monitorActiveSpaceBg),
    });

    if (source === 'workspace-space')
        return workspaceSpaceBg;
    if (source === 'monitor-active-space')
        return monitorActiveSpaceBg;
    return null;
}

/**
 * Return whether an Overview card is affected by background changes on `space`.
 * @param {{ metaWorkspace: object | null | undefined, monitorIndex: number }} card
 * @param {{ workspace: object | null | undefined, monitorIndex: number | null | undefined }} space
 * @returns {boolean}
 */
export function matchesOverviewCardSpace(card, space) {
    if (!card || !space)
        return false;
    if (card.metaWorkspace)
        return Boolean(space.workspace && card.metaWorkspace === space.workspace);
    return typeof space.monitorIndex === 'number' &&
        Number.isInteger(space.monitorIndex) &&
        card.monitorIndex === space.monitorIndex;
}
