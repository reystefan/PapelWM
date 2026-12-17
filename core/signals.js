/**
 * Pure ESModule implementation of GJS-compatible `addSignalMethods(proto)`.
 * Needed in GNOME Shell 51+ because `misc/signals.js` only exports
 * `EventEmitter`, which `Array`/`Map` subclasses cannot extend.
 */

function connect(name, callback) {
    if (typeof callback !== 'function')
        throw new TypeError('Signal callback must be a function');
    if (!this._signalConnections) {
        this._signalConnections = [];
        this._nextSignalId = 1;
    }
    const id = this._nextSignalId++;
    this._signalConnections.push({ id, name, callback, disconnected: false });
    return id;
}

function disconnect(id) {
    if (!this._signalConnections)
        return;
    const idx = this._signalConnections.findIndex(conn => conn.id === id);
    if (idx === -1)
        return;
    this._signalConnections[idx].disconnected = true;
    this._signalConnections.splice(idx, 1);
}

function disconnectAll() {
    if (!this._signalConnections)
        return;
    for (const conn of this._signalConnections)
        conn.disconnected = true;
    this._signalConnections.length = 0;
}

function signalHandlerIsConnected(id) {
    if (!this._signalConnections)
        return false;
    return this._signalConnections.some(conn => conn.id === id && !conn.disconnected);
}

function emit(name, ...args) {
    if (!this._signalConnections)
        return;
    const handlers = this._signalConnections.filter(conn => conn.name === name);
    for (const handler of handlers) {
        if (handler.disconnected)
            continue;
        if (handler.callback.apply(null, [this, ...args]) === true)
            break;
    }
}

/**
 * Attach GJS-compatible signal methods (`connect`, `connectAfter`,
 * `disconnect`, `disconnectAll`, `emit`, `signalHandlerIsConnected`) to `proto`.
 * @param {object} proto
 */
export function addSignalMethods(proto) {
    proto.connect = connect;
    proto.connectAfter = connect;
    proto.disconnect = disconnect;
    proto.disconnectAll = disconnectAll;
    proto.emit = emit;
    proto.signalHandlerIsConnected = signalHandlerIsConnected;
}
