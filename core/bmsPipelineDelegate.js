/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import {
    BLUR_RADIUS_MAX,
    clampBlurRadius,
    classifyBmsPipeline,
    formatFailureReason,
    resolveBmsEffectParams,
} from './blurCompatParams.js';

export const BMS_EXTENSION_UUID = 'blur-my-shell@aunetx';

/**
 * Resolve Blur my Shell v80 runtime managers from `global.blur_my_shell` when
 * the expected contract is present, returning null otherwise.
 * @returns {{ bms: object, effectsManager: object, pipelinesManager: object } | null}
 */
export function getBmsManagers() {
    const bms = global.blur_my_shell;
    if (!bms)
        return null;

    const effectsManager = bms._effects_manager;
    const pipelinesManager = bms._pipelines_manager;
    if (!effectsManager || !pipelinesManager)
        return null;

    if (typeof effectsManager.remove !== 'function' ||
        !effectsManager.PIPELINE_EFFECTS ||
        typeof effectsManager.PIPELINE_EFFECTS !== 'object' ||
        !effectsManager.SUPPORTED_EFFECTS ||
        typeof effectsManager.SUPPORTED_EFFECTS !== 'object')
        return null;

    if (typeof pipelinesManager.get_pipeline !== 'function' ||
        typeof pipelinesManager.connect !== 'function' ||
        typeof pipelinesManager.disconnect !== 'function')
        return null;

    return { bms, effectsManager, pipelinesManager };
}

/**
 * Inspect and classify a Blur my Shell pipeline descriptor by ID without
 * mutating any BMS state or borrowing pooled effects.
 * @param {string|null|undefined} pipelineId
 * @returns {{
 *   ok: true,
 *   pipelineId: string,
 *   descriptor: object,
 *   classification: ReturnType<typeof classifyBmsPipeline>,
 * } | {
 *   ok: false,
 *   reason: string,
 *   pipelineId: string | null,
 * }}
 */
export function inspectBmsPipelineDescriptor(pipelineId) {
    if (typeof pipelineId !== 'string' || pipelineId.length === 0)
        return { ok: false, reason: 'invalid-pipeline-id', pipelineId: null };

    const managers = getBmsManagers();
    if (!managers)
        return { ok: false, reason: 'missing-bms-contract', pipelineId };

    const { pipelinesManager } = managers;
    const pipelines = pipelinesManager.pipelines;
    const resolvedId = (pipelines && Object.hasOwn(pipelines, pipelineId))
        ? pipelineId
        : 'pipeline_default';
    let descriptor = null;
    try {
        descriptor = pipelinesManager.get_pipeline(resolvedId);
    } catch (error) {
        return { ok: false, reason: formatFailureReason(error), pipelineId: resolvedId };
    }
    if (!descriptor || typeof descriptor !== 'object')
        return { ok: false, reason: 'missing-pipeline-descriptor', pipelineId: resolvedId };

    return {
        ok: true,
        pipelineId: resolvedId,
        descriptor,
        classification: classifyBmsPipeline(descriptor),
    };
}

function getDefaultParamsForSpec(effectsManager, spec) {
    const typeKey = spec.sourceType ?? spec.type;
    const defaults = effectsManager.SUPPORTED_EFFECTS[typeKey]?.class?.default_params;
    return (defaults && typeof defaults === 'object') ? defaults : null;
}

function clampRefractionBlurRadius(effectsManager, value) {
    const refClass = effectsManager.SUPPORTED_EFFECTS.refraction?.class;
    const maxRadius = (typeof refClass?.max_blur_radius === 'number' &&
        Number.isFinite(refClass.max_blur_radius) &&
        refClass.max_blur_radius > 0)
        ? refClass.max_blur_radius
        : BLUR_RADIUS_MAX;
    return Math.min(maxRadius, clampBlurRadius(value));
}

function sanitizeDelegatedDualKawaseEffect(effect) {
    if ('backdrop' in effect)
        effect.backdrop = null;
    if ('corner_radius' in effect)
        effect.corner_radius = 0;
    if ('straight_corners' in effect)
        effect.straight_corners = true;
}

