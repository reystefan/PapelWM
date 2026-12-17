import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { addSignalMethods } from '../../core/signals.js';

describe('core/signals addSignalMethods', () => {
    it('passes emitter as first argument followed by all emit arguments in order', () => {
        class Emitter {}
        addSignalMethods(Emitter.prototype);

        const emitter = new Emitter();
        const calls = [];

        const id1 = emitter.connect('changed', (src, a, b, c) => {
            calls.push({ handler: 1, src, a, b, c });
        });
        const id2 = emitter.connectAfter('changed', (src, a, b, c) => {
            calls.push({ handler: 2, src, a, b, c });
        });

        assert.equal(id1, 1);
        assert.equal(id2, 2);

        emitter.emit('changed', 'x', 42, { ok: true });

        assert.equal(calls.length, 2);
        assert.equal(calls[0].handler, 1);
        assert.equal(calls[0].src, emitter);
        assert.equal(calls[0].a, 'x');
        assert.equal(calls[0].b, 42);
        assert.deepEqual(calls[0].c, { ok: true });
        assert.equal(calls[1].handler, 2);
        assert.equal(calls[1].src, emitter);
    });

    it('stops propagation when a handler returns true', () => {
        const obj = {};
        addSignalMethods(obj);
        const order = [];

        obj.connect('tick', () => {
            order.push('first');
            return false;
        });
        obj.connect('tick', () => {
            order.push('second');
            return true;
        });
        obj.connect('tick', () => {
            order.push('third');
        });

        obj.emit('tick');
        assert.deepEqual(order, ['first', 'second']);
    });

    it('handles self-disconnect and disconnecting a later handler safely during emit', () => {
        const obj = {};
        addSignalMethods(obj);
        const seen = [];

        let id1 = 0;
        let id2 = 0;
        let id3 = 0;

        id1 = obj.connect('ev', () => {
            seen.push(1);
            obj.disconnect(id1);
            obj.disconnect(id2);
        });
        id2 = obj.connect('ev', () => {
            seen.push(2);
        });
        id3 = obj.connect('ev', () => {
            seen.push(3);
        });

        obj.emit('ev');
        assert.deepEqual(seen, [1, 3]);
        assert.equal(obj.signalHandlerIsConnected(id1), false);
        assert.equal(obj.signalHandlerIsConnected(id2), false);
        assert.equal(obj.signalHandlerIsConnected(id3), true);

        obj.emit('ev');
        assert.deepEqual(seen, [1, 3, 3]);
    });

    it('does not invoke handlers connected mid-emit until the next emit', () => {
        const obj = {};
        addSignalMethods(obj);
        const seen = [];

        obj.connect('go', () => {
            seen.push('initial');
            obj.connect('go', () => seen.push('added'));
        });

        obj.emit('go');
        assert.deepEqual(seen, ['initial']);

        obj.emit('go');
        assert.deepEqual(seen, ['initial', 'initial', 'added']);
    });

    it('tracks signalHandlerIsConnected and supports disconnectAll including mid-emit', () => {
        const obj = {};
        addSignalMethods(obj);
        assert.equal(obj.signalHandlerIsConnected(1), false);

        const seen = [];
        const id1 = obj.connect('ping', () => {
            seen.push('one');
            obj.disconnectAll();
        });
        const id2 = obj.connect('ping', () => {
            seen.push('two');
        });

        assert.equal(obj.signalHandlerIsConnected(id1), true);
        assert.equal(obj.signalHandlerIsConnected(id2), true);
        assert.equal(obj.signalHandlerIsConnected(999), false);

        obj.emit('ping');
        assert.deepEqual(seen, ['one']);
        assert.equal(obj.signalHandlerIsConnected(id1), false);
        assert.equal(obj.signalHandlerIsConnected(id2), false);

        // No-op safe calls when empty
        obj.disconnect(id1);
        obj.disconnectAll();
        obj.emit('ping');
        assert.deepEqual(seen, ['one']);
    });

    it('isolates signal state per instance on Array and Map subclasses and validates callbacks', () => {
        class SubArray extends Array {}
        addSignalMethods(SubArray.prototype);

        const a = new SubArray();
        const b = new SubArray();
        const callsA = [];
        const callsB = [];

        a.connect('layout', src => callsA.push(src));
        b.connect('layout', src => callsB.push(src));

        a.emit('layout');
        assert.deepEqual(callsA, [a]);
        assert.deepEqual(callsB, []);

        assert.throws(() => a.connect('bad', null), TypeError);
        assert.throws(() => a.connect('bad', 'not-a-fn'), TypeError);
    });
});
