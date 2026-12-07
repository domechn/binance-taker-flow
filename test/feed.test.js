const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../src/core.js');
const F = require('../src/feed.js');

const until = async (cond, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error('timeout waiting'); await new Promise((r) => setTimeout(r, 5)); }
};
const FAST = { connectTimeout: 30, stallAfter: 80, pingTimeout: 60, restAfter: 10000, wsRetryWhilePolling: 50, poll: 20, fetchTimeout: 500, watch: 10 };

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
  const agg = new C.Aggregator(), statuses = [];
  let coverage = null;
  const feed = F.createFeed({
    symbol: 'btcusdt', backfillFrom: () => 0, WS: ws.WS, fetch: ex.fetch, log: () => {}, timing: FAST,
    onTrades: (ts) => { for (const t of ts) agg.add(...t); }, onCoverage: (c) => { coverage = c; }, onStatus: (s) => statuses.push(s), ...extra,
  });
  return { agg, statuses, feed, cover: () => coverage, status: () => statuses[statuses.length - 1] };
}

const expected = (trades) => {
  const o = { buyQty: 0, sellQty: 0, buyCount: 0, sellCount: 0 };
  for (const t of trades) { const s = C.classify(t.m); o[s + 'Qty'] += +t.q; o[s + 'Count'] += t.l - t.f + 1; }
  return o;
};
const totals = (agg) => agg.sum(0, Math.floor(Date.now() / 1000) + 5);

test('hung WebSocket: connect timeout rotates through every host, closes the stale socket', async () => {
  const ex = exchange(10), ws = fakeWS(() => 'hang');
  const r = run(ex, ws);
  await until(() => ws.all.length >= F.WS_HOSTS.length + 1);
  r.feed.close();
  assert.deepEqual(ws.all.slice(0, F.WS_HOSTS.length).map((s) => s.url), F.WS_HOSTS.map(([, u]) => u('btcusdt')));
  assert.ok(ws.all.slice(0, F.WS_HOSTS.length).every((s) => s.closed), 'timed-out sockets are closed');
  assert.ok(r.statuses.some((s) => s.startsWith('ws 9443 timeout → trying 443')), r.statuses.join('\n'));
});

test('backfill starts without the WebSocket, then REST polling after 2 failed rounds gives exact numbers', async () => {
  const ex = exchange(2500), ws = fakeWS(() => 'hang');
  const r = run(ex, ws);
  await until(() => r.cover() !== null); // backfill done while every WS attempt hangs
  await until(() => r.status() === 'live (rest poll)');
  assert.ok(ws.all.length >= 2 * F.WS_HOSTS.length);
  ex.add(1500); // > 1 page arrives while polling
  await until(() => r.agg.lastId === ex.trades.length);
  const got = totals(r.agg), want = expected(ex.trades);
  for (const k of Object.keys(want)) assert.equal(got[k], want[k], k);
  // WS keeps being retried in the background; when it opens, polling stops and status flips.
  r.feed.close();
});

test('WS recovers while polling: switch back to ws, gap filled, no duplicates or holes', async () => {
  const ex = exchange(300);
  let allowOpen = false;
  const ws = fakeWS(() => (allowOpen ? 'open' : 'hang'));
  const r = run(ex, ws);
  await until(() => r.status() === 'live (rest poll)');
  ex.add(50);
  allowOpen = true;
  await until(() => r.status() === 'live (ws)');
  const live = ws.all[ws.all.length - 1];
  ex.add(20); // these happen after open; the stream delivers them, REST gap fill may too
  for (const t of ex.trades.slice(-20)) live.push({ e: 'aggTrade', E: Date.now(), ...t });
  await until(() => r.agg.lastId === ex.trades.length);
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(r.status(), 'live (ws)');
  assert.deepEqual(r.agg.ids.r, [[1, ex.trades.length]]);
  const got = totals(r.agg), want = expected(ex.trades);
  for (const k of Object.keys(want)) assert.equal(got[k], want[k], k);
  r.feed.close();
});

test('restAfter: a single hanging host for long enough also triggers REST polling', async () => {
  const ex = exchange(5), ws = fakeWS(() => 'hang');
  const r = run(ex, ws, { timing: { ...FAST, connectTimeout: 5000, restAfter: 60 } });
  await until(() => r.status() === 'live (rest poll)');
  assert.equal(ws.all.length, 1); // still waiting on the first host
  assert.match(r.statuses[0], /^connecting ws 9443/);
  r.feed.close();
});

test('stall watchdog pings with LIST_SUBSCRIPTIONS, reply keeps it, silence reconnects', async () => {
  const ex = exchange(5), ws = fakeWS(() => 'open');
  const r = run(ex, ws);
  await until(() => r.status() === 'live (ws)');
  const s1 = ws.all[0];
  await until(() => s1.sent.length === 1);
  assert.deepEqual(JSON.parse(s1.sent[0]), { method: 'LIST_SUBSCRIPTIONS', id: 1 });
  s1.push({ result: ['btcusdt@aggTrade'], id: 1 }); // quiet pair answers: not a stall
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(ws.all.length, 1);
  await until(() => ws.all.length === 2, 2000); // next ping unanswered: reconnect
  assert.ok(s1.closed);
  assert.ok(r.statuses.some((s) => s.includes('stalled')), r.statuses.join('\n'));
  r.feed.close();
});

test('combined-stream payloads ({stream, data}) are unwrapped', async () => {
  const ex = exchange(3);
  const ws = fakeWS((url) => (url.includes('/stream?') ? 'open' : 'hang'));
  const r = run(ex, ws);
  await until(() => r.status() === 'live (ws)');
  const s = ws.all[ws.all.length - 1];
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
  assert.ok(r.statuses.some((s) => s.includes('rest HTTP 451 geo-blocked (api.binance.com)')), r.statuses.join('\n'));
  assert.ok(ex.calls.some((u) => u.startsWith('https://data-api.binance.vision/')));
  assert.equal(r.agg.lastId, 20);
  r.feed.close();
});

test('REST network errors show in the status line', async () => {
  const ws = fakeWS(() => 'hang');
  const r = run({ fetch: async () => { throw new TypeError('fetch failed'); } }, ws);
  await until(() => r.statuses.some((s) => s.includes('rest api.binance.com network error') || s.includes('rest data-api.binance.vision network error')));
  r.feed.close();
});
