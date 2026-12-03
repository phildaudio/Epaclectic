// Per-cell highlight compressor envelope and temporal luminance limiter. Runs on
// the analysis grid, so ordinary motion inside a cell stays sharp. The shader
// applies the resulting map to the picture.
globalThis.FD = globalThis.FD || {};

// A gain can dim anything but can only lift a dark cell a little, and cannot
// lift black at all. Falls are therefore limited only as far as this allows.
const MAX_GAIN = 2;
const DARK_SIGNAL = 0.002;
// Small rises pass freely, so motion within a cell does not pump the gain. Cells
// already known to be flashing get neither this nor the full rate.
const FREE_RISE = 0.02;
const FLASHING_RATE = 0.25;
const MAX_STEP_SECONDS = 0.1;

// Pixels above the threshold move by this slope. 1 leaves them alone.
FD.compressorCurve = (luminance, threshold, slope, ceiling) => Math.min(
  ceiling, luminance > threshold ? threshold + (luminance - threshold) * slope : luminance
);

FD.LuminanceControl = class {
  constructor(cells) {
    this.cells = cells;
    this.slope = new Float32Array(cells).fill(1);
    this.limited = new Float32Array(cells);
    // Pairs of gain and slope, in the layout the shader reads.
    this.map = new Float32Array(cells * 2);
    this.ready = false;
  }

  reset() {
    this.ready = false;
    this.slope.fill(1);
  }

  // signal: this frame's cell brightness. lowest: the lowest it reaches just ahead,
  // so a spike shorter than that window never starts a rise. peak: brightest
  // pixel per cell, read ahead by the attack time. flashing: optional, above 0 for
  // cells with enough transitions to count as flashing.
  step({ signal, lowest, peak, flashing, dt, threshold, ratio, attackMs, releaseMs, rate }) {
    const seconds = Math.min(dt, MAX_STEP_SECONDS);
    const limit = rate * seconds;
    const attack = attackMs > 0 ? 1 - Math.exp(-seconds * 1000 / attackMs) : 1;
    const release = releaseMs > 0 ? 1 - Math.exp(-seconds * 1000 / releaseMs) : 1;
    if (!this.ready) this.limited.set(signal);
    for (let c = 0; c < this.cells; c++) {
      const target = peak[c] > threshold ? 1 / ratio : 1;
      this.slope[c] += (target - this.slope[c]) * (target < this.slope[c] ? attack : release);
      const now = signal[c];
      const last = this.limited[c];
      const hot = flashing?.[c] > 0;
      const room = hot ? limit * FLASHING_RATE : limit;
      const free = hot ? 0 : FREE_RISE;
      let next;
      if (now < last) next = Math.max(now, last - limit);
      else next = Math.max(last, Math.min(last + room, Math.max(lowest[c], Math.min(now, last + free))));
      next = Math.min(next, now * MAX_GAIN);
      this.limited[c] = next;
      this.map[c * 2] = now > DARK_SIGNAL ? next / now : 1;
      this.map[c * 2 + 1] = this.slope[c];
    }
    this.ready = true;
    return this.map;
  }
};

// Independent live-picture estimate. It continues during a hold, so held pixels
// cannot feed back into the decision and keep the picture stuck indefinitely.
// This is a coarse visibility heuristic, not a measured image-quality metric.
FD.ReductionProbe = class {
  constructor(cells) {
    this.cells = cells;
    this.tone = new FD.LuminanceControl(cells);
    for (const key of ['temporal', 'input', 'output', 'signal', 'lowest', 'peak', 'estimate']) {
      this[key] = new Float32Array(cells);
    }
    this.reset();
  }

  reset() {
    this.ready = false;
    this.area = this.darkMs = 0;
    this.tone.reset();
  }

  step({ frame, frames, flags, params, dt }) {
    const seconds = Math.max(0, Math.min(dt, 0.1));
    const smoothing = this.ready ? 1 - Math.exp(-seconds / 0.1) : 1;
    if (!this.ready) this.temporal.set(frame.cells);
    let active = 0;
    for (let c = 0; c < this.cells; c++) {
      if (flags[c] > 0 || Math.abs(frame.cells[c] - this.temporal[c]) > 0.1) active++;
    }
    this.area = Math.max(active / this.cells, this.area * Math.exp(-seconds / 0.25));
    const divisor = FD.areaRateDivisor(this.area, params.areaWeight);
    for (let c = 0; c < this.cells; c++) {
      const raw = frame.cells[c];
      const reduction = flags[c] > 0
        ? params.temporalAmount * FD.areaReduction(FD.reductionCurve(flags[c], params.transitionDelta, params.midSlope), this.area, params.areaWeight) : 0;
      const rate = (params.normalRatePerSec / divisor) ** (1 - reduction)
        * (params.hazardRatePerSec / divisor) ** reduction;
      const delta = raw - this.temporal[c];
      if (delta < 0) this.temporal[c] = raw;
      else this.temporal[c] += delta * Math.min(1, rate * seconds / Math.max(Math.abs(delta), 0.0001));
      this.estimate[c] = Math.min(raw, this.temporal[c]);
      const chroma = Math.max(1, Math.min(5, frame.signal[c] / Math.max(raw, 0.001)));
      this.signal[c] = this.lowest[c] = this.estimate[c] * chroma;
      this.peak[c] = frame.peak[c];
    }
    for (const ahead of frames) {
      const gap = ahead.time - frame.time;
      if (gap <= 0 || ahead.failed || !ahead.signal) continue;
      for (let c = 0; c < this.cells; c++) {
        if (gap <= params.spikeWindowMs) this.lowest[c] = Math.min(this.lowest[c], ahead.signal[c]);
        if (gap <= params.compAttackMs) this.peak[c] = Math.max(this.peak[c], ahead.peak[c]);
      }
    }
    const map = this.tone.step({ signal: this.signal, lowest: this.lowest, peak: this.peak,
      flashing: params.temporalAmount > 0 ? flags : null, dt: seconds, threshold: params.compThreshold, ratio: params.compRatio,
      attackMs: params.compAttackMs, releaseMs: params.compReleaseMs, rate: params.limiterRate });
    let obscured = 0, inputSum = 0, outputSum = 0;
    for (let c = 0; c < this.cells; c++) {
      const reduced = FD.compressorCurve(this.estimate[c] * map[c * 2], params.compThreshold, map[c * 2 + 1], params.compCeiling);
      this.input[c] += (frame.cells[c] - this.input[c]) * smoothing;
      this.output[c] += (reduced - this.output[c]) * smoothing;
      if (this.input[c] > 0.03 && this.output[c] < this.input[c] * params.holdVisibility) obscured++;
      inputSum += this.input[c]; outputSum += this.output[c];
    }
    this.ready = true;
    const share = obscured / this.cells;
    this.darkMs = share >= params.holdArea ? this.darkMs + seconds * 1000 : 0;
    return { fallback: this.darkMs >= params.holdDarkMs, obscured: share,
      retained: inputSum > 0.001 ? outputSum / inputSum : 1 };
  }
};
