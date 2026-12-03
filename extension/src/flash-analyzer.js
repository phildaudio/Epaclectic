// Tracks opposing luminance and saturated-red transitions per grid cell.
// Based on the WCAG/BT.1702 working definitions. Also used by the tests to
// measure output, with fixed thresholds.
globalThis.FD = globalThis.FD || {};

const srgbToLinear = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  srgbToLinear[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

class Tracker {
  constructor(cells) {
    this.ext = new Float32Array(cells);
    this.dir = new Int8Array(cells);
    this.seen = new Uint8Array(cells);
  }
  // Returns the swing when value completes a transition of at least delta,
  // otherwise 0.
  step(c, value, delta, maxDarker) {
    if (!this.seen[c]) {
      this.seen[c] = 1;
      this.ext[c] = value;
      return 0;
    }
    const ext = this.ext[c];
    if (this.dir[c] >= 0 && value > ext) { this.ext[c] = value; this.dir[c] = 1; return 0; }
    if (this.dir[c] <= 0 && value < ext) { this.ext[c] = value; this.dir[c] = -1; return 0; }
    const swing = Math.abs(value - ext);
    if (swing < delta || Math.min(value, ext) >= maxDarker) return 0;
    this.dir[c] = value > ext ? 1 : -1;
    this.ext[c] = value;
    return swing;
  }
}

class FlashAnalyzer {
  static CAPACITY = 32;

  constructor(cols, rows, sub = 4) {
    this.cols = cols;
    this.rows = rows;
    this.sub = sub;
    this.cells = cols * rows;
    this.times = new Float64Array(this.cells * FlashAnalyzer.CAPACITY);
    this.swings = new Float32Array(this.cells * FlashAnalyzer.CAPACITY);
    this.head = new Uint32Array(this.cells);
    this.reset();
  }

  reset() {
    this.luma = new Tracker(this.cells);
    this.red = new Tracker(this.cells);
    this.times.fill(-Infinity);
    this.head.fill(0);
  }

  // rgba holds cols*sub by rows*sub pixels. Returns per-cell linear luminance.
  // detail, if given, also receives per-cell signal, peak and red. Signal weights
  // the strongest channel the way the slew shader does, so red is not lost.
  ingest(rgba, timeMs, delta, detail) {
    const { cols, rows, sub } = this;
    const width = cols * sub;
    const luminance = new Float32Array(this.cells);
    const samples = sub * sub;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        let r = 0, g = 0, b = 0, peak = 0;
        for (let y = 0; y < sub; y++) {
          let i = ((row * sub + y) * width + col * sub) * 4;
          for (let x = 0; x < sub; x++, i += 4) {
            const pr = srgbToLinear[rgba[i]], pg = srgbToLinear[rgba[i + 1]], pb = srgbToLinear[rgba[i + 2]];
            r += pr;
            g += pg;
            b += pb;
            peak = Math.max(peak, 0.2126 * pr + 0.7152 * pg + 0.0722 * pb);
          }
        }
        r /= samples; g /= samples; b /= samples;
        const c = row * cols + col;
        const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        luminance[c] = y;
        const sum = r + g + b;
        const redValue = sum > 0 && r / sum >= 0.8 ? Math.max(0, r - g - b) : 0;
        if (detail) {
          detail.signal[c] = Math.max(y, Math.max(r, g, b) * 0.5);
          detail.peak[c] = peak;
          detail.red[c] = redValue;
        }
        const lumaHit = this.luma.step(c, y, delta, 0.8);
        // WCAG working definition: (R-G-B)*320 > 20 on a 0..1 scale.
        const redHit = this.red.step(c, redValue, 20 / 320, Infinity);
        // Saturated red always counts as a full swing.
        if (lumaHit || redHit) this.record(c, timeMs, redHit ? 1 : lumaHit);
      }
    }
    return luminance;
  }

  record(c, timeMs, swing) {
    const cap = FlashAnalyzer.CAPACITY;
    const slot = c * cap + (this.head[c] % cap);
    this.times[slot] = timeMs;
    this.swings[slot] = swing;
    this.head[c]++;
  }

  count(c, fromMs, toMs) {
    const cap = FlashAnalyzer.CAPACITY;
    let n = 0;
    for (let i = c * cap; i < (c + 1) * cap; i++) {
      if (this.times[i] >= fromMs && this.times[i] <= toMs) n++;
    }
    return n;
  }

  // Largest swing recorded in a cell over the same window as count.
  maxSwing(c, fromMs, toMs) {
    const cap = FlashAnalyzer.CAPACITY;
    let swing = 0;
    for (let i = c * cap; i < (c + 1) * cap; i++) {
      if (this.times[i] >= fromMs && this.times[i] <= toMs && this.swings[i] > swing) swing = this.swings[i];
    }
    return swing;
  }

  // Writes the largest swing for cells with enough transitions around timeMs,
  // and 0 elsewhere. The window reaches into buffered future frames, which is
  // what makes this lookahead.
  hazardMap(timeMs, lookaheadMs, trigger, out) {
    const from = timeMs - 1000, to = timeMs + lookaheadMs;
    for (let c = 0; c < this.cells; c++) {
      out[c] = this.count(c, from, to) >= trigger ? this.maxSwing(c, from, to) : 0;
    }
    return out;
  }

  // Largest number of transitions any one cell shows in any 1 s window.
  peakTransitionsPerSecond() {
    const cap = FlashAnalyzer.CAPACITY;
    let peak = 0;
    for (let c = 0; c < this.cells; c++) {
      const list = Array.from(this.times.subarray(c * cap, (c + 1) * cap))
        .filter(Number.isFinite).sort((a, b) => a - b);
      for (let i = 0, start = 0; i < list.length; i++) {
        while (list[i] - list[start] > 1000) start++;
        peak = Math.max(peak, i - start + 1);
      }
    }
    return peak;
  }
}

FD.FlashAnalyzer = FlashAnalyzer;
