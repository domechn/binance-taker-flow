const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../src/core.js');

test('classify: m=true (buyer is maker) is a taker SELL', () => {
  assert.equal(C.classify(true), 'sell');
  assert.equal(C.classify(false), 'buy');
});

test('parseSymbol', () => {
  assert.deepEqual(C.parseSymbol('/en/trade/BTC_USDT'), { market: 'spot', base: 'BTC', quote: 'USDT', symbol: 'btcusdt', key: 'spot:btcusdt', title: 'BTC/USDT spot' });
  assert.deepEqual(C.parseSymbol('/zh-CN/trade/eth_btc/'), { market: 'spot', base: 'ETH', quote: 'BTC', symbol: 'ethbtc', key: 'spot:ethbtc', title: 'ETH/BTC spot' });
  assert.equal(C.parseSymbol('/trade/1000SATS_FDUSD').symbol, '1000satsfdusd');
  assert.equal(C.parseSymbol('/en/markets'), null);
  assert.equal(C.parseSymbol('/en/trade/BTC_USDT<x>'), null);
  assert.equal(C.parseSymbol(''), null);
});

test('parseSymbol: USD-M futures, separate key from spot', () => {
  assert.deepEqual(C.parseSymbol('/en/futures/BTCUSDT'), { market: 'usdm', base: 'BTC', quote: 'USDT', symbol: 'btcusdt', key: 'usdm:btcusdt', title: 'BTCUSDT perp' });
  assert.notEqual(C.parseSymbol('/en/futures/BTCUSDT').key, C.parseSymbol('/en/trade/BTC_USDT').key);
  assert.deepEqual(C.parseSymbol('/futures/ethusdt/'), { market: 'usdm', base: 'ETH', quote: 'USDT', symbol: 'ethusdt', key: 'usdm:ethusdt', title: 'ETHUSDT perp' });
  const q = C.parseSymbol('/zh-CN/futures/BTCUSDT_261225');
  assert.deepEqual([q.base, q.quote, q.symbol, q.title], ['BTC', 'USDT', 'btcusdt_261225', 'BTCUSDT_261225 futures']);
  const quotes = (p) => { const s = C.parseSymbol(p); return s && `${s.base}/${s.quote}`; };
  assert.equal(quotes('/en/futures/BTCUSDC'), 'BTC/USDC');
  assert.equal(quotes('/en/futures/ETHBTC'), 'ETH/BTC');
  assert.equal(quotes('/en/futures/BTCUSD1'), 'BTC/USD1');
  assert.equal(quotes('/en/futures/BTCU'), 'BTC/U');
  assert.equal(quotes('/en/futures/1000PEPEUSDT'), '1000PEPE/USDT');
  assert.equal(quotes('/en/futures/USDCUSDT'), 'USDC/USDT');
  for (const bad of ['/en/futures', '/en/futures/', '/en/futures/home', '/en/futures/funding-history', '/en/futures/USDT',
    '/en/futures/BTCUSDT/x', '/en/futures/BTCUSDT_PERP', '/en/futures/BTCUSDT_2612', '/en/delivery/BTCUSD_PERP', '/en/futures/BTC_USDT']) {
    assert.equal(C.parseSymbol(bad), null, bad);
  }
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
  assert.deepEqual([empty.buyAvg, empty.sellAvg, empty.spreadBps], [null, null, null]);
});

test('Aggregator taker VWAP per side and spread in bps, zero-qty side is null', () => {
  const a = new C.Aggregator();
  const s0 = Date.UTC(2026, 0, 1) / 1000;
  a.add(1, s0 * 1000, 100, 1, false); // buy 1 @100
  a.add(2, s0 * 1000 + 10, 102, 3, false); // buy 3 @102 -> buy VWAP 406 / 4 = 101.5
  let o = a.sum(s0, s0 + 59);
  assert.equal(o.buyAvg, 101.5);
  assert.deepEqual([o.sellAvg, o.spreadBps], [null, null]); // no sells yet
  a.add(3, s0 * 1000 + 20_000, 100, 2, true); // sell 2 @100, 20 s later
  o = a.sum(s0, s0 + 59);
  assert.equal(o.sellAvg, 100);
  assert.ok(Math.abs(o.spreadBps - 150) < 1e-9); // (101.5 - 100) / 100 * 1e4
  const sellsOnly = a.sum(s0 + 20, s0 + 59);
  assert.deepEqual([sellsOnly.buyAvg, sellsOnly.sellAvg], [null, 100]);
  a.add(4, s0 * 1000 + 30_000, 98, 2, false); // buyers below sellers -> negative spread
  o = a.sum(s0 + 20, s0 + 59);
  assert.ok(Math.abs(o.spreadBps - -200) < 1e-9);
});