function safeRemoveEffect(effectsManager, effect) {
    if (!effect)
        return;
    if (effectsManager && typeof effectsManager.remove === 'function') {
        try {
            effectsManager.remove(effect);
            return;
        } catch {
            // Fall back to direct actor detachment if BMS throws internally.
        }
    }
    // Guard against non-Clutter.Effect objects returned by a failing third-party BMS factory.
    if (typeof effect.get_actor === 'function') {
        const actor = effect.get_actor();
        if (actor)
            actor.remove_effect(effect);
    }
}

function safeDisconnectSignals(pipelinesManager, signalIds) {
    if (!pipelinesManager)
        return;
    for (const id of signalIds) {
        try {
            pipelinesManager.disconnect(id);
        } catch {
            // Ignore teardown errors from an already-broken BMS manager.
        }
    }
}

function applyEffectParamUpdate(effectsManager, entry, key, value) {
    const { effect, spec, role } = entry;
    const defaults = getDefaultParamsForSpec(effectsManager, spec);
    if (!defaults || !Object.hasOwn(defaults, key))
        return;

    if (role === 'refraction-blur') {
        if (key === 'blur_radius')
            effect.unscaled_radius = clampRefractionBlurRadius(effectsManager, value);
        else if (key === 'opacity_factor' && 'opacity_factor' in effect)
            effect.opacity_factor = value;
        return;
    }

    if (spec.type === 'pixelize') {
        if (key === 'factor') {
            if (role === 'downscale')
                effect.divider = value;
            else if (role === 'upscale')
                effect.factor = value;
            return;
        }
        if (key === 'downsampling_mode') {
            if (role === 'downscale')
                effect.downsampling_mode = value;
            return;
        }
        if (key in effect)
            effect[key] = value;
        return;
    }

    if (spec.type === 'dual_kawase_blur' &&
        (key === 'corner_radius' || key === 'straight_corners')) {
        sanitizeDelegatedDualKawaseEffect(effect);
        return;
    }

    effect[key] = value;
}

/**
 * Borrows and attaches Blur my Shell v80 screen-space pipeline effects onto an
 * offscreen-captured clone actor, returning every effect back to BMS's pool on
 * rebuild or destroy and requesting fallback if the BMS contract breaks.
 */
export class BmsPipelineDelegate {
    /**
     * @param {string} pipelineId
     * @param {object} targetActor
     * @param {(event: {
     *   fallbackToDualKawase: boolean,
     *   isFailure: boolean,
     *   reason: string | null,
     * }) => void} onInvalidated
     */
    constructor(pipelineId, targetActor, onInvalidated) {
        this._bms = null;
        this._effectsManager = null;
        this._pipelinesManager = null;
        this._pipelineId = null;
        this._actor = targetActor ?? null;
        this._onInvalidated = onInvalidated;
        this._effectEntries = [];
        this._effectSignalIds = [];
        this._pipelineSignalIds = [];
        this._active = false;
        this._fallbackRequired = false;
        this._failureReason = null;

        const inspected = inspectBmsPipelineDescriptor(pipelineId);
        if (!inspected.ok) {
            this._fallbackRequired = true;
            this._failureReason = inspected.reason;
            return;
        }
        const managers = getBmsManagers();
        if (!managers) {
            this._fallbackRequired = true;
            this._failureReason = 'missing-bms-contract';
            return;
        }
        if (!this._actor) {
            this._fallbackRequired = true;
            this._failureReason = 'missing-target-actor';
            return;
        }

        this._bms = managers.bms;
        this._effectsManager = managers.effectsManager;
        this._pipelinesManager = managers.pipelinesManager;
        this._pipelineId = inspected.pipelineId;

        const id = this._pipelineId;
        try {
            const updatedId = this._pipelinesManager.connect(
                `${id}::pipeline-updated`,
                (_mgr, newPipeline) => {
                    this._rebuild(newPipeline);
                }
            );
            this._pipelineSignalIds.push(updatedId);
            const destroyedId = this._pipelinesManager.connect(
                `${id}::pipeline-destroyed`,
                () => {
                    this._downgradeWithoutFailure();
                }
            );
            this._pipelineSignalIds.push(destroyedId);
        } catch (error) {
            safeDisconnectSignals(this._pipelinesManager, this._pipelineSignalIds);
            this._pipelineSignalIds = [];
            this._active = false;
            this._fallbackRequired = true;
            this._failureReason = formatFailureReason(error);
            this._bms = null;
            this._effectsManager = null;
            this._pipelinesManager = null;
            this._pipelineId = null;
            this._actor = null;
            this._onInvalidated = null;
            return;
        }

        this._rebuild(inspected.descriptor);
    }

