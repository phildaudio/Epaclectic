// Keeps the latest status per tab and mirrors the worst state on the badge.
const tabs = new Map();

const RANK = { unprotected: 3, starting: 2, processing: 1, off: 0 };
const BADGE = {
  unprotected: ['!', '#a01818'],
  starting: ['…', '#666666'],
  processing: ['ON', '#1a6b3c'],
  off: ['', '#000000']
};

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.type === 'status' && sender.tab) {
    const tabId = sender.tab.id;
    const entry = tabs.get(tabId) || new Map();
    entry.set(sender.frameId, { videos: message.videos, url: message.url, at: Date.now() });
    tabs.set(tabId, entry);
    const worst = message.videos.reduce((a, v) => (RANK[v.status] > RANK[a] ? v.status : a), 'off');
    chrome.action.setBadgeText({ tabId, text: BADGE[worst][0] });
    chrome.action.setBadgeBackgroundColor({ tabId, color: BADGE[worst][1] });
  }
  if (message.type === 'getStatus') {
    const fresh = [...(tabs.get(message.tabId)?.values() || [])].filter((f) => Date.now() - f.at < 5000);
    reply(fresh.flatMap((f) => f.videos));
  }
});

chrome.tabs.onRemoved.addListener((tabId) => tabs.delete(tabId));
