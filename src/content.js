// Content script: overlay UI + aggregation. Network lives in the service worker (background.js).
(() => {
  'use strict';
  const C = globalThis.TakerFlowCore;
  const KEY = 'takerFlowUi';
  const ui = { x: null, y: 90, collapsed: false, mode: 'rolling' };

  let cur = null, agg = null, port = null, coverFrom = Infinity, status = '', clockOffset = 0, retry = null;

  // ---------- DOM (shadow root keeps page CSS out and ours in) ----------
  const host = document.createElement('div');
  host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;top:0;left:0;';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>
    :host{all:initial}
    .box{font:11px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;color:#eaecef;background:#161a1e;
      border:1px solid #2b3139;border-radius:6px;box-shadow:0 6px 24px rgba(0,0,0,.5);width:300px;user-select:none;font-variant-numeric:tabular-nums}
    .hd{display:flex;align-items:center;gap:6px;padding:5px 8px;cursor:move;border-bottom:1px solid #2b3139;touch-action:none}
    .title{font-weight:600;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .st{color:#848e9c;font-size:10px;white-space:nowrap;max-width:110px;overflow:hidden;text-overflow:ellipsis}
    .diag{color:#f0b90b;font-size:10px;padding:3px 8px;border-bottom:1px solid #2b3139;word-break:break-word}
    .diag:empty,.collapsed .diag{display:none}
    .st.bad{color:#f0b90b}
    button{font:inherit;color:#eaecef;background:#2b3139;border:0;border-radius:3px;padding:1px 6px;cursor:pointer}
    button:hover,button:focus-visible{background:#474d57;outline:none}
    .collapsed .bd{display:none}
    .collapsed .hd{border-bottom:0}
    .bd{padding:4px 8px 6px}
    .w{padding:4px 0;border-bottom:1px solid #22272d}
    .w:last-child{border-bottom:0}
    .wh{display:flex;justify-content:space-between;font-weight:600;margin-bottom:2px}
    .fill{color:#f0b90b;font-weight:400;font-size:10px}
    .bar{display:flex;height:6px;border-radius:3px;overflow:hidden;background:#2b3139;margin:2px 0 3px}
    .bar .b{background:#0ecb81}.bar .s{background:#f6465d}
    table{width:100%;border-collapse:collapse}
    td{padding:0 0 0 4px;text-align:right;white-space:nowrap}
    td:first-child{text-align:left;padding:0;color:#848e9c;width:42px}
    th{font-weight:400;color:#848e9c;text-align:right;padding:0 0 0 4px}
    .g{color:#0ecb81}.r{color:#f6465d}
    .prev{margin-top:3px;padding-top:3px;border-top:1px dashed #2b3139;color:#b7bdc6}
    .prev .bar{height:4px}
  </style>
  <div class="box"><div class="hd"><span class="title"></span><span class="st"></span>
    <button class="mode" title="Toggle rolling / candle-aligned windows"></button>
    <button class="col" aria-label="Collapse or expand"></button></div><div class="diag" role="status"></div><div class="bd"></div></div>`;
  const $ = (s) => root.querySelector(s);
  const box = $('.box'), hd = $('.hd'), bd = $('.bd'), titleEl = $('.title'), stEl = $('.st'), modeBtn = $('.mode'), colBtn = $('.col'), diagEl = $('.diag');

  const fqPlain = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 6 });
  const fqBig = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });
  const fq = { format: (v) => (Math.abs(v) >= 1e6 ? fqBig : fqPlain).format(v) }; // base qty: 1,069.53 not 1.0695K
  const fv = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });
  const fd = (f, v) => (v > 0 ? '+' : v < 0 ? '−' : '') + f.format(Math.abs(v));
  const sc = (v) => (v > 0 ? 'g' : v < 0 ? 'r' : '');
  const bar = (o) => `<div class="bar"><div class="b" style="width:${o.buyPct.toFixed(2)}%"></div><div class="s" style="width:${o.sellPct.toFixed(2)}%"></div></div>`;
  const filling = (fromSec) => (fromSec * 1000 < coverFrom ? ' <span class="fill">backfilling…</span>' : '');

  function applyUi() {
    box.classList.toggle('collapsed', ui.collapsed);
    colBtn.textContent = ui.collapsed ? '+' : '–';
    colBtn.setAttribute('aria-expanded', String(!ui.collapsed));
    modeBtn.textContent = ui.mode === 'aligned' ? 'Candle' : 'Rolling';
    place();
  }
  function place() {
    const w = box.offsetWidth || 300, h = box.offsetHeight || 30;
    if (ui.x == null) ui.x = innerWidth - w - 16;
    ui.x = Math.max(0, Math.min(ui.x, innerWidth - w));
    ui.y = Math.max(0, Math.min(ui.y, innerHeight - Math.min(h, 30)));
    host.style.transform = `translate(${ui.x}px,${ui.y}px)`;
  }
  const save = () => chrome.storage.local.set({ [KEY]: ui }).catch(() => {});

  modeBtn.onclick = () => { ui.mode = ui.mode === 'aligned' ? 'rolling' : 'aligned'; applyUi(); render(); save(); };
  colBtn.onclick = () => { ui.collapsed = !ui.collapsed; applyUi(); render(); save(); };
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

  function render() {
    if (!cur) return;
    const ok = status.startsWith('live'); // "live (ws)" / "live (rest poll)", maybe with " · <rest warning>"
    stEl.textContent = ok ? status.split(' · ')[0] : 'connecting';
    stEl.title = status;
    stEl.classList.toggle('bad', !ok || status.includes(' · '));
    diagEl.textContent = ok && !status.includes(' · ') ? '' : status; // full detail: host tried, last error
    if (ui.collapsed || document.hidden) return;
    const { base, quote } = cur;
    const html = C.windowRanges(Date.now() + clockOffset, ui.mode).map((w) => {
      const o = agg.sum(w.from, w.to);
      let s = `<div class="w"><div class="wh"><span>${w.label}${w.prev ? ' (open candle)' : ''}${filling(w.from)}</span>
        <span><span class="g">${o.buyPct.toFixed(1)}%</span> / <span class="r">${o.sellPct.toFixed(1)}%</span></span></div>${bar(o)}
        <table><tr><td></td><th class="g">Buy</th><th class="r">Sell</th><th>Δ</th></tr>
        <tr><td>${base}</td><td class="g">${fq.format(o.buyQty)}</td><td class="r">${fq.format(o.sellQty)}</td><td class="${sc(o.deltaQty)}">${fd(fq, o.deltaQty)}</td></tr>
        <tr><td>${quote}</td><td class="g">${fv.format(o.buyQuote)}</td><td class="r">${fv.format(o.sellQuote)}</td><td class="${sc(o.deltaQuote)}">${fd(fv, o.deltaQuote)}</td></tr>
        <tr><td>trades</td><td class="g">${o.buyCount}</td><td class="r">${o.sellCount}</td><td>${o.buyCount + o.sellCount}</td></tr></table>`;
      if (w.prev) {
        const p = agg.sum(w.prev.from, w.prev.to);
        s += `<div class="prev"><div class="wh"><span>last closed ${w.label}${filling(w.prev.from)}</span>
          <span><span class="g">${p.buyPct.toFixed(1)}%</span> / <span class="r">${p.sellPct.toFixed(1)}%</span></span></div>${bar(p)}
          <table><tr><td>${base}</td><td class="g">${fq.format(p.buyQty)}</td><td class="r">${fq.format(p.sellQty)}</td><td class="${sc(p.deltaQty)}">${fd(fq, p.deltaQty)}</td></tr>
          <tr><td>${quote}</td><td class="g">${fv.format(p.buyQuote)}</td><td class="r">${fv.format(p.sellQuote)}</td><td class="${sc(p.deltaQuote)}">${fd(fv, p.deltaQuote)}</td></tr></table></div>`;
      }
      return s + '</div>';
    }).join('');
    bd.innerHTML = html;
  }

  // ---------- data via service worker port ----------
  function connect() {
    retry = null;
    if (!cur) return;
    let p;
    try { p = chrome.runtime.connect({ name: 'taker-flow' }); } catch { return shutdown(); } // extension reloaded
    port = p;
    p.onMessage.addListener((m) => {
      if (p !== port) return;
      if (m.type === 'trades') {
        for (const t of m.t) agg.add(t[0], t[1], t[2], t[3], t[4], t[5]);
        if (m.E) clockOffset = m.E - Date.now();
      } else if (m.type === 'coverage') coverFrom = Math.min(coverFrom, m.from);
      else if (m.type === 'status') status = m.s;
    });
    p.onDisconnect.addListener(() => {
      if (p !== port) return;
      port = null;
      status = 'reconnecting';
      retry = setTimeout(connect, 1000); // service worker was stopped; resume from our last id
    });
    // Only ask for a gap fill if our history is complete; otherwise a full backfill (deduped).
    const complete = agg.lastId >= 0 && coverFrom <= Date.now() - 3600000;
    p.postMessage({ type: 'start', symbol: cur.symbol, knownId: complete ? agg.lastId : null });
  }

  function stop() {
    clearTimeout(retry);
    const p = port; port = null;
    if (p) p.disconnect();
    cur = null;
    host.remove();
  }

  function start(sym) {
    stop();
    cur = sym; agg = new C.Aggregator(); coverFrom = Infinity; status = 'connecting'; clockOffset = 0;
    titleEl.textContent = `${sym.base}/${sym.quote} taker flow`;
    bd.innerHTML = '';
    document.documentElement.appendChild(host);
    applyUi();
    connect();
    render();
  }

  let ticker = null, watcher = null;
  function shutdown() { clearInterval(ticker); clearInterval(watcher); stop(); }

  function checkUrl() {
    const sym = C.parseSymbol(location.pathname);
    if (sym && (!cur || sym.symbol !== cur.symbol)) start(sym);
    else if (!sym && cur) stop();
  }

  chrome.storage.local.get(KEY).then((r) => Object.assign(ui, r[KEY])).catch(() => {}).finally(() => {
    checkUrl();
    watcher = setInterval(checkUrl, 1000); // SPA navigation: isolated world can't hook the page's history API
    ticker = setInterval(render, 250); // <= 4 recomputes per second
  });
})();
