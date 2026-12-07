# Binance Taker Flow (Chrome extension, Manifest V3)

A floating overlay for Binance spot trade pages (`https://www.binance.com/<lang>/trade/BTC_USDT`) that shows
**taker buy vs taker sell volume** for the **1m, 15m and 1h** windows. Candles only show total volume; this shows who was aggressive.

For each window it shows:

- buy / sell quantity in the base asset (e.g. BTC)
- buy / sell quote volume (price × qty, e.g. USDT)
- buy % / sell % (by quote volume) as a green/red ratio bar
- delta (buy − sell) for both base and quote
- trade counts (individual trades, the same count as the kline `n` field)

Two modes, toggled with the **Rolling / Candle** button in the header:

- **Candle** (default): the current open 1m / 15m / 1h candle on UTC boundaries (the same as Binance klines), plus the
  **last closed** candle of each size.
- **Rolling**: the last 1, 15 or 60 minutes, up to the current second.

The overlay can be dragged by its header and collapsed with the `–` button. Its position, collapsed state and mode
are saved in `chrome.storage.local`. Counting starts from live trades right away, so a window that opened before the
data starts shows a yellow `since HH:MM:SS (collecting)` tag: its numbers are partial until the window is full.
The line under the header shows the connection (`WS: 443 connecting… / live (443)`) and `history: off / loading x%`.

## Install (load unpacked)

1. Open `chrome://extensions` (Chrome 116 or newer).
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick this folder (the one that contains `manifest.json`).
   You can also unzip `dist/binance-taker-flow-<version>.zip` and load that folder.
4. Open e.g. `https://www.binance.com/en/trade/BTC_USDT?type=spot`. The overlay appears at the top right.
   Switching pairs in the page (SPA navigation) switches the overlay too.

## How buy / sell is defined

Data comes from the public `<symbol>@aggTrade` stream. Each aggregate trade has a flag `m` = "buyer is the maker":

- `m = true`: the buyer was the resting order, so the **taker sold**. Counted as **sell** (red).
- `m = false`: the seller was the resting order, so the **taker bought**. Counted as **buy** (green).

Quantity `q` is in the base asset. Quote volume is `p × q`. These are the same definitions Binance uses for the
kline "taker buy base/quote asset volume" fields. `scripts/live-check.js` checks the numbers against those fields.

## How it works

- `src/background.js` (service worker) does all networking, so the page's CSP and CORS never apply.
- WebSocket: it races `wss://stream.binance.com:443/ws/<symbol>@aggTrade` and `data-stream.binance.vision` (2 at
  a time, 300 ms apart; the first to open wins, the other is closed), then the combined-stream paths
  (`/stream?streams=…`), and `stream.binance.com:9443` last, because port 9443 is blocked on some networks. The last
  host that worked is tried first next time (except 9443). Each attempt has a 3 s connect timeout, so a host that silently hangs (firewall, proxy) is skipped instead of blocking forever. After a full
  round of failures it backs off (1 s up to 30 s). If an open socket is silent for 60 s it sends `LIST_SUBSCRIPTIONS`;
  no reply within 15 s means the connection is dead and it reconnects. Quiet pairs answer, so they are not reconnected.
- REST fallback: if no WebSocket is open after 4 s (or every host failed twice), it polls
  `GET /api/v3/aggTrades?fromId=<last id + 1>&limit=1000` about once per second (faster while catching up). That works
  through proxies that only pass HTTPS. WebSocket hosts are retried every ~60 s; when one opens, polling stops and the
  gap is filled by id. The status in the header shows the mode: `● live` or `● live (REST)`.
- History: by default one REST request (`GET /api/v3/aggTrades?limit=1000`, the newest 1000 trades) seeds the
  current minute; nothing older is fetched. The **Backfill history (slow)** checkbox (off by default) pages
  **backwards by `fromId`** in the background (2 requests in parallel) to the open of the previous 1h candle, without
  delaying live data. REST falls back to `data-api.binance.vision`, honours `429/418` +
  `Retry-After`, and pauses until the next minute if `X-MBX-USED-WEIGHT-1M` passes 3000 (the limit is 6000).
- After a WebSocket (re)connect, only the gap since the last contiguous id is fetched.
- Dedupe: aggregate ids are contiguous, so seen ids are kept as a few merged `[lo, hi]` ranges. Backfill and live
  overlap is dropped by id.
- Storage: a fixed ring of 7260 per-second buckets (buy/sell qty, quote, count). Memory stays constant no matter how
  long the tab runs. The UI recomputes at most 4 times per second and skips hidden tabs.
- Service worker sleep: an open WebSocket with traffic keeps an MV3 worker alive (Chrome 116+). If the worker is
  still stopped, the content script's port disconnects. It reconnects within 1 s and asks for a gap fill from its last id.

## Troubleshooting

When the data is not live, the header shows `connecting` in yellow and a yellow line under the header shows the
detail, for example:

- `connecting 443 combined, vision combined… (vision timeout)`: that WebSocket host did not open within 3 s; the
  next ones are being tried. If only `stream.binance.com:9443` hangs on your network, that is expected and harmless.
- `all ws hosts failed (last: …) → retry in 2s`: the connection was refused or dropped everywhere.
- `rest HTTP 451 geo-blocked (api.binance.com)`: Binance refuses this region (the US, for example). The other REST host
  is tried; if both say 451 you need a network that Binance serves.
- `rest api.binance.com network error` / `timeout`: HTTPS to Binance does not get through either (proxy, DNS, firewall).

If it says `● live (REST)`, the numbers are correct but WebSockets are blocked on your network; it switches back to
`● live` by itself when a WebSocket host works.

Full logs: open `chrome://extensions`, find **Binance Taker Flow**, click the **service worker** link (next to
"Inspect views"), and open the **Console** tab. Every connection attempt, timeout, HTTP error and mode switch is logged
with the prefix `[taker-flow]`. If the link says "service worker (inactive)", reload the Binance tab first.

## Development

```sh
timeout 120 node --test test/*.test.js  # unit tests: core.js logic + feed.js with a fake WebSocket and fake fetch
node scripts/live-check.js btcusdt 30  # live: WS for 30 s, then cross-check vs REST aggTrades and klines
node scripts/live-check.js btcusdt 150 --block-ws  # same, but every WebSocket hangs: numbers come from REST polling
node scripts/make-icons.js           # regenerate icons/*.png
./build.sh                           # tests + dist/binance-taker-flow-<version>.zip
```

Files: `manifest.json`, `src/core.js` (pure logic, shared with tests), `src/feed.js` (WS + REST, shared with the
live check), `src/background.js`, `src/content.js` (overlay in a shadow DOM), `icons/`.

## Limits

- Spot only (`/trade/BASE_QUOTE`). Futures pages are ignored.
- REST polling costs about 240 of the 6000 request weight per minute per tab. Many tabs on the same IP, all polling,
  could reach the limit; the feed then pauses until Binance allows it again.
- While only REST polling runs there is no open WebSocket to keep the service worker alive, so Chrome may stop it.
  The tab then reconnects within 1 s and the gap is fetched by id (not tested over hours).
- If the browser sleeps for more than about 2 hours, data older than the backfill range is not refetched. It is
  outside every window anyway.
