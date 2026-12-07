// Pure logic: classification, per-second buckets, windows, aligned boundaries, dedupe.
// UMD-ish: a classic content script (globalThis.TakerFlowCore) and a CommonJS module for node:test.
(function (root) {
  'use strict';

  const MINUTE = 60000;

  // aggTrade `m` = buyer is maker -> the aggressor (taker) sold.
  const classify = (m) => (m ? 'sell' : 'buy');

  // "/en/trade/BTC_USDT" or "/trade/BTC_USDT" -> { base, quote, symbol: "btcusdt" }
  function parseSymbol(pathname) {
    const r = /^\/(?:[A-Za-z-]+\/)?trade\/([A-Za-z0-9]+)_([A-Za-z0-9]+)\/?$/.exec(pathname || '');
    if (!r) return null;
    const base = r[1].toUpperCase(), quote = r[2].toUpperCase();
    return { base, quote, symbol: (base + quote).toLowerCase() };
  }

  // UTC-aligned candle open time, same as Binance klines (epoch-aligned for 1m/15m/1h).
  const alignedStart = (t, ms) => Math.floor(t / ms) * ms;

  // Set of aggregate trade ids stored as sorted, non-adjacent [lo, hi] ranges.
  // Ids are contiguous per symbol, so live + backfill collapse into a handful of ranges.
  class IdRanges {
    constructor(maxRanges = 512) { this.r = []; this.max = maxRanges; }
    add(id) {
      const r = this.r;
      let i = r.length - 1;
      while (i >= 0 && r[i][0] > id + 1) i--; // r[i]: last range with lo <= id + 1
      if (i >= 0) {
        const cur = r[i];
        if (cur[0] === id + 1) { // extend down, maybe merge with the range below
          cur[0] = id;
          if (i > 0 && r[i - 1][1] === id - 1) { r[i - 1][1] = cur[1]; r.splice(i, 1); }
          return true;
        }
        if (id <= cur[1]) return false; // duplicate
        if (id === cur[1] + 1) { // extend up, maybe merge with the range above
          cur[1] = id;
          if (i + 1 < r.length && r[i + 1][0] === id + 1) { cur[1] = r[i + 1][1]; r.splice(i + 1, 1); }
          return true;
        }
      }
      r.splice(i + 1, 0, [id, id]);
      if (r.length > this.max) r.shift(); // oldest ids are far outside any window anyway
      return true;
    }
    has(id) { return this.r.some(([lo, hi]) => id >= lo && id <= hi); }
  }

  // Fixed ring of per-second buckets; memory is constant no matter how long it runs.
  class Aggregator {
    constructor(seconds = 7260) {
      this.n = seconds;
      this.stamp = new Float64Array(seconds).fill(-1);
      this.buyQty = new Float64Array(seconds); this.sellQty = new Float64Array(seconds);
      this.buyQuote = new Float64Array(seconds); this.sellQuote = new Float64Array(seconds);
      this.buyCount = new Float64Array(seconds); this.sellCount = new Float64Array(seconds);
      this.ids = new IdRanges();
      this.lastId = -1;
    }
    // Returns false if duplicate or older than the ring can hold.
    add(id, timeMs, price, qty, buyerIsMaker, trades = 1) {
      const sec = Math.floor(timeMs / 1000), i = sec % this.n;
      if (this.stamp[i] !== sec) {
        if (this.stamp[i] > sec) return false; // slot already holds newer data
        this.stamp[i] = sec;
        this.buyQty[i] = this.sellQty[i] = this.buyQuote[i] = this.sellQuote[i] = this.buyCount[i] = this.sellCount[i] = 0;
      }
      if (!this.ids.add(id)) return false;
      if (id > this.lastId) this.lastId = id;
      if (buyerIsMaker) { this.sellQty[i] += qty; this.sellQuote[i] += price * qty; this.sellCount[i] += trades; }
      else { this.buyQty[i] += qty; this.buyQuote[i] += price * qty; this.buyCount[i] += trades; }
      return true;
    }
    // Inclusive range of epoch seconds.
    sum(fromSec, toSec) {
      const o = { buyQty: 0, sellQty: 0, buyQuote: 0, sellQuote: 0, buyCount: 0, sellCount: 0 };
      for (let s = Math.max(fromSec, toSec - this.n + 1); s <= toSec; s++) {
        const i = s % this.n;
        if (this.stamp[i] !== s) continue;
        o.buyQty += this.buyQty[i]; o.sellQty += this.sellQty[i];
        o.buyQuote += this.buyQuote[i]; o.sellQuote += this.sellQuote[i];
        o.buyCount += this.buyCount[i]; o.sellCount += this.sellCount[i];
      }
      o.deltaQty = o.buyQty - o.sellQty;
      o.deltaQuote = o.buyQuote - o.sellQuote;
      const tot = o.buyQuote + o.sellQuote;
      o.buyPct = tot > 0 ? (o.buyQuote / tot) * 100 : 50;
      o.sellPct = tot > 0 ? 100 - o.buyPct : 50;
      return o;
    }
  }

  const WINDOWS = [{ label: '1m', ms: MINUTE }, { label: '15m', ms: 15 * MINUTE }, { label: '1h', ms: 60 * MINUTE }];

  // Second ranges for each window. rolling: last N*60 s incl. the current second.
  // aligned: current open candle [open, now] plus the last completed candle.
  function windowRanges(nowMs, mode) {
    const nowSec = Math.floor(nowMs / 1000);
    return WINDOWS.map(({ label, ms }) => {
      if (mode !== 'aligned') return { label, from: nowSec - ms / 1000 + 1, to: nowSec };
      const open = alignedStart(nowMs, ms) / 1000;
      return { label, from: open, to: nowSec, prev: { from: open - ms / 1000, to: open - 1 } };
    });
  }

  // Backfill reaches the open of the previous 1h candle (60-120 min back): covers the rolling
  // 1h window and makes "last completed 1h" exact.
  const backfillStart = (nowMs) => alignedStart(nowMs, 60 * MINUTE) - 60 * MINUTE;

  const api = { classify, parseSymbol, alignedStart, IdRanges, Aggregator, WINDOWS, windowRanges, backfillStart, MINUTE };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TakerFlowCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
