import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import * as OverrideRegistry from '../../shell/overrideRegistry.js';

describe('shell/overrideRegistry.js', () => {
    afterEach(() => {
        OverrideRegistry.disable();
    });

    it('registers, enables, retrieves saved values, and restores prototype & property overrides', () => {
        class Target {
            greet() {
                return 'orig';
            }
        }
        const tracker = { enabled: true };
        const originalGreet = Target.prototype.greet;

        OverrideRegistry.enable();
        OverrideRegistry.registerOverridePrototype(Target, 'greet', function () {
            return `${OverrideRegistry.getSavedPrototype(Target, 'greet').call(this)}+patched`;
        }, 'patches');
        OverrideRegistry.registerOverrideProp(tracker, 'enabled', false, false, 'patches');

        // Not applied yet until enableOverrides / enableOverride
        assert.equal(new Target().greet(), 'orig');
        assert.equal(tracker.enabled, true);

        OverrideRegistry.enableOverrides();
        assert.equal(new Target().greet(), 'orig+patched');
        assert.equal(tracker.enabled, false);
        assert.equal(OverrideRegistry.getSavedPrototype(Target, 'greet'), originalGreet);
        assert.equal(OverrideRegistry.getSavedProp(tracker, 'enabled'), true);

        OverrideRegistry.disableOverride(tracker, 'enabled');
        assert.equal(tracker.enabled, true);

        OverrideRegistry.enableOverride(tracker, 'enabled');
        assert.equal(tracker.enabled, false);

        OverrideRegistry.disable();
        assert.equal(Target.prototype.greet, originalGreet);
        assert.equal(tracker.enabled, true);
        assert.equal(OverrideRegistry.getSavedPrototype(Target, 'greet'), undefined);
    });

    it('unregisters scopes independently without disturbing other scopes', () => {
        class Widget {
            a() { return 'a0'; }
            b() { return 'b0'; }
        }
        const origA = Widget.prototype.a;
        const origB = Widget.prototype.b;

        OverrideRegistry.enable();
        OverrideRegistry.registerOverridePrototype(Widget, 'a', () => 'a1', 'patches');
        OverrideRegistry.registerOverridePrototype(Widget, 'b', () => 'b1', 'overview-dnd');
        OverrideRegistry.enableOverrides();

        assert.equal(new Widget().a(), 'a1');
        assert.equal(new Widget().b(), 'b1');

        OverrideRegistry.unregisterScope('overview-dnd');
        assert.equal(Widget.prototype.b, origB);
        assert.equal(OverrideRegistry.getSavedPrototype(Widget, 'b'), undefined);
        assert.equal(new Widget().a(), 'a1');
        assert.equal(OverrideRegistry.getSavedPrototype(Widget, 'a'), origA);

        OverrideRegistry.unregisterScope('patches');
        assert.equal(Widget.prototype.a, origA);
        assert.equal(OverrideRegistry.getSavedPrototype(Widget, 'a'), undefined);
    });

    it('preserves the original saved value when re-registering an already registered property', () => {
        const obj = { value: 1 };
        OverrideRegistry.enable();

        OverrideRegistry.registerOverrideProp(obj, 'value', 2, true, 's1');
        OverrideRegistry.enableOverride(obj, 'value');
        assert.equal(obj.value, 2);

        OverrideRegistry.registerOverrideProp(obj, 'value', 3, true, 's1');
        OverrideRegistry.enableOverride(obj, 'value');
        assert.equal(obj.value, 3);
        assert.equal(OverrideRegistry.getSavedProp(obj, 'value'), 1);

        OverrideRegistry.unregisterOverride(obj, 'value');
        assert.equal(obj.value, 1);
    });
});
