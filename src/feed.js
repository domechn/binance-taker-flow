// Network side: aggTrade WebSocket with host rotation, connect timeout and stall watchdog,
// REST backfill, and a REST polling fallback when no WebSocket host works (e.g. HTTPS-only proxies).
// Runs in the MV3 service worker (importScripts) and in node (scripts/live-check.js, tests).
(function (root) {
  'use strict';

  // [label, url builder]. /stream?streams= is the combined-stream path; some proxies only pass one of them.
  const WS_HOSTS = [
    ['9443', (s) => `wss://stream.binance.com:9443/ws/${s}@aggTrade`],
    ['443', (s) => `wss://stream.binance.com:443/ws/${s}@aggTrade`],
    ['vision', (s) => `wss://data-stream.binance.vision/ws/${s}@aggTrade`],
    ['443 combined', (s) => `wss://stream.binance.com:443/stream?streams=${s}@aggTrade`],
    ['vision combined', (s) => `wss://data-stream.binance.vision/stream?streams=${s}@aggTrade`],
  ];
  const REST_HOSTS = ['https://api.binance.com', 'https://data-api.binance.vision'];
  const TIMING = {
    connectTimeout: 5000, // WS not open by then: next host
    stallAfter: 60000, // open but silent: send LIST_SUBSCRIPTIONS
    pingTimeout: 15000, // no reply to that: reconnect
    restAfter: 15000, // WS down this long (or 2 full host rounds): start REST polling
    wsRetryWhilePolling: 60000,
    poll: 1000,
    fetchTimeout: 15000,
    watch: 1000,
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const noop = () => {};
  // Compact tuple sent over messaging: [aggId, timeMs, price, qty, buyerIsMaker, tradeCount]
  const toTuple = (t) => [t.a, t.T, +t.p, +t.q, t.m, t.l - t.f + 1];
  const hostName = (h) => h.replace('https://', '');
  const defaultFetch = (u, o) => fetch(u, o); // plain call: a detached fetch keeps the right `this`

  let pauseUntil = 0; // shared rate-limit gate for every feed in this worker/process
  let restIdx = 0; // last REST host that worked (sticky, so a blocked host costs one failure, not one per call)

  // report(msg) gets a short diagnostic per failed attempt; it retries network/geo/5xx errors forever with backoff.
  async function getJSON(path, signal, report = noop, fetchFn = defaultFetch, fetchTimeout = TIMING.fetchTimeout) {
    for (let attempt = 0; ; attempt++) {
      const wait = pauseUntil - Date.now();
      if (wait > 0) await sleep(wait);
      if (signal.aborted) throw new Error('aborted');
      const idx = (restIdx + attempt) % REST_HOSTS.length, host = REST_HOSTS[idx];
      const backoff = () => sleep(Math.min(1000 * 2 ** Math.floor(attempt / REST_HOSTS.length), 30000));
      let res;
      try {
        res = await fetchFn(host + path, { signal: AbortSignal.any([signal, AbortSignal.timeout(fetchTimeout)]) });
      } catch (e) {
        if (signal.aborted) throw e;
        report(`rest ${hostName(host)} ${e.name === 'TimeoutError' ? 'timeout' : 'network error'}`);
        await backoff();
        continue;
      }
      // aggTrades costs weight 4; limit is 6000/min per IP. Stay well under it.
      if (+res.headers.get('x-mbx-used-weight-1m') > 3000) pauseUntil = Math.max(pauseUntil, (Math.floor(Date.now() / 60000) + 1) * 60000);
      if (res.status === 429 || res.status === 418) {
        pauseUntil = Date.now() + (+res.headers.get('retry-after') || 60) * 1000;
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
      restIdx = idx;
      return res.json();
    }
  }

  // Fetch ids [lowId, hi] newest-first by fromId pages, stopping once older than fromMs.
  // Newest-first means the 1m window is complete after the first round.
  async function backfillDown({ S, hi, lowId, fromMs, onTrades, onProgress, get, concurrency = 4 }) {
    let oldest = Infinity;
    while (hi >= lowId) {
      const pages = [];
      for (let k = 0; k < concurrency && hi >= lowId; k++) {
        const lo = Math.max(lowId, hi - 999);
        pages.push(get(`/api/v3/aggTrades?symbol=${S}&fromId=${lo}&limit=${hi - lo + 1}`));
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
  // Status strings start with "live" when data flows: "live (ws)" or "live (rest poll)".
  function createFeed({
    symbol, knownId = null, backfillFrom, onTrades, onCoverage = noop, onStatus = noop,
    WS = root.WebSocket, fetch: fetchFn = defaultFetch, log = (...a) => console.log('[taker-flow]', ...a), timing = TIMING,
  }) {
    if (!/^[a-z0-9]{2,30}$/.test(symbol)) throw new Error('bad symbol ' + symbol);
    const T = { ...TIMING, ...timing };
    const S = symbol.toUpperCase();
    const ctl = new AbortController();
    // topId: highest id such that everything from the backfill up to it has been delivered.
    let topId = knownId, chain = Promise.resolve(), closed = false;
    let sock = null, wsTimer = null, pollTimer = null, hostIdx = 0, attempts = 0, wsDownSince = Date.now();
    let polling = false, pollGen = 0, pollOk = false, wsDetail = `connecting ws ${WS_HOSTS[0][0]}`, restErr = '', lastStatus = '';

    const get = (path) => getJSON(path, ctl.signal, (m) => { if (m !== restErr) log(S, m); restErr = m; emit(); }, fetchFn, T.fetchTimeout)
      .then((r) => { if (restErr) { restErr = ''; emit(); } return r; });

    function emit() {
      if (closed) return;
      let s = sock && sock.live ? 'live (ws)' : polling && pollOk ? 'live (rest poll)' : wsDetail;
      if (restErr) s += ' · ' + restErr;
      if (s !== lastStatus) { lastStatus = s; onStatus(s); }
    }

    // Queued REST work runs one at a time, so topId only moves forward contiguously.
    function enqueue(job) {
      const p = chain.then(job);
      chain = p.catch((e) => { if (!closed) { restErr = 'rest ' + e.message; log(S, restErr); emit(); } });
      return p;
    }

    // Full backfill when we know nothing yet, otherwise only the gap after topId.
    const fill = () => enqueue(async () => {
      const full = topId == null;
      const fromMs = backfillFrom(Date.now());
      const latest = (await get(`/api/v3/aggTrades?symbol=${S}&limit=1`))[0];
      if (latest) {
        await backfillDown({ S, hi: latest.a, lowId: full ? 0 : topId + 1, fromMs, onTrades, get, onProgress: full ? onCoverage : null });
        topId = Math.max(topId == null ? -1 : topId, latest.a); // only after success, so a failed fill is retried
      }
      if (full) onCoverage(fromMs);
    });

    function connect() {
      if (closed) return;
      const [label, url] = WS_HOSTS[hostIdx];
      log(S, `ws ${label} connecting ${url(symbol)}`);
      const s = new WS(url(symbol));
      const me = { ws: s, label, live: false, synced: false, top: -1, lastMsg: 0, pingAt: 0, fail };
      sock = me;
      me.timeout = setTimeout(() => fail('timeout'), T.connectTimeout);

      s.onopen = () => {
        if (sock !== me) return;
        clearTimeout(me.timeout);
        me.live = true; me.lastMsg = Date.now(); attempts = 0;
        if (polling) { polling = false; clearTimeout(pollTimer); log(S, 'ws back, stopping REST poll'); }
        log(S, `ws ${label} open`);
        emit();
        // The gap fill fetches "latest" after open, so it reaches the first streamed id.
        fill().then(() => { if (sock === me) { me.synced = true; if (me.top > topId) topId = me.top; } }, noop);
      };
      s.onmessage = (ev) => {
        if (sock !== me) return;
        me.lastMsg = Date.now(); me.pingAt = 0;
        const d = JSON.parse(ev.data), t = d.data || d; // combined stream wraps as {stream, data}
        if (t.e !== 'aggTrade') return;
        if (t.a > me.top) me.top = t.a;
        if (me.synced && t.a > topId) topId = t.a;
        onTrades([toTuple(t)], t.E);
      };
      s.onerror = noop; // onclose follows
      s.onclose = (ev) => fail(`closed (code ${ev.code})`);

      function fail(why) {
        if (sock !== me || closed) return;
        sock = null;
        clearTimeout(me.timeout);
        s.onopen = s.onmessage = s.onclose = null;
        try { s.close(); } catch { /* still CONNECTING in some engines */ }
        let delay;
        if (me.live) { wsDownSince = Date.now(); delay = 1000; } // was working: same host again soon
        else {
          attempts++;
          hostIdx = (hostIdx + 1) % WS_HOSTS.length;
          if (attempts >= 2 * WS_HOSTS.length) startPoll();
          // Next host right away inside a round; back off (or wait long while REST polling works) after a full round.
          delay = attempts % WS_HOSTS.length ? 0 : polling ? T.wsRetryWhilePolling : Math.min(1000 * 2 ** (attempts / WS_HOSTS.length - 1), 30000);
        }
        const next = WS_HOSTS[hostIdx][0];
        wsDetail = `ws ${label} ${why} → ${delay ? `retry ${next} in ${Math.round(delay / 1000)}s` : 'trying ' + next}`;
        log(S, wsDetail);
        emit();
        wsTimer = setTimeout(connect, delay);
      }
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
          if (!polling || topId == null) return false; // WS came back, or backfill has not found the head yet
          const rows = await get(`/api/v3/aggTrades?symbol=${S}&fromId=${topId + 1}&limit=1000`);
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

    emit();
    fill(); // backfill does not wait for the WebSocket
    connect();
    const watchTimer = setInterval(watch, T.watch);
    return {
      close() {
        closed = true; polling = false; ctl.abort();
        clearTimeout(wsTimer); clearTimeout(pollTimer); clearInterval(watchTimer);
        if (sock) { const s = sock.ws; clearTimeout(sock.timeout); sock = null; s.onopen = s.onmessage = s.onclose = null; try { s.close(); } catch { /* ignore */ } }
      },
    };
  }

  const api = { createFeed, getJSON, toTuple, WS_HOSTS, REST_HOSTS, TIMING };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TakerFlowFeed = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