test('Aggregator rings: constant memory, stale slots ignored, too-old trades rejected', () => {
  const a = new C.Aggregator(10, 5); // 10 s, 5 min
  a.add(1, 0, 1, 1, false); // sec 0
  a.add(2, 10_000, 1, 5, false); // sec 10 reuses second slot 0
  assert.equal(a.sec.stamp[0], 10);
  assert.equal(a.min.v[0][0], 6); // minute 0 holds both
  a.add(3, 300_000, 1, 2, false); // minute 5 reuses minute slot 0
  assert.equal(a.add(4, 1_000, 1, 1, false), false); // older than the minute ring holds
  assert.equal(a.ids.has(4), false);
  for (let i = 0; i < 100000; i++) a.add(10 + i, 400_000 + i * 37, 1, 1, i % 2 === 0);
  assert.equal(a.sec.stamp.length, 10);
  assert.equal(a.min.stamp.length, 5);
  assert.ok(a.ids.r.length <= 3);
});

test('Aggregator: spans longer than the second ring use minute buckets, exact on minute-aligned windows', () => {
  const a = new C.Aggregator();
  const t0 = Date.UTC(2026, 11, 7, 8); // 08:00, a 4h candle open
  const want = { buyQty: 0, sellQty: 0, buyCount: 0, sellCount: 0 };
  let id = 0;
  for (let t = t0; t < t0 + 3.5 * 3600000; t += 7919) { // ~1600 trades over 3.5 h
    const sell = id % 3 === 0, q = (id % 5) + 1;
    a.add(++id, t, 100, q, sell);
    want[sell ? 'sellQty' : 'buyQty'] += q; want[sell ? 'sellCount' : 'buyCount']++;
  }
  const now = t0 + 3.5 * 3600000, o = a.sum(t0 / 1000, Math.floor(now / 1000));
  for (const k of Object.keys(want)) assert.equal(o[k], want[k], k);
  assert.equal(o.buyQuote, want.buyQty * 100);
  // the short path still sees only the second ring
  assert.equal(a.sum(Math.floor(now / 1000) - 59, Math.floor(now / 1000)).buyCount + a.sum(Math.floor(now / 1000) - 59, Math.floor(now / 1000)).sellCount, 8);
});

test('parseInterval', () => {
  assert.deepEqual(C.parseInterval('4h'), { label: '4h', n: 4, unit: 'h' });
  assert.equal(C.parseInterval('1M').unit, 'M'); // month, not minute
  assert.equal(C.parseInterval('1m').unit, 'm');
  for (const v of ['1s', '3m', '5m', '30m', '2h', '12h', '1d', '3d', '1w']) assert.equal(C.parseInterval(v).label, v);
  for (const v of ['time', '', null, undefined, '0m', '1y', '4H', 'abc', '100m']) assert.equal(C.parseInterval(v), null, String(v));
});

test('candleOpen follows Binance kline rules (UTC; 3d, Monday weeks, months)', () => {
  const t = Date.UTC(2026, 11, 9, 14, 37, 42); // Wed 2026-12-09
  const o = (v, at = t) => new Date(C.candleOpen(at, C.parseInterval(v))).toISOString();
  assert.equal(o('1s'), '2026-12-09T14:37:42.000Z');
  assert.equal(o('5m'), '2026-12-09T14:35:00.000Z');
  assert.equal(o('30m'), '2026-12-09T14:30:00.000Z');
  assert.equal(o('4h'), '2026-12-09T12:00:00.000Z');
  assert.equal(o('12h'), '2026-12-09T12:00:00.000Z');
  assert.equal(o('1d'), '2026-12-09T00:00:00.000Z');
  assert.equal(o('3d'), '2026-12-07T00:00:00.000Z'); // REST klines: 3d opens 2026-12-04, 2026-12-07
  assert.equal(o('3d', Date.UTC(2026, 11, 6, 23)), '2026-12-04T00:00:00.000Z');
  assert.equal(o('1w'), '2026-12-07T00:00:00.000Z'); // Monday
  assert.equal(o('1w', Date.UTC(2026, 11, 6, 23, 59)), '2026-11-30T00:00:00.000Z'); // Sunday belongs to the previous week
  assert.equal(o('1w', Date.UTC(2026, 11, 7)), '2026-12-07T00:00:00.000Z');
  assert.equal(o('1M'), '2026-12-01T00:00:00.000Z');
  assert.equal(o('1M', Date.UTC(2027, 0, 1) - 1), '2026-12-01T00:00:00.000Z');
  assert.equal(o('1M', Date.UTC(2027, 0, 5)), '2027-01-01T00:00:00.000Z');
});

