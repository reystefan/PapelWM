import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    matchesOverviewCardSpace,
    resolveOverviewCardBackgroundSource,
    selectOverviewCardBackground,
} from '../../overview/overviewBackgroundMath.js';

describe('overview/overviewBackgroundMath', () => {
    it('resolves card background source priority across workspace, monitor, and native fallbacks', () => {
        assert.equal(resolveOverviewCardBackgroundSource({
            hasMetaWorkspace: true,
            hasWorkspaceSpaceBg: true,
            hasMonitorActiveSpaceBg: true,
        }), 'workspace-space');

        assert.equal(resolveOverviewCardBackgroundSource({
            hasMetaWorkspace: true,
            hasWorkspaceSpaceBg: true,
            hasMonitorActiveSpaceBg: false,
        }), 'workspace-space');

        assert.equal(resolveOverviewCardBackgroundSource({
            hasMetaWorkspace: true,
            hasWorkspaceSpaceBg: false,
            hasMonitorActiveSpaceBg: true,
        }), 'monitor-active-space');

        assert.equal(resolveOverviewCardBackgroundSource({
            hasMetaWorkspace: true,
            hasWorkspaceSpaceBg: false,
            hasMonitorActiveSpaceBg: false,
        }), 'native');

        // ExtraWorkspaceView (metaWorkspace === null)
        assert.equal(resolveOverviewCardBackgroundSource({
            hasMetaWorkspace: false,
            hasWorkspaceSpaceBg: true,
            hasMonitorActiveSpaceBg: true,
        }), 'monitor-active-space');

        assert.equal(resolveOverviewCardBackgroundSource({
            hasMetaWorkspace: false,
            hasWorkspaceSpaceBg: true,
            hasMonitorActiveSpaceBg: false,
        }), 'native');

        assert.equal(resolveOverviewCardBackgroundSource(null), 'native');
        assert.equal(resolveOverviewCardBackgroundSource(undefined), 'native');
    });

    it('selects the exact Meta.Background object for standard, placeholder, multi-monitor, and extra cards', () => {
        const ws0 = { id: 'ws-0' };
        const ws1 = { id: 'ws-1' };
        const bgA = { id: 'bg-a' };
        const bgB = { id: 'bg-b' };

        // Standard workspace card always prefers its own Space background even if monitor shows another Space
        assert.equal(selectOverviewCardBackground({
            metaWorkspace: ws1,
            workspaceSpaceBg: bgB,
            monitorActiveSpaceBg: bgA,
        }), bgB);

        // Placeholder workspace before its Space finishes creating metaBackground falls back to monitor active Space
        assert.equal(selectOverviewCardBackground({
            metaWorkspace: ws1,
            workspaceSpaceBg: null,
            monitorActiveSpaceBg: bgA,
        }), bgA);

        // Placeholder workspace with no Space background anywhere falls back to native GNOME (null)
        assert.equal(selectOverviewCardBackground({
            metaWorkspace: ws0,
            workspaceSpaceBg: null,
            monitorActiveSpaceBg: null,
        }), null);

        // ExtraWorkspaceView (metaWorkspace === null) uses the monitor's active Space background if present
        assert.equal(selectOverviewCardBackground({
            metaWorkspace: null,
            workspaceSpaceBg: bgB,
            monitorActiveSpaceBg: bgA,
        }), bgA);

        // ExtraWorkspaceView on a monitor with no mapped Space keeps native GNOME background
        assert.equal(selectOverviewCardBackground({
            metaWorkspace: null,
            workspaceSpaceBg: bgB,
            monitorActiveSpaceBg: null,
        }), null);

        assert.equal(selectOverviewCardBackground(), null);
        assert.equal(selectOverviewCardBackground({}), null);
    });

    it('matches Overview cards affected by a Space background change across single and multi-monitor', () => {
        const ws0 = { id: 'ws-0' };
        const ws1 = { id: 'ws-1' };

        // Cards bound to a Meta.Workspace match strictly by workspace identity (even on another monitor's view)
        assert.equal(matchesOverviewCardSpace(
            { metaWorkspace: ws0, monitorIndex: 0 },
            { workspace: ws0, monitorIndex: 0 }
        ), true);
        assert.equal(matchesOverviewCardSpace(
            { metaWorkspace: ws0, monitorIndex: 1 },
            { workspace: ws0, monitorIndex: 0 }
        ), true);
        assert.equal(matchesOverviewCardSpace(
            { metaWorkspace: ws1, monitorIndex: 0 },
            { workspace: ws0, monitorIndex: 0 }
        ), false);

        // ExtraWorkspaceView (metaWorkspace === null) matches by monitorIndex
        assert.equal(matchesOverviewCardSpace(
            { metaWorkspace: null, monitorIndex: 1 },
            { workspace: ws1, monitorIndex: 1 }
        ), true);
        assert.equal(matchesOverviewCardSpace(
            { metaWorkspace: null, monitorIndex: 1 },
            { workspace: ws0, monitorIndex: 0 }
        ), false);
        assert.equal(matchesOverviewCardSpace(
            { metaWorkspace: null, monitorIndex: 1 },
            { workspace: ws1, monitorIndex: null }
        ), false);

        assert.equal(matchesOverviewCardSpace(null, { workspace: ws0, monitorIndex: 0 }), false);
        assert.equal(matchesOverviewCardSpace({ metaWorkspace: ws0, monitorIndex: 0 }, null), false);
        assert.equal(matchesOverviewCardSpace(
            { metaWorkspace: ws0, monitorIndex: 0 },
            { workspace: null, monitorIndex: 0 }
        ), false);
    });
});
