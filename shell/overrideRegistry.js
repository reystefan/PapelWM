/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2017-2026 PaperWM contributors (https://github.com/paperwm/PaperWM)
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

/**
 * Scope-aware monkey-patch registry for reversible GNOME Shell prototype and
 * property overrides. All registered overrides are restored synchronously on
 * `unregisterScope()` or `disable()`.
 */

let savedProps = null;

export function enable() {
    savedProps = new Map();
}

export function disable() {
    disableOverrides();
    savedProps = null;
}

export function registerOverrideProp(obj, name, override, warn = true, scope = 'default') {
    if (!obj || !savedProps)
        return;

    if (!(name in obj) && warn) {
        console.warn(`#PapelWM: attempt to override prop for '${name}' failed: property does not exist`);
    }

    let props = savedProps.get(obj);
    const saved = props && name in props ? props[name].saved : obj[name];
    if (!props) {
        props = {};
        savedProps.set(obj, props);
    }
    props[name] = {
        saved,
        override,
        scope,
    };
}

export function registerOverridePrototype(obj, name, override, scope = 'default') {
    if (!obj || !obj.prototype)
        return;

    if (!(name in obj.prototype)) {
        console.warn(`#PapelWM: attempt to override prototype for '${name}' failed: property does not exist`);
    }

    registerOverrideProp(obj.prototype, name, override, false, scope);
}

export function getSavedProp(obj, name) {
    if (!savedProps)
        return undefined;
    const props = savedProps.get(obj);
    if (!props)
        return undefined;
    const prop = props[name];
    if (!prop)
        return undefined;
    return prop.saved;
}

export function getSavedPrototype(obj, name) {
    return getSavedProp(obj.prototype, name);
}

export function enableOverride(obj, name) {
    if (!savedProps || !obj)
        return;
    const props = savedProps.get(obj);
    if (!props || !(name in props))
        return;
    const override = props[name].override;
    if (override !== undefined) {
        obj[name] = override;
    }
}

export function disableOverride(obj, name) {
    if (!obj)
        return;
    obj[name] = getSavedProp(obj, name);
}

export function unregisterOverride(obj, name) {
    if (!savedProps || !obj)
        return;
    const props = savedProps.get(obj);
    if (!props || !(name in props))
        return;
    obj[name] = props[name].saved;
    delete props[name];
    if (Object.keys(props).length === 0)
        savedProps.delete(obj);
}

export function unregisterScope(scope) {
    if (!savedProps || !scope)
        return;

    const entries = [];
    for (const [obj, props] of savedProps) {
        for (const name in props) {
            if (props[name].scope === scope)
                entries.push([obj, name]);
        }
    }

    for (const [obj, name] of entries.reverse())
        unregisterOverride(obj, name);
}

export function enableOverrides() {
    if (!savedProps)
        return;
    for (const [obj, props] of savedProps) {
        for (const name in props) {
            enableOverride(obj, name);
        }
    }
}

export function disableOverrides() {
    if (!savedProps)
        return;
    for (const [obj, props] of savedProps) {
        for (const name in props) {
            obj[name] = props[name].saved;
        }
    }
}
