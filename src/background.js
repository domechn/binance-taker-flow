// MV3 service worker: owns the network (no page CSP, host_permissions bypass CORS).
// One feed per connected tab port. An open WebSocket with traffic keeps the worker alive
// (Chrome 116+); if the worker is still killed, the content script reconnects with its last id.
importScripts('core.js', 'feed.js');

// Last WebSocket host that opened, per market, tried first next time. Spot keeps the pre-1.4 key.
const HOST_KEY = { spot: 'takerFlowWsHost', usdm: 'takerFlowWsHost:usdm' };
const preferHost = {};
const hostLoaded = chrome.storage.local.get(Object.values(HOST_KEY)).then((r) => {
  for (const [m, k] of Object.entries(HOST_KEY)) preferHost[m] = r[k] || null;
}, () => {});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'taker-flow') return;
  let feed = null, gone = false;
  const post = (msg) => { try { port.postMessage(msg); } catch { if (feed) feed.close(); } };
  const start = (msg) => {
    if (feed) feed.close();
    const market = msg.market == null ? 'spot' : String(msg.market); // content scripts before 1.4 send no market
    try {
      feed = TakerFlowFeed.createFeed({
        market,
        symbol: String(msg.symbol),
        knownId: Number.isSafeInteger(msg.knownId) ? msg.knownId : null,
        deepFrom: Number.isFinite(msg.deepFrom) ? msg.deepFrom : null,
        preferHost: preferHost[market] || null,
        onHost: (h) => { if (h !== preferHost[market]) { preferHost[market] = h; chrome.storage.local.set({ [HOST_KEY[market]]: h }).catch(() => {}); } },
        onTrades: (t, E) => post({ type: 'trades', t, E }),
        onCoverage: (from, reset) => post({ type: 'coverage', from, reset: !!reset }),
        onStatus: (s) => post({ type: 'status', s }),
      });
    } catch (e) {
      post({ type: 'status', s: { ws: 'error: ' + e.message, ok: false, err: '', hist: 'off' } });
    }
  };
  port.onMessage.addListener((msg) => {
    if (!msg) return;
    // Storage is read once per worker start (a few ms); the WebSocket opens right after.
    if (msg.type === 'start') hostLoaded.then(() => { if (!gone) start(msg); });
    else if (msg.type === 'deep') hostLoaded.then(() => { if (feed) feed.deepen(Number.isFinite(msg.from) ? msg.from : null); });
  });
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError; // e.g. tab moved into bfcache: expected, not an error
    gone = true;
    if (feed) feed.close();
  });
});
