// Live verification against Binance using the extension's own feed.js + core.js.
// usage: node scripts/live-check.js [symbol=btcusdt] [seconds=30] [--block-ws] [--futures]
// --block-ws: every WebSocket hangs (never opens), so the numbers must come from the REST poll fallback.
// --futures: USD-M futures (fstream / fapi) instead of spot. The deep backfill there is rate-limited to ~1200 weight/min,
// so BTCUSDT needs several minutes before the closed 1h candle is complete (e.g. 420 s).
const C = require('../src/core.js');
const F = require('../src/feed.js');

const blockWs = process.argv.includes('--block-ws');
const market = process.argv.includes('--futures') ? 'usdm' : 'spot', mk = F.MARKETS[market];
const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const symbol = (args[0] || 'btcusdt').toLowerCase();
const seconds = +(args[1] || 30);
const t0 = Date.now();
const statuses = new Set();
const S = symbol.toUpperCase();
const agg = new C.Aggregator();
const liveTimes = [];
let coverFrom = Infinity, wsUrl = null, live = 0, backfilled = 0;

class LoggingWS extends WebSocket {
  constructor(url) { super(url); wsUrl = url; console.log('ws connect', url); }
}
class BlackHoleWS { constructor(url) { console.log('ws connect (black hole)', url); } close() {} }

const feed = F.createFeed({
  market,
  symbol,
  deepFrom: C.backfillStart(Date.now()), // the optional deep backfill, so the closed 1m/1h candles can be cross-checked
  WS: blockWs ? BlackHoleWS : LoggingWS,
  onTrades: (ts, E) => {
    for (const t of ts) {
      if (!agg.add(...t)) continue;
      if (E || t[1] >= t0) { live++; liveTimes.push(t[1]); } else backfilled++; // traded after start = live (ws or rest poll)
    }
  },
  onCoverage: (from) => { coverFrom = Math.min(coverFrom, from); },
  onStatus: (s) => { statuses.add(s); console.log('status:', JSON.stringify(s)); },
});

const fmt = (o) => `buy ${o.buyQty.toFixed(5)} / sell ${o.sellQty.toFixed(5)} ${S}  quote buy ${o.buyQuote.toFixed(2)} / sell ${o.sellQuote.toFixed(2)}  ` +
  `buy% ${o.buyPct.toFixed(2)}  delta ${o.deltaQty.toFixed(5)}  trades ${o.buyCount}/${o.sellCount}`;

const tick = setInterval(() => {
  const [m1] = C.windowRanges(Date.now(), 'rolling');
  console.log(`[rolling 1m] ${fmt(agg.sum(m1.from, m1.to))}  (live ${live}, backfill ${backfilled}, covered from ${isFinite(coverFrom) ? new Date(coverFrom).toISOString() : '-'})`);
}, 5000);

