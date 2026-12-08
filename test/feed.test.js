const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../src/core.js');
const F = require('../src/feed.js');

const until = async (cond, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error('timeout waiting'); await new Promise((r) => setTimeout(r, 5)); }
};
const FAST = { connectTimeout: 30, stagger: 10, maxParallel: 2, stallAfter: 80, pingTimeout: 60, restAfter: 10000, wsRetryWhilePolling: 50, poll: 20, fetchTimeout: 500, watch: 10 };

// Fake exchange: trades with ids 1..n, one per 100 ms ending now; add() appends new ones.
function exchange(n = 2500, { block = new Set() } = {}) {
  const trades = [];
  const add = (k = 1) => { for (let i = 0; i < k; i++) { const a = trades.length + 1; trades.push({ a, p: '100', q: String(a % 7 + 1), f: a * 2, l: a * 2 + (a % 3), T: Date.now() - 1000, m: a % 2 === 0 }); } };
  add(n);
  trades.forEach((t, i) => { t.T = Date.now() - (n - i) * 100; });
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    const u = new URL(url);
    if (block.has(u.host)) return { status: 451, ok: false, headers: { get: () => null }, text: async () => 'geo' };
    const lim = +u.searchParams.get('limit'), from = u.searchParams.get('fromId');
    const rows = from == null ? trades.slice(-lim) : trades.slice(Math.max(0, +from - 1), Math.max(0, +from - 1) + lim);
    return { status: 200, ok: true, headers: { get: () => null }, json: async () => rows.map((t) => ({ ...t })) };
  };
  return { trades, add, fetch, calls };
}

// Fake WebSocket. mode: 'hang' (never opens), 'open' (opens, then silent unless pushed).
function fakeWS(modeFor) {
  const all = [];
  class WS {
    constructor(url) { this.url = url; this.sent = []; this.closed = false; all.push(this); if (modeFor(url, all.length) === 'open') setTimeout(() => this.onopen && this.onopen(), 5); }
    send(m) { this.sent.push(m); }
    close() { this.closed = true; }
    push(t) { this.onmessage && this.onmessage({ data: JSON.stringify(this.url.includes('/stream?') ? { stream: 'x', data: t } : t) }); }
  }
  return { WS, all };
}

function run(ex, ws, extra = {}) {
  const agg = new C.Aggregator(), statuses = [], covers = [], hosts = [];
  const feed = F.createFeed({
    symbol: 'btcusdt', WS: ws.WS, fetch: ex.fetch, log: () => {}, timing: FAST, onHost: (h) => hosts.push(h),
    onTrades: (ts) => { for (const t of ts) agg.add(...t); }, onCoverage: (from, reset) => covers.push({ from, reset: !!reset }), onStatus: (s) => statuses.push(s), ...extra,
  });
  const status = () => statuses[statuses.length - 1] || {};
  return { agg, statuses, feed, covers, hosts, cover: () => (covers.length ? covers[covers.length - 1].from : null), status, mode: () => status().mode, texts: () => statuses.map((x) => x.ws + ' | ' + x.err).join('\n') };
}

const expected = (trades) => {
  const o = { buyQty: 0, sellQty: 0, buyCount: 0, sellCount: 0 };
  for (const t of trades) { const s = C.classify(t.m); o[s + 'Qty'] += +t.q; o[s + 'Count'] += t.l - t.f + 1; }
  return o;
};
const totals = (agg) => agg.sum(0, Math.floor(Date.now() / 1000) + 5);

test('hung WebSocket: hosts are raced with a stagger, each times out, all are closed, status shows progress', async () => {
  const ex = exchange(10), ws = fakeWS(() => 'hang');
  const r = run(ex, ws);
  await until(() => ws.all.length >= F.WS_HOSTS.length + 1);
  r.feed.close();
  assert.deepEqual(ws.all.slice(0, F.WS_HOSTS.length).map((s) => s.url), F.WS_HOSTS.map(([, u]) => u('btcusdt')));
  assert.ok(ws.all.slice(0, F.WS_HOSTS.length).every((s) => s.closed), 'timed-out sockets are closed');
  assert.ok(r.statuses.some((s) => /^connecting 443, vision/.test(s.ws)), r.texts()); // parallel attempts
  assert.ok(r.statuses.some((s) => s.ws.includes('(443 timeout)')), r.texts());
  assert.ok(r.statuses.some((s) => s.ws.startsWith('all ws hosts failed')), r.texts());
});

