const statusBox = document.getElementById('status');
const saveError = document.getElementById('save-error');
const PERCENT = ['areaWeight', 'areaDissolve', 'holdArea', 'smearOpacity', 'crossfadeEase'];
const HOLD_REASON = { lookahead: 'event seen ahead', late: 'event not seen in time', uncertain: 'too little video buffered', failure: 'detection failed', reduction: 'light reduction obscures the picture' };
const RANK = { unprotected: 4, starting: 3, processing: 2, off: 1 };
let settings;
let writes = Promise.resolve();

// Mid's UI amount runs upward while the existing processor's slope runs downward.
const midAmount = slope => (3 - slope) / 2.75 * 100;
const midSlope = amount => Number((3 - amount / 100 * 2.75).toFixed(8));
const holdSensitivity = area => (1 - area) / 0.95 * 100;
const holdArea = sensitivity => Number((1 - sensitivity / 100 * 0.95).toFixed(8));
// Controls where a lower stored value means more reduction, shown as a 0-100%
// amount that rises with reduction so the slider is not inverted.
const INVERT = { compThreshold: [0.05, 1], compCeiling: [0.1, 1], limiterRate: [0.25, 10] };
const invAmount = (key, value) => { const [lo, hi] = INVERT[key]; return (hi - value) / (hi - lo) * 100; };
const invStored = (key, amount) => { const [lo, hi] = INVERT[key]; return Number((hi - amount / 100 * (hi - lo)).toFixed(8)); };
const displayValue = (key, value) => INVERT[key] ? invAmount(key, value) : key === 'midSlope' ? midAmount(value) : key === 'holdArea' ? holdSensitivity(value) : value;
const storedValue = (key, value) => INVERT[key] ? invStored(key, value) : key === 'midSlope' ? midSlope(value) : key === 'holdArea' ? holdArea(value) : value;
const lightPosition = key => key === 'midSlope' ? midAmount(settings[key]) / 100 : settings[key] / 4;

function formatted(key, value) {
  if (INVERT[key]) return `${Math.round(invAmount(key, value))}%`;
  if (key === 'holdArea') return `${Math.round(holdSensitivity(value))}%`;
  if (PERCENT.includes(key) || key.endsWith('Strength')) return `${Math.round(value * 100)}%`;
  if (key === 'midSlope') return `${Math.round(midAmount(value))}%`;
  if (key === 'compRatio') return `${value}:1`;
  if (key.endsWith('Ms')) return `${value} ms`;
  if (key === 'frameCycle') return value === 0 ? 'Keep frame' : `${value} / 5 s`;
  return String(value);
}

function show(key, value) {
  const label = document.querySelector(`[data-show="${key}"]`);
  if (label) label.textContent = formatted(key, value);
  const input = document.querySelector(`[data-key="${key}"]`);
  if (input?.type === 'range') {
    input.value = displayValue(key, value);
    input.setAttribute('aria-valuetext', formatted(key, value));
  }
}

function updateBypass() {
  document.getElementById('light-controls').disabled = !settings.master || !settings.video;
  document.getElementById('hold-sensitivity').disabled = !settings.safeFrameHold;
  document.getElementById('sound-controls').disabled = !settings.master || !settings.audio;
}

function setStatus(kind, message) {
  statusBox.className = kind;
  statusBox.textContent = message;
}

async function init() {
  settings = { linkLight: false, ...await FD.loadSettings() };
  for (const input of document.querySelectorAll('[data-key]')) {
    const key = input.dataset.key;
    const isBox = input.type === 'checkbox';
    const isChoice = input.tagName === 'SELECT';
    if (isBox) input.checked = settings[key]; else input.value = displayValue(key, settings[key]);
    show(key, settings[key]);
    input.addEventListener('input', () => {
      let value = isBox ? input.checked : isChoice ? input.value : storedValue(key, Number(input.value));
      const patch = {};
      if (settings.linkLight && ['midSlope', 'videoStrength'].includes(key)) {
        const other = key === 'midSlope' ? 'videoStrength' : 'midSlope';
        const from = lightPosition(key);
        const partner = lightPosition(other);
        const target = key === 'midSlope' ? midAmount(value) / 100 : value / 4;
        // Stop both at the first limit so the offset survives reversing direction.
        const delta = Math.max(-Math.min(from, partner), Math.min(1 - Math.max(from, partner), target - from));
        value = key === 'midSlope' ? midSlope((from + delta) * 100) : Number(((from + delta) * 4).toFixed(8));
        patch[other] = other === 'midSlope' ? midSlope((partner + delta) * 100) : Number(((partner + delta) * 4).toFixed(8));
      }
      patch[key] = value;
      Object.assign(settings, patch);
      for (const [changedKey, changedValue] of Object.entries(patch)) show(changedKey, changedValue);
      updateBypass();
      // Serialize rapid slider changes so the final saved value is the final gesture.
      writes = writes.then(() => chrome.storage.local.set(patch)).catch(() => {
        saveError.textContent = 'This change could not be saved. Reopen the popup and try again.';
        saveError.hidden = false;
      });
    });
  }
  updateBypass();
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const activate = document.getElementById('activate');
  activate.disabled = !tab?.id;
  activate.addEventListener('click', async () => {
    try {
      await chrome.tabs.sendMessage(tab.id, { type: 'activate' });
      await poll();
    } catch {
      setStatus('unprotected', 'Cannot activate here. Open a supported video page and reload it.');
    }
  });
  async function poll() {
    if (!settings.master) return setStatus('', 'Bypassed · Epaclectic is off');
    if (!tab?.id) return setStatus('', 'No active tab available.');
    try {
      const videos = await chrome.runtime.sendMessage({ type: 'getStatus', tabId: tab.id });
      if (!settings.master) return setStatus('', 'Bypassed · Epaclectic is off');
      if (!videos?.length) return setStatus('', 'No video detected on this page.');
      const lead = [...videos].sort((a, b) => (RANK[b.status] || 0) - (RANK[a.status] || 0))[0];
      const title = { processing: 'Processing', starting: 'Starting · not yet processed', off: 'Bypassed', unprotected: 'Not protected' }[lead.status] || 'Waiting';
      const problems = [...new Set(videos.flatMap(v => v.problems || []))];
      const held = videos.find(v => v.status === 'processing' && v.mode === 'hold');
      setStatus(lead.status, [
        `${title} · ${videos.length} video${videos.length === 1 ? '' : 's'}`,
        ...problems,
        lead.status === 'processing' && Number.isFinite(lead.delayMs) ? `${lead.timingMode === 'time' ? 'Time optimization' : 'Performance'}: ${Math.round(lead.delayMs)} ms buffer, ${Math.round(lead.audioDelayMs || 0)} ms audio` : '',
        held ? `Holding a frame: ${HOLD_REASON[held.holdReason] || 'hold'}` : ''
      ].filter(Boolean).join('\n'));
    } catch {
      setStatus('unprotected', 'Status unavailable. Reload this page to reconnect.');
    }
  }
  document.querySelector('[data-key="master"]').addEventListener('input', poll);
  await poll();
  const timer = setInterval(poll, 1000);
  window.addEventListener('pagehide', () => clearInterval(timer), { once: true });
}

init().catch(() => {
  setStatus('unprotected', 'Could not load settings. Reopen the popup to try again.');
  document.querySelectorAll('input, select, button').forEach(input => { input.disabled = true; });
});
