// Pure logic: classification, second/minute buckets, windows, kline boundaries, chart intervals, dedupe.
// UMD-ish: a classic content script (globalThis.TakerFlowCore) and a CommonJS module for node:test.
(function (root) {
  'use strict';

  const MINUTE = 60000;

  // aggTrade `m` = buyer is maker -> the aggressor (taker) sold.
  const classify = (m) => (m ? 'sell' : 'buy');

  // USD-M futures quote assets (from fapi exchangeInfo); a futures URL has no separator, so the quote is matched at the end.
  const FUTURES_QUOTES = 'USDT|USDC|USD1|BTC|U';
  // Spot "/en/trade/BTC_USDT" -> { market: 'spot', base, quote, symbol: "btcusdt", key, title }
  // USD-M futures "/en/futures/BTCUSDT" (perpetual) or "/futures/BTCUSDT_261225" (quarterly) -> market 'usdm'.
  // key separates spot and futures data for the same symbol.
  function parseSymbol(pathname) {
    const p = pathname || '';
    let r = /^\/(?:[A-Za-z-]+\/)?trade\/([A-Za-z0-9]+)_([A-Za-z0-9]+)\/?$/.exec(p);
    if (r) {
      const base = r[1].toUpperCase(), quote = r[2].toUpperCase(), symbol = (base + quote).toLowerCase();
      return { market: 'spot', base, quote, symbol, key: 'spot:' + symbol, title: `${base}/${quote} spot` };
    }
    r = new RegExp(`^/(?:[A-Za-z-]+/)?futures/([A-Za-z0-9]+?)(${FUTURES_QUOTES})(?:_(\\d{6}))?/?$`, 'i').exec(p);
    if (!r) return null;
    const base = r[1].toUpperCase(), quote = r[2].toUpperCase(), name = base + quote + (r[3] ? '_' + r[3] : '');
    return { market: 'usdm', base, quote, symbol: name.toLowerCase(), key: 'usdm:' + name.toLowerCase(), title: r[3] ? `${name} futures` : `${name} perp` };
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

  const FIELDS = ['buyQty', 'sellQty', 'buyQuote', 'sellQuote', 'buyCount', 'sellCount'];

  // Fixed ring of n buckets (bucket = epoch second or minute); memory is constant however long it runs.
  // Each bucket also keeps the price of its lowest and highest aggregate id (first / last trade): trades can
  // arrive out of order (backfill pages run backwards), ids cannot.
  class Ring {
    constructor(n) {
      this.n = n; this.stamp = new Float64Array(n).fill(-1); this.v = FIELDS.map(() => new Float64Array(n));
      this.fid = new Float64Array(n); this.fp = new Float64Array(n); this.lid = new Float64Array(n); this.lp = new Float64Array(n);
    }
    // Slot for bucket b (a stale slot is reset), or -1 if the slot already holds newer data.
    slot(b) {
      const i = b % this.n;
      if (this.stamp[i] !== b) {
        if (this.stamp[i] > b) return -1;
        this.stamp[i] = b;
        for (const a of this.v) a[i] = 0;
        this.fid[i] = Infinity; this.lid[i] = -Infinity;
      }
      return i;
    }
    // side: 0 buy, 1 sell (FIELDS: buy at even index, sell at odd)
    put(i, side, id, price, qty, trades) {
      const v = this.v;
      v[side][i] += qty; v[2 + side][i] += price * qty; v[4 + side][i] += trades;
      if (id < this.fid[i]) { this.fid[i] = id; this.fp[i] = price; }
      if (id > this.lid[i]) { this.lid[i] = id; this.lp[i] = price; }
    }
    addTo(o, fromB, toB) {
      for (let b = Math.max(fromB, toB - this.n + 1); b <= toB; b++) {
        const i = b % this.n;
        if (this.stamp[i] !== b) continue;
        for (let k = 0; k < FIELDS.length; k++) o[FIELDS[k]] += this.v[k][i];
        if (this.fid[i] < o.openId) { o.openId = this.fid[i]; o.open = this.fp[i]; }
        if (this.lid[i] > o.closeId) { o.closeId = this.lid[i]; o.close = this.lp[i]; }
      }
    }
  }

  // Per-second buckets for the last ~2 h plus per-minute buckets for ~31 days (long chart candles).
  class Aggregator {
    constructor(seconds = 7260, minutes = 44700) {
      this.sec = new Ring(seconds); this.min = new Ring(minutes);
      this.ids = new IdRanges();
      this.lastId = -1;
    }
    // Returns false if duplicate or older than the rings can hold.
    add(id, timeMs, price, qty, buyerIsMaker, trades = 1) {
      const s = Math.floor(timeMs / 1000), mi = this.min.slot(Math.floor(s / 60));
      if (mi < 0) return false;
      if (!this.ids.add(id)) return false;
      if (id > this.lastId) this.lastId = id;
      const si = this.sec.slot(s), side = buyerIsMaker ? 1 : 0; // no per-trade allocation: this runs for every trade
      this.min.put(mi, side, id, price, qty, trades);
      if (si >= 0) this.sec.put(si, side, id, price, qty, trades); // older than the 2 h second ring: minute ring only
      return true;
    }
    // Inclusive range of epoch seconds. Spans longer than the second ring use minute buckets for the old part
    // (fromSec is then rounded down to its minute; long windows are kline-aligned, so that is exact).
    // open / close: price of the first / last trade in the range (null if none), change: close vs open in %.
    sum(fromSec, toSec) {
      const o = { buyQty: 0, sellQty: 0, buyQuote: 0, sellQuote: 0, buyCount: 0, sellCount: 0,
        open: null, close: null, openId: Infinity, closeId: -Infinity };
      const secFrom = toSec - this.sec.n + 61;
      if (fromSec >= secFrom) this.sec.addTo(o, fromSec, toSec);
      else {
        const split = Math.ceil(secFrom / 60) * 60;
        this.min.addTo(o, Math.floor(fromSec / 60), split / 60 - 1);
        this.sec.addTo(o, split, toSec);
      }
      o.deltaQty = o.buyQty - o.sellQty;
      o.deltaQuote = o.buyQuote - o.sellQuote;
      const tot = o.buyQuote + o.sellQuote;
      o.buyPct = tot > 0 ? (o.buyQuote / tot) * 100 : 50;
      o.sellPct = tot > 0 ? 100 - o.buyPct : 50;
      o.change = o.open ? ((o.close - o.open) / o.open) * 100 : null;
      // Taker VWAP per side (null when that side has no volume) and buy avg vs sell avg in basis points.
      o.buyAvg = o.buyQty > 0 ? o.buyQuote / o.buyQty : null;
      o.sellAvg = o.sellQty > 0 ? o.sellQuote / o.sellQty : null;
      o.spreadBps = o.buyAvg != null && o.sellAvg != null ? ((o.buyAvg - o.sellAvg) / o.sellAvg) * 1e4 : null;
      return o;
    }
  }

  // Binance chart interval ("5m", "4h", "1d", "1w", "1M" = month). null for "time" (line chart) or junk.
  function parseInterval(v) {
    const r = /^(\d{1,2})([smhdwM])$/.exec(String(v == null ? '' : v).trim());
    return r && +r[1] > 0 ? { label: r[1] + r[2], n: +r[1], unit: r[2] } : null;
  }
  const UNIT_MS = { s: 1000, m: MINUTE, h: 60 * MINUTE, d: 1440 * MINUTE, w: 7 * 1440 * MINUTE };
  // Kline open time containing t, using Binance's UTC rules: epoch-aligned up to 1d, 3d candles open on
  // days where dayNumber % 3 == 1 (checked against REST klines), weeks on Monday, months on the 1st.
  function candleOpen(t, iv) {
    if (iv.unit === 'M') {
      const d = new Date(t), m = d.getUTCFullYear() * 12 + d.getUTCMonth(), o = m - (m % iv.n);
      return Date.UTC(Math.floor(o / 12), o % 12);
    }
    const len = iv.n * UNIT_MS[iv.unit];
    const off = iv.unit === 'w' ? 4 * UNIT_MS.d : iv.unit === 'd' && iv.n === 3 ? UNIT_MS.d : 0; // 1970-01-05 was a Monday
    return Math.floor((t - off) / len) * len + off;
  }
  // Close time (exclusive) = next candle's open: true month boundary for 1M (28-31 days).
  function candleClose(t, iv) {
    const o = candleOpen(t, iv);
    if (iv.unit !== 'M') return o + iv.n * UNIT_MS[iv.unit];
    const d = new Date(o);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + iv.n);
  }
  // Nominal candle length (months as 31 d); only used to decide how much history is worth fetching.
  const intervalMs = (iv) => iv.n * (iv.unit === 'M' ? 31 * UNIT_MS.d : UNIT_MS[iv.unit]);

  // Time left in the open candle: text "0:23" / "12:34" (candles up to 1h), "3h 12m" / "2d 4h" / "45m" for longer
  // candles (seconds only in the last minute); pct: elapsed share rounded to 0.5%; warn: final 5 s (>= 4h: 60 s).
  function candleTimer(nowMs, iv) {
    const open = candleOpen(nowMs, iv), close = candleClose(nowMs, iv), len = close - open;
    const s = Math.ceil((close - nowMs) / 1000), long = len > UNIT_MS.h;
    const d = Math.floor(s / 86400), h = Math.floor(s / 3600) % 24, m = Math.floor(s / 60) % 60;
    const text = !long || s <= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
      : d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
    return { text, pct: Math.round(((nowMs - open) / len) * 200) / 2, warn: s <= (len >= 4 * UNIT_MS.h ? 60 : 5), close };
  }

  const WINDOWS = [{ label: '1m', ms: MINUTE }, { label: '15m', ms: 15 * MINUTE }, { label: '1h', ms: 60 * MINUTE }];

  // Second ranges for each window. rolling: last N*60 s incl. the current second.
  // aligned: current open candle [open, now] plus the last completed candle.
  // chart (parsed interval of the Binance chart): an extra kline-aligned row, or a highlight on the
  // fixed row with the same interval.
  function windowRanges(nowMs, mode, chart = null) {
    const nowSec = Math.floor(nowMs / 1000), aligned = mode === 'aligned';
    const rows = WINDOWS.map(({ label, ms }) => {
      const hl = !!chart && chart.label === label;
      if (!aligned) return { label, from: nowSec - ms / 1000 + 1, to: nowSec, hl };
      const open = alignedStart(nowMs, ms) / 1000;
      return { label, from: open, to: nowSec, prev: { from: open - ms / 1000, to: open - 1 }, aligned, hl, iv: parseInterval(label) };
    });
    if (chart && !rows.some((w) => w.hl)) {
      const open = candleOpen(nowMs, chart), prevOpen = candleOpen(open - 1, chart);
      // Always candle-aligned: it mirrors the chart's current kline.
      rows.push({ label: 'Chart ' + chart.label, from: open / 1000, to: nowSec, aligned: true, chart: true, iv: chart,
        prev: aligned ? { from: prevOpen / 1000, to: open / 1000 - 1 } : undefined });
    }
    return rows;
  }

  // Deep backfill target: the previous 1h candle open (rolling 1h + "last closed 1h"), extended to the chart's
  // current candle when that is at most 1 day long. Longer candles only accumulate while the page is open.
  const backfillStart = (nowMs) => alignedStart(nowMs, 60 * MINUTE) - 60 * MINUTE;
  const deepFrom = (nowMs, chart = null) =>
    Math.min(backfillStart(nowMs), chart && intervalMs(chart) <= UNIT_MS.d ? candleOpen(nowMs, chart) : Infinity);

  const api = { classify, parseSymbol, alignedStart, IdRanges, Aggregator, WINDOWS, windowRanges, backfillStart, deepFrom, parseInterval, candleOpen, candleClose, candleTimer, intervalMs, MINUTE };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TakerFlowCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
