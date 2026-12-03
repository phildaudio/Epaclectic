// Finds videos and keeps each one in a known state. A video is hidden before it
// is confirmed processable, so a failure can never look like protection.
(() => {
  const guards = new Map();
  let settings = { ...FD.DEFAULTS };
  let tabActivated = false;

  const shouldRun = () => settings.master && (settings.autoActivate || tabActivated);

  // Called by the checkbox on a video. Off applies everywhere, like the popup's
  // master toggle; on also activates this tab when auto-start is off.
  const setEnabled = (enabled) => {
    if (enabled) tabActivated = true;
    settings = { ...settings, master: enabled };
    chrome.storage.local.set({ master: enabled });
    guards.forEach((guard) => guard.apply());
  };

  class Guard {
    constructor(video) {
      this.video = video;
      this.status = 'idle';
      this.reason = '';
      this.revealed = false;
      this.audio = new FD.AudioChain(video);
      this.canvas = document.createElement('canvas');
      this.canvas.style.cssText = 'position:absolute;pointer-events:none;z-index:2147483000;display:none';
      this.canvas.dataset.flashDamper = 'output';
      this.chrome = this.buildOverlay();
      for (const type of ['loadedmetadata', 'play', 'playing', 'seeking', 'emptied', 'loadstart']) {
        video.addEventListener(type, this.onMedia);
      }
      this.timer = setInterval(() => this.refresh(), 250);
      addEventListener('resize', this.place);
      document.addEventListener('fullscreenchange', this.place);
      document.addEventListener('visibilitychange', this.onVisibility);
      this.apply();
    }

    buildOverlay() {
      const host = document.createElement('div');
      host.style.cssText = 'position:absolute;z-index:2147483001;pointer-events:none;display:none';
      const root = host.attachShadow({ mode: 'closed' });
      root.innerHTML = `<style>
        .cover{position:absolute;inset:0;background:#111;color:#fff;display:none;flex-direction:column;
          gap:10px;align-items:center;justify-content:center;text-align:center;padding:16px;
          font:14px system-ui,sans-serif;pointer-events:auto;box-sizing:border-box}
        .cover.on{display:flex}
        button{font:inherit;padding:6px 12px;cursor:pointer}
        .pill{position:absolute;top:8px;left:8px;padding:3px 8px;border-radius:4px;background:#000c;color:#fff;
          font:12px system-ui,sans-serif;display:flex;align-items:center;gap:6px;pointer-events:auto}
        .pill.bad{background:#a01818}
        .pill input{margin:0;cursor:pointer}
      </style><div class="cover"><strong>Not protected</strong><span class="why"></span>
      <button type="button">Show unprocessed video</button></div>
      <label class="pill"><input type="checkbox" aria-label="Epaclectic on or off"><span></span></label>`;
      const cover = root.querySelector('.cover');
      root.querySelector('button').addEventListener('click', () => {
        this.revealed = true;
        this.apply();
      });
      const pill = root.querySelector('.pill');
      const toggle = root.querySelector('input');
      // Stops the player treating a click on the checkbox as play or pause.
      for (const type of ['click', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick']) {
        pill.addEventListener(type, (event) => event.stopPropagation());
      }
      toggle.addEventListener('change', () => setEnabled(toggle.checked));
      return { host, cover, toggle, why: root.querySelector('.why'), pill, label: root.querySelector('.pill span') };
    }

    onMedia = (event) => {
      if (event.type === 'seeking') this.chain?.flush();
      if (event.type === 'emptied' || event.type === 'loadstart') {
        this.revealed = false;
        this.stopVideo();
        this.fail = null;
      }
      this.apply();
    };

    onVisibility = () => {
      if (document.hidden) this.chain?.flush();
    };

    // Moves overlays next to the video without changing the page's layout.
    place = () => {
      const { video, canvas, chrome } = this;
      const parent = video.parentNode;
      if (!parent) return;
      if (canvas.parentNode !== parent) parent.insertBefore(canvas, video.nextSibling);
      if (chrome.host.parentNode !== parent) parent.insertBefore(chrome.host, canvas.nextSibling);
      const box = { left: video.offsetLeft, top: video.offsetTop, width: video.offsetWidth, height: video.offsetHeight };
      const fit = Math.min(box.width / (video.videoWidth || 1), box.height / (video.videoHeight || 1));
      const width = (video.videoWidth || box.width) * fit || box.width;
      const height = (video.videoHeight || box.height) * fit || box.height;
      Object.assign(canvas.style, {
        left: `${box.left + (box.width - width) / 2}px`, top: `${box.top + (box.height - height) / 2}px`,
        width: `${width}px`, height: `${height}px`
      });
      Object.assign(chrome.host.style, {
        left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px`
      });
    };

    setHidden(hidden) {
      if (hidden) this.video.style.setProperty('opacity', '0', 'important');
      else this.video.style.removeProperty('opacity');
      this.hiddenByUs = hidden;
    }

    blocker() {
      const { video } = this;
      if (video.mediaKeys) return 'This video is DRM protected, so its frames and audio cannot be read.';
      if (document.fullscreenElement === video) return 'Native fullscreen on the video element hides the processed picture.';
      if (!video.videoWidth) return null;
      try {
        (this.probeChain ||= new OffscreenCanvas(2, 2).getContext('2d', { willReadFrequently: true }));
        this.probeChain.drawImage(video, 0, 0, 2, 2);
        this.probeChain.getImageData(0, 0, 1, 1);
      } catch (error) {
        return 'This is cross-origin video without CORS, so the browser blocks reading it.';
      }
      return null;
    }

    apply() {
      this.place();
      this.chrome.host.style.display = 'block';
      if (!shouldRun()) { this.deactivate(); return this.report(); }
      if (this.revealed) { this.setHidden(false); this.stopVideo(); return this.report(); }
      const blocked = this.blocker();
      if (blocked) {
        this.stopVideo();
        this.fail = blocked;
        // Audio is left alone: routing unreadable media through Web Audio silences it.
      } else {
        this.fail = null;
        this.startProcessing();
      }
      const needsVideo = settings.video && (blocked ? settings.coverUnprotected : true);
      this.setHidden(needsVideo);
      this.report();
    }

    startProcessing() {
      const { video } = this;
      this.frozen = null;
      if (settings.video && video.videoWidth) {
        // A restored context starts empty, so the chain is rebuilt on it.
        if (this.chain?.contextRestored) this.chain = null;
        try {
          if (this.chain?.contextLost) throw new Error(this.chain.failure);
          this.chain ||= new FD.VideoChain(video, this.canvas);
          this.chain.assertReadable();
          this.chain.onDelayChange = delay => {
            if (shouldRun() && settings.video && !this.revealed && !this.fail) {
              this.audio.setDelay(delay + settings.syncOffsetMs);
            }
          };
          this.chain.start(FD.videoParams(settings), settings.lookaheadMs, settings.timingMode);
          if (this.chain.failure) throw new Error(this.chain.failure);
          this.canvas.style.display = 'block';
        } catch (error) {
          this.onChainFailure(error);
        }
      } else if (!settings.video) {
        this.stopVideo();
      }
      if (video.videoWidth && !this.fail) {
        // Audio on or off, it stays delayed so that it matches the delayed picture.
        this.audio.start().then(() => {
          // Read current state after async startup, not a stale delay or bypass value.
          if (!shouldRun() || this.revealed || this.fail) return;
          this.audio.configure(settings.audio, FD.audioParams(settings), settings.video
            ? (this.chain?.lookaheadMs ?? settings.lookaheadMs) + settings.syncOffsetMs : 0);
        });
      }
    }

    // The freeze needs a picture on the canvas. Without one, or with it switched
    // off, the video is stopped and covered as before.
    onChainFailure(error) {
      const { chain } = this;
      if (settings.failsafeFreeze && chain?.running && chain.lastShown && !chain.contextLost) {
        this.frozen = error.message;
        return;
      }
      this.fail = `Video processing failed: ${error.message}`;
      this.stopVideo();
    }

    stopVideo() {
      if (this.chain?.running) this.chain.stop();
      this.canvas.style.display = 'none';
    }

    deactivate() {
      this.stopVideo();
      this.setHidden(false);
      this.audio.configure(false, FD.audioParams(settings), 0);
    }

    refresh() {
      if (!this.video.isConnected) return this.destroy();
      if (this.video.videoWidth && shouldRun() && !this.revealed) this.apply();
      else this.report();
    }

    report() {
      const { video, chrome, chain, audio } = this;
      const videoOn = shouldRun() && settings.video && chain?.running && chain.lastShown;
      const audioOn = shouldRun() && settings.audio && audio.active;
      const problems = [];
      if (shouldRun()) {
        if (this.revealed) problems.push('Video shown unprocessed by your choice.');
        if (this.fail) problems.push(this.fail);
        if (this.frozen) problems.push(`Frozen on last suitable frame: ${this.frozen}`);
        if (settings.audio && audio.state === 'failed') problems.push(`Audio not processed: ${audio.error}`);
        else if (settings.audio && audio.state === 'running' && !audio.active) problems.push('Audio not processed yet; click the page to start it.');
      }
      const status = !shouldRun() ? 'off' : problems.length ? 'unprotected' : (videoOn || !settings.video) && (audioOn || !settings.audio) ? 'processing' : 'starting';
      this.status = status;
      chrome.cover.classList.toggle('on', shouldRun() && !!this.fail && settings.video && settings.coverUnprotected && !this.revealed);
      chrome.why.textContent = this.fail || '';
      chrome.toggle.checked = shouldRun();
      chrome.label.textContent = status === 'off' ? 'Epaclectic: off'
        : status === 'processing' && chain?.stats.mode === 'hold' ? 'Epaclectic: holding a frame (untested, not a medical device)'
        : status === 'processing' ? 'Epaclectic: processing (untested, not a medical device)'
        : status === 'starting' ? 'Epaclectic: starting, not yet processed' : 'Epaclectic: NOT PROTECTED';
      chrome.pill.className = status === 'unprotected' ? 'pill bad' : 'pill';
      const peaks = audio.measure();
      Object.assign(video.dataset, {
        fdStatus: status,
        fdAudioIn: peaks.input.toFixed(4),
        fdAudioOut: peaks.output.toFixed(4),
        fdVideoLatency: (chain?.stats.latencyMs ?? 0).toFixed(1),
        fdVideoWork: (chain?.stats.workMs ?? 0).toFixed(2),
        fdHazardCells: String(chain?.stats.hazardCells ?? 0),
        fdArea: (chain?.stats.area ?? 0).toFixed(3),
        fdMode: chain?.stats.mode ?? 'live',
        fdHoldReason: chain?.stats.reason ?? '',
        fdReductionRetained: String(chain?.stats.reductionRetained ?? 1),
        fdObscuredArea: String(chain?.stats.obscuredArea ?? 0),
        fdHoldEarly: String(chain?.hold.counts.early ?? 0),
        fdHoldLate: String(chain?.hold.counts.late ?? 0),
        fdHoldUpdates: String(chain?.hold.counts.updates ?? 0),
        fdStalled: String(!!chain?.stats.stalled),
        fdFrozen: this.frozen || '',
        fdShowWork: (chain?.stats.showMs ?? 0).toFixed(2),
        fdAudioDelay: String(audio.delayMs ?? 0),
        fdTimingMode: settings.timingMode,
        fdTargetDelay: String(chain?.lookaheadMs ?? 0),
        fdBaseLatency: String((audio.ctx?.baseLatency ?? 0) * 1000)
      });
      this.summary = { status, problems, timingMode: settings.timingMode, delayMs: chain?.lookaheadMs ?? 0, targetDelayMs: chain?.timing.targetMs ?? 0, hazardCells: chain?.stats.hazardCells ?? 0,
        mode: chain?.stats.mode ?? 'live', holdReason: chain?.stats.reason ?? '', latencyMs: chain?.stats.latencyMs ?? 0, audioDelayMs: audio.delayMs ?? 0, audioPeak: peaks };
    }

    destroy() {
      clearInterval(this.timer);
      this.stopVideo();
      this.canvas.remove();
      this.chrome.host.remove();
      removeEventListener('resize', this.place);
      document.removeEventListener('fullscreenchange', this.place);
      document.removeEventListener('visibilitychange', this.onVisibility);
      guards.delete(this.video);
    }
  }

  const scan = () => {
    for (const video of document.querySelectorAll('video')) {
      if (!guards.has(video)) guards.set(video, new Guard(video));
    }
  };

  const applyAll = () => guards.forEach((guard) => guard.apply());

  const publish = () => {
    if (!guards.size) return;
    const videos = [...guards.values()].map((guard) => guard.summary).filter(Boolean);
    chrome.runtime.sendMessage({ type: 'status', videos, url: location.href }).catch(() => {});
  };

  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === 'activate') { tabActivated = true; applyAll(); }
  });
  chrome.storage.onChanged.addListener(async () => {
    settings = await FD.loadSettings();
    applyAll();
  });

  // Metering in rAF gives the sync test fine-grained audio peaks.
  const meter = () => {
    guards.forEach((guard) => {
      if (guard.video.hasAttribute('data-fd-debug')) {
        const peaks = guard.audio.measure();
        guard.video.dataset.fdAudioIn = peaks.input.toFixed(4);
        guard.video.dataset.fdAudioOut = peaks.output.toFixed(4);
      }
    });
    requestAnimationFrame(meter);
  };

  FD.loadSettings().then((loaded) => {
    settings = loaded;
    scan();
    new MutationObserver(scan).observe(document, { childList: true, subtree: true });
    setInterval(publish, 1000);
    requestAnimationFrame(meter);
  });
})();
