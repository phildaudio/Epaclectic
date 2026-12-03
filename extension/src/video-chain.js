// Buffers real video frames, analyses them on arrival, and shows them later on
// a canvas. That delay is the lookahead: hazards are known before display.
globalThis.FD = globalThis.FD || {};

const GRID_COLS = 32, GRID_ROWS = 18, GRID_SUB = 4, MAX_WIDTH = 960;
const AREA_CHANGE = 0.1;
// Saturated colours measure brighter as signal than as luminance. This caps that.
const CHROMA_LIMIT = 5;
const STALL_MS = 500;
// A spike shorter than this never starts a rise. It is also how late a sustained
// rise can start, so keeping it short keeps bright events close to the sound.

const VERTEX = `#version 300 es
out vec2 uv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

// The live/held picture with pixel brightness reduction, before optional smearing.
const BASE = `#version 300 es
precision highp float;
uniform sampler2D live, heldA, heldB, tone;
uniform float weight, fade;
in vec2 uv; out vec4 color;
vec3 toLinear(vec3 c) {
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c));
}
void main() {
  vec3 held = mix(toLinear(texture(heldA, uv).rgb), toLinear(texture(heldB, uv).rgb), fade);
  vec3 picture = mix(toLinear(texture(live, uv).rgb), held, weight);
  color = vec4(picture * texture(tone, vec2(uv.x, 1.0 - uv.y)).r, 1.0);
}`;

// hazard.r: flashing cell. hazard.g: blend limit for large-area transitions.
// The cell-level limit leaves ordinary motion sharp.
const SLEW = `#version 300 es
precision highp float;
uniform sampler2D frame, previous, hazard;
uniform float hazardStep, first;
in vec2 uv; out vec4 color;
void main() {
  vec3 target = texture(frame, uv).rgb;
  vec3 last = texture(previous, uv).rgb;
  vec2 h = texture(hazard, vec2(uv.x, 1.0 - uv.y)).rg;
  vec3 d = target - last;
  float change = max(abs(dot(d, vec3(0.2126, 0.7152, 0.0722))), max(max(abs(d.r), abs(d.g)), abs(d.b)) * 0.5);
  float slew = min(1.0, hazardStep / max(change, 0.0001));
  float blend = min(h.g, mix(1.0, slew, h.r));
  color = vec4(mix(last + d * blend, target, first), 1.0);
}`;

// Blend optional smear over the already reduced base, then apply the highlight
// compressor. The absolute ceiling remains last.
// tone.r: limiter gain. tone.g: compressor slope.
const PRESENT = `#version 300 es
precision highp float;
uniform sampler2D base, smear, tone;
uniform float smearOpacity, threshold, ceiling;
in vec2 uv; out vec4 color;
void main() {
  vec2 t = texture(tone, vec2(uv.x, 1.0 - uv.y)).rg;
  vec3 c = mix(texture(base, uv).rgb, texture(smear, uv).rgb, smearOpacity);
  float luminance = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float limited = luminance > threshold ? threshold + (luminance - threshold) * t.g : luminance;
  c *= min(limited, ceiling) / max(luminance, 0.0001);
  c = clamp(c, 0.0, 1.0);
  color = vec4(mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)), 1.0);
}`;

FD.VideoChain = class {
  constructor(video, canvas) {
    this.video = video;
    this.canvas = canvas;
    this.analyzer = new FD.FlashAnalyzer(GRID_COLS, GRID_ROWS, GRID_SUB);
    this.probe = new OffscreenCanvas(GRID_COLS * GRID_SUB, GRID_ROWS * GRID_SUB)
      .getContext('2d', { willReadFrequently: true });
    this.probe.imageSmoothingQuality = 'medium';
    this.hazard = new Uint8Array(GRID_COLS * GRID_ROWS);
    this.cellOut = null;
    this.mapBytes = new Uint8Array(GRID_COLS * GRID_ROWS * 2);
    this.flags = new Float32Array(GRID_COLS * GRID_ROWS);
    this.ring = [];
    this.timing = new FD.TimingControl();
    this.running = false;
    this.lastShown = null;
    this.failure = null;
    this.contextLost = false;
    this.contextRestored = false;
    this.hold = new FD.HoldController();
    this.risk = new FD.RiskTracker(GRID_COLS * GRID_ROWS);
    this.luminance = new FD.LuminanceControl(GRID_COLS * GRID_ROWS);
    this.reductionProbe = new FD.ReductionProbe(GRID_COLS * GRID_ROWS);
    this.pixelGain = new Float32Array(GRID_COLS * GRID_ROWS);
    this.targetCells = new Float32Array(GRID_COLS * GRID_ROWS);
    this.targetSignal = new Float32Array(GRID_COLS * GRID_ROWS);
    this.composite = new Float32Array(GRID_COLS * GRID_ROWS);
    this.lowest = new Float32Array(GRID_COLS * GRID_ROWS);
    this.peak = new Float32Array(GRID_COLS * GRID_ROWS);
    this.stats = { frames: 0, hazardCells: 0, latencyMs: 0, workMs: 0, showMs: 0, mode: 'live', reason: '' };
    this.canvas.addEventListener('webglcontextlost', this.onContextLost);
    this.canvas.addEventListener('webglcontextrestored', this.onContextRestored);
    this.initGL();
  }

  // A lost context blanks the canvas, so no frozen picture can survive it.
  onContextLost = (event) => {
    event.preventDefault();
    this.contextLost = true;
    this.failure = 'WebGL context lost';
  };

  onContextRestored = () => { this.contextRestored = true; };

  initGL() {
    const gl = this.gl = this.canvas.getContext('webgl2', {
      alpha: false, antialias: false, preserveDrawingBuffer: true
    });
    if (!gl || !gl.getExtension('EXT_color_buffer_float')) {
      throw new Error('WebGL2 with float render targets is unavailable');
    }
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    this.base = this.program(BASE);
    this.slew = this.program(SLEW);
    this.present = this.program(PRESENT);
    gl.bindVertexArray(gl.createVertexArray());
    this.hazardTexture = this.texture(gl.LINEAR);
    this.toneTexture = this.texture(gl.LINEAR);
    this.copyRead = gl.createFramebuffer();
    this.copyDraw = gl.createFramebuffer();
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  }

  program(fragment) {
    const gl = this.gl;
    const program = gl.createProgram();
    for (const [type, text] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, fragment]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, text);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    const uniforms = {};
    const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < count; i++) {
      const name = gl.getActiveUniform(program, i).name;
      uniforms[name] = gl.getUniformLocation(program, name);
    }
    return { program, uniforms };
  }

  texture(filter) {
    const gl = this.gl;
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  allocate(lookaheadMs) {
    const gl = this.gl;
    const scale = Math.min(1, MAX_WIDTH / this.video.videoWidth);
    const width = Math.round(this.video.videoWidth * scale);
    const height = Math.round(this.video.videoHeight * scale);
    // Reserve headroom without rebuilding the ring whenever adaptive delay moves.
    const fps = Math.min(120, Math.max(60, 1000 / (this.frameGap || 1000 / 60)));
    const slots = Math.ceil(500 * fps / 1000) + 6;
    if (this.width === width && this.height === height) {
      while (this.ring.length < slots) this.ring.push({ texture: this.texture(gl.LINEAR), time: -Infinity, cells: null });
      return;
    }
    // Resolution changes release the old GPU allocations before replacing them.
    for (const slot of this.ring) gl.deleteTexture(slot.texture);
    for (const target of [...(this.targets || []), ...(this.baseTarget ? [this.baseTarget] : [])]) {
      gl.deleteTexture(target.texture);
      gl.deleteFramebuffer(target.buffer);
    }
    for (const texture of this.heldTextures || []) gl.deleteTexture(texture);
    if (this.readableTexture) gl.deleteTexture(this.readableTexture);
    this.canvas.width = this.width = width;
    this.canvas.height = this.height = height;
    if (this.scaler) { this.scaler.canvas.width = width; this.scaler.canvas.height = height; }
    this.ring = Array.from({ length: slots }, () => ({ texture: this.texture(gl.LINEAR), time: -Infinity, cells: null }));
    const makeTarget = () => {
      const texture = this.texture(gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
      const buffer = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, buffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      return { texture, buffer };
    };
    this.targets = [0, 1].map(makeTarget);
    this.baseTarget = makeTarget();
    // Held frames live outside the ring, which overwrites itself.
    const makeHeldTexture = () => {
      const texture = this.texture(gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      return texture;
    };
    this.heldTextures = [0, 1].map(makeHeldTexture);
    this.readableTexture = makeHeldTexture();
    this.cachedGood = null;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.writeIndex = 0;
    this.lastShown = null;
    this.hold.reset();
    this.risk.reset();
    this.luminance.reset();
    this.reductionProbe.reset();
  }

  // Throws SecurityError for cross-origin video without CORS.
  assertReadable() {
    this.probe.drawImage(this.video, 0, 0, GRID_COLS * GRID_SUB, GRID_ROWS * GRID_SUB);
    this.probe.getImageData(0, 0, 1, 1);
  }

  start(params, lookaheadMs, mode) {
    this.configure(params, lookaheadMs, mode);
    if (this.running) return;
    this.running = true;
    this.requestFrame();
    this.tickHandle = requestAnimationFrame(this.tick);
  }

  configure(params, lookaheadMs, mode) {
    this.params = params;
    const oldMode = this.timing.mode, oldBase = this.timing.baseMs;
    this.timing.configure(mode, lookaheadMs, performance.now());
    if (oldMode != null && (oldMode !== this.timing.mode || oldBase !== this.timing.baseMs)) {
      // Explicit timeline changes refill like a seek, preserving the displayed
      // picture. Do not feed a large time jump into the brightness envelopes.
      this.flush();
    }
    const oldDelay = this.lookaheadMs;
    this.lookaheadMs = this.timing.delayMs;
    if (oldDelay !== this.lookaheadMs) this.onDelayChange?.(this.lookaheadMs);
    if (this.video.videoWidth) this.allocate(lookaheadMs);
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this.tickHandle);
    this.video.cancelVideoFrameCallback(this.frameHandle);
    this.flush();
  }

  // Keeps the last frame on screen. Nothing queued may be shown after a seek. A
  // hold stays in place until frames have passed the lookahead again.
  flush() {
    for (const slot of this.ring) slot.time = -Infinity;
    this.analyzer.reset();
    this.lastTime = null;
    this.lastCapture = null;
    this.frameGap = null;
    this.timing.resetMeasurements(performance.now());
    this.reductionProbe.reset();
  }

  requestFrame() {
    this.frameHandle = this.video.requestVideoFrameCallback(this.capture);
  }

  capture = (now) => {
    if (!this.running) return;
    this.requestFrame();
    if (this.contextLost) return;
    const started = performance.now();
    this.allocate(this.lookaheadMs);
    const slot = this.ring[this.writeIndex];
    this.writeIndex = (this.writeIndex + 1) % this.ring.length;
    const gap = this.lastCapture == null ? null : now - this.lastCapture;
    if (gap != null) this.frameGap = this.frameGap == null ? gap : this.frameGap * 0.9 + Math.min(gap, 1000) * 0.1;
    try {
      this.ingest(slot, now, gap ?? 0);
      if (this.failure) this.failure = null;
    } catch (error) {
      // An unreadable frame counts as unsafe: it can never reach the screen.
      slot.failed = true;
      slot.unsafe = true;
      slot.cells = null;
      this.failure = error.message;
    }
    slot.time = now;
    this.lastCapture = now;
    this.stats.workMs = performance.now() - started;
    if (this.isPlaying() && !this.video.seeking && !document.hidden && !this.failure) {
      this.timing.observe({ now, gapMs: gap, workMs: this.stats.workMs, showMs: this.stats.showMs });
    }
  };

  ingest(slot, now, gapMs) {
    const gl = this.gl;
    const { params } = this;
    gl.bindTexture(gl.TEXTURE_2D, slot.texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, this.width, this.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.resize());
    this.probe.drawImage(this.video, 0, 0, GRID_COLS * GRID_SUB, GRID_ROWS * GRID_SUB);
    const { data } = this.probe.getImageData(0, 0, GRID_COLS * GRID_SUB, GRID_ROWS * GRID_SUB);
    // Test hook, for proving a detection failure stops the picture.
    if (this.video.hasAttribute('data-fd-debug') && this.video.hasAttribute('data-fd-fail-detection')) {
      throw new Error('simulated detection failure');
    }
    const cells = GRID_COLS * GRID_ROWS;
    const detail = { signal: new Float32Array(cells), peak: new Float32Array(cells), red: new Float32Array(cells) };
    slot.cells = this.analyzer.ingest(data, now, params.transitionDelta, detail);
    Object.assign(slot, detail);
    const from = now - 1000;
    const risk = this.risk.measure(slot, gapMs, params.holdRiseDelta,
      (c) => this.analyzer.count(c, from, now) >= params.transitionsToTrigger);
    slot.unsafe = Math.max(risk.flashingShare, risk.risingShare) >= params.holdArea;
    slot.failed = false;
    slot.reductionFallback = false;
  }

  resize() {
    if (this.video.videoWidth === this.width) return this.video;
    this.scaler = this.scaler || new OffscreenCanvas(this.width, this.height).getContext('2d');
    this.scaler.drawImage(this.video, 0, 0, this.width, this.height);
    return this.scaler.canvas;
  }

  tick = (now) => {
    if (!this.running) return;
    this.tickHandle = requestAnimationFrame(this.tick);
    const active = this.isPlaying() && !this.video.seeking && !document.hidden && !this.contextLost;
    const delay = this.timing.step(now, active);
    if (delay !== this.lookaheadMs) {
      this.lookaheadMs = delay;
      this.onDelayChange?.(delay);
    }
    this.stats.delayMs = delay;
    this.stats.targetDelayMs = this.timing.targetMs;
    let due = null;
    for (const slot of this.ring) {
      if (slot.time <= now - this.lookaheadMs && slot.time > (this.lastTime ?? -Infinity)
          && (!due || slot.time > due.time)) due = slot;
    }
    this.stats.stalled = !due && this.isPlaying() && this.lastCapture != null
      && now - this.lastCapture > this.lookaheadMs + STALL_MS;
    if (!due || this.contextLost) return;
    const started = performance.now();
    try {
      this.show(due, now);
    } catch (error) {
      this.failure = error.message;
    }
    this.stats.showMs = performance.now() - started;
  };

  isPlaying() {
    return !this.video.paused && !this.video.ended;
  }

  // True when too little of the future is buffered to vouch for this frame.
  uncertainAbout(due) {
    if (!this.params.failsafeFreeze || !this.isPlaying()) return false;
    let newest = -Infinity;
    for (const slot of this.ring) newest = Math.max(newest, slot.time);
    return newest - due.time < Math.max(0, this.lookaheadMs / 2 - (this.frameGap ?? 0));
  }

  // Copies a buffered frame out of the ring.
  retain(slot, texture) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.copyRead);
    gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, slot.texture, 0);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.copyDraw);
    gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    gl.blitFramebuffer(0, 0, this.width, this.height, 0, 0, this.width, this.height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
  }

  updateHold(slot, now, frames) {
    // A long reduction interval can outlive the ring's readable source frame.
    // Keep a separate texture/record rather than falling back to a black frame.
    if (this.cachedGood) {
      this.hold.lastGood = this.cachedGood;
      this.hold.lastGoodTime = this.cachedGood.time;
    }
    const decision = this.hold.step({
      due: slot, frames, now, uncertain: this.uncertainAbout(slot), params: this.params
    });
    if (decision.swap) this.heldTextures.reverse();
    if (decision.loadHeld) this.retain(decision.loadHeld, this.heldTextures[0]);
    if (decision.loadNext) this.retain(decision.loadNext, this.heldTextures[1]);
    if (decision.mode === 'live' && !slot.failed && !slot.unsafe && !slot.reductionFallback
        && FD.HoldController.readable(slot) && (!this.cachedGood || slot.time - this.cachedGood.time >= 100)) {
      this.retain(slot, this.readableTexture);
      this.cachedGood = { ...FD.HoldController.record(slot), texture: this.readableTexture };
    }
    this.stats.mode = decision.mode;
    this.stats.reason = this.hold.reason;
    return decision;
  }

  // The cell values of whatever the base pass is about to draw.
  blendCells(slot, { weight, fade }) {
    const { held, next } = this.hold;
    const { targetCells, targetSignal } = this;
    const live = slot.cells ? slot : held;
    for (let c = 0; c < targetCells.length; c++) {
      targetCells[c] = live.cells[c];
      targetSignal[c] = live.signal[c];
      if (!held) continue;
      const heldCell = next ? held.cells[c] + (next.cells[c] - held.cells[c]) * fade : held.cells[c];
      const heldSignal = next ? held.signal[c] + (next.signal[c] - held.signal[c]) * fade : held.signal[c];
      targetCells[c] += (heldCell - targetCells[c]) * weight;
      targetSignal[c] += (heldSignal - targetSignal[c]) * weight;
    }
  }

  // Limiter and compressor state for this frame. Reads ahead only while the
  // picture is live, because a held picture has no future frames to protect.
  updateTone(slot, dt, weight, frames) {
    const { params, composite, lowest, peak, targetCells, targetSignal, cellOut } = this;
    const { held } = this.hold;
    for (let c = 0; c < composite.length; c++) {
      // Reduce the live/held pixels before optional smearing. A falling source
      // establishes the dim baseline; it must not leave the next flash's gain high.
      const reduced = Math.min(targetCells[c], cellOut[c]);
      this.pixelGain[c] = targetCells[c] > 0.000001 ? Math.min(1, reduced / targetCells[c]) : 1;
      composite[c] = reduced * Math.max(1, Math.min(CHROMA_LIMIT, targetSignal[c] / Math.max(targetCells[c], 0.001)));
      lowest[c] = composite[c];
      peak[c] = weight > 0 && held ? held.peak[c] : slot.peak?.[c] ?? 0;
    }
    if (weight === 0) {
      for (const frame of frames) {
        const ahead = frame.time - slot.time;
        if (ahead <= 0 || frame.failed || !frame.signal) continue;
        const spike = ahead <= params.spikeWindowMs;
        for (let c = 0; c < composite.length; c++) {
          if (spike && frame.signal[c] < lowest[c]) lowest[c] = frame.signal[c];
          if (ahead <= params.compAttackMs && frame.peak[c] > peak[c]) peak[c] = frame.peak[c];
        }
      }
    }
    const map = this.luminance.step({
      signal: composite, lowest, peak, flashing: params.temporalAmount > 0 ? this.flags : null, dt, threshold: params.compThreshold, ratio: params.compRatio,
      attackMs: params.compAttackMs, releaseMs: params.compReleaseMs, rate: params.limiterRate
    });
    for (let c = 0; c < this.pixelGain.length; c++) map[c * 2] *= this.pixelGain[c];
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.toneTexture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG16F, GRID_COLS, GRID_ROWS, 0, gl.RG, gl.FLOAT, map);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  }

  show(slot, now) {
    if (slot.failed && !this.params.failsafeFreeze) return;
    const frames = this.ring.filter((entry) => entry.time !== -Infinity);
    const dt = this.lastTime == null ? 0 : (slot.time - this.lastTime) / 1000;
    if (!slot.failed && slot.cells) {
      this.analyzer.hazardMap(slot.time, this.lookaheadMs, this.params.transitionsToTrigger, this.flags);
      const visibility = this.reductionProbe.step({ frame: slot, frames, flags: this.flags, params: this.params, dt });
      slot.reductionFallback = visibility.fallback;
      this.stats.reductionRetained = visibility.retained;
      this.stats.obscuredArea = visibility.obscured;
    }
    const decision = this.updateHold(slot, now, frames);
    const first = this.lastShown == null;
    this.lastTime = slot.time;
    if (decision.skip) return;
    this.blendCells(slot, decision);
    this.updateMap(slot, dt, first, decision);
    this.updateTone(slot, dt, decision.weight, frames);
    const gl = this.gl;
    const output = this.targets[this.lastIndex = (this.lastIndex ?? 0) ^ 1];
    const input = this.targets[this.lastIndex ^ 1];
    gl.viewport(0, 0, this.width, this.height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.baseTarget.buffer);
    gl.useProgram(this.base.program);
    this.bind(0, slot.failed ? this.heldTextures[0] : slot.texture, this.base.uniforms.live);
    this.bind(1, this.heldTextures[0], this.base.uniforms.heldA);
    this.bind(2, this.heldTextures[1], this.base.uniforms.heldB);
    this.bind(3, this.toneTexture, this.base.uniforms.tone);
    gl.uniform1f(this.base.uniforms.weight, decision.weight);
    gl.uniform1f(this.base.uniforms.fade, decision.fade);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, output.buffer);
    gl.useProgram(this.slew.program);
    this.bind(0, this.baseTarget.texture, this.slew.uniforms.frame);
    this.bind(1, input.texture, this.slew.uniforms.previous);
    this.bind(2, this.hazardTexture, this.slew.uniforms.hazard);
    gl.uniform1f(this.slew.uniforms.hazardStep, this.hazardRate * dt);
    gl.uniform1f(this.slew.uniforms.first, first ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.useProgram(this.present.program);
    this.bind(0, this.baseTarget.texture, this.present.uniforms.base);
    this.bind(1, output.texture, this.present.uniforms.smear);
    this.bind(3, this.toneTexture, this.present.uniforms.tone);
    gl.uniform1f(this.present.uniforms.smearOpacity, this.params.smearOpacity);
    gl.uniform1f(this.present.uniforms.threshold, this.params.compThreshold);
    gl.uniform1f(this.present.uniforms.ceiling, this.params.compCeiling);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.lastShown = slot;
    this.stats.frames++;
    this.stats.latencyMs = now - slot.time;
  }

  bind(unit, texture, location) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1i(location, unit);
  }

  updateMap(slot, dt, first, decision) {
    const { params } = this;
    this.analyzer.hazardMap(slot.time, this.lookaheadMs, params.transitionsToTrigger, this.flags);
    // Fully held pixels are static even when the source continues flashing.
    // Restore their visibility at the normal bounded rate, not the source's
    // flashing rate. The independent probe still evaluates the live source.
    if (decision?.weight === 1 && !this.hold.next) this.flags.fill(0);
    const { targetCells } = this;
    if (first || !this.cellOut) this.cellOut = targetCells.slice();
    let hazardCells = 0, activeCells = 0;
    for (let c = 0; c < this.flags.length; c++) {
      if (this.flags[c] > 0) hazardCells++;
      if (this.flags[c] > 0 || Math.abs(targetCells[c] - this.cellOut[c]) > AREA_CHANGE) activeCells++;
    }
    // Rises at once and falls over about 250 ms, so a wide flash cannot pump.
    this.area = Math.max(activeCells / this.flags.length, (this.area || 0) * Math.exp(-dt / 0.25));
    const divisor = FD.areaRateDivisor(this.area, params.areaWeight);
    // Wide-area dissolve: cap how fast the picture may cross-fade to each new
    // frame, lowering the effective frame rate from live (0) to ~3 fps at full.
    const dissolveFadeSec = FD.dissolveFadeSeconds(params.areaDissolve);
    const dissolveBlendCap = dissolveFadeSec > 0 ? Math.min(1, dt / dissolveFadeSec) : 1;
    const normalRate = params.normalRatePerSec / divisor;
    const hazardRate = params.hazardRatePerSec / divisor;
    for (let c = 0; c < this.flags.length; c++) {
      const reduction = this.flags[c] > 0
        ? params.temporalAmount * FD.areaReduction(FD.reductionCurve(this.flags[c], params.transitionDelta, params.midSlope), this.area, params.areaWeight)
        : 0;
      const delta = targetCells[c] - this.cellOut[c];
      const rate = normalRate ** (1 - reduction) * hazardRate ** reduction;
      const blend = Math.min(1, rate * dt / Math.max(Math.abs(delta), 0.0001));
      if (delta < 0) this.cellOut[c] = targetCells[c];
      else this.cellOut[c] += delta * blend;
      this.mapBytes[c * 2] = Math.round(reduction * 255);
      this.mapBytes[c * 2 + 1] = Math.round(Math.min(blend, dissolveBlendCap) * 255);
    }
    this.hazardRate = hazardRate;
    this.stats.hazardCells = hazardCells;
    this.stats.area = this.area;
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.hazardTexture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, GRID_COLS, GRID_ROWS, 0, gl.RG, gl.UNSIGNED_BYTE, this.mapBytes);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  }
};