test('race: first host hangs, second opens: second is kept, first closed, host remembered', async () => {
  const ex = exchange(10);
  const ws = fakeWS((url) => (url.includes('data-stream.binance.vision/ws/') ? 'open' : 'hang'));
  const r = run(ex, ws, { timing: { ...FAST, connectTimeout: 5000 } });
  await until(() => r.mode() === 'ws');
  assert.equal(r.status().ws, 'live (vision)');
  assert.equal(ws.all.length, 2, 'only the top 2 hosts raced');
  assert.ok(ws.all[0].closed && ws.all[0].url.includes('stream.binance.com:443/ws/'));
  assert.deepEqual(r.hosts, ['vision']);
  const before = ws.all.length;
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(ws.all.length, before, 'no more attempts after a win');
  r.feed.close();
});

test('host order: :443, vision first, :9443 last and never first even if remembered', () => {
  assert.deepEqual(F.WS_HOSTS.map(([l]) => l), ['443', 'vision', '443 combined', 'vision combined', '9443']);
  assert.deepEqual(F.hostOrder('9443').map(([l]) => l), F.WS_HOSTS.map(([l]) => l));
  assert.deepEqual(F.hostOrder('vision').slice(0, 2).map(([l]) => l), ['vision', '443']);
  assert.equal(F.TIMING.maxParallel, 2);
  assert.ok(F.TIMING.stagger <= 300 && F.TIMING.connectTimeout <= 3000 && F.TIMING.restAfter <= 4000);
});

