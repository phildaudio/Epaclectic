// Decides when the picture leaves the live frames for a held one. Works only on
// frame records, so it can be tested without a browser. Frames are known only as
// far ahead as the lookahead, so a hold can begin before an event only inside it.
globalThis.FD = globalThis.FD || {};

const RED_RISE = 20 / 320;
const BASELINE_TAU_MS = 300;
const MAX_BASELINE_STEP_MS = 100;

const maxDifference = (a, b) => {
  let max = 0;
  for (let c = 0; c < a.length; c++) max = Math.max(max, Math.abs(a[c] - b[c]));
  return max;
};

const ease = (t, amount) => t + (t * t * (3 - 2 * t) - t) * amount;

// Scores a frame as it arrives. The baseline drops at once but climbs slowly, so
// a rise is measured from the darkest recent level. It survives a seek, so a jump
// into a bright picture still counts.
FD.RiskTracker = class {
  constructor(cells) {
    this.cells = cells;
    this.reset();
  }

  reset() {
    this.luma = null;
    this.red = null;
    this.average = null;
  }

  // isFlashing(c) says whether cell c has enough transitions in the last second.
  // Rising cells are offset by falling ones: moving contrast does both at once and
  // leaves the picture's brightness alone, while a flash lifts the picture.
  measure(frame, dtMs, riseDelta, isFlashing) {
    const { cells } = this;
    if (!this.luma) {
      this.luma = frame.cells.slice();
      this.red = frame.red.slice();
      this.average = frame.cells.slice();
    }
    const blend = 1 - Math.exp(-Math.min(dtMs, MAX_BASELINE_STEP_MS) / BASELINE_TAU_MS);
    let flashing = 0, rising = 0, falling = 0;
    for (let c = 0; c < cells; c++) {
      if (isFlashing(c)) flashing++;
      if (frame.cells[c] - this.luma[c] >= riseDelta || frame.red[c] - this.red[c] >= RED_RISE) rising++;
      if (this.average[c] - frame.cells[c] >= riseDelta) falling++;
      this.luma[c] = Math.min(frame.cells[c], this.luma[c] + (frame.cells[c] - this.luma[c]) * blend);
      this.red[c] = Math.min(frame.red[c], this.red[c] + (frame.red[c] - this.red[c]) * blend);
      this.average[c] += (frame.cells[c] - this.average[c]) * blend;
    }
    return { flashingShare: flashing / cells, risingShare: Math.max(0, rising - falling) / cells };
  }
};

