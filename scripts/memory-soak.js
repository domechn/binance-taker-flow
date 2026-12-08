// Memory soak for the extension in Playwright Chromium. Samples service-worker and page JS heap after a forced GC,
// DOM nodes and event listeners over time, and prints a table plus first / last / max.
// usage: node scripts/memory-soak.js [--minutes=20] [--every=30] [--pages=spot:1d,usdm:1h] [--ext=DIR]
//          [--synthetic [--rate=2000] [--speed=30]] [--switch=200] [--json=out.json]
// --synthetic: binance.com pages are replaced by an empty stub (so the page heap is the content script alone) and the
//   service worker's WebSocket / fetch by a fake exchange sending --rate trades/s per feed, with trade times running
//   --speed times faster than the wall clock (20 min at 30x = 10 simulated hours). --block-ws: the fake WebSocket never
//   opens, so the feed lives on REST polling and retries the host race every minute.
// --switch=N: instead of soaking, switch symbol / market / chart interval N times (SPA navigation) and compare heaps.
// --census (with --switch): heap snapshot diff by constructor between switch 50 and the last one.
// --quiet-sw: mute console.log in the service worker (to tell its log buffer apart from real growth).
// Needs playwright (npm i --no-save playwright, or NODE_PATH pointing at a node_modules that has it); CHROME=path
// overrides the Chromium binary.
const path = require('path');
const { chromium } = require('playwright');

const arg = (k, d) => { const a = process.argv.find((x) => x === `--${k}` || x.startsWith(`--${k}=`)); return a == null ? d : a.includes('=') ? a.split('=')[1] : true; };
const EXT = path.resolve(arg('ext', path.join(__dirname, '..')));
const MINUTES = +arg('minutes', 20), EVERY = +arg('every', 30), SYN = !!arg('synthetic', false);
const BLOCK = !!arg('block-ws', false);
const RATE = +arg('rate', 2000), SPEED = +arg('speed', 30), SWITCH = +arg('switch', 0), JSON_OUT = arg('json', null);
const PAGES = String(arg('pages', 'spot:1d,usdm:1h')).split(',').map((p) => p.split(':'));
const PORT = 9300 + Math.floor(Math.random() * 600);
const URLS = { spot: (s) => `https://www.binance.com/en/trade/${s}_USDT?type=spot`, usdm: (s) => `https://www.binance.com/en/futures/${s}USDT` };
const CHART_KEY = { spot: 'chart_spot', usdm: 'chart_futures' };
const MB = (b) => (b / 1048576).toFixed(2);

