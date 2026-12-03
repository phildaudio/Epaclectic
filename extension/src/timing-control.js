// Bounded playback buffering. This absorbs timing variation, not sustained overload.
globalThis.FD = globalThis.FD || {};

FD.TimingControl = class {
  configure(mode, baseMs, now) {
    const base = Math.max(100, Math.min(500, Number(baseMs) || 250));
    mode = mode === 'time' ? 'time' : 'performance';
    if (this.mode === mode && this.baseMs === base) return;
    this.mode = mode;
    this.baseMs = base;
    this.minimum = mode === 'time' ? Math.min(base, 150) : base;
    this.maximum = mode === 'time' ? this.minimum : 500;
    // A deliberate mode change applies its new baseline; adaptive changes ramp.
    this.delayMs = this.targetMs = this.minimum;
    this.resetMeasurements(now);
  }

  resetMeasurements(now) {
    this.periodMs = null;
    this.lastLag = this.lastDecay = this.lastStep = now;
    this.warmUntil = now + 1000;
  }

  observe({ now, gapMs, workMs, showMs }) {
    if (!(gapMs > 0) || !Number.isFinite(gapMs)) return;
    if (this.periodMs == null) this.periodMs = Math.min(100, gapMs);
    const period = this.periodMs;
    // Learn ordinary frame cadence without treating a stall as the new cadence.
    if (gapMs <= period * 1.5) this.periodMs += (gapMs - period) * 0.1;
    if (this.mode !== 'performance' || now < this.warmUntil) return;
    const pressure = Math.max(gapMs - period * 1.8, (workMs || 0) + (showMs || 0) - period * 0.8);
    if (pressure <= 8) return;
    this.lastLag = this.lastDecay = now;
    this.targetMs = Math.max(this.targetMs, Math.min(this.maximum, this.minimum + Math.ceil(pressure * 2 / 25) * 25));
  }

  step(now, active) {
    const dt = Math.max(0, Math.min(100, now - this.lastStep));
    this.lastStep = now;
    if (!active) {
      // Do not turn background throttling, paused playback or seeks into overload.
      this.resetMeasurements(now);
      return this.delayMs;
    }
    if (this.mode === 'performance' && now - this.lastLag > 5000 && now - this.lastDecay >= 2000) {
      this.targetMs = Math.max(this.minimum, this.targetMs - 25);
      this.lastDecay = now;
    }
    const distance = this.targetMs - this.delayMs;
    const limit = dt * (distance > 0 ? 0.1 : 0.02);
    this.delayMs += Math.sign(distance) * Math.min(Math.abs(distance), limit);
    return this.delayMs;
  }
};