const close = (a, b) => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(b));
let failed = 0;
function check(name, ok, detail) { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}  ${detail}`); if (!ok) failed++; }

async function crossCheck() {
  const ctl = new AbortController();
  const get = (p) => F.getJSON(p, ctl.signal, undefined, undefined, undefined, mk);
  const now = Date.now();
  const m1 = C.windowRanges(now - 3000, 'aligned')[0].prev; // last 1m candle closed >= 3 s ago
  const h1 = C.windowRanges(now, 'aligned')[2].prev;
  const ours = agg.sum(m1.from, m1.to);
  const startMs = m1.from * 1000, endMs = m1.to * 1000 + 999;
  console.log(`\nCross-check ${market} 1m candle ${new Date(startMs).toISOString()} (live trades in it: ${liveTimes.filter((t) => t >= startMs && t <= endMs).length})`);
  console.log('ours :', fmt(ours));

  // (a) independent REST aggTrades for exactly that minute
  let rows = [], from = null;
  for (;;) {
    const page = await get(from == null ? `${mk.path}?symbol=${S}&startTime=${startMs}&endTime=${endMs}&limit=1000` : `${mk.path}?symbol=${S}&fromId=${from}&limit=1000`);
    const inRange = page.filter((t) => t.T <= endMs);
    rows = rows.concat(inRange);
    if (page.length < 1000 || inRange.length < page.length) break;
    from = page[page.length - 1].a + 1;
  }
  const r = { buyQty: 0, sellQty: 0, buyCount: 0, sellCount: 0, buyQuote: 0, sellQuote: 0 };
  for (const t of rows) {
    const side = C.classify(t.m), n = t.l - t.f + 1;
    r[side + 'Qty'] += +t.q; r[side + 'Quote'] += +t.p * +t.q; r[side + 'Count'] += n;
  }
  check('1m vs REST aggTrades buyQty', close(ours.buyQty, r.buyQty), `${ours.buyQty} vs ${r.buyQty}`);
  check('1m vs REST aggTrades sellQty', close(ours.sellQty, r.sellQty), `${ours.sellQty} vs ${r.sellQty}`);
  check('1m vs REST aggTrades quote', close(ours.buyQuote, r.buyQuote) && close(ours.sellQuote, r.sellQuote), `${ours.buyQuote.toFixed(4)}/${ours.sellQuote.toFixed(4)} vs ${r.buyQuote.toFixed(4)}/${r.sellQuote.toFixed(4)}`);
  // Taker VWAP per side from the raw REST rows: sum(p*q) / sum(q), and the buy-vs-sell spread in bps.
  const vw = (rs) => { let pq = 0, q = 0; for (const t of rs) { pq += +t.p * +t.q; q += +t.q; } return q > 0 ? pq / q : null; };
  const rb = vw(rows.filter((t) => !t.m)), rs = vw(rows.filter((t) => t.m)), rBps = rb != null && rs != null ? ((rb - rs) / rs) * 1e4 : null;
  const same = (a, b) => (a == null || b == null ? a === b : close(a, b));
  check('1m vs REST aggTrades taker VWAP buy / sell', same(ours.buyAvg, rb) && same(ours.sellAvg, rs), `${ours.buyAvg} / ${ours.sellAvg} vs ${rb} / ${rs}`);
  check('1m vs REST aggTrades VWAP spread (bps)', same(ours.spreadBps, rBps), `${ours.spreadBps} vs ${rBps}`);
  check('1m vs REST aggTrades counts', ours.buyCount === r.buyCount && ours.sellCount === r.sellCount, `${ours.buyCount}/${ours.sellCount} vs ${r.buyCount}/${r.sellCount} (${rows.length} aggTrades)`);

  // (b) klines: Binance's own taker-buy volume per candle (independent of our m classification).
  // Futures klines are not built from aggTrades alone: a few trades sit in the neighbouring candle and fills missing
  // from aggTrades (liquidation / ADL) are counted, so per candle they differ by up to ~2%. Spot must match exactly.
  const kTol = market === 'usdm' ? 0.03 : 1e-6;
  const near = (a, b) => Math.abs(a - b) <= kTol * Math.max(1, Math.abs(b));
  const diff = (a, b) => (market === 'usdm' ? `  (diff ${(((a - b) / b) * 100).toFixed(4)}%, tolerance ${kTol * 100}%)` : '');
  for (const [label, interval, w] of [['1m', '1m', m1], ['1h', '1h', h1]]) {
    const o = agg.sum(w.from, w.to);
    const [k] = await get(`${mk.path.replace('aggTrades', 'klines')}?symbol=${S}&interval=${interval}&startTime=${w.from * 1000}&limit=1`);
    const vol = +k[5], takerBuy = +k[9], takerBuyQuote = +k[10], n = k[8];
    check(`${label} vs kline taker-buy base (V)`, near(o.buyQty, takerBuy), `${o.buyQty} vs ${takerBuy}${diff(o.buyQty, takerBuy)}`);
    check(`${label} vs kline taker-sell base (v-V)`, near(o.sellQty, vol - takerBuy), `${o.sellQty} vs ${vol - takerBuy}${diff(o.sellQty, vol - takerBuy)}`);
    check(`${label} vs kline taker-buy quote (Q)`, near(o.buyQuote, takerBuyQuote), `${o.buyQuote} vs ${takerBuyQuote}${diff(o.buyQuote, takerBuyQuote)}`);
    check(`${label} vs kline trade count (n)`, near(o.buyCount + o.sellCount, n), `${o.buyCount + o.sellCount} vs ${n}${diff(o.buyCount + o.sellCount, n)}`);
    check(`${label} vs kline open / close price`, o.open === +k[1] && o.close === +k[4], `${o.open} / ${o.close} vs ${+k[1]} / ${+k[4]}`);
  }
}

setTimeout(async () => {
  clearInterval(tick);
  feed.close();
  console.log(`\nws url used: ${wsUrl}; live trades ${live}, backfilled trades ${backfilled}, id ranges ${JSON.stringify(agg.ids.r)}`);
  if (!live) { console.log('FAIL no live trades received'); failed++; }
  const want = blockWs ? 'rest' : 'ws';
  check(`status reached mode "${want}"`, [...statuses].some((s) => s.mode === want), [...statuses].map((s) => s.ws).join(' | '));
  if (coverFrom > C.backfillStart(Date.now())) { console.log('FAIL backfill did not complete (covered from ' + coverFrom + ')'); failed++; }
  try { await crossCheck(); } catch (e) { console.log('FAIL cross-check error', e.message); failed++; }
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nALL CHECKS PASSED');
  process.exit(failed ? 1 : 0);
}, seconds * 1000);
