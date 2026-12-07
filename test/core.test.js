const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../src/core.js');

test('classify: m=true (buyer is maker) is a taker SELL', () => {
  assert.equal(C.classify(true), 'sell');
  assert.equal(C.classify(false), 'buy');
});

test('parseSymbol', () => {
  assert.deepEqual(C.parseSymbol('/en/trade/BTC_USDT'), { base: 'BTC', quote: 'USDT', symbol: 'btcusdt' });
  assert.deepEqual(C.parseSymbol('/zh-CN/trade/eth_btc/'), { base: 'ETH', quote: 'BTC', symbol: 'ethbtc' });
  assert.equal(C.parseSymbol('/trade/1000SATS_FDUSD').symbol, '1000satsfdusd');
  assert.equal(C.parseSymbol('/en/futures/BTCUSDT'), null);
  assert.equal(C.parseSymbol('/en/markets'), null);
  assert.equal(C.parseSymbol('/en/trade/BTC_USDT<x>'), null);
});

test('alignedStart matches Binance UTC kline opens', () => {
  const t = Date.UTC(2026, 11, 7, 14, 37, 42, 123);
  assert.equal(C.alignedStart(t, 60000), Date.UTC(2026, 11, 7, 14, 37));
  assert.equal(C.alignedStart(t, 900000), Date.UTC(2026, 11, 7, 14, 30));
  assert.equal(C.alignedStart(t, 3600000), Date.UTC(2026, 11, 7, 14, 0));
  assert.equal(C.alignedStart(Date.UTC(2026, 11, 7, 15), 3600000), Date.UTC(2026, 11, 7, 15)); // boundary belongs to the new candle
});

test('IdRanges dedupes and merges live + backfill ranges', () => {
  const r = new C.IdRanges();
  for (let id = 100; id <= 110; id++) assert.equal(r.add(id), true); // live
  for (let id = 90; id <= 105; id++) r.add(id); // overlapping backfill page
  assert.deepEqual(r.r, [[90, 110]]);
  assert.equal(r.add(95), false);
  assert.equal(r.add(50), true);
  assert.equal(r.add(52), true);
  assert.deepEqual(r.r, [[50, 50], [52, 52], [90, 110]]);
  assert.equal(r.add(51), true); // fills the hole and merges both sides
  assert.deepEqual(r.r, [[50, 52], [90, 110]]);
  assert.equal(r.has(51) && !r.has(60), true);
  const small = new C.IdRanges(2);
  small.add(1); small.add(10); small.add(20);
  assert.deepEqual(small.r, [[10, 10], [20, 20]]); // bounded memory, drops the oldest
});

test('Aggregator buckets per second, classifies, dedupes', () => {
  const a = new C.Aggregator();
  const t0 = Date.UTC(2026, 0, 1, 0, 0, 0);
  assert.equal(a.add(1, t0 + 100, 100, 2, false, 3), true); // taker buy 2 @100, 3 trades
  assert.equal(a.add(2, t0 + 900, 101, 1, true), true); // taker sell 1 @101
  assert.equal(a.add(2, t0 + 900, 101, 1, true), false); // duplicate id
  assert.equal(a.add(3, t0 + 1500, 100, 0.5, false), true); // next second
  const s = a.sum(t0 / 1000, t0 / 1000 + 1);
  assert.equal(s.buyQty, 2.5);
  assert.equal(s.sellQty, 1);
  assert.equal(s.buyQuote, 250);
  assert.equal(s.sellQuote, 101);
  assert.equal(s.buyCount, 4);
  assert.equal(s.sellCount, 1);
  assert.equal(s.deltaQty, 1.5);
  assert.ok(Math.abs(s.buyPct + s.sellPct - 100) < 1e-9);
  assert.equal(a.sum(t0 / 1000, t0 / 1000).buyQty, 2); // second granularity
  assert.equal(a.lastId, 3);
  const empty = a.sum(0, 10);
  assert.equal(empty.buyPct, 50);
});

test('Aggregator ring: constant memory, stale slots ignored, too-old trades rejected', () => {
  const a = new C.Aggregator(10);
  a.add(1, 0, 1, 1, false); // sec 0
  a.add(2, 10_000, 1, 5, false); // sec 10 reuses slot 0
  assert.equal(a.sum(0, 0).buyQty, 0);
  assert.equal(a.sum(10, 10).buyQty, 5);
  assert.equal(a.add(3, 0, 1, 1, false), false); // older than the slot's data
  assert.equal(a.sum(0, 10).buyQty, 5); // window clamped to ring size
  for (let i = 0; i < 100000; i++) a.add(10 + i, 20_000 + i * 37, 1, 1, i % 2 === 0);
  assert.equal(a.stamp.length, 10);
  assert.ok(a.ids.r.length <= 2);
});

test('windowRanges rolling vs aligned', () => {
  const now = Date.UTC(2026, 11, 7, 14, 37, 42, 500), s = Math.floor(now / 1000);
  const roll = C.windowRanges(now, 'rolling');
  assert.deepEqual(roll.map((w) => [w.label, w.to - w.from + 1]), [['1m', 60], ['15m', 900], ['1h', 3600]]);
  assert.ok(roll.every((w) => w.to === s && !w.prev));
  const al = C.windowRanges(now, 'aligned');
  assert.equal(al[0].from, Date.UTC(2026, 11, 7, 14, 37) / 1000);
  assert.equal(al[1].from, Date.UTC(2026, 11, 7, 14, 30) / 1000);
  assert.equal(al[2].from, Date.UTC(2026, 11, 7, 14, 0) / 1000);
  assert.deepEqual(al[2].prev, { from: Date.UTC(2026, 11, 7, 13) / 1000, to: Date.UTC(2026, 11, 7, 14) / 1000 - 1 });
  assert.deepEqual(al[0].prev, { from: Date.UTC(2026, 11, 7, 14, 36) / 1000, to: Date.UTC(2026, 11, 7, 14, 37) / 1000 - 1 });
});

test('backfillStart covers rolling 1h and the previous 1h candle', () => {
  const now = Date.UTC(2026, 11, 7, 14, 37, 42);
  assert.equal(C.backfillStart(now), Date.UTC(2026, 11, 7, 13));
  assert.ok(C.backfillStart(now) <= now - 3600000);
  assert.ok(new C.Aggregator().n * 1000 >= now - C.backfillStart(now)); // ring holds the whole backfill
});