test('candleClose: next open, true month length, same boundaries as candleOpen', () => {
  const c = (v, at) => new Date(C.candleClose(at, C.parseInterval(v))).toISOString();
  const t = Date.UTC(2026, 11, 9, 14, 37, 42); // Wed
  assert.equal(c('1m', t), '2026-12-09T14:38:00.000Z');
  assert.equal(c('1m', Date.UTC(2026, 11, 9, 14, 38)), '2026-12-09T14:39:00.000Z'); // exactly on a boundary: next candle
  assert.equal(c('1h', Date.UTC(2026, 11, 9, 23, 59, 59, 999)), '2026-12-10T00:00:00.000Z');
  assert.equal(c('1d', t), '2026-12-10T00:00:00.000Z');
  assert.equal(c('3d', t), '2026-12-10T00:00:00.000Z');
  assert.equal(c('1w', t), '2026-12-14T00:00:00.000Z'); // next Monday
  assert.equal(c('1w', Date.UTC(2026, 11, 13, 23, 59)), '2026-12-14T00:00:00.000Z'); // Sunday
  assert.equal(c('1M', t), '2027-01-01T00:00:00.000Z'); // year rollover
  assert.equal(c('1M', Date.UTC(2027, 1, 10)), '2027-03-01T00:00:00.000Z'); // 28-day February
  assert.equal(c('1M', Date.UTC(2028, 1, 29, 12)), '2028-03-01T00:00:00.000Z'); // leap day
  assert.equal(c('1M', Date.UTC(2026, 2, 29, 1, 30)), '2026-04-01T00:00:00.000Z'); // EU DST weekend: UTC has none
  for (const v of ['1s', '1m', '5m', '1h', '4h', '1d', '3d', '1w', '1M']) // close of one candle = open of the next
    for (const at of [t, Date.UTC(2027, 1, 28, 23, 59, 59)]) assert.equal(C.candleOpen(C.candleClose(at, C.parseInterval(v)), C.parseInterval(v)), C.candleClose(at, C.parseInterval(v)), v);
});