    get isActive() {
        return this._active && !this._fallbackRequired && this._isManagersAlive();
    }

    get needsFallback() {
        return this._fallbackRequired || !this._active || !this._isManagersAlive();
    }

    get pipelineId() {
        return this._pipelineId;
    }

    get failureReason() {
        return this._failureReason;
    }

    _isManagersAlive() {
        return Boolean(
            this._bms &&
            global.blur_my_shell === this._bms &&
            this._bms._effects_manager === this._effectsManager &&
            this._bms._pipelines_manager === this._pipelinesManager
        );
    }

    _buildEntriesForSpec(spec) {
        const effectsManager = this._effectsManager;
        if (spec.type === 'pixelize') {
            if (typeof effectsManager.new_downscale_effect !== 'function' ||
                typeof effectsManager.new_upscale_effect !== 'function')
                return { entries: null, reason: 'missing-pixelize-factories' };
            const defaults = effectsManager.SUPPORTED_EFFECTS.pixelize?.class?.default_params;
            if (!defaults || typeof defaults !== 'object')
                return { entries: null, reason: 'missing-pixelize-defaults' };
            const params = resolveBmsEffectParams('pixelize', spec.params, defaults);
            let downscale = null;
            let upscale = null;
            try {
                downscale = effectsManager.new_downscale_effect({
                    divider: params.factor,
                    downsampling_mode: params.downsampling_mode,
                    opacity_factor: params.opacity_factor,
                });
                upscale = effectsManager.new_upscale_effect({
                    factor: params.factor,
                    opacity_factor: params.opacity_factor,
                });
            } catch (error) {
                safeRemoveEffect(effectsManager, downscale);
                safeRemoveEffect(effectsManager, upscale);
                return { entries: null, reason: formatFailureReason(error) };
            }
            if (!downscale || !upscale) {
                safeRemoveEffect(effectsManager, downscale);
                safeRemoveEffect(effectsManager, upscale);
                return { entries: null, reason: 'pixelize-factory-returned-null' };
            }
            return {
                entries: [
                    { effect: downscale, spec, role: 'downscale' },
                    { effect: upscale, spec, role: 'upscale' },
                ],
                reason: null,
            };
        }

        if (spec.role === 'refraction-blur') {
            const factory = effectsManager.new_dual_kawase_blur_effect;
            if (typeof factory !== 'function')
                return { entries: null, reason: 'missing-blur-factory' };
            const defaults = effectsManager.SUPPORTED_EFFECTS.dual_kawase_blur?.class?.default_params;
            if (!defaults || typeof defaults !== 'object')
                return { entries: null, reason: 'missing-blur-defaults' };
            const blurRadius = clampRefractionBlurRadius(
                effectsManager,
                spec.params?.unscaled_radius ?? 0
            );
            const params = resolveBmsEffectParams(
                'dual_kawase_blur',
                { unscaled_radius: blurRadius, brightness: 1 },
                defaults
            );
            let effect = null;
            try {
                effect = factory.call(effectsManager, params);
                if (!effect)
                    return { entries: null, reason: 'effect-factory-returned-null' };
                sanitizeDelegatedDualKawaseEffect(effect);
            } catch (error) {
                safeRemoveEffect(effectsManager, effect);
                return { entries: null, reason: formatFailureReason(error) };
            }
            return { entries: [{ effect, spec, role: 'refraction-blur' }], reason: null };
        }

        if (!Object.hasOwn(effectsManager.PIPELINE_EFFECTS, spec.type))
            return { entries: null, reason: 'unsupported-effect-type' };
        const factory = effectsManager[`new_${spec.type}_effect`];
        if (typeof factory !== 'function')
            return { entries: null, reason: 'missing-effect-factory' };
        const defaults = effectsManager.SUPPORTED_EFFECTS[spec.type]?.class?.default_params;
        if (!defaults || typeof defaults !== 'object')
            return { entries: null, reason: 'missing-effect-defaults' };

        const params = resolveBmsEffectParams(spec.type, spec.params, defaults);
        let effect = null;
        try {
            effect = factory.call(effectsManager, params);
            if (!effect)
                return { entries: null, reason: 'effect-factory-returned-null' };
            if (spec.type === 'dual_kawase_blur')
                sanitizeDelegatedDualKawaseEffect(effect);
        } catch (error) {
            safeRemoveEffect(effectsManager, effect);
            return { entries: null, reason: formatFailureReason(error) };
        }
        return { entries: [{ effect, spec, role: null }], reason: null };
    }

