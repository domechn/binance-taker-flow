// MV3 service worker: owns the network (no page CSP, host_permissions bypass CORS).
// One feed per connected tab port. An open WebSocket with traffic keeps the worker alive
// (Chrome 116+); if the worker is still killed, the content script reconnects with its last id.
importScripts('core.js', 'feed.js');

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'taker-flow') return;
  let feed = null;
  const post = (msg) => { try { port.postMessage(msg); } catch { if (feed) feed.close(); } };
  port.onMessage.addListener((msg) => {
    if (!msg || msg.type !== 'start') return;
    if (feed) feed.close();
    try {
      feed = TakerFlowFeed.createFeed({
        symbol: String(msg.symbol),
        knownId: Number.isSafeInteger(msg.knownId) ? msg.knownId : null,
        backfillFrom: TakerFlowCore.backfillStart,
        onTrades: (t, E) => post({ type: 'trades', t, E }),
        onCoverage: (from) => post({ type: 'coverage', from }),
        onStatus: (s) => post({ type: 'status', s }),
      });
    } catch (e) {
      post({ type: 'status', s: 'error: ' + e.message });
    }
  });
  port.onDisconnect.addListener(() => { if (feed) feed.close(); });
});