test('candleTimer: remaining text, progress, final-seconds warning', () => {
  const tm = (v, at) => { const r = C.candleTimer(at, C.parseInterval(v)); return [r.text, r.pct, r.warn]; };
  const m = Date.UTC(2026, 11, 9, 14, 37);
  assert.deepEqual(tm('1m', m), ['1:00', 0, false]); // just opened
  assert.deepEqual(tm('1m', m + 37000), ['0:23', 61.5, false]);
  assert.deepEqual(tm('1m', m + 37400), ['0:23', 62.5, false]); // 0.4 s later: text same, bar in 0.5% steps
  assert.deepEqual(tm('1m', m + 54999), ['0:06', 91.5, false]);
  assert.deepEqual(tm('1m', m + 55000), ['0:05', 91.5, true]);
  assert.deepEqual(tm('1m', m + 59999), ['0:01', 100, true]);
  assert.deepEqual(tm('1m', m + 60000), ['1:00', 0, false]); // reset exactly at the boundary
  assert.deepEqual(tm('15m', Date.UTC(2026, 11, 9, 14, 32, 26)), ['12:34', 16, false]);
  assert.deepEqual(tm('1h', Date.UTC(2026, 11, 9, 23, 59, 56)), ['0:04', 100, true]);
  assert.deepEqual(tm('4h', Date.UTC(2026, 11, 9, 12, 47, 30)), ['3h 12m', 20, false]);
  assert.deepEqual(tm('4h', Date.UTC(2026, 11, 9, 15, 15)), ['45m', 81.5, false]); // long candle: no seconds yet
  assert.deepEqual(tm('4h', Date.UTC(2026, 11, 9, 15, 58, 30)), ['1m', 99.5, false]);
  assert.deepEqual(tm('4h', Date.UTC(2026, 11, 9, 15, 59)), ['1:00', 99.5, true]); // last minute: seconds, warning
  assert.deepEqual(tm('2h', Date.UTC(2026, 11, 9, 15, 59, 54)), ['0:06', 100, false]); // < 4h: 5 s warning
  assert.deepEqual(tm('1d', Date.UTC(2026, 11, 9, 0, 0, 1)), ['23h 59m', 0, false]);
  assert.deepEqual(tm('1w', Date.UTC(2026, 11, 9, 14, 37)), ['4d 9h', 37.5, false]); // Wed -> Monday close
  assert.deepEqual(tm('1M', Date.UTC(2027, 1, 14)), ['15d 0h', 46.5, false]); // February: 28 days
  assert.deepEqual(tm('1M', Date.UTC(2027, 0, 31, 23, 59, 30)), ['0:30', 100, true]);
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

test('windowRanges with the chart interval: extra aligned row, or highlight on a fixed row', () => {
  const now = Date.UTC(2026, 11, 7, 14, 37, 42, 500), s = Math.floor(now / 1000);
  assert.equal(C.windowRanges(now, 'aligned', null).length, 3);
  const dup = C.windowRanges(now, 'aligned', C.parseInterval('15m'));
  assert.deepEqual(dup.map((w) => [w.label, w.hl]), [['1m', false], ['15m', true], ['1h', false]]);
  const four = C.windowRanges(now, 'aligned', C.parseInterval('4h'));
  assert.equal(four.length, 4);
  assert.deepEqual(four[3], { label: 'Chart 4h', from: Date.UTC(2026, 11, 7, 12) / 1000, to: s, aligned: true, chart: true,
    iv: C.parseInterval('4h'), prev: { from: Date.UTC(2026, 11, 7, 8) / 1000, to: Date.UTC(2026, 11, 7, 12) / 1000 - 1 } });
  const month = C.windowRanges(now, 'aligned', C.parseInterval('1M'))[3];
  assert.deepEqual(month.prev, { from: Date.UTC(2026, 10, 1) / 1000, to: Date.UTC(2026, 11, 1) / 1000 - 1 });
  const roll = C.windowRanges(now, 'rolling', C.parseInterval('1d'));
  assert.equal(roll[3].from, Date.UTC(2026, 11, 7) / 1000); // chart row stays kline-aligned in rolling mode
  assert.equal(roll[3].prev, undefined);
  assert.equal(C.windowRanges(now, 'rolling', C.parseInterval('1h'))[2].hl, true);
});

test('deepFrom: previous 1h candle, extended to the chart candle up to 1 day, never further', () => {
  const now = Date.UTC(2026, 11, 7, 14, 37, 42);
  assert.equal(C.deepFrom(now), Date.UTC(2026, 11, 7, 13));
  assert.equal(C.deepFrom(now, C.parseInterval('5m')), Date.UTC(2026, 11, 7, 13));
  assert.equal(C.deepFrom(now, C.parseInterval('4h')), Date.UTC(2026, 11, 7, 12));
  assert.equal(C.deepFrom(now, C.parseInterval('1d')), Date.UTC(2026, 11, 7));
  assert.equal(C.deepFrom(now, C.parseInterval('3d')), Date.UTC(2026, 11, 7, 13)); // too long: "since" label instead
  assert.equal(C.deepFrom(now, C.parseInterval('1w')), Date.UTC(2026, 11, 7, 13));
  assert.equal(C.deepFrom(now, C.parseInterval('1M')), Date.UTC(2026, 11, 7, 13));
});

test('backfillStart covers rolling 1h and the previous 1h candle', () => {
  const now = Date.UTC(2026, 11, 7, 14, 37, 42);
  assert.equal(C.backfillStart(now), Date.UTC(2026, 11, 7, 13));
  assert.ok(C.backfillStart(now) <= now - 3600000);
  assert.ok(new C.Aggregator().sec.n * 1000 >= now - C.backfillStart(now)); // second ring holds the whole 1h backfill
  assert.ok(new C.Aggregator().min.n * 60000 >= 31 * 86400000); // minute ring holds a whole 1M candle
});

test('Aggregator: open / close price of a range by aggregate id, also out of order and across rings', () => {
  const a = new C.Aggregator();
  const t0 = Date.UTC(2026, 11, 7, 8), s0 = t0 / 1000;
  assert.deepEqual([a.sum(s0, s0 + 59).open, a.sum(s0, s0 + 59).change], [null, null]); // no trades
  a.add(20, t0 + 30_000, 102, 1, false); // live trades arrive first...
  a.add(21, t0 + 30_500, 103, 1, true);
  a.add(11, t0 + 5_000, 101, 1, true); // ...then the backfill, newest page first
  a.add(10, t0 + 5_000, 100, 1, false); // same second, lower id: this is the open
  let o = a.sum(s0, s0 + 59);
  assert.deepEqual([o.open, o.close], [100, 103]);
  assert.ok(Math.abs(o.change - 3) < 1e-9);
  o = a.sum(s0 + 10, s0 + 59); // rolling window that starts after the first trades
  assert.deepEqual([o.open, o.close], [102, 103]);
  // 3h later: the old part of a 4h candle comes from minute buckets, the recent part from second buckets
  a.add(30, t0 + 3 * 3600_000, 90, 1, true);
  o = a.sum(s0, s0 + 3 * 3600);
  assert.deepEqual([o.open, o.close], [100, 90]);
  assert.ok(Math.abs(o.change + 10) < 1e-9);
  // stale slot reuse resets the bucket's first/last
  const b = new C.Aggregator(100, 5);
  b.add(1, 0, 50, 1, false);
  b.add(2, 100_000, 60, 1, false); // reuses second slot 0
  assert.deepEqual([b.sum(100, 100).open, b.sum(100, 100).close], [60, 60]);
});

test('Aggregator: 6 simulated hours stay within fixed bounds; old buckets are evicted by age', () => {
  const a = new C.Aggregator(), t0 = Date.UTC(2026, 11, 8, 0), H = 3600_000, end = t0 + 6 * H;
  const bytes = () => [a.sec, a.min].reduce((n, r) => n + r.stamp.byteLength + r.fid.byteLength * 4 + r.v.reduce((m, x) => m + x.byteLength, 0), 0);
  const before = bytes();
  const want = { buyQty: 0, sellQty: 0, buyCount: 0, sellCount: 0 }, last1h = Math.floor(end / 1000) - 3599;
  let id = 1e9, maxRanges = 0;
  for (let t = t0; t < end; t += 50) { // 20 trades/s, 432k trades, mostly contiguous ids with an occasional gap
    id += id % 997 === 0 ? 2 : 1;
    const sell = id % 3 === 0, q = (id % 5) + 1;
    assert.equal(a.add(id, t, 100, q, sell), true);
    if (t >= last1h * 1000) { want[sell ? 'sellQty' : 'buyQty'] += q; want[sell ? 'sellCount' : 'buyCount']++; }
    if (a.ids.r.length > maxRanges) maxRanges = a.ids.r.length;
  }
  assert.equal(bytes(), before); // typed arrays never grow
  assert.ok(maxRanges <= a.ids.max, `dedupe ranges ${maxRanges} <= cap ${a.ids.max}`);
  const nowSec = Math.floor(end / 1000);
  const secLive = [...a.sec.stamp].filter((b) => b >= 0);
  assert.ok(secLive.length <= a.sec.n && Math.min(...secLive) > nowSec - 1 - a.sec.n, 'second ring holds only the last ~2 h'); // last trade: nowSec - 1
  assert.equal([...a.min.stamp].filter((b) => b >= 0).length, 6 * 60); // minute ring: 6 h of minutes, no more
  const o = a.sum(last1h, nowSec);
  for (const k of Object.keys(want)) assert.equal(o[k], want[k], k); // rolling 1h still exact after 6 h
  // 1D chart candle (open at 00:00) reaches back into minute buckets: all 6 h are there
  assert.equal(a.sum(t0 / 1000, nowSec).buyCount + a.sum(t0 / 1000, nowSec).sellCount, 6 * 3600 * 20);
  // a second-ring slot from 3 h ago has been reused, so it no longer answers for its old second
  assert.notEqual(a.sec.stamp[(nowSec - 3 * 3600) % a.sec.n], nowSec - 3 * 3600);
  // trades older than the minute ring are rejected, not stored
  const tiny = new C.Aggregator(60, 10);
  for (let t = 0; t < 6 * H; t += 1000) tiny.add(t / 1000 + 1, t, 1, 1, false);
  assert.equal(tiny.add(1e6, 6 * H - 11 * 60_000, 1, 1, false), false);
  assert.equal(tiny.sum(0, 6 * 3600 - 1).buyCount, 10 * 60); // only the last 10 minutes survive
});