// Minimal raw CDP client (Node's global WebSocket): Playwright cannot open a CDP session on a service worker.
async function cdp(targetFilter) {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const t = list.find(targetFilter);
  if (!t) return null;
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad; });
  let id = 0, chunks = []; const wait = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.method === 'HeapProfiler.addHeapSnapshotChunk') chunks.push(m.params.chunk);
    else if (wait.has(m.id)) { wait.get(m.id)(m); wait.delete(m.id); }
  };
  const send = (method, params = {}) => new Promise((ok, bad) => {
    wait.set(++id, (m) => (m.error ? bad(new Error(method + ': ' + m.error.message)) : ok(m.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });
  // Heap snapshot (after GC) summed per object type / constructor: { key: [count, selfBytes] }.
  const census = async () => {
    chunks = [];
    await send('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
    const h = JSON.parse(chunks.join('')), f = h.snapshot.meta.node_fields, types = h.snapshot.meta.node_types[0], n = f.length, out = {};
    const [ti, ni, si] = ['type', 'name', 'self_size'].map((k) => f.indexOf(k));
    for (let i = 0; i < h.nodes.length; i += n) {
      const type = types[h.nodes[i + ti]], key = ['object', 'closure', 'native', 'hidden', 'array', 'object shape'].includes(type) ? `${type}:${h.strings[h.nodes[i + ni]].slice(0, 50)}` : type;
      const o = out[key] || (out[key] = [0, 0]); o[0]++; o[1] += h.nodes[i + si];
    }
    return out;
  };
  return { send, census, close: () => ws.close(), url: t.url };
}
// Heap after a full GC (twice: weak callbacks / finalizers run in the first).
// ext: ArrayBuffer backing stores (the typed-array rings live there, outside the JS heap). cpu: script seconds so far.
async function heap(c) {
  const pre = (await c.send('Runtime.getHeapUsage')).usedSize;
  await c.send('HeapProfiler.collectGarbage'); await c.send('HeapProfiler.collectGarbage');
  const u = await c.send('Runtime.getHeapUsage');
  const m = await c.send('Performance.getMetrics').catch(() => null), sd = m && m.metrics.find((x) => x.name === 'ScriptDuration');
  return { pre, post: u.usedSize, ext: u.backingStorageSize || 0, cpu: sd ? sd.value : null };
}
const evalIn = async (c, expr) => (await c.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result.value;

// Fake exchange installed into the service worker. Trade id -> time / price / side is deterministic, so REST pages
// and the WebSocket agree. Counts open sockets so leaked ones show up.
function installFake(rate, speed, blockWs) {
  if (self.__fake) return 'kept';
  const t0 = Date.now(), id0 = 5e6;
  const head = () => id0 + Math.floor(((Date.now() - t0) * rate) / 1000);
  const timeOf = (a) => t0 + ((a - id0) * 1000 / rate) * speed; // simulated ms
  const trade = (a) => { const T = Math.floor(timeOf(a)); return { e: 'aggTrade', E: T, s: 'X', a, p: (50000 + 500 * Math.sin(a / 2e5)).toFixed(2), q: (((a * 7919) % 1000) / 1000 + 0.001).toFixed(3), f: a * 2, l: a * 2 + (a % 3), T, m: ((a * 2654435761) >>> 7) % 2 === 1 }; };
  const f = self.__fake = { opened: 0, closed: 0, sent: 0, t0, speed, simNow: () => timeOf(head()) };
  class FakeWS {
    constructor(url) {
      this.url = url; this.readyState = 0; f.opened++;
      this.combined = url.includes('/stream?');
      if (blockWs) return; // never opens: the feed times out every host and polls REST
      this.t = setTimeout(() => {
        this.readyState = 1; this.onopen && this.onopen({});
        let last = head();
        this.iv = setInterval(() => {
          const h = Math.min(head(), last + 1000);
          for (let a = last + 1; a <= h; a++) { const d = trade(a); this.onmessage && this.onmessage({ data: JSON.stringify(this.combined ? { stream: 'x@aggTrade', data: d } : d) }); }
          f.sent += h - last; last = h;
        }, 50);
      }, 5 + Math.random() * 400); // sometimes the second host of the race opens first
    }
    send(m) { const id = JSON.parse(m).id; setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify({ result: [], id }) }), 5); }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3; f.closed++; clearTimeout(this.t); clearInterval(this.iv);
      setTimeout(() => this.onclose && this.onclose({ code: 1000 }), 0);
    }
  }
  const realFetch = self.fetch;
  self.WebSocket = FakeWS;
  self.fetch = async (u, o) => {
    if (!/aggTrades/.test(u)) return realFetch(u, o);
    const q = new URL(u).searchParams, lim = +q.get('limit') || 500, h = head();
    const from = q.has('fromId') ? +q.get('fromId') : h - lim + 1, rows = [];
    for (let a = Math.max(1, from); a <= Math.min(h, from + lim - 1); a++) rows.push(trade(a));
    return new Response(JSON.stringify(rows), { status: 200, headers: { 'x-mbx-used-weight-1m': '1' } });
  };
  return 'installed';
}

