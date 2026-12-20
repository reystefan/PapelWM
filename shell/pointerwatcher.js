let pointerWatcher = null;

/**
 * Return a pointer watcher backed by Meta.CursorTracker's
 * position-invalidated signal (GNOME Shell 51).
 *
 * @returns {PointerWatcher}
 */
export function getPointerWatcher() {
    pointerWatcher ??= new PointerWatcher();
    return pointerWatcher;
}

/**
 * Explicitly tear down the module-level PointerWatcher singleton.
 */
export function disable() {
    if (!pointerWatcher)
        return;
    pointerWatcher.destroy();
    pointerWatcher = null;
}

class PointerWatch {
    constructor(watcher, interval, callback) {
        this.watcher = watcher;
        this.interval = interval;
        this.callback = callback;
    }

    remove() {
        this.watcher._removeWatch(this);
    }
}

class PointerWatcher {
    constructor() {
        this._watches = [];
        this._cursorTracker = null;
        this._positionInvalidatedId = 0;
        this._pointerX = null;
        this._pointerY = null;
    }

    addWatch(interval, callback) {
        // Avoid calling a new watch for the pointer's current position.
        this._updatePointer();

        const watch = new PointerWatch(this, interval, callback);
        this._watches.push(watch);
        this._updateSource();
        return watch;
    }

    _removeWatch(watch) {
        const index = this._watches.indexOf(watch);
        if (index === -1)
            return;

        this._watches.splice(index, 1);
        this._updateSource();
        if (this._watches.length === 0 && pointerWatcher === this)
            pointerWatcher = null;
    }

    destroy() {
        this._watches.length = 0;
        this._removeSource();
        this._pointerX = null;
        this._pointerY = null;
    }

    _updateSource() {
        this._removeSource();
        if (this._watches.length === 0)
            return;

        this._cursorTracker = global.backend.get_cursor_tracker();
        this._positionInvalidatedId = this._cursorTracker.connect(
            'position-invalidated', () => this._updatePointer());
    }

    _removeSource() {
        if (this._positionInvalidatedId && this._cursorTracker) {
            const id = this._positionInvalidatedId;
            this._positionInvalidatedId = 0;
            this._cursorTracker.disconnect(id);
        }

        this._positionInvalidatedId = 0;
        this._cursorTracker = null;
    }

    _getPointer() {
        if (this._cursorTracker) {
            const [point] = this._cursorTracker.get_pointer();
            return [point.x, point.y];
        }

        return global.get_pointer();
    }

    _updatePointer() {
        const [x, y] = this._getPointer();
        if (this._pointerX === x && this._pointerY === y)
            return;

        this._pointerX = x;
        this._pointerY = y;

        // A callback may remove itself, so only advance while the same watch
        // remains at the current index.
        for (let i = 0; i < this._watches.length;) {
            const watch = this._watches[i];
            watch.callback(x, y);
            if (watch === this._watches[i])
                i++;
        }
    }
}
