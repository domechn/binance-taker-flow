// Content script: overlay UI + aggregation. Network lives in the service worker (background.js).
(() => {
  'use strict';
  const C = globalThis.TakerFlowCore;
  const KEY = 'takerFlowUi';
  // modeSet: the user toggled the mode themselves; only then a saved mode beats the Candle default.
  const ui = { x: null, y: 90, collapsed: false, mode: 'aligned', modeSet: false, deep: false };

  let cur = null, agg = null, port = null, coverFrom = Infinity, st = null, clockOffset = 0, retry = null, chart = null;
  let shownHtml = '', shownSl = ''; // last DOM content: only touch the DOM when the numbers changed
  let timers = []; // Candle mode: one per open-candle row { iv, w, t, b, text, pct, warn }, rebuilt with the rows

  // ---------- DOM (shadow root keeps page CSS out and ours in) ----------
  const host = document.createElement('div');
  host.dataset.takerFlow = '';
  host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;top:0;left:0;';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>
    :host{all:initial}
    .box{font:11px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;color:#eaecef;background:#161a1e;
      border:1px solid #2b3139;border-radius:6px;box-shadow:0 6px 24px rgba(0,0,0,.5);width:300px;user-select:none;font-variant-numeric:tabular-nums}
    .hd{display:flex;align-items:center;gap:6px;padding:5px 8px;cursor:move;border-bottom:1px solid #2b3139;touch-action:none}
    .title{font-weight:600;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .st{color:#0ecb81;font-size:10px;white-space:nowrap}
    .st.bad{color:#f0b90b}
    .sl{color:#848e9c;font-size:10px;padding:3px 8px;border-bottom:1px solid #2b3139;word-break:break-word}
    .sl .warn{color:#f0b90b}
    button{font:inherit;color:#eaecef;background:#2b3139;border:0;border-radius:3px;padding:1px 6px;cursor:pointer}
    button:hover,button:focus-visible{background:#474d57;outline:none}
    .collapsed .bd,.collapsed .sl,.collapsed .ft{display:none}
    .collapsed .hd{border-bottom:0}
    .bd{padding:4px 8px 6px;overflow-y:auto;scrollbar-width:thin;scrollbar-color:#474d57 transparent}
    .w{padding:4px 0;border-bottom:1px solid #22272d}
    .w:last-child{border-bottom:0}
    .w.hl{box-shadow:inset 2px 0 0 #f0b90b;padding-left:6px;margin-left:-8px;padding-right:0}
    .w.chart{border-top:1px solid #2b3139}
    .wh{display:flex;justify-content:space-between;gap:6px;font-weight:600;margin-bottom:2px}
    .wh>span:last-child{white-space:nowrap}
    .tag{color:#f0b90b;font-weight:400}
    .cd{color:#848e9c;font-weight:400}.w.warn .cd{color:#f0b90b}
    .pg{height:2px;background:#22272d;margin:-1px 0 2px}.pg>div{height:100%;width:0;background:#5e7a99}
    .w.warn .pg>div{background:#f0b90b}
    .fill{color:#f0b90b;font-weight:400;font-size:10px}
    .px{display:flex;justify-content:space-between;gap:6px;white-space:nowrap;color:#b7bdc6}
    .px>span:first-child{overflow:hidden;text-overflow:ellipsis}
    .px i{font-style:normal;color:#848e9c}.px i.fill{color:#f0b90b}
    .bar{display:flex;height:6px;border-radius:3px;overflow:hidden;background:#2b3139;margin:2px 0 3px}
    .bar .b{background:#0ecb81}.bar .s{background:#f6465d}
    table{width:100%;border-collapse:collapse}
    td{padding:0 0 0 4px;text-align:right;white-space:nowrap}
    td:first-child{text-align:left;padding:0;color:#848e9c;width:42px}
    th{font-weight:400;color:#848e9c;text-align:right;padding:0 0 0 4px}
    .g{color:#0ecb81}.r{color:#f6465d}
    .prev{margin-top:3px;padding-top:3px;border-top:1px dashed #2b3139;color:#b7bdc6}
    .prev .bar{height:4px}
    .ft{padding:4px 8px;border-top:1px solid #2b3139;color:#848e9c;font-size:10px}
    .ft label{display:flex;align-items:center;gap:4px;cursor:pointer}
    .ft input{margin:0;accent-color:#f0b90b}
  </style>
  <div class="box"><div class="hd"><span class="title"></span><span class="st" role="status"></span>
    <button class="mode" title="Toggle candle-aligned / rolling windows"></button>
    <button class="col" aria-label="Collapse or expand"></button></div><div class="sl"></div><div class="bd"></div>
    <div class="ft"><label title="Fetch past trades so windows are complete right away. Slow and uses many API requests."><input type="checkbox" class="deep"> Backfill history (slow)</label></div></div>`;
  const $ = (s) => root.querySelector(s);
  const box = $('.box'), hd = $('.hd'), bd = $('.bd'), titleEl = $('.title'), stEl = $('.st'), modeBtn = $('.mode'), colBtn = $('.col'), slEl = $('.sl'), deepBox = $('.deep');

  const fqPlain = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 6 });
  const fqBig = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });
  const fq = { format: (v) => (Math.abs(v) >= 1e6 ? fqBig : fqPlain).format(v) }; // base qty: 1,069.53 not 1.0695K
  const fv = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });
  const fd = (f, v) => (v > 0 ? '+' : v < 0 ? '−' : '') + f.format(Math.abs(v));
  const sc = (v) => (v > 0 ? 'g' : v < 0 ? 'r' : '');
  const esc = (v) => String(v).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  const hms = (ms) => new Date(ms).toLocaleTimeString('en-GB', { hour12: false });
  const fpx = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 8 });
  const fbps = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const pct = (v) => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(Math.abs(v) < 1 ? 3 : 2) + '%';
  // Start price -> end price and % change. The start is only the real first trade if we saw the whole window;
  // otherwise it is the first price since the page was opened (same rule as the "since" note).
  function prices(o, w, closed) {
    if (o.open == null) return '<div class="px"><span><i>price</i> —</span></div>';
    const first = w.aligned ? 'open' : 'first', approx = w.from * 1000 < coverFrom;
    const lbl = approx ? `<i class="fill" title="Approximate: first price seen since ${hms(coverFrom)}, the real ${first} was before the page was opened">${first}≈</i>` : `<i>${first}</i>`;
    return `<div class="px"><span>${lbl} ${fpx.format(o.open)} → <i>${closed ? 'close' : 'last'}</i> ${fpx.format(o.close)}</span><span class="${sc(o.change)}">${pct(o.change)}</span></div>`;
  }
  // Taker VWAP per side; Δ = buy avg vs sell avg in bps (green: buyers paid more than sellers got).
  const avgRow = (o) => `<tr title="Average price paid by taker buyers / received by taker sellers; Δ: buy avg vs sell avg in bps"><td>avg</td>` +
    `<td class="g">${o.buyAvg == null ? '—' : fpx.format(o.buyAvg)}</td><td class="r">${o.sellAvg == null ? '—' : fpx.format(o.sellAvg)}</td>` +
    `<td class="${sc(o.spreadBps)}">${o.spreadBps == null ? '—' : fd(fbps, o.spreadBps) + ' bps'}</td></tr>`;
  const bar = (o) => `<div class="bar"><div class="b" style="width:${o.buyPct.toFixed(2)}%"></div><div class="s" style="width:${o.sellPct.toFixed(2)}%"></div></div>`;
  // Coverage label: numbers are complete only if we have every trade since the window opened.
  function coverage(w, closed) {
    if (w.from * 1000 >= coverFrom) return '';
    const t = coverFrom === Infinity ? 'waiting for data' : coverFrom > w.to * 1000 ? 'not collected'
      : closed ? `partial, since ${hms(coverFrom)}` : `since ${hms(coverFrom)} (collecting)`;
    return ` <span class="fill">${t}</span>`;
  }

  function applyUi() {
    box.classList.toggle('collapsed', ui.collapsed);
    colBtn.textContent = ui.collapsed ? '+' : '–';
    colBtn.setAttribute('aria-expanded', String(!ui.collapsed));
    modeBtn.textContent = ui.mode === 'aligned' ? 'Candle' : 'Rolling';
    deepBox.checked = ui.deep;
    place();
  }
  function place() {
    const w = box.offsetWidth || 300, h = box.offsetHeight || 30;
    if (ui.x == null) ui.x = innerWidth - w - 16;
    ui.x = Math.max(0, Math.min(ui.x, innerWidth - w));
    ui.y = Math.max(0, Math.min(ui.y, innerHeight - Math.min(h, 30)));
    host.style.transform = `translate(${ui.x}px,${ui.y}px)`;
    bd.style.maxHeight = Math.max(150, innerHeight - ui.y - 75) + 'px'; // scroll instead of running off short screens (75 ≈ title + status + footer)
  }
  const save = () => chrome.storage.local.set({ [KEY]: ui }).catch(() => {});

  modeBtn.onclick = () => { ui.mode = ui.mode === 'aligned' ? 'rolling' : 'aligned'; ui.modeSet = true; applyUi(); render(); save(); };
  colBtn.onclick = () => { ui.collapsed = !ui.collapsed; applyUi(); render(); save(); };
  deepBox.onchange = () => { ui.deep = deepBox.checked; save(); send({ type: 'deep', from: deepTarget() }); };
  hd.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button') || e.button !== 0) return;
    const sx = e.clientX - ui.x, sy = e.clientY - ui.y;
    hd.setPointerCapture(e.pointerId);
    const move = (ev) => { ui.x = ev.clientX - sx; ui.y = ev.clientY - sy; place(); };
    const up = () => { hd.removeEventListener('pointermove', move); hd.removeEventListener('pointerup', up); hd.removeEventListener('pointercancel', up); save(); };
    hd.addEventListener('pointermove', move);
    hd.addEventListener('pointerup', up);
    hd.addEventListener('pointercancel', up);
  });
  addEventListener('resize', place);

  function renderStatus() {
    const ok = !!(st && st.ok);
    const txt = !st ? 'connecting' : st.mode === 'ws' ? '● live' : st.mode === 'rest' ? '● live (REST)' : 'connecting';
    if (stEl.textContent !== txt) stEl.textContent = txt; // same text would still swap the text node
    stEl.classList.toggle('bad', !ok || !!(st && st.err));
    const ws = st ? st.ws : 'starting…';
    const sl = `WS: <span class="${ok ? '' : 'warn'}">${esc(ws)}</span> · history: ${esc(st ? st.hist : 'off')}` +
      (st && st.err ? ` · <span class="warn">${esc(st.err)}</span>` : '');
    if (sl === shownSl) return;
    slEl.innerHTML = shownSl = sl;
    slEl.title = slEl.textContent;
  }

  function render() {
    if (!cur || document.hidden) return; // hidden tab: keep aggregating, draw nothing
    renderStatus();
    if (ui.collapsed) return;
    const { base, quote } = cur;
    const now = Date.now() + clockOffset, rows = C.windowRanges(now, ui.mode, chart);
    // Countdown + progress only in Candle mode; filled in place by tick() so the html below stays the same each second.
    const timed = rows.filter((w) => ui.mode === 'aligned' && w.aligned);
    const html = rows.map((w) => {
      const o = agg.sum(w.from, w.to), cd = timed.includes(w);
      const name = `${w.label}${w.aligned ? ' (open candle)' : ''}${cd ? ' <span class="cd"></span>' : ''}${w.hl ? ' <span class="tag">· chart</span>' : ''}`;
      let s = `<div class="w${w.hl ? ' hl' : ''}${w.chart ? ' chart' : ''}"><div class="wh"><span>${name}${coverage(w, false)}</span>
        <span><span class="g">${o.buyPct.toFixed(1)}%</span> / <span class="r">${o.sellPct.toFixed(1)}%</span></span></div>${cd ? '<div class="pg"><div></div></div>' : ''}${prices(o, w, false)}${bar(o)}
        <table><tr><td></td><th class="g">Buy</th><th class="r">Sell</th><th>Δ</th></tr>
        <tr><td>${base}</td><td class="g">${fq.format(o.buyQty)}</td><td class="r">${fq.format(o.sellQty)}</td><td class="${sc(o.deltaQty)}">${fd(fq, o.deltaQty)}</td></tr>
        <tr><td>${quote}</td><td class="g">${fv.format(o.buyQuote)}</td><td class="r">${fv.format(o.sellQuote)}</td><td class="${sc(o.deltaQuote)}">${fd(fv, o.deltaQuote)}</td></tr>${avgRow(o)}
        <tr><td>trades</td><td class="g">${o.buyCount}</td><td class="r">${o.sellCount}</td><td>${o.buyCount + o.sellCount}</td></tr></table>`;
      if (w.prev) {
        const p = agg.sum(w.prev.from, w.prev.to);
        s += `<div class="prev"><div class="wh"><span>last closed ${w.chart ? w.label.slice(6) : w.label}${coverage(w.prev, true)}</span>
          <span><span class="g">${p.buyPct.toFixed(1)}%</span> / <span class="r">${p.sellPct.toFixed(1)}%</span></span></div>${prices(p, { ...w.prev, aligned: true }, true)}${bar(p)}
          <table><tr><td>${base}</td><td class="g">${fq.format(p.buyQty)}</td><td class="r">${fq.format(p.sellQty)}</td><td class="${sc(p.deltaQty)}">${fd(fq, p.deltaQty)}</td></tr>
          <tr><td>${quote}</td><td class="g">${fv.format(p.buyQuote)}</td><td class="r">${fv.format(p.sellQuote)}</td><td class="${sc(p.deltaQuote)}">${fd(fv, p.deltaQuote)}</td></tr>${avgRow(p)}</table></div>`;
      }
      return s + '</div>';
    }).join('');
    if (html !== shownHtml) {
      bd.innerHTML = shownHtml = html;
      const t = bd.querySelectorAll('.cd'), b = bd.querySelectorAll('.pg>div');
      timers = timed.map((w, i) => ({ iv: w.iv, w: t[i].closest('.w'), t: t[i], b: b[i], text: '', pct: -1, warn: false }));
    }
    tick(now);
  }
  function tick(now) {
    for (const r of timers) {
      const c = C.candleTimer(now, r.iv);
      if (c.text !== r.text) r.t.textContent = r.text = c.text;
      if (c.pct !== r.pct) r.b.style.width = (r.pct = c.pct) + '%';
      if (c.warn !== r.warn) r.w.classList.toggle('warn', (r.warn = c.warn));
    }
  }

  // ---------- chart interval (Binance keeps the selected one in localStorage; the toolbar as fallback) ----------
  function readChart() {
    try {
      const v = JSON.parse(localStorage.getItem(cur && cur.market === 'usdm' ? 'chart_futures' : 'chart_spot')).state.interval;
      if (v != null) return C.parseInterval(v); // "time" (line chart) -> null: no chart row
    } catch { /* key missing or format changed */ }
    const btn = document.querySelector('div[id].typography-caption0.text-PrimaryText'); // active toolbar button, id = interval
    return btn ? C.parseInterval(btn.id) : null;
  }
  function checkChart() {
    const c = readChart();
    if ((c && c.label) === (chart && chart.label)) return;
    chart = c;
    if (ui.deep) send({ type: 'deep', from: deepTarget() });
    render();
  }
  // Deep backfill target, or null when off or already covered.
  function deepTarget() {
    if (!ui.deep) return null;
    const from = C.deepFrom(Date.now() + clockOffset, chart);
    return from < coverFrom ? from : null;
  }

  // ---------- data via service worker port ----------
  function send(msg) { if (port) try { port.postMessage(msg); } catch { /* port died; onDisconnect reconnects */ } }

  function connect() {
    clearTimeout(retry); retry = null;
    if (!cur || port) return;
    let p;
    try { p = chrome.runtime.connect({ name: 'taker-flow' }); } catch { return shutdown(); } // extension reloaded
    port = p;
    p.onMessage.addListener((m) => {
      if (p !== port) return;
      if (m.type === 'trades') { // flat [id, timeMs, price, qty, buyerIsMaker, count, id, ...]: no array per trade
        const t = m.t;
        if (coverFrom === Infinity && t.length) coverFrom = (Math.floor(t[1] / 1000) + 1) * 1000; // first second we saw whole
        for (let i = 0; i + 5 < t.length; i += 6) agg.add(t[i], t[i + 1], t[i + 2], t[i + 3], t[i + 4], t[i + 5]);
        if (m.off != null) clockOffset = m.off;
      } else if (m.type === 'coverage') coverFrom = m.reset ? m.from : Math.min(coverFrom, m.from);
      else if (m.type === 'status') st = m.s;
    });
    p.onDisconnect.addListener(() => {
      void chrome.runtime.lastError; // read it: otherwise Chrome logs "Unchecked runtime.lastError"
      if (p !== port) return;
      port = null;
      st = { ws: 'reconnecting to extension…', ok: false, err: '', hist: st ? st.hist : 'off' };
      retry = setTimeout(connect, 1000); // service worker was stopped; resume from our last id
    });
    // Resume after our last id (the feed fills the gap, or reports a hole), or a fresh start.
    p.postMessage({ type: 'start', market: cur.market, symbol: cur.symbol, knownId: agg.lastId >= 0 ? agg.lastId : null, deepFrom: deepTarget() });
  }
  function disconnect() {
    clearTimeout(retry); retry = null;
    const p = port; port = null;
    if (p) p.disconnect();
  }

  function stop() {
    disconnect();
    cur = null;
    host.remove();
  }

  function start(sym) {
    stop();
    cur = sym; agg = new C.Aggregator(); coverFrom = Infinity; st = null; clockOffset = 0;
    titleEl.textContent = `${sym.title} · taker flow`; // e.g. "BTC/USDT spot", "BTCUSDT perp": spot and futures flows differ
    titleEl.title = sym.market === 'usdm' ? `Binance USD-M futures ${sym.symbol.toUpperCase()}: futures trades only, not spot` : `Binance spot ${sym.base}/${sym.quote}: spot trades only, not futures`;
    bd.innerHTML = shownHtml = ''; timers = [];
    chart = readChart();
    document.documentElement.appendChild(host);
    applyUi();
    connect();
    render();
  }

  let ticker = null, watcher = null;
  function shutdown() { clearTimeout(ticker); clearInterval(watcher); stop(); }

  function checkUrl() {
    const sym = C.parseSymbol(location.pathname);
    if (sym && (!cur || sym.key !== cur.key)) start(sym); // key: spot BTCUSDT and futures BTCUSDT are different feeds
    else if (!sym && cur) stop();
  }

  // bfcache: a cached page must not hold the port (Chrome then kills it with a lastError); resume on restore.
  addEventListener('pagehide', disconnect);
  addEventListener('pageshow', (e) => { if (e.persisted && cur) connect(); });

  // Start the feed at once (the WebSocket opens in parallel with this storage read finishing).
  checkUrl();
  chrome.storage.local.get(KEY).then((r) => {
    const saved = r[KEY] || {};
    Object.assign(ui, saved);
    if (!saved.modeSet) ui.mode = 'aligned'; // versions <= 1.0.1 always saved 'rolling'
    if (ui.deep) send({ type: 'deep', from: deepTarget() });
    applyUi();
  }).catch(() => {}).finally(() => {
    watcher = setInterval(() => { checkUrl(); if (cur) checkChart(); }, 1000); // SPA navigation + chart interval changes
    // <= 4 recomputes per second, phase-locked to the exchange clock so the countdown flips right at a candle close
    const loop = () => { render(); ticker = setTimeout(loop, 255 - ((Date.now() + clockOffset) % 250)); };
    loop();
  });
})();
