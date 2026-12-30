export {
    NIRI_PRESETS,
    EasingCurves,
    SpringSolver,
    MIN_ANIMATION_SPEED,
    MAX_ANIMATION_SPEED,
    DEFAULT_ANIMATION_SPEED,
    clampAnimationSpeed,
    scaleSpringPreset,
    scaleDurationMs,
    scaleDurationSec,
} from './math.js';

export {
    NiriOverviewEdgeFadeEffect,
} from './shaders.js';

export {
    animationsAllowed,
    getSlowDownFactor,
    driver,
    enable,
    disable,
} from './driver.js';