FD.HoldController = class {
  constructor() {
    this.reset();
    this.counts = { early: 0, late: 0, updates: 0 };
  }

  reset() {
    this.mode = 'live';
    this.reason = '';
    this.weight = 0;
    this.fade = 0;
    this.fadeMs = 0;
    this.held = null;
    this.next = null;
    this.lastGood = null;
    this.lastThreat = -Infinity;
    this.lastUpdate = -Infinity;
    this.lastDue = null;
  }

  blocked(frame, params) {
    // The renderer supplies output-reduction risk separately from raw flashes.
    // Legacy frame-only tests may supply their already-qualified risk as unsafe.
    return (frame.failed && params.failsafeFreeze)
      || ((frame.reductionFallback ?? frame.unsafe) && params.safeFrameHold);
  }

  static readable(frame) {
    if (!frame.cells?.length) return false;
    const mean = frame.cells.reduce((sum, value) => sum + value, 0) / frame.cells.length;
    return mean > 0.02 && mean < 0.98;
  }

  // Whether a hold may move to this frame. A frame inside a flashing section can
  // qualify, as long as it stays close to the held picture. Without that, updates
  // could never happen, because a hold ends when the flashing does.
  suitable(frame, params) {
    const { held } = this;
    if (frame.failed || !frame.cells || frame.time <= held.time) return false;
    let rising = 0, total = 0;
    for (let c = 0; c < frame.cells.length; c++) {
      const delta = frame.cells[c] - held.cells[c];
      total += Math.abs(delta);
      if (delta >= params.holdRiseDelta || frame.red[c] - held.red[c] >= RED_RISE) rising++;
    }
    return rising / frame.cells.length < params.holdArea
      && total / frame.cells.length <= params.holdMatch;
  }

  pickUpdate(due, frames, params) {
    let best = null;
    for (const frame of frames) {
      if (!this.suitable(frame, params)) continue;
      if (!best || Math.abs(frame.time - due.time) < Math.abs(best.time - due.time)) best = frame;
    }
    return best;
  }

  // Long enough for the steepest part of the eased curve to stay under the rate.
  transitionMs(from, to, params) {
    const needed = 1000 * maxDifference(from, to) / params.limiterRate;
    return Math.max(params.crossfadeMs, needed * (1 + 0.5 * params.crossfadeEase));
  }

  beginHold(due, uncertain, params, out) {
    const clean = !uncertain && !due.unsafe && FD.HoldController.readable(due) && !this.blocked(due, params);
    // Ring slots get reused, so a remembered frame only counts if it is unchanged.
    const source = clean ? due : this.lastGood?.time === this.lastGoodTime ? this.lastGood : null;
    this.reason = uncertain ? 'uncertain' : due.failed ? 'failure'
      : due.reductionFallback ? 'reduction' : clean ? 'lookahead' : 'late';
    this.counts[clean ? 'early' : 'late']++;
    this.mode = 'hold';
    this.weight = 1;
    if (source) {
      this.held = FD.HoldController.record(source);
      this.next = null;
      this.fade = 0;
      out.loadHeld = source;
    }
    this.lastUpdate = this.nowMs;
  }

  // Slots get reused, so a hold keeps its own copy of the frame's numbers.
  static record(frame) {
    return { time: frame.time, cells: frame.cells, signal: frame.signal, peak: frame.peak, red: frame.red };
  }

  stepFade(frameMs, due, frames, params, out) {
    if (this.next) {
      this.fade = Math.min(1, this.fade + frameMs / this.fadeMs);
      if (this.fade >= 1) {
        this.held = this.next;
        this.next = null;
        this.fade = 0;
        out.swap = true;
      }
    }
    const interval = FD.frameCycleIntervalMs(params.frameCycle);
    if (this.next || !this.held || this.nowMs - this.lastUpdate < interval) return;
    const update = this.pickUpdate(due, frames, params);
    if (!update) return;
    this.next = FD.HoldController.record(update);
    this.fade = 0;
    this.fadeMs = this.transitionMs(this.held.cells, update.cells, params);
    this.lastUpdate = this.nowMs;
    this.counts.updates++;
    out.loadNext = update;
  }

  // due is the frame reaching the display. frames is everything still buffered.
  // Returns which frames to copy and how far to blend them.
  step({ due, frames, now, uncertain, params }) {
    const out = { loadHeld: null, loadNext: null, swap: false, skip: false };
    this.nowMs = now;
    const frameMs = this.lastDue == null ? 0 : Math.max(0, due.time - this.lastDue);
    this.lastDue = due.time;
    let soonest = Infinity;
    for (const frame of frames) {
      if (frame.time >= due.time && frame.time < soonest && this.blocked(frame, params)) soonest = frame.time;
    }
    const threat = uncertain || soonest !== Infinity;
    const gap = soonest - due.time;
    const imminent = uncertain || gap <= params.holdGuardMs;
    // Thin buffering ends a hold as soon as it passes. Only a real event waits out
    // the release time.
    if (soonest !== Infinity) this.lastThreat = now;

    if (this.mode === 'recover' && threat) {
      this.mode = 'hold';
      const remaining = Math.max(frameMs, gap - params.holdGuardMs);
      this.weight = imminent ? 1 : Math.min(1, this.weight + (1 - this.weight) * frameMs / remaining);
    } else if (this.mode === 'live' && imminent) {
      this.beginHold(due, uncertain, params, out);
    } else if (this.mode === 'hold') {
      if (this.weight < 1) {
        const remaining = Math.max(frameMs, gap - params.holdGuardMs);
        this.weight = imminent || !threat ? 1 : Math.min(1, this.weight + (1 - this.weight) * frameMs / remaining);
      }
      this.stepFade(frameMs, due, frames, params, out);
      if (!threat && !this.next && now - this.lastThreat >= params.holdReleaseMs) {
        if (this.held && due.cells) {
          this.mode = 'recover';
          this.recoverStart = now;
          this.recoverMs = this.transitionMs(this.held.cells, due.cells, params);
        } else {
          this.mode = 'live';
          this.weight = 0;
        }
      }
    } else if (this.mode === 'recover') {
      const t = Math.min(1, (now - this.recoverStart) / this.recoverMs);
      this.weight = 1 - ease(t, params.crossfadeEase);
      if (t >= 1) {
        this.mode = 'live';
        this.weight = 0;
        this.held = null;
      }
    }

    if (this.mode === 'live' && !due.unsafe && FD.HoldController.readable(due) && !this.blocked(due, params) && !uncertain && !due.failed) {
      this.lastGood = due;
      this.lastGoodTime = due.time;
    }
    out.mode = this.mode;
    out.weight = this.weight;
    out.fade = ease(this.fade, params.crossfadeEase);
    // Nothing suitable has ever been shown, so draw nothing rather than this frame.
    out.skip = this.mode === 'hold' && !this.held;
    return out;
  }
};
