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
  // Live trades go out as one flat array [id, timeMs, price, qty, buyerIsMaker, count, id, ...] per 100 ms, not one
  // message per trade (busy pairs: thousands per second). off: exchange clock minus ours at the last streamed trade.
  let queue = [], off = null, flushTimer = null;
  const flush = () => {
    clearTimeout(flushTimer); flushTimer = null;
    if (queue.length) { post({ type: 'trades', t: queue, off }); queue = []; }
  };
  const onTrades = (ts, E) => {
    for (const t of ts) queue.push(t[0], t[1], t[2], t[3], t[4], t[5]);
    if (E) off = E - Date.now();
    if (ts.length > 1) flush(); // a REST page: already a batch, deliver now (first numbers)
    else if (!flushTimer) flushTimer = setTimeout(flush, 100);
  };
  const start = (msg) => {
    if (feed) feed.close();
    clearTimeout(flushTimer); flushTimer = null; queue = [];
    const market = msg.market == null ? 'spot' : String(msg.market); // content scripts before 1.4 send no market
    try {
      feed = TakerFlowFeed.createFeed({
        market,
        symbol: String(msg.symbol),
        knownId: Number.isSafeInteger(msg.knownId) ? msg.knownId : null,
        deepFrom: Number.isFinite(msg.deepFrom) ? msg.deepFrom : null,
        preferHost: preferHost[market] || null,
        onHost: (h) => { if (h !== preferHost[market]) { preferHost[market] = h; chrome.storage.local.set({ [HOST_KEY[market]]: h }).catch(() => {}); } },
        onTrades,
        onCoverage: (from, reset) => { flush(); post({ type: 'coverage', from, reset: !!reset }); }, // keep message order
        onStatus: (s) => { flush(); post({ type: 'status', s }); },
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
    clearTimeout(flushTimer); queue = [];
    if (feed) feed.close();
  });
});
