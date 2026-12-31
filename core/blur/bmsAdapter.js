/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 PapelWM contributors (https://github.com/reystefan/PapelWM)
 */

import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    BMS_BLUR_ACTOR_NAME,
    clampCornerRadius,
    decodeBmsCornerMask,
    extractBlurEffectParams,
    hasNonDefaultPipelineEffects,
    resolveCornerConfig,
} from './blurCompatParams.js';
import { inspectBmsPipelineDescriptor } from './bmsPipelineDelegate.js';

let suppressedBlurActors = null;
let callbacks = null;

export function enableBmsAdapter(newCallbacks) {
    callbacks = newCallbacks;
    suppressedBlurActors = new Map();
}

export function disableBmsAdapter({ restoreBms = true } = {}) {
    if (restoreBms) {
        restoreAllSuppressedBlurActors();
    } else if (suppressedBlurActors) {
        for (const entry of suppressedBlurActors.values()) {
            if (entry.visibleId)
                entry.blurActor.disconnect(entry.visibleId);
            if (entry.destroyId)
                entry.blurActor.disconnect(entry.destroyId);
        }
        suppressedBlurActors.clear();
    }
    suppressedBlurActors = null;
    callbacks = null;
}

export function hasSuppressedBlurActor(metaWindow) {
    return Boolean(suppressedBlurActors?.has(metaWindow));
}

export function getSuppressedBlurActor(metaWindow) {
    return suppressedBlurActors?.get(metaWindow)?.blurActor ?? null;
}

export function getEffectiveCornerConfig(detectedCorners) {
    return resolveCornerConfig({
        autoCornerRadius: callbacks ? callbacks.getAutoCornerRadius() : true,
        manualCornerRadius: callbacks ? callbacks.getManualCornerRadius() : 0,
        detectedCorners,
    });
}

function extractBmsCornerMetadata(source) {
    if (!source)
        return null;

    // BMS v80 exposes radius/corners via properties or getter methods depending on blur mode.
    const rawRadius = typeof source.cornerRadius === 'number'
        ? source.cornerRadius
        : (typeof source.getRadius === 'function' ? source.getRadius() : null);
    if (typeof rawRadius !== 'number')
        return null;

    const rawMask = typeof source.getCorners === 'function' ? source.getCorners() : undefined;
    const { cornersTop, cornersBottom } = decodeBmsCornerMask(rawMask);
    return {
        radius: clampCornerRadius(rawRadius),
        cornersTop,
        cornersBottom,
        straightCorners: Boolean(source.straightCorners),
    };
}

function resolvePipelineBlurInfo(rawId, effects, extractOpts, cornerSource, blurActor, isDynamic) {
    const pipelineResult = inspectBmsPipelineDescriptor(rawId);
    const found = effects ? extractBlurEffectParams(effects, extractOpts) : null;
    let delegationFailureReason = null;
    let shouldDelegate = false;
    let resolvedPipelineId = rawId ?? null;

    if (pipelineResult.ok) {
        resolvedPipelineId = pipelineResult.pipelineId;
        shouldDelegate = Boolean(pipelineResult.classification.shouldDelegate);
    } else if (pipelineResult.reason !== 'invalid-pipeline-id' &&
        hasNonDefaultPipelineEffects(rawId, effects, found)) {
        delegationFailureReason = pipelineResult.reason;
    }

    const hasAnyPipelineEffect = pipelineResult.ok && pipelineResult.classification.hasAnyEffect;
    if (!found && !hasAnyPipelineEffect &&
        !(delegationFailureReason && Array.isArray(effects) && effects.length > 0))
        return null;

    return {
        radius: found?.radius ?? 0,
        brightness: found?.brightness ?? 1.0,
        corners: extractBmsCornerMetadata(cornerSource) ?? found?.corners ?? null,
        blurActor,
        blurActorMonitorIndex: (!isDynamic && typeof blurActor.monitorIndex === 'number')
            ? blurActor.monitorIndex
            : null,
        isDynamic,
        pipelineId: resolvedPipelineId,
        shouldDelegate,
        delegationFailureReason,
    };
}

