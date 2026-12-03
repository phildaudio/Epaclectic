// Lookahead peak limiter with transient attenuation. The gain curve reaches
// its target before the delayed sample arrives, so the ceiling is a hard limit.
const dbToGain = (db) => Math.pow(10, db / 20);

class LimiterCore {
  constructor(sampleRate, channels = 2) {
    this.sampleRate = sampleRate;
    this.enabled = true;
    this.setParams({ ceilingDb: -18, transientDb: 6, attackMs: 5, releaseMs: 150 });
    this.window = Math.max(1, Math.round(sampleRate * 0.005));
    this.delay = Array.from({ length: channels }, () => new Float32Array(this.window));
    this.gainRing = new Float32Array(this.window).fill(1);
    this.position = 0;
    this.boxSum = this.window;
    this.minQueue = [];
    this.index = 0;
    this.release = 1;
    this.fastEnergy = 0;
    this.slowEnergy = 0;
    this.fastCoef = Math.exp(-1 / (sampleRate * 0.01));
    this.slowCoef = Math.exp(-1 / (sampleRate * 0.5));
    this.floorEnergy = dbToGain(-40) ** 2;
    this.makeup = 1;
    this.makeupUp = Math.exp(-1 / (sampleRate * 2));
    this.makeupDown = Math.exp(-1 / (sampleRate * 0.25));
  }

  get latencySamples() { return this.window; }

  setParams(p) {
    this.ceiling = dbToGain(p.ceilingDb);
    this.transient = dbToGain(p.transientDb);
    this.releaseCoef = Math.exp(-1 / (this.sampleRate * p.releaseMs / 1000));
    this.autoGain = !!p.autoGain;
  }

  requiredGain(peak) {
    const energy = peak * peak;
    this.fastEnergy = energy + this.fastCoef * (this.fastEnergy - energy);
    let gain = peak > this.ceiling ? this.ceiling / peak : 1;
    const reference = Math.max(this.slowEnergy, this.floorEnergy);
    const fast = Math.sqrt(this.fastEnergy);
    const allowed = Math.sqrt(reference) * this.transient;
    if (fast > allowed) gain = Math.min(gain, allowed / fast);
    this.slowEnergy = energy + this.slowCoef * (this.slowEnergy - energy);
    return gain;
  }

  // Sliding minimum over the window, then a box average for a smooth ramp.
  // The average of values at or below the minimum target cannot overshoot it.
  smoothGain(target) {
    const queue = this.minQueue;
    while (queue.length && queue[queue.length - 1].gain >= target) queue.pop();
    queue.push({ gain: target, index: this.index });
    while (queue[0].index <= this.index - this.window) queue.shift();
    this.index++;
    const held = queue[0].gain;
    this.release = held < this.release ? held : held + this.releaseCoef * (this.release - held);
    const slot = this.index % this.window;
    this.boxSum += this.release - this.gainRing[slot];
    this.gainRing[slot] = this.release;
    return this.boxSum / this.window;
  }

  process(inputs, outputs, frames) {
    const channels = outputs.length;
    for (let i = 0; i < frames; i++) {
      let peak = 0;
      for (let ch = 0; ch < channels; ch++) {
        const sample = inputs[ch] ? inputs[ch][i] : 0;
        const magnitude = Math.abs(sample);
        if (magnitude > peak) peak = magnitude;
      }
      let gain = 1;
      if (this.enabled) {
        const required = this.requiredGain(peak);
        // Slow, bounded makeup restores some level after compression. It is
        // inside the lookahead envelope, so compensation cannot lift the ceiling.
        const target = this.autoGain && this.fastEnergy > this.floorEnergy
          ? Math.min(2, 1 / Math.max(required, 0.00001)) : 1;
        this.makeup = target + (this.makeup - target) * (target > this.makeup ? this.makeupUp : this.makeupDown);
        const ceilingGain = peak > 0 ? this.ceiling / peak : Infinity;
        gain = this.smoothGain(Math.min(ceilingGain, required * (this.autoGain ? this.makeup : 1)));
      } else {
        this.makeup = 1;
      }
      for (let ch = 0; ch < channels; ch++) {
        const line = this.delay[ch] || (this.delay[ch] = new Float32Array(this.window));
        outputs[ch][i] = line[this.position] * gain;
        line[this.position] = inputs[ch] ? inputs[ch][i] : 0;
      }
      this.position = (this.position + 1) % this.window;
    }
  }
}

if (typeof registerProcessor === 'function') {
  registerProcessor('fd-limiter', class extends AudioWorkletProcessor {
    constructor() {
      super();
      this.core = new LimiterCore(sampleRate);
      this.port.onmessage = ({ data }) => {
        if (data.params) this.core.setParams(data.params);
        if ('enabled' in data) this.core.enabled = data.enabled;
      };
    }
    process([input], [output]) {
      this.core.process(input, output, output[0].length);
      return true;
    }
  });
} else {
  globalThis.LimiterCore = LimiterCore;
}