    _downgradeWithoutFailure() {
        this._releaseEffects();
        this._active = false;
        this._fallbackRequired = true;
        this._failureReason = null;
        this._onInvalidated?.({ fallbackToDualKawase: true, isFailure: false, reason: null });
        return false;
    }

    _failToFallback(partialEntries = [], reason = 'delegation-failed') {
        if (partialEntries.length > 0)
            this._returnEntries(partialEntries);
        this._releaseEffects();
        this._active = false;
        this._fallbackRequired = true;
        this._failureReason = formatFailureReason(reason);
        this._onInvalidated?.({
            fallbackToDualKawase: true,
            isFailure: true,
            reason: this._failureReason,
        });
        return false;
    }

    _rebuild(pipelineDescriptor) {
        this._releaseEffects();

        if (!this._actor || !this._isManagersAlive())
            return this._downgradeWithoutFailure();

        const classification = classifyBmsPipeline(pipelineDescriptor);
        if (!classification.shouldDelegate)
            return this._downgradeWithoutFailure();

        const built = [];
        for (const spec of classification.delegableEffects) {
            const result = this._buildEntriesForSpec(spec);
            if (!result.entries)
                return this._failToFallback(built, result.reason);
            built.push(...result.entries);
        }

        // Clutter runs the outermost (last-added) effect first, matching BMS pipeline.js.
        built.reverse();
        this._effectEntries = built;

        for (const entry of this._effectEntries) {
            const { effect, spec } = entry;
            this._actor.add_effect(effect);
            if (effect._bms_uniforms)
                effect._bms_uniforms_dirty = true;

            if (!spec.id)
                continue;
            const prefix = `${this._pipelineId}::effect-${spec.id}-key-`;
            const notifyUpdate = () => {
                effect.queue_repaint();
                if (effect.fusedInto)
                    effect.fusedInto.queue_repaint();
                if (this._actor)
                    this._actor.queue_redraw();
                this._onInvalidated?.({
                    fallbackToDualKawase: false,
                    isFailure: false,
                    reason: null,
                });
            };

            try {
                const removedId = this._pipelinesManager.connect(`${prefix}removed`, (_mgr, key) => {
                    if (!this._isManagersAlive())
                        return;
                    try {
                        const defaults = getDefaultParamsForSpec(this._effectsManager, spec);
                        if (!defaults || !Object.hasOwn(defaults, key))
                            return;
                        applyEffectParamUpdate(this._effectsManager, entry, key, defaults[key]);
                        notifyUpdate();
                    } catch (error) {
                        this._failToFallback([], formatFailureReason(error));
                    }
                });
                this._effectSignalIds.push(removedId);
                const updatedId = this._pipelinesManager.connect(
                    `${prefix}updated`,
                    (_mgr, key, value) => {
                        if (!this._isManagersAlive())
                            return;
                        try {
                            applyEffectParamUpdate(this._effectsManager, entry, key, value);
                            notifyUpdate();
                        } catch (error) {
                            this._failToFallback([], formatFailureReason(error));
                        }
                    }
                );
                this._effectSignalIds.push(updatedId);
                const addedId = this._pipelinesManager.connect(
                    `${prefix}added`,
                    (_mgr, key, value) => {
                        if (!this._isManagersAlive())
                            return;
                        try {
                            applyEffectParamUpdate(this._effectsManager, entry, key, value);
                            notifyUpdate();
                        } catch (error) {
                            this._failToFallback([], formatFailureReason(error));
                        }
                    }
                );
                this._effectSignalIds.push(addedId);
            } catch (error) {
                return this._failToFallback([], formatFailureReason(error));
            }
        }

        if (!this._linkBlurFusion())
            return this._failToFallback([], 'effect-fusion-failed');
        this._failureReason = null;
        this._active = true;
        this._fallbackRequired = false;
        this._onInvalidated?.({
            fallbackToDualKawase: false,
            isFailure: false,
            reason: null,
        });
        return true;
    }

