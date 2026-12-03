// Element -> limiter -> sync delay -> speakers. createMediaElementSource cannot
// be undone, so turning protection off bypasses the limiter instead.
globalThis.FD = globalThis.FD || {};

const LIMITER_LATENCY_MS = 5;

FD.AudioChain = class {
  constructor(video) {
    this.video = video;
    this.state = 'idle';
    this.error = null;
    this.peaks = { input: 0, output: 0 };
    this.buffer = new Float32Array(512);
  }

  async start() {
    if (this.state !== 'idle') return;
    this.state = 'starting';
    try {
      const ctx = this.ctx = new AudioContext({ latencyHint: 'interactive' });
      await ctx.audioWorklet.addModule(chrome.runtime.getURL('src/limiter-worklet.js'));
      this.limiter = new AudioWorkletNode(ctx, 'fd-limiter', {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2]
      });
      this.delay = new DelayNode(ctx, { maxDelayTime: 2 });
      this.inputMeter = new AnalyserNode(ctx, { fftSize: 512 });
      this.outputMeter = new AnalyserNode(ctx, { fftSize: 512 });
      // Only touch the element once everything else has succeeded, so a
      // failure above leaves the page's audio working and reported.
      const source = ctx.createMediaElementSource(this.video);
      source.connect(this.inputMeter).connect(this.limiter).connect(this.delay)
        .connect(this.outputMeter).connect(ctx.destination);
      this.state = 'running';
      if (ctx.state !== 'running') await this.waitForGesture();
    } catch (error) {
      this.state = 'failed';
      this.error = `${error.name}: ${error.message}`;
    }
  }

  waitForGesture() {
    const resume = () => this.ctx.resume();
    resume();
    for (const type of ['pointerdown', 'keydown']) {
      addEventListener(type, resume, { capture: true, once: true });
    }
  }

  // True only when samples are flowing through the limiter.
  get active() { return this.state === 'running' && this.ctx.state === 'running'; }

  configure(enabled, params, delayMs) {
    if (this.state !== 'running') return;
    this.limiter.port.postMessage({ enabled, params });
    this.setDelay(delayMs);
  }

  // Adaptive video and audio share this target; no limiter reconfiguration needed.
  setDelay(delayMs) {
    if (this.state !== 'running') return;
    delayMs = Math.max(0, Math.min(2000, delayMs));
    this.delay.delayTime.value = Math.max(0, delayMs - LIMITER_LATENCY_MS) / 1000;
    this.delayMs = Math.max(delayMs, LIMITER_LATENCY_MS);
  }

  measure() {
    if (this.state !== 'running') return this.peaks;
    const peak = (node) => {
      node.getFloatTimeDomainData(this.buffer);
      return this.buffer.reduce((max, s) => Math.max(max, Math.abs(s)), 0);
    };
    this.peaks = { input: peak(this.inputMeter), output: peak(this.outputMeter) };
    return this.peaks;
  }
};