export function inspectWindowBlur(metaWindow) {
    if (!callbacks?.isEnabled() || !metaWindow)
        return null;

    // Level 2 circuit breaker boundary guarding third-party BMS actor/pipeline inspection.
    try {
        const actor = metaWindow.get_compositor_private();
        if (!actor || actor.is_destroyed())
            return null;

        const suppressed = getSuppressedBlurActor(metaWindow);
        const extractOpts = {
            backgroundMode: Shell.BlurMode.BACKGROUND,
            isShellBlurEffect: effect => effect instanceof Shell.BlurEffect,
        };

        for (const child of actor.get_children()) {
            const isSuppressed = child === suppressed;
            if (!isSuppressed && (!child.visible || (child.opacity <= 0 && !child.get_transition('opacity'))))
                continue;

            if (child.name === BMS_BLUR_ACTOR_NAME || child === metaWindow.blur_actor) {
                const bmsPipeline = metaWindow.bg_manager?._bms_pipeline ?? null;
                if (bmsPipeline?.pipeline) {
                    const rawId = bmsPipeline.pipeline.pipeline_id ?? bmsPipeline.pipelineId ?? null;
                    const info = resolvePipelineBlurInfo(
                        rawId,
                        bmsPipeline.pipeline.effects,
                        extractOpts,
                        bmsPipeline,
                        child,
                        true
                    );
                    if (info)
                        return info;
                }

                const staticPipeline = child.background?.pipeline ?? child.own?.pipeline ?? null;
                const staticRawId = child.pipelineId ?? staticPipeline?.pipeline_id ?? null;
                if (staticPipeline || staticRawId) {
                    const info = resolvePipelineBlurInfo(
                        staticRawId,
                        staticPipeline?.effects ?? null,
                        extractOpts,
                        child,
                        child,
                        false
                    );
                    if (info)
                        return info;
                }

                const contentEffects = child.first_child?.get_effects();
                const foundNested = extractBlurEffectParams(contentEffects, extractOpts);
                if (foundNested) {
                    return {
                        radius: foundNested.radius,
                        brightness: foundNested.brightness,
                        corners: foundNested.corners ?? extractBmsCornerMetadata(child),
                        blurActor: child,
                        blurActorMonitorIndex: null,
                        isDynamic: true,
                        pipelineId: null,
                        shouldDelegate: false,
                        delegationFailureReason: null,
                    };
                }
            }

            const foundLegacy = extractBlurEffectParams(child.get_effects(), extractOpts);
            if (foundLegacy) {
                return {
                    radius: foundLegacy.radius,
                    brightness: foundLegacy.brightness,
                    corners: foundLegacy.corners,
                    blurActor: child,
                    blurActorMonitorIndex: null,
                    isDynamic: true,
                    pipelineId: null,
                    shouldDelegate: false,
                    delegationFailureReason: null,
                };
            }
        }

        return null;
    } catch (error) {
        callbacks?.onTrip(error);
        return null;
    }
}

export function suppressBmsBlurActor(metaWindow, blurActor) {
    if (!suppressedBlurActors || !metaWindow || !blurActor)
        return false;

    // Level 2 circuit breaker boundary guarding mutations on BMS-owned blur actors.
    try {
        const existing = suppressedBlurActors.get(metaWindow);
        if (existing) {
            if (existing.blurActor === blurActor) {
                if (blurActor.visible)
                    blurActor.hide();
                return true;
            }
            restoreBmsBlurActor(metaWindow);
        }

        const entry = { blurActor, visibleId: 0, destroyId: 0 };
        // Keep BMS blur hidden if reconcile_window_visibility() runs on focus change mid-animation.
        entry.visibleId = blurActor.connect('notify::visible', () => {
            if (callbacks?.isTripped())
                return;
            if (blurActor.visible && suppressedBlurActors?.get(metaWindow) === entry)
                blurActor.hide();
        });
        entry.destroyId = blurActor.connect('destroy', () => {
            entry.visibleId = 0;
            entry.destroyId = 0;
            if (suppressedBlurActors?.get(metaWindow) === entry) {
                suppressedBlurActors.delete(metaWindow);
                callbacks?.onSuppressedActorDestroyed(metaWindow);
            }
        });
        suppressedBlurActors.set(metaWindow, entry);
        blurActor.hide();
        return true;
    } catch (error) {
        callbacks?.onTrip(error);
        return false;
    }
}

export function restoreBmsBlurActor(metaWindow) {
    const entry = suppressedBlurActors?.get(metaWindow);
    if (!entry)
        return;

    suppressedBlurActors.delete(metaWindow);
    if (entry.visibleId)
        entry.blurActor.disconnect(entry.visibleId);
    if (entry.destroyId)
        entry.blurActor.disconnect(entry.destroyId);
    if (!entry.blurActor.get_parent())
        return;

    // Level 2 circuit breaker boundary guarding BMS visibility reconciliation on restore.
    try {
        const bmsApps = global.blur_my_shell?._applications_blur;
        if (bmsApps?.enabled &&
            metaWindow.blur_actor === entry.blurActor &&
            typeof bmsApps.reconcile_window_visibility === 'function')
            bmsApps.reconcile_window_visibility(metaWindow);
        else
            entry.blurActor.show();
    } catch (error) {
        if (entry.blurActor.get_parent())
            entry.blurActor.show();
        callbacks?.onTrip(error);
    }
}

export function restoreAllSuppressedBlurActors() {
    if (!suppressedBlurActors)
        return;
    for (const metaWindow of [...suppressedBlurActors.keys()])
        restoreBmsBlurActor(metaWindow);
    suppressedBlurActors.clear();
}

export function isBmsBlurOnOverviewDisabled() {
    const bmsApps = global.blur_my_shell?._applications_blur;
    return Boolean(bmsApps?.enabled && bmsApps.settings?.applications?.BLUR_ON_OVERVIEW === false);
}

/**
 * Return whether @metaWindow currently has a live, visible dynamic blur actor
 * that is not managed by BlurCompat's Overview xray backdrops.
 * @param {Meta.Window} metaWindow
 * @returns {boolean}
 */
export function hasLiveDynamicBlur(metaWindow) {
    if (!callbacks?.isEnabled() || !metaWindow)
        return false;
    if (Main.overview.visible && !isBmsBlurOnOverviewDisabled())
        return false;
    const info = inspectWindowBlur(metaWindow);
    return Boolean(info && info.isDynamic && info.blurActor.visible);
}