    _linkBlurFusion() {
        const blurEntry = this._effectEntries.find(
            e => e.spec.type === 'dual_kawase_blur' && e.role !== 'refraction-blur'
        );
        if (!blurEntry)
            return true;

        const blur = blurEntry.effect;
        if ('backdrop' in blur)
            blur.backdrop = null;
        if (typeof blur.setFusedEffects !== 'function')
            return true;

        const blurIndex = this._effectEntries.indexOf(blurEntry);
        const fused = [];
        for (let i = blurIndex - 1; i >= 0; i--) {
            const candidate = this._effectEntries[i].effect;
            if (!candidate.constructor?.fused_pass || typeof candidate.setFusedInto !== 'function')
                break;
            fused.push(candidate);
        }

        try {
            for (const effect of fused)
                effect.setFusedInto(blur);
            blur.setFusedEffects(fused);
        } catch {
            return false;
        }
        return true;
    }

    /**
     * Release temporary GPU render targets and cancel effect-local timers while
     * keeping the pipeline attached to its actor.
     */
    releaseTargets() {
        for (const { effect } of this._effectEntries) {
            if (typeof effect.releaseTargets === 'function') {
                try {
                    effect.releaseTargets();
                } catch {
                    // Ignore internal BMS target-release failures.
                }
            }
        }
    }

    _returnEntries(entries) {
        const managersAlive = this._isManagersAlive();
        const effectsManager = managersAlive ? this._effectsManager : null;
        for (const { effect, spec, role } of entries) {
            try {
                if (spec.type === 'dual_kawase_blur' && role !== 'refraction-blur') {
                    if ('backdrop' in effect)
                        effect.backdrop = null;
                    if (typeof effect.setFusedEffects === 'function')
                        effect.setFusedEffects([]);
                } else if (effect.fusedInto && typeof effect.setFusedInto === 'function') {
                    effect.setFusedInto(null);
                }
            } catch {
                // Proceed to return/detach effect even if BMS unfuse throws.
            }

            safeRemoveEffect(effectsManager, effect);
        }
    }

    _releaseEffects() {
        if (this._effectSignalIds.length > 0 && this._isManagersAlive())
            safeDisconnectSignals(this._pipelinesManager, this._effectSignalIds);
        this._effectSignalIds = [];

        if (this._effectEntries.length > 0) {
            const entries = this._effectEntries;
            this._effectEntries = [];
            this._returnEntries(entries);
        }
    }

    /**
     * Synchronously disconnect all pipeline/effect listeners and return every
     * borrowed effect to Blur my Shell's pool.
     */
    destroy() {
        this._releaseEffects();

        if (this._pipelineSignalIds.length > 0 && this._isManagersAlive())
            safeDisconnectSignals(this._pipelinesManager, this._pipelineSignalIds);
        this._pipelineSignalIds = [];

        this._active = false;
        this._fallbackRequired = false;
        this._failureReason = null;
        this._bms = null;
        this._effectsManager = null;
        this._pipelinesManager = null;
        this._pipelineId = null;
        this._actor = null;
        this._onInvalidated = null;
    }
}