const STUB = '<!doctype html><html><head><title>stub</title><link rel="icon" href="data:,"></head><body></body></html>';
const panelInfo = () => {
  const h = document.querySelector('[data-taker-flow]');
  if (!h) return { panel: false };
  const r = h.shadowRoot;
  return { panel: true, title: r.querySelector('.title').textContent, st: r.querySelector('.st').textContent, rows: [...r.querySelectorAll('.w > .wh > span:first-child')].map((e) => e.textContent.trim().split(' ')[0] + (e.textContent.includes('Chart') ? ' ' + e.textContent.trim().split(' ')[1] : '')), shadowNodes: r.querySelectorAll('*').length, oneMin: (r.querySelector('.w td.g') || {}).textContent };
};

(async () => {
  const ctx = await chromium.launchPersistentContext('', {
    headless: true, viewport: { width: 1500, height: 950 }, channel: 'chromium', // full Chromium: headless shell has no extensions
    ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, `--remote-debugging-port=${PORT}`, '--js-flags=--expose-gc'],
  });
  let sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const swc = await cdp((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'));
  console.log('extension', EXT, '| version', require(path.join(EXT, 'manifest.json')).version);
  await swc.send('Performance.enable').catch(() => {});
  if (arg('quiet-sw', false)) console.log('service worker console.log muted:', await evalIn(swc, 'console.log = () => {}, "yes"'));
  if (SYN) {
    console.log('fake exchange:', await evalIn(swc, `(${installFake})(${RATE}, ${SPEED}, ${BLOCK})`), `${RATE} trades/s per feed, time x${SPEED}`);
    await ctx.route('https://www.binance.com/**', (r) => r.request().resourceType() === 'document' ? r.fulfill({ status: 200, contentType: 'text/html', body: STUB }) : r.abort());
  }
  const pages = [];
  for (const [market, iv] of PAGES) {
    const page = await ctx.newPage();
    const url = URLS[market]('BTC');
    if (SYN) await page.addInitScript(([k, v]) => localStorage.setItem(k, JSON.stringify({ state: { interval: v } })), [CHART_KEY[market], iv]);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90000 });
    if (!SYN) { // set Binance's own chart interval store, then reload so the page and the panel both use it
      await page.waitForFunction((k) => localStorage.getItem(k), CHART_KEY[market], { timeout: 60000 }).catch(() => {});
      await page.evaluate(([k, v]) => { const o = JSON.parse(localStorage.getItem(k) || '{"state":{}}'); o.state.interval = v; localStorage.setItem(k, JSON.stringify(o)); }, [CHART_KEY[market], iv]);
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 90000 });
    }
    await page.waitForFunction(() => { const h = document.querySelector('[data-taker-flow]'); return h && /live/.test(h.shadowRoot.querySelector('.st').textContent); }, null, { timeout: 90000 });
    const c = await cdp((t) => t.type === 'page' && t.url === page.url());
    await c.send('Performance.enable');
    pages.push({ market, iv, page, c, id: `${market}:${iv}` });
    console.log(`${market} ${iv}: live`, JSON.stringify(await page.evaluate(panelInfo)), '| crossOriginIsolated:', await page.evaluate(() => crossOriginIsolated));
  }

  // Per-process CPU (the service worker has no Performance domain): renderer processes, seconds of CPU so far.
  const bc = await (async () => { const v = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json(); const ws = new WebSocket(v.webSocketDebuggerUrl); await new Promise((ok) => { ws.onopen = ok; }); let id = 0; const w = new Map(); ws.onmessage = (e) => { const m = JSON.parse(e.data); if (w.has(m.id)) { w.get(m.id)(m.result); w.delete(m.id); } }; return { send: (method) => new Promise((ok) => { w.set(++id, ok); ws.send(JSON.stringify({ id, method })); }), close: () => ws.close() }; })();
  const procCpu = async () => Object.fromEntries((await bc.send('SystemInfo.getProcessInfo')).processInfo.filter((p) => p.type === 'renderer').map((p) => [p.id, p.cpuTime]));
  const samples = [], t0 = Date.now();
  async function sample(label = '') {
    const s = { t: Math.round((Date.now() - t0) / 1000), label, sw: await heap(swc), pages: {}, proc: await procCpu() };
    if (SYN) s.fake = await evalIn(swc, 'self.__fake ? { opened: __fake.opened, closed: __fake.closed, sent: __fake.sent, simH: (__fake.simNow() - __fake.t0) / 3600000 } : null');
    for (const p of pages) {
      const h = await heap(p.c), dom = await p.c.send('Memory.getDOMCounters'), info = await p.page.evaluate(panelInfo);
      s.pages[p.id] = { pre: h.pre, post: h.post, ext: h.ext, cpu: h.cpu, nodes: dom.nodes, listeners: dom.jsEventListeners, docs: dom.documents, shadowNodes: info.shadowNodes, st: info.st, rows: info.rows };
    }
    samples.push(s);
    const prev = samples.at(-2);
    const rc = prev ? ' renderer cpu% ' + Object.entries(s.proc).filter(([k]) => prev.proc[k] != null).map(([k, v]) => ((100 * (v - prev.proc[k])) / (s.t - prev.t)).toFixed(1)).join('/') : '';
    const f = rc + (s.fake ? ` sim ${s.fake.simH.toFixed(2)}h ws open ${s.fake.opened - s.fake.closed} sent ${s.fake.sent}` : '');
    const cpu = (k) => (prev && s.pages[k].cpu != null ? ` cpu ${((100 * (s.pages[k].cpu - prev.pages[k].cpu)) / (s.t - prev.t)).toFixed(1)}%` : '');
    console.log(`t=${String(s.t).padStart(5)}s ${label.padEnd(10)} SW ${MB(s.sw.pre)}→${MB(s.sw.post)} MB (+${MB(s.sw.ext)} buf)${prev && s.sw.cpu != null ? ` cpu ${((100 * (s.sw.cpu - prev.sw.cpu)) / (s.t - prev.t)).toFixed(1)}%` : ''} |` +
      Object.entries(s.pages).map(([k, v]) => ` ${k} ${MB(v.pre)}→${MB(v.post)} MB (+${MB(v.ext)} buf)${cpu(k)} nodes ${v.nodes} lsn ${v.listeners} shadow ${v.shadowNodes} ${v.st}`).join(' |') + f);
    return s;
  }

  if (SWITCH) {
    const p = pages[0], syms = [['spot', 'BTC'], ['usdm', 'ETH'], ['spot', 'ETH'], ['usdm', 'BTC'], ['spot', 'BNB'], ['usdm', 'SOL']];
    const ivs = ['1h', '1d', '15m', '4h', '1m', '1w'];
    await sample('before');
    const census = {};
    for (let i = 0; i < SWITCH; i++) {
      const [m, s] = syms[i % syms.length], u = new URL(URLS[m](s));
      await p.page.evaluate(([path, k, v]) => { localStorage.setItem(k, JSON.stringify({ state: { interval: v } })); history.pushState({}, '', path); }, [u.pathname + u.search, CHART_KEY[m], ivs[i % ivs.length]]);
      const want = m === 'spot' ? `${s}/USDT spot` : `${s}USDT perp`;
      await p.page.waitForFunction((w) => { const h = document.querySelector('[data-taker-flow]'); return h && h.shadowRoot.querySelector('.title').textContent.startsWith(w) && /live/.test(h.shadowRoot.querySelector('.st').textContent); }, want, { timeout: 30000 });
      if ((i + 1) % 50 === 0) await sample(`switch ${i + 1}`);
      if (arg('census', false) && (i + 1 === 50 || i + 1 === SWITCH)) census[i + 1] = { sw: await swc.census(), page: await p.c.census() };
    }
    await new Promise((r) => setTimeout(r, 5000));
    await sample('after');
    const res = await p.page.evaluate(() => { const c = {}; for (const e of performance.getEntriesByType('resource')) { const k = e.name.slice(0, 80); c[k] = (c[k] || 0) + 1; } return c; });
    console.log('page resource timing entries:', JSON.stringify(res));
    // --census: what grew between switch 50 (warmed up) and the last switch, by type / constructor.
    if (census[50] && census[SWITCH]) for (const w of ['sw', 'page']) {
      const a = census[50][w], b = census[SWITCH][w];
      const d = Object.keys({ ...a, ...b }).map((k) => [k, (b[k] || [0, 0])[0] - (a[k] || [0, 0])[0], (b[k] || [0, 0])[1] - (a[k] || [0, 0])[1]]).filter((x) => x[2]).sort((x, y) => Math.abs(y[2]) - Math.abs(x[2]));
      console.log(`\n${w} heap growth switch 50 -> ${SWITCH} (count, bytes):`);
      for (const [k, c, bytes] of d.slice(0, 15)) console.log(`  ${String(bytes).padStart(9)} B ${String(c).padStart(6)}  ${k}`);
    }
  } else {
    const end = t0 + MINUTES * 60000;
    await sample('start');
    while (Date.now() < end) { await new Promise((r) => setTimeout(r, Math.min(EVERY * 1000, end - Date.now()))); await sample(); }
  }

  // Live: the panel's last closed 1m (Candle mode) against the kline's taker buy volume (index 9) and total volume.
  if (!SYN) for (const p of pages) {
    while (new Date().getUTCSeconds() < 15 || new Date().getUTCSeconds() > 45) await new Promise((r) => setTimeout(r, 1000));
    const open = Math.floor(Date.now() / 60000) * 60000 - 60000, sym = new URL(p.page.url()).pathname.split('/').pop().replace('_', '');
    const panel = await p.page.evaluate(() => { const w = document.querySelector('[data-taker-flow]').shadowRoot.querySelector('.w .prev table tr'); return { buy: w.querySelector('td.g').textContent, sell: w.querySelector('td.r').textContent }; });
    const api = p.market === 'usdm' ? 'https://fapi.binance.com/fapi/v1/klines' : 'https://api.binance.com/api/v3/klines';
    const [k] = await (await fetch(`${api}?symbol=${sym}&interval=1m&startTime=${open}&limit=1`)).json();
    const buy = +k[9], sell = +k[5] - +k[9], num = (x) => +x.replace(/,/g, '');
    const err = (a, b) => (100 * Math.abs(a - b)) / Math.max(b, 1e-12);
    console.log(`${p.id} closed 1m ${new Date(open).toISOString()}: panel buy ${panel.buy} sell ${panel.sell} | kline buy ${buy.toPrecision(6)} sell ${sell.toPrecision(6)} | diff ${err(num(panel.buy), buy).toFixed(4)}% / ${err(num(panel.sell), sell).toFixed(4)}%`);
  }

  // Summary: first / last / max heap after GC.
  const sum = (get) => { const v = samples.map(get); return `first ${MB(v[0])} last ${MB(v[v.length - 1])} max ${MB(Math.max(...v))} MB (Δ ${(v[v.length - 1] - v[0]) / 1024 >= 0 ? '+' : ''}${((v[v.length - 1] - v[0]) / 1024).toFixed(0)} KB)`; };
  console.log('\nheap after GC:  SW', sum((s) => s.sw.post));
  for (const p of pages) console.log(`heap after GC:  ${p.id}`, sum((s) => s.pages[p.id].post), '| nodes', samples[0].pages[p.id].nodes, '→', samples.at(-1).pages[p.id].nodes, '| listeners', samples[0].pages[p.id].listeners, '→', samples.at(-1).pages[p.id].listeners);
  if (JSON_OUT) require('fs').writeFileSync(JSON_OUT, JSON.stringify(samples, null, 1));
  swc.close(); bc.close(); for (const p of pages) p.c.close();
  await ctx.close();
})().catch((e) => { console.error(e); process.exit(1); });
