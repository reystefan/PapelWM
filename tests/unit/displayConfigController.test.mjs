import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    DEFAULT_DISPLAY_CONFIG_DEBOUNCE_MS,
    createDisplayConfigController,
} from '../../core/displayConfigController.js';

function createFakeTimers() {
    let nextId = 1;
    const timers = new Map();
    const cleared = [];

    return {
        timers,
        cleared,
        scheduleTimer(delayMs, callback) {
            const id = nextId++;
            timers.set(id, { delayMs, callback });
            return id;
        },
        clearTimer(id) {
            cleared.push(id);
            timers.delete(id);
        },
        flushNext() {
            const first = timers.entries().next();
            if (first.done)
                return false;
            const [id, entry] = first.value;
            timers.delete(id);
            entry.callback();
            return true;
        },
    };
}

describe('core/displayConfigController', () => {
    it('exports default debounce constant', () => {
        assert.equal(DEFAULT_DISPLAY_CONFIG_DEBOUNCE_MS, 50);
    });

    it('debounces burst requests and invokes only the latest callback', () => {
        const fake = createFakeTimers();
        const dispatches = [];
        const callbacks = [];

        const controller = createDisplayConfigController({
            scheduleTimer: fake.scheduleTimer,
            clearTimer: fake.clearTimer,
            dispatchRequest(token, done) {
                dispatches.push({ token, done });
                return () => {};
            },
        });

        for (let i = 1; i <= 5; i++)
            controller.request(() => callbacks.push(i));

        assert.equal(dispatches.length, 0);
        assert.equal(fake.timers.size, 1);
        assert.equal(fake.cleared.length, 4);

        fake.flushNext();
        assert.equal(dispatches.length, 1);
        assert.equal(dispatches[0].token, 5);
        assert.equal(controller.getGeneration(), 5);

        dispatches[0].done({ ok: true, cancelled: false, error: null });
        assert.deepEqual(callbacks, [5]);
    });

    it('dispatches synchronously when immediate: true', () => {
        const fake = createFakeTimers();
        const dispatches = [];
        let called = 0;

        const controller = createDisplayConfigController({
            scheduleTimer: fake.scheduleTimer,
            clearTimer: fake.clearTimer,
            dispatchRequest(token, done) {
                dispatches.push({ token, done });
                return () => {};
            },
        });

        const token = controller.request(() => { called += 1; }, { immediate: true });
        assert.equal(token, 1);
        assert.equal(fake.timers.size, 0);
        assert.equal(dispatches.length, 1);

        dispatches[0].done({ ok: true, cancelled: false, error: null });
        assert.equal(called, 1);
    });

    it('cancels in-flight request on newer request and drops out-of-order responses', () => {
        const fake = createFakeTimers();
        const dispatches = [];
        const cancels = [];
        const callbacks = [];
        const errors = [];

        const controller = createDisplayConfigController({
            scheduleTimer: fake.scheduleTimer,
            clearTimer: fake.clearTimer,
            dispatchRequest(token, done) {
                dispatches.push({ token, done });
                return () => cancels.push(token);
            },
            onError: err => errors.push(err),
        });

        controller.request(() => callbacks.push('first'), { immediate: true });
        controller.request(() => callbacks.push('second'), { immediate: true });

        assert.deepEqual(cancels, [1]);
        assert.equal(dispatches.length, 2);

        // Stale response arrives late without cancelled flag
        dispatches[0].done({ ok: true, cancelled: false, error: null });
        dispatches[0].done({ ok: false, cancelled: false, error: new Error('stale') });
        assert.deepEqual(callbacks, []);
        assert.deepEqual(errors, []);

        // Latest response succeeds
        dispatches[1].done({ ok: true, cancelled: false, error: null });
        assert.deepEqual(callbacks, ['second']);
    });

    it('cancelAll() clears pending debounce timer with zero dispatches', () => {
        const fake = createFakeTimers();
        let dispatchCount = 0;
        let callbackCount = 0;

        const controller = createDisplayConfigController({
            scheduleTimer: fake.scheduleTimer,
            clearTimer: fake.clearTimer,
            dispatchRequest() {
                dispatchCount += 1;
                return () => {};
            },
        });

        controller.request(() => { callbackCount += 1; });
        assert.equal(fake.timers.size, 1);

        controller.cancelAll();
        assert.equal(fake.timers.size, 0);
        assert.equal(fake.cleared.length, 1);
        assert.equal(dispatchCount, 0);
        assert.equal(callbackCount, 0);
    });

    it('cancelAll() cancels in-flight request and ignores even synchronous cancel callbacks', () => {
        const fake = createFakeTimers();
        let cancelCalled = 0;
        let callbackCount = 0;
        const errors = [];

        const controller = createDisplayConfigController({
            scheduleTimer: fake.scheduleTimer,
            clearTimer: fake.clearTimer,
            dispatchRequest(_token, done) {
                return () => {
                    cancelCalled += 1;
                    // Simulate a backend invoking done synchronously during cancel()
                    done({ ok: false, cancelled: false, error: new Error('sync during cancel') });
                };
            },
            onError: err => errors.push(err),
        });

        controller.request(() => { callbackCount += 1; }, { immediate: true });
        controller.cancelAll();

        assert.equal(cancelCalled, 1);
        assert.equal(callbackCount, 0);
        assert.deepEqual(errors, []);
    });

    it('reports non-cancelled errors and still runs callback, while silencing cancelled errors', () => {
        const fake = createFakeTimers();
        const dispatches = [];
        const callbacks = [];
        const errors = [];

        const controller = createDisplayConfigController({
            scheduleTimer: fake.scheduleTimer,
            clearTimer: fake.clearTimer,
            dispatchRequest(token, done) {
                dispatches.push({ token, done });
                return () => {};
            },
            onError: err => errors.push(err),
        });

        controller.request(() => callbacks.push('err-cb'), { immediate: true });
        const boom = new Error('dbus boom');
        dispatches[0].done({ ok: false, cancelled: false, error: boom });
        assert.deepEqual(errors, [boom]);
        assert.deepEqual(callbacks, ['err-cb']);

        controller.request(() => callbacks.push('cancel-cb'), { immediate: true });
        dispatches[1].done({ ok: false, cancelled: true, error: new Error('cancelled') });
        assert.equal(errors.length, 1);
        assert.deepEqual(callbacks, ['err-cb']);
    });
});