test('preferHost is tried first', async () => {
  const ws = fakeWS(() => 'hang');
  const r = run(exchange(3), ws, { preferHost: 'vision' });
  await until(() => ws.all.length >= 1);
  assert.match(ws.all[0].url, /data-stream\.binance\.vision\/ws\//);
  r.feed.close();
});

test('light mode: one REST request for the newest 1000 trades, coverage from its oldest trade', async () => {
  const ex = exchange(2500), ws = fakeWS(() => 'hang');
  const r = run(ex, ws);
  await until(() => r.cover() !== null);
  await new Promise((res) => setTimeout(res, 50));
  const rest = ex.calls.filter((u) => u.includes('aggTrades'));
  assert.deepEqual(rest.map((u) => new URL(u).search), ['?symbol=BTCUSDT&limit=1000']);
  assert.equal(r.agg.ids.r[0][0], 1501);
  assert.deepEqual(r.covers, [{ from: ex.trades[1500].T + 1, reset: false }]);
  assert.equal(r.status().hist, 'off');
  r.feed.close();
});

test('WS hung: REST polling starts after restAfter and gives exact numbers', async () => {
  const ex = exchange(2500), ws = fakeWS(() => 'hang');
  const r = run(ex, ws, { timing: { ...FAST, connectTimeout: 5000, restAfter: 60 } });
  await until(() => r.mode() === 'rest');
  assert.ok(ws.all.length <= F.WS_HOSTS.length); // still the first round
  assert.match(r.status().ws, /^rest poll · connecting/);
  ex.add(1500); // > 1 page arrives while polling
  await until(() => r.agg.lastId === ex.trades.length);
  const got = totals(r.agg), want = expected(ex.trades.slice(1500));
  for (const k of Object.keys(want)) assert.equal(got[k], want[k], k);
  r.feed.close();
});

test('2 failed rounds also start REST polling', async () => {
  const ex = exchange(30), ws = fakeWS(() => 'hang');
  const r = run(ex, ws);
  await until(() => r.mode() === 'rest');
  assert.ok(ws.all.length >= 2 * F.WS_HOSTS.length);
  r.feed.close();
});

test('WS recovers while polling: switch back to ws, gap filled, no duplicates or holes', async () => {
  const ex = exchange(300);
  let allowOpen = false;
  const ws = fakeWS(() => (allowOpen ? 'open' : 'hang'));
  const r = run(ex, ws);
  await until(() => r.mode() === 'rest');
  ex.add(50);
  allowOpen = true;
  await until(() => r.mode() === 'ws');
  const live = ws.all[ws.all.length - 1];
  ex.add(20); // these happen after open; the stream delivers them, REST gap fill may too
  for (const t of ex.trades.slice(-20)) live.push({ e: 'aggTrade', E: Date.now(), ...t });
  await until(() => r.agg.lastId === ex.trades.length);
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(r.mode(), 'ws');
  assert.deepEqual(r.agg.ids.r, [[1, ex.trades.length]]);
  const got = totals(r.agg), want = expected(ex.trades);
  for (const k of Object.keys(want)) assert.equal(got[k], want[k], k);
  r.feed.close();
});

test('deep backfill: pages down to deepFrom in the background, reports %, then done; deepen(null) stops', async () => {
  const ex = exchange(5000), ws = fakeWS(() => 'open');
  const r = run(ex, ws, { deepFrom: ex.trades[999].T });
  await until(() => r.status().hist === 'done');
  assert.ok(r.statuses.some((s) => /^loading \d+%$/.test(s.hist)), r.statuses.map((s) => s.hist).join(','));
  assert.ok(r.agg.ids.r[0][0] <= 1000);
  assert.ok(r.cover() <= ex.trades[999].T + 1);
  assert.equal(r.mode(), 'ws'); // live data was never blocked
  r.feed.deepen(ex.trades[0].T - 1); // chart moved to a longer candle: continue further back
  await until(() => r.agg.ids.r[0][0] === 1 && r.status().hist === 'done');
  r.feed.deepen(null);
  await until(() => r.status().hist === 'off');
  r.feed.close();
});

test('resume with knownId: small gap is filled exactly; a too-long gap resets coverage', async () => {
  const ex = exchange(2500), ws = fakeWS(() => 'hang');
  const agg = new C.Aggregator();
  for (const t of ex.trades.slice(0, 2400)) agg.add(...F.toTuple(t));
  const r = run(ex, ws, { knownId: 2400, onTrades: (ts) => { for (const t of ts) agg.add(...t); } });
  await until(() => agg.lastId === 2500);
  assert.deepEqual(agg.ids.r, [[1, 2500]]);
  assert.ok(!ex.calls.some((u) => u.includes('limit=1000') && !u.includes('fromId')), 'no fresh light fill on resume');
  assert.deepEqual(r.covers, []);
  r.feed.close();

  const ex2 = exchange(10000), r2 = run(ex2, fakeWS(() => 'hang'), { knownId: 100, timing: { ...FAST, gapSpan: 10000 } });
  await until(() => r2.covers.length > 0);
  assert.equal(r2.covers[0].reset, true);
  assert.ok(r2.covers[0].from >= Date.now() - 500000 && r2.covers[0].from > ex2.trades[5000].T, 'restarts near now, not at the old id');
  r2.feed.close();
});

test('stall watchdog pings with LIST_SUBSCRIPTIONS, reply keeps it, silence reconnects', async () => {
  const ex = exchange(5), ws = fakeWS(() => 'open');
  const r = run(ex, ws);
  await until(() => r.mode() === 'ws');
  const s1 = ws.all[0];
  await until(() => s1.sent.length === 1);
  assert.deepEqual(JSON.parse(s1.sent[0]), { method: 'LIST_SUBSCRIPTIONS', id: 1 });
  s1.push({ result: ['btcusdt@aggTrade'], id: 1 }); // quiet pair answers: not a stall
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(ws.all.length, 1);
  await until(() => ws.all.length === 2, 2000); // next ping unanswered: reconnect
  assert.ok(s1.closed);
  assert.ok(r.statuses.some((s) => s.ws.includes('stalled')), r.texts());
  r.feed.close();
});

test('combined-stream payloads ({stream, data}) are unwrapped', async () => {
  const ex = exchange(3);
  const ws = fakeWS((url) => (url.includes('/stream?') ? 'open' : 'hang'));
  const r = run(ex, ws);
  await until(() => r.mode() === 'ws');
  const s = ws.all.find((x) => x.url.includes('/stream?') && !x.closed);
  assert.match(s.url, /\/stream\?streams=btcusdt@aggTrade$/);
  await until(() => r.cover() !== null);
  ex.add(1);
  s.push({ e: 'aggTrade', E: Date.now(), ...ex.trades[3] });
  await until(() => r.agg.lastId === 4);
  r.feed.close();
});

test('HTTP 451 on api.binance.com: reported as geo-blocked, falls back to data-api.binance.vision', async () => {
  const ex = exchange(20, { block: new Set(['api.binance.com']) }), ws = fakeWS(() => 'hang');
  const r = run(ex, ws);
  await until(() => r.cover() !== null);
  assert.ok(r.statuses.some((s) => s.err.includes('rest HTTP 451 geo-blocked (api.binance.com)')), r.texts());
  assert.ok(ex.calls.some((u) => u.startsWith('https://data-api.binance.vision/')));
  assert.equal(r.agg.lastId, 20);
  r.feed.close();
});

test('REST network errors show in the status', async () => {
  const ws = fakeWS(() => 'hang');
  const r = run({ fetch: async () => { throw new TypeError('fetch failed'); } }, ws);
  await until(() => r.statuses.some((s) => /rest (api\.binance\.com|data-api\.binance\.vision) network error/.test(s.err)));
  r.feed.close();
});

test('USD-M futures: races only the fstream /market/ paths, REST goes to fapi, delivery symbols keep the suffix', async () => {
  assert.deepEqual(F.FUTURES_WS_HOSTS.map(([, u]) => u('btcusdt')), [
    'wss://fstream.binance.com/market/ws/btcusdt@aggTrade', 'wss://fstream.binance.com/market/stream?streams=btcusdt@aggTrade']);
  assert.ok(!F.FUTURES_WS_HOSTS.some(([, u]) => /\/ws\/|stream\.binance\.com:|binance\.vision/.test(u('x').replace('/market/ws/', ''))), 'no legacy or spot hosts');
  assert.deepEqual(F.hostOrder('fstream combined', F.MARKETS.usdm).map(([l]) => l), ['fstream combined', 'fstream']);
  assert.deepEqual(F.hostOrder('vision', F.MARKETS.usdm).map(([l]) => l), ['fstream', 'fstream combined'], 'a spot host name changes nothing');
  const ex = exchange(30), ws = fakeWS(() => 'hang');
  const r = run(ex, ws, { market: 'usdm', symbol: 'btcusdt_261225' });
  await until(() => ws.all.length >= 2 && r.cover() !== null);
  r.feed.close();
  assert.deepEqual(ws.all.slice(0, 2).map((s) => s.url), F.FUTURES_WS_HOSTS.map(([, u]) => u('btcusdt_261225')));
  assert.equal(ex.calls[0], 'https://fapi.binance.com/fapi/v1/aggTrades?symbol=BTCUSDT_261225&limit=1000');
  assert.ok(ex.calls.every((u) => u.startsWith('https://fapi.binance.com/fapi/v1/aggTrades?')), ex.calls.join('\n'));
  assert.equal(r.agg.lastId, 30);
  assert.throws(() => F.createFeed({ market: 'coinm', symbol: 'btcusd_perp', onTrades() {} }), /bad market/);
  assert.throws(() => F.createFeed({ market: 'toString', symbol: 'btcusdt', onTrades() {} }), /bad market/);
});

test('USD-M futures: REST polling fallback (slower default poll), opening fstream stops it', async () => {
  assert.ok(F.MARKETS.usdm.poll >= 2 * F.MARKETS.spot.poll && F.MARKETS.usdm.weightCap <= 1200);
  const ex = exchange(100);
  let allowOpen = false;
  const ws = fakeWS(() => (allowOpen ? 'open' : 'hang'));
  const r = run(ex, ws, { market: 'usdm', timing: { ...FAST, restAfter: 30 } });
  await until(() => r.mode() === 'rest');
  ex.add(10);
  await until(() => r.agg.lastId === 110);
  allowOpen = true;
  await until(() => r.mode() === 'ws');
  assert.match(r.status().ws, /^live \(fstream( combined)?\)$/);
  r.feed.close();
});

test('rate-limit gates are per market: a futures 429 does not pause spot', async () => {
  const fetch = async (url) => (url.includes('fapi')
    ? { status: 429, ok: false, headers: { get: (h) => (h === 'retry-after' ? '1' : null) } }
    : { status: 200, ok: true, headers: { get: () => null }, json: async () => [] });
  const ctl = new AbortController();
  const fut = F.getJSON('/fapi/v1/aggTrades?symbol=BTCUSDT&limit=1', ctl.signal, () => {}, fetch, 500, F.MARKETS.usdm).catch(() => {});
  await until(() => F.MARKETS.usdm.gate.pauseUntil > Date.now());
  const t = Date.now();
  assert.deepEqual(await F.getJSON('/api/v3/aggTrades?symbol=BTCUSDT&limit=1', ctl.signal, () => {}, fetch, 500), []);
  assert.ok(Date.now() - t < 200);
  ctl.abort(); F.MARKETS.usdm.gate.pauseUntil = 0;
  await fut;
});
