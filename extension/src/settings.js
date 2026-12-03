// Shared prototype settings. Strength 1 is nominal; video can extend to 4.
globalThis.FD = globalThis.FD || {};

FD.DEFAULTS = Object.freeze({
  master: true,
  audio: true,
  video: true,
  audioStrength: 1,
  audioAutoGain: true,
  videoStrength: 1,
  lookaheadMs: 250,
  timingMode: 'performance',
  syncOffsetMs: 0,
  midSlope: 1,
  areaWeight: 0.5,
  areaDissolve: 0.5,
  autoActivate: true,
  coverUnprotected: true,
  // Proposed starting values only. None of these numbers has been approved.
  safeFrameHold: true,
  holdArea: 0.4,
  holdReleaseMs: 250,
  frameCycle: 3,
  crossfadeMs: 800,
  crossfadeEase: 1,
  smearOpacity: 1,
  compThreshold: 0.5,
  compRatio: 4,
  compAttackMs: 50,
  compReleaseMs: 500,
  compCeiling: 0.8,
  limiterRate: 1,
  failsafeFreeze: true
});

const lerp = (a, b, t) => a + (b - a) * t;

// Candidate values for prototype evaluation, not validated safety limits.
FD.audioParams = (s) => ({
  ceilingDb: lerp(-3, -18, s.audioStrength),
  transientDb: lerp(18, 6, s.audioStrength),
  autoGain: s.audioAutoGain,
  attackMs: 5,
  releaseMs: 150
});

// Up to 1 the strength sets thresholds and rates. From 1 to 4 it only divides
// the rates, so 400% smears four times longer than 100%.
FD.videoParams = (s) => {
  const base = Math.min(1, s.videoStrength);
  const smear = Math.max(1, s.videoStrength);
  return {
    transitionDelta: lerp(0.2, 0.06, base),
    temporalAmount: base,
    spikeWindowMs: 100 * base,
    transitionsToTrigger: 3,
    normalRatePerSec: lerp(20, 4, base) / smear,
    hazardRatePerSec: lerp(2, 0.4, base) / smear,
    midSlope: s.midSlope,
    areaWeight: s.areaWeight,
    areaDissolve: s.areaDissolve,
    safeFrameHold: s.safeFrameHold,
    failsafeFreeze: s.failsafeFreeze,
    holdArea: s.timingMode === 'time' ? Math.max(0.05, s.holdArea * 0.75) : s.holdArea,
    holdReleaseMs: s.holdReleaseMs,
    holdRiseDelta: 0.2,
    holdGuardMs: s.timingMode === 'time' ? 100 : 50,
    holdVisibility: s.timingMode === 'time' ? 0.35 : 0.12,
    holdDarkMs: s.timingMode === 'time' ? 100 : 450,
    holdMatch: 0.08,
    frameCycle: s.frameCycle,
    crossfadeMs: s.crossfadeMs,
    crossfadeEase: s.crossfadeEase,
    smearOpacity: s.smearOpacity,
    compThreshold: s.compThreshold,
    compRatio: s.compRatio,
    compAttackMs: s.compAttackMs,
    compReleaseMs: s.compReleaseMs,
    compCeiling: s.compCeiling,
    limiterRate: s.limiterRate * lerp(5, 1, base) / smear
  };
};

// Frame Cycle Fader: new frames per five seconds. 0 keeps the held frame.
FD.frameCycleIntervalMs = (framesPerFive) => (framesPerFive > 0 ? 5000 / framesPerFive : Infinity);

const FULL_REDUCTION_SWING = 0.3;

// Reduction from 0 to 1 for a flashing cell's brightness swing. Swings at or
// above FULL_REDUCTION_SWING always get full reduction. Slope 1 is a straight
// line that bounds the nominal residual swing; lower slopes reduce mid swings
// more, and higher slopes leave more of them through.
FD.reductionCurve = (swing, delta, slope) => {
  const x = Math.min(1, Math.max(0, (swing - delta) / Math.max(FULL_REDUCTION_SWING - delta, 0.001)));
  return Math.max(0, 1 - (1 - x) * slope);
};

// Wider active area means slower change: up to 4x at full weight and area.
FD.areaRateDivisor = (area, weight) => 1 + 3 * weight * area;

// Wide-area dissolve: reduces the effective frame rate by capping how fast the
// picture may cross-fade to each new frame. 0 is off (live, native rate); 1
// fades over about 1/3 s, roughly 3 new frames per second. Squared, so the low
// end is gentle and fine. Returns the full cross-fade time in seconds.
FD.dissolveFadeSeconds = (dissolve) => dissolve * dissolve / 3;

// Wider active area also lifts partial reduction towards full.
FD.areaReduction = (reduction, area, weight) => reduction + (1 - reduction) * Math.min(1, weight * area);

FD.loadSettings = async () => ({ ...FD.DEFAULTS, ...(await chrome.storage.local.get(null)) });
