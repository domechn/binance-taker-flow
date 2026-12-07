// Network side: aggTrade WebSocket with host fallback + backoff, and REST backfill.
// Runs in the MV3 service worker (importScripts) and in node (scripts/live-check.js).
(function (root) {
  'use strict';

  const WS_HOSTS = ['wss://stream.binance.com:9443', 'wss://stream.binance.com:443', 'wss://data-stream.binance.vision'];
  const REST_HOSTS = ['https://api.binance.com', 'https://data-api.binance.vision'];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Compact tuple sent over messaging: [aggId, timeMs, price, qty, buyerIsMaker, tradeCount]
  const toTuple = (t) => [t.a, t.T, +t.p, +t.q, t.m, t.l - t.f + 1];

  let pauseUntil = 0; // shared rate-limit gate for every feed in this worker/process

  async function getJSON(path, signal) {
    for (let attempt = 0; ; attempt++) {
      const wait = pauseUntil - Date.now();
      if (wait > 0) await sleep(wait);
      if (signal.aborted) throw new Error('aborted');
      let res;
      try {
        res = await fetch(REST_HOSTS[attempt % REST_HOSTS.length] + path, { signal });
      } catch (e) {
        if (signal.aborted) throw e;
        await sleep(Math.min(1000 * 2 ** attempt, 30000)); // network error: next host, backoff
        continue;
      }
      // aggTrades costs weight 4; limit is 6000/min per IP. Stay well under it.
      if (+res.headers.get('x-mbx-used-weight-1m') > 3000) pauseUntil = Math.max(pauseUntil, (Math.floor(Date.now() / 60000) + 1) * 60000);
      if (res.status === 429 || res.status === 418) {
        pauseUntil = Date.now() + (+res.headers.get('retry-after') || 60) * 1000;
        continue;
      }
      if (res.status >= 400 && res.status < 500) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      if (!res.ok) { await sleep(Math.min(1000 * 2 ** attempt, 30000)); continue; }
      return res.json();
    }
  }

  // Fetch ids [lowId, hi] newest-first by fromId pages, stopping once older than fromMs.
  // Newest-first means the 1m window is complete after the first round.
  async function backfillDown({ S, hi, lowId, fromMs, onTrades, onProgress, signal, concurrency = 4 }) {
    let oldest = Infinity;
    while (hi >= lowId) {
      const pages = [];
      for (let k = 0; k < concurrency && hi >= lowId; k++) {
        const lo = Math.max(lowId, hi - 999);
        pages.push(getJSON(`/api/v3/aggTrades?symbol=${S}&fromId=${lo}&limit=${hi - lo + 1}`, signal));
        hi = lo - 1;
      }
      for (const rows of await Promise.all(pages)) {
        if (!rows.length) continue;
        onTrades(rows.map(toTuple));
        oldest = Math.min(oldest, rows[0].T);
      }
      if (onProgress) onProgress(oldest);
      if (oldest < fromMs) break;
    }
  }

  // knownId: last aggregate id the consumer already has contiguously (null = fresh start).
  function createFeed({ symbol, knownId = null, backfillFrom, onTrades, onCoverage = () => {}, onStatus = () => {}, WS = root.WebSocket }) {
    if (!/^[a-z0-9]{2,30}$/.test(symbol)) throw new Error('bad symbol ' + symbol);
    const S = symbol.toUpperCase();
    const ctl = new AbortController();
    let ws, timer, hostIdx = 0, failures = 0, closed = false, lastLiveId = knownId, chain = Promise.resolve();

    function fill(lowId) {
      const full = lowId === 0;
      chain = chain.then(async () => {
        const fromMs = backfillFrom(Date.now());
        const latest = (await getJSON(`/api/v3/aggTrades?symbol=${S}&limit=1`, ctl.signal))[0];
        if (latest) await backfillDown({ S, hi: latest.a, lowId, fromMs, onTrades, signal: ctl.signal, onProgress: full ? onCoverage : null });
        if (full) onCoverage(fromMs);
      }).catch((e) => { if (!closed) onStatus('backfill error: ' + e.message); });
    }

    function connect() {
      if (closed) return;
      let opened = false;
      onStatus('connecting');
      ws = new WS(`${WS_HOSTS[hostIdx]}/ws/${symbol}@aggTrade`);
      ws.onopen = () => {
        opened = true;
        onStatus('live');
        fill(lastLiveId == null ? 0 : lastLiveId + 1); // full backfill, or only the gap since the last id
      };
      ws.onmessage = (ev) => {
        const t = JSON.parse(ev.data);
        if (t.e !== 'aggTrade') return;
        failures = 0;
        if (lastLiveId == null || t.a > lastLiveId) lastLiveId = t.a;
        onTrades([toTuple(t)], t.E);
      };
      ws.onerror = () => {}; // onclose follows
      ws.onclose = () => {
        if (closed) return;
        if (!opened) hostIdx = (hostIdx + 1) % WS_HOSTS.length; // never connected: try the next host
        const delay = Math.min(1000 * 2 ** failures++, 30000);
        onStatus(`reconnecting in ${delay / 1000}s`);
        timer = setTimeout(connect, delay);
      };
    }

    connect();
    return {
      close() { closed = true; ctl.abort(); clearTimeout(timer); if (ws) ws.close(); },
    };
  }

  const api = { createFeed, getJSON, toTuple, WS_HOSTS, REST_HOSTS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TakerFlowFeed = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
