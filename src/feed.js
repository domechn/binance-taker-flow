// Network side: aggTrade WebSocket raced across hosts, stall watchdog, a REST polling fallback when no
// WebSocket host works (e.g. HTTPS-only proxies), a one-request light backfill and an optional deep backfill.
// Runs in the MV3 service worker (importScripts) and in node (scripts/live-check.js, tests).
(function (root) {
  'use strict';

  // [label, url builder], in try order. /stream?streams= is the combined-stream path; some proxies only pass one.
  // :9443 is last: on some networks its handshake never completes, while :443 and vision open in ~300 ms.
  const WS_HOSTS = [
    ['443', (s) => `wss://stream.binance.com:443/ws/${s}@aggTrade`],
    ['vision', (s) => `wss://data-stream.binance.vision/ws/${s}@aggTrade`],
    ['443 combined', (s) => `wss://stream.binance.com:443/stream?streams=${s}@aggTrade`],
    ['vision combined', (s) => `wss://data-stream.binance.vision/stream?streams=${s}@aggTrade`],
    ['9443', (s) => `wss://stream.binance.com:9443/ws/${s}@aggTrade`],
  ];
  const LATE_HOST = '9443'; // never moved to the front, even if it was the last one that worked
  const REST_HOSTS = ['https://api.binance.com', 'https://data-api.binance.vision'];
  // USD-M futures: only the /market/ paths carry aggTrade. The legacy fstream /ws/ path still opens (and answers
  // LIST_SUBSCRIPTIONS) but sends no trades, so it must never win the race. fstream1, fstream-mm and :9443 do not
  // open and fapi1-3 redirect to the website (checked from an AWS Tokyo host), so there is no alternative host.
  const FUTURES_WS_HOSTS = [
    ['fstream', (s) => `wss://fstream.binance.com/market/ws/${s}@aggTrade`],
    ['fstream combined', (s) => `wss://fstream.binance.com/market/stream?streams=${s}@aggTrade`],
  ];
  // Per market: WS hosts, REST hosts + aggTrades path, weight budget, poll interval, and its own rate-limit state
  // (spot and futures have separate per-IP limits). Futures aggTrades costs 20 of 2400 weight/min, so it polls slower.
  const MARKETS = {
    spot: { ws: WS_HOSTS, late: LATE_HOST, rest: REST_HOSTS, path: '/api/v3/aggTrades', weightCap: 3000, poll: 1000, gate: { pauseUntil: 0, restIdx: 0 } },
    usdm: { ws: FUTURES_WS_HOSTS, late: null, rest: ['https://fapi.binance.com'], path: '/fapi/v1/aggTrades', weightCap: 1200, poll: 2000, gate: { pauseUntil: 0, restIdx: 0 } },
  };
  // Host order with the last working host first (unless it is the late fallback).
  const hostOrder = (prefer, mk = MARKETS.spot) => (prefer === mk.late ? [...mk.ws] : [...mk.ws].sort((a, b) => (b[0] === prefer) - (a[0] === prefer)));
  const TIMING = {
    connectTimeout: 3000, // a WS attempt not open by then has failed
    stagger: 300, // Happy-Eyeballs: start the next host this long after the previous one...
    maxParallel: 2, // ...with at most this many attempts in flight
    stallAfter: 60000, // open but silent: send LIST_SUBSCRIPTIONS
    pingTimeout: 15000, // no reply to that: reconnect
    restAfter: 4000, // WS not live this long (or 2 failed rounds): start REST polling
    wsRetryWhilePolling: 60000,
    fetchTimeout: 15000,
    watch: 1000,
    gapSpan: 5 * 60000, // without deep backfill, a gap fill reaches back at most this far
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const noop = () => {};
  // Compact tuple sent over messaging: [aggId, timeMs, price, qty, buyerIsMaker, tradeCount]
  const toTuple = (t) => [t.a, t.T, +t.p, +t.q, t.m, t.l - t.f + 1];
  const hostName = (h) => h.replace('https://', '');
  const defaultFetch = (u, o) => fetch(u, o); // plain call: a detached fetch keeps the right `this`

  // report(msg) gets a short diagnostic per failed attempt; it retries network/geo/5xx errors forever with backoff.
  // mk.gate is shared by every feed of that market in this worker/process: pauseUntil (rate limit) and restIdx
  // (last REST host that worked, sticky, so a blocked host costs one failure, not one per call).
  async function getJSON(path, signal, report = noop, fetchFn = defaultFetch, fetchTimeout = TIMING.fetchTimeout, mk = MARKETS.spot) {
    const g = mk.gate, hosts = mk.rest;
    for (let attempt = 0; ; attempt++) {
      const wait = g.pauseUntil - Date.now();
      if (wait > 0) await sleep(wait);
      if (signal.aborted) throw new Error('aborted');
      const idx = (g.restIdx + attempt) % hosts.length, host = hosts[idx];
      const backoff = () => sleep(Math.min(1000 * 2 ** Math.floor(attempt / hosts.length), 30000));
      let res;
      try {
        res = await fetchFn(host + path, { signal: AbortSignal.any([signal, AbortSignal.timeout(fetchTimeout)]) });
      } catch (e) {
        if (signal.aborted) throw e;
        report(`rest ${hostName(host)} ${e.name === 'TimeoutError' ? 'timeout' : 'network error'}`);
        await backoff();
        continue;
      }
      // Spot aggTrades costs weight 4 of 6000/min per IP, futures 20 of 2400. Stay well under it.
      if (+res.headers.get('x-mbx-used-weight-1m') > mk.weightCap) g.pauseUntil = Math.max(g.pauseUntil, (Math.floor(Date.now() / 60000) + 1) * 60000);
      if (res.status === 429 || res.status === 418) {
        g.pauseUntil = Date.now() + (+res.headers.get('retry-after') || 60) * 1000;
        report(`rest HTTP ${res.status} rate limited`);
        continue;
      }
      if (res.status === 451 || res.status === 403) { // geo-block / proxy deny: try the other host
        report(`rest HTTP ${res.status} ${res.status === 451 ? 'geo-blocked' : 'forbidden'} (${hostName(host)})`);
        await backoff();
        continue;
      }
      if (res.status >= 400 && res.status < 500) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      if (!res.ok) { report(`rest HTTP ${res.status} (${hostName(host)})`); await backoff(); continue; }
      g.restIdx = idx;
      return res.json();
    }
  }

  // Fetch ids [lowId, hi] newest-first by fromId pages, stopping once older than fromMs.
  // onProgress(oldestMs, lowestId) after each round: everything from lowestId up to hi has been delivered.
  // P: aggTrades path with the symbol ("/api/v3/aggTrades?symbol=BTCUSDT").
  async function backfillDown({ P, hi, lowId, fromMs, onTrades, onProgress = noop, get, concurrency = 4 }) {
    let oldest = Infinity;
    while (hi >= lowId && !(oldest < fromMs)) {
      const pages = [];
      for (let k = 0; k < concurrency && hi >= lowId; k++) {
        const lo = Math.max(lowId, hi - 999);
        pages.push(get(`${P}&fromId=${lo}&limit=${hi - lo + 1}`));
        hi = lo - 1;
      }
      for (const rows of await Promise.all(pages)) {
        if (!rows.length) continue;
        onTrades(rows.map(toTuple));
        oldest = Math.min(oldest, rows[0].T);
      }
      onProgress(oldest, hi + 1);
    }
    return { oldest, low: hi + 1 };
  }

  // knownId: last aggregate id the consumer already has contiguously (null = fresh start).
  // deepFrom: epoch ms to backfill history to (null = light mode: one REST request, then live only).
  // onCoverage(fromMs, reset): trades from fromMs on are complete (reset: forget older coverage, there is a hole).
  // onStatus({ ws, ok, mode, err, hist }): ws/hist are short texts for the user, ok = data is flowing.
  // market: 'spot' or 'usdm' (USD-M futures); symbol is lowercase as in the stream name ("btcusdt", "btcusdt_261225").
  function createFeed({
    market = 'spot', symbol, knownId = null, deepFrom = null, preferHost = null, onTrades, onCoverage = noop, onStatus = noop, onHost = noop,
    WS = root.WebSocket, fetch: fetchFn = defaultFetch, log = (...a) => console.log('[taker-flow]', ...a), timing = {},
  }) {
    const mk = Object.hasOwn(MARKETS, market) ? MARKETS[market] : null;
    if (!mk) throw new Error('bad market ' + market);
    if (!/^[a-z0-9_]{2,30}$/.test(symbol)) throw new Error('bad symbol ' + symbol);
    const T = { ...TIMING, poll: mk.poll, ...timing };
    const S = symbol.toUpperCase(), P = `${mk.path}?symbol=${S}`;
    const ctl = new AbortController();
    // topId: highest id such that everything from the first fill up to it has been delivered.
    let topId = knownId, chain = Promise.resolve(), closed = false;
    let sock = null, wsTimer = null, cancelRound = noop, pollTimer = null, rounds = 0, wsDownSince = Date.now(), lastHost = preferHost;
    let polling = false, pollGen = 0, pollOk = false, wsDetail = 'connecting', restErr = '', lastStatus = '';
    // Deep backfill: runs outside the REST queue so it never delays gap fills or polling.
    // deepLow/deepLowT: lowest id (and its time) delivered contiguously up to the head; resuming starts below knownId.
    let deepTarget = deepFrom, deepLow = knownId == null ? null : knownId + 1, deepLowT = knownId == null ? Infinity : Date.now();
    let deepCtl = null, deepErr = '';

    const getWith = (signal) => (path) => getJSON(path, signal, (m) => { if (m !== restErr) log(S, m); restErr = m; emit(); }, fetchFn, T.fetchTimeout, mk)
      .then((r) => { if (restErr) { restErr = ''; emit(); } return r; });
    const get = getWith(ctl.signal);

    function histText() {
      if (deepTarget == null) return 'off';
      if (deepErr) return 'error: ' + deepErr;
      if (deepLow == null) return 'waiting';
      if (deepLowT <= deepTarget || deepLow <= 0) return 'done';
      const top = Date.now();
      return `loading ${Math.max(0, Math.min(99, Math.floor((100 * (top - deepLowT)) / (top - deepTarget))))}%`;
    }
    function emit() {
      if (closed) return;
      const ws = sock && sock.live;
      const st = {
        ws: ws ? `live (${sock.label})` : polling && pollOk ? `rest poll · ${wsDetail}` : wsDetail,
        ok: !!ws || (polling && pollOk), mode: ws ? 'ws' : polling && pollOk ? 'rest' : null, err: restErr, hist: histText(),
      };
      const key = JSON.stringify(st);
      if (key !== lastStatus) { lastStatus = key; onStatus(st); }
    }

    // Queued REST work runs one at a time, so topId only moves forward contiguously.
    function enqueue(job) {
      const p = chain.then(job);
      chain = p.catch((e) => { if (!closed) { restErr = 'rest ' + e.message; log(S, restErr); emit(); } });
      return p;
    }

    const fill = () => enqueue(async () => {
      if (topId == null) { // first fill: one request for the newest 1000 trades (covers the current minute on most pairs)
        const rows = await get(`${P}&limit=1000`);
        if (!rows.length) return;
        onTrades(rows.map(toTuple));
        topId = rows[rows.length - 1].a;
        deepLow = rows[0].a; deepLowT = rows[0].T;
        onCoverage(rows[0].T + 1); // +1 ms: an older aggTrade can share rows[0]'s timestamp
        emit();
        runDeep();
        return;
      }
      // Gap after topId (WS reconnect, worker restart). Bounded: a long sleep leaves a hole, reported as a reset.
      const latest = (await get(`${P}&limit=1`))[0];
      if (!latest || latest.a <= topId) return;
      const fromMs = Math.min(Date.now() - T.gapSpan, deepTarget == null ? Infinity : deepTarget);
      const r = await backfillDown({ P, hi: latest.a, lowId: topId + 1, fromMs, onTrades, get });
      if (r.low > topId + 1) { // gave up before reaching topId
        log(S, `gap too long, coverage restarts at ${new Date(r.oldest).toISOString()}`);
        onCoverage(r.oldest + 1, true);
        abortDeep(); deepLow = r.low; deepLowT = r.oldest; runDeep();
      }
      topId = Math.max(topId, latest.a); // only after success, so a failed fill is retried
    });

    function abortDeep() { if (deepCtl) deepCtl.abort(); deepCtl = null; }
    async function runDeep() {
      if (closed || deepCtl || deepTarget == null || deepLow == null || deepLowT <= deepTarget || deepLow <= 0) return emit();
      const dc = deepCtl = new AbortController();
      deepErr = '';
      log(S, `deep backfill to ${new Date(deepTarget).toISOString()}`);
      emit();
      try {
        await backfillDown({
          P, hi: deepLow - 1, lowId: 0, fromMs: deepTarget, concurrency: 2, get: getWith(AbortSignal.any([ctl.signal, dc.signal])),
          onTrades: (t) => { if (!dc.signal.aborted) onTrades(t); },
          onProgress: (oldest, low) => {
            if (dc.signal.aborted) return;
            deepLow = low; deepLowT = Math.min(deepLowT, oldest);
            onCoverage(deepLowT + 1);
            emit();
          },
        });
      } catch (e) {
        if (!dc.signal.aborted && !closed) { deepErr = e.message; log(S, 'deep backfill failed', e.message); }
      }
      if (deepCtl !== dc) return; // aborted and possibly restarted
      deepCtl = null;
      if (!deepErr) runDeep(); // the target may have moved back meanwhile
      else emit();
    }

    function adopt(me) {
      sock = me; me.live = true; me.lastMsg = Date.now(); rounds = 0; lastHost = me.label;
      if (polling) { polling = false; clearTimeout(pollTimer); log(S, 'ws back, stopping REST poll'); }
      log(S, `ws ${me.label} open`);
      onHost(me.label);
      const s = me.ws;
      s.onmessage = (ev) => {
        if (sock !== me) return;
        me.lastMsg = Date.now(); me.pingAt = 0;
        const d = JSON.parse(ev.data), t = d.data || d; // combined stream wraps as {stream, data}
        if (t.e !== 'aggTrade') return;
        if (t.a > me.top) me.top = t.a;
        if (me.synced && t.a > topId) topId = t.a;
        onTrades([toTuple(t)], t.E);
      };
      s.onclose = (ev) => me.fail(`closed (code ${ev.code})`);
      me.fail = (why) => {
        if (sock !== me || closed) return;
        sock = null; wsDownSince = Date.now();
        s.onmessage = s.onclose = null;
        try { s.close(); } catch { /* ignore */ }
        wsDetail = `${me.label} ${why} → reconnecting`;
        log(S, wsDetail);
        emit();
        wsTimer = setTimeout(connect, 1000); // was working: race again soon, that host first
      };
      emit();
      // The gap fill fetches "latest" after open, so it reaches the first streamed id.
      fill().then(() => { if (sock === me) { me.synced = true; if (me.top > topId) topId = me.top; } }, noop);
    }

    // One round: start hosts staggered (last working host first), keep the first that opens, close the rest.
    function connect() {
      if (closed) return;
      const order = hostOrder(lastHost, mk);
      const tries = new Set();
      let next = 0, failed = 0, won = false, lastErr = '';
      const detail = () => {
        wsDetail = `connecting ${[...tries].map((t) => t.label).join(', ')}…${lastErr ? ` (${lastErr})` : ''}`;
        emit();
      };
      const stagger = setInterval(() => { if (tries.size < T.maxParallel) launch(); }, T.stagger);
      const drop = (me) => {
        tries.delete(me); clearTimeout(me.timeout);
        const s = me.ws; s.onopen = s.onclose = null;
      };
      const dropAll = () => { for (const t of [...tries]) { drop(t); try { t.ws.close(); } catch { /* still CONNECTING in some engines */ } } };
      const end = () => { clearInterval(stagger); cancelRound = noop; };
      cancelRound = () => { end(); dropAll(); };
      function lose(me, why) {
        if (won || closed || !tries.has(me)) return;
        drop(me);
        try { me.ws.close(); } catch { /* ignore */ }
        failed++; lastErr = `${me.label} ${why}`;
        log(S, `ws ${lastErr}`);
        if (failed < order.length) { launch(); return detail(); }
        end();
        rounds++;
        if (rounds >= 2) startPoll();
        const delay = polling ? T.wsRetryWhilePolling : Math.min(1000 * 2 ** (rounds - 1), 30000);
        wsDetail = `all ws hosts failed (last: ${lastErr}) → retry in ${Math.round(delay / 1000)}s`;
        log(S, wsDetail);
        emit();
        wsTimer = setTimeout(connect, delay);
      }
      function launch() {
        if (won || closed || next >= order.length) { if (next >= order.length) clearInterval(stagger); return; }
        const [label, url] = order[next++];
        log(S, `ws ${label} connecting ${url(symbol)}`);
        const s = new WS(url(symbol));
        const me = { ws: s, label, live: false, synced: false, top: -1, lastMsg: 0, pingAt: 0, fail: noop };
        tries.add(me);
        me.timeout = setTimeout(() => lose(me, 'timeout'), T.connectTimeout);
        s.onerror = noop; // onclose follows
        s.onclose = (ev) => lose(me, `closed (code ${ev.code})`);
        s.onopen = () => {
          if (won || closed || !tries.has(me)) return;
          won = true; end(); drop(me); dropAll();
          adopt(me);
        };
        detail();
      }
      launch();
    }

    function startPoll() {
      if (polling || closed) return;
      polling = true; pollOk = false;
      log(S, 'WebSocket unavailable, switching to REST polling');
      emit();
      const gen = ++pollGen; // a step still in flight from an earlier polling period must not start a 2nd loop
      const step = () => {
        if (!polling || closed || gen !== pollGen) return;
        enqueue(async () => {
          if (!polling || topId == null) return false; // WS came back, or the first fill has not found the head yet
          const rows = await get(`${P}&fromId=${topId + 1}&limit=1000`);
          if (rows.length) { onTrades(rows.map(toTuple)); topId = Math.max(topId, rows[rows.length - 1].a); }
          if (!pollOk) { pollOk = true; log(S, 'REST poll live'); }
          emit();
          return rows.length === 1000; // more waiting: catch up faster
        }).then((more) => { pollTimer = setTimeout(step, more ? T.poll / 4 : T.poll); }, () => { pollTimer = setTimeout(step, T.poll * 2); });
      };
      step();
    }

    function watch() {
      const now = Date.now();
      if (!(sock && sock.live) && !polling && now - wsDownSince > T.restAfter) startPoll();
      if (!sock || !sock.live) return;
      // Busy pairs never go quiet for a minute; a quiet one answers LIST_SUBSCRIPTIONS, so no false reconnects.
      if (sock.pingAt && now - sock.pingAt > T.pingTimeout) sock.fail('stalled (no reply to ping)');
      else if (!sock.pingAt && now - sock.lastMsg > T.stallAfter) {
        sock.pingAt = now;
        log(S, `ws ${sock.label} silent for ${Math.round((now - sock.lastMsg) / 1000)}s, sending LIST_SUBSCRIPTIONS`);
        try { sock.ws.send(JSON.stringify({ method: 'LIST_SUBSCRIPTIONS', id: 1 })); } catch { sock.fail('send failed'); }
      }
    }

    connect(); // WebSocket first: nothing waits for REST
    fill();
    runDeep(); // only when resuming with knownId; a fresh start anchors after the first fill

    const watchTimer = setInterval(watch, T.watch);
    return {
      // Change the deep backfill target (null = stop). Already fetched history stays.
      deepen(fromMs) {
        if (closed) return;
        if (fromMs == null || (deepTarget != null && fromMs > deepTarget)) abortDeep(); // less needed: restart with the new target
        deepTarget = fromMs;
        deepErr = '';
        runDeep();
      },
      close() {
        closed = true; polling = false; ctl.abort(); abortDeep();
        cancelRound(); clearTimeout(wsTimer); clearTimeout(pollTimer); clearInterval(watchTimer);
        if (sock) { const s = sock.ws; sock = null; s.onmessage = s.onclose = null; try { s.close(); } catch { /* ignore */ } }
      },
    };
  }

  const api = { createFeed, getJSON, toTuple, WS_HOSTS, FUTURES_WS_HOSTS, MARKETS, hostOrder, REST_HOSTS, TIMING };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TakerFlowFeed = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
