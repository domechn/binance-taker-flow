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

- **Rolling** (default): the last 1, 15 or 60 minutes, up to the current second.
- **Candle**: the current open 1m / 15m / 1h candle on UTC boundaries (the same as Binance klines), plus the
  **last closed** candle of each size.

The overlay can be dragged by its header and collapsed with the `–` button. Its position, collapsed state and mode
are saved in `chrome.storage.local`. A yellow "backfilling…" tag appears next to a window until its history has loaded.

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

- `src/background.js` (service worker) does all networking, so the page's CSP and CORS never apply. It uses
  `wss://stream.binance.com:9443/ws/<symbol>@aggTrade`, then falls back to `stream.binance.com:443` and
  `data-stream.binance.vision`. It reconnects with exponential backoff (1 s up to 30 s).
- Backfill: on connect it reads the newest aggregate id (`GET /api/v3/aggTrades?limit=1`) and pages **backwards by
  `fromId`** (1000 per request, 4 requests in parallel) until it reaches the open of the previous 1h candle
  (60 to 120 minutes back). That fills the rolling 1h window and the last closed 1h candle. Newest-first means the 1m window
  is filled after the first round of requests. It falls back to `data-api.binance.vision`, honours `429/418` +
  `Retry-After`, and pauses until the next minute if `X-MBX-USED-WEIGHT-1M` passes 3000 (the limit is 6000).
- After a WebSocket reconnect, only the gap since the last received id is fetched.
- Dedupe: aggregate ids are contiguous, so seen ids are kept as a few merged `[lo, hi]` ranges. Backfill and live
  overlap is dropped by id.
- Storage: a fixed ring of 7260 per-second buckets (buy/sell qty, quote, count). Memory stays constant no matter how
  long the tab runs. The UI recomputes at most 4 times per second and skips hidden tabs.
- Service worker sleep: an open WebSocket with traffic keeps an MV3 worker alive (Chrome 116+). If the worker is
  still stopped, the content script's port disconnects. It reconnects within 1 s and asks for a gap fill from its last id.

## Development

```sh
node --test                          # unit tests for src/core.js (bucketing, windows, boundaries, dedupe, classification)
node scripts/live-check.js btcusdt 30  # live: WS + backfill for 30 s, then cross-check vs REST aggTrades and klines
node scripts/make-icons.js           # regenerate icons/*.png
./build.sh                           # tests + dist/binance-taker-flow-<version>.zip
```

Files: `manifest.json`, `src/core.js` (pure logic, shared with tests), `src/feed.js` (WS + REST, shared with the
live check), `src/background.js`, `src/content.js` (overlay in a shadow DOM), `icons/`.

## Limits

- Spot only (`/trade/BASE_QUOTE`). Futures pages are ignored.
- A half-open WebSocket that never closes is not detected. Very quiet pairs can legitimately go minutes without trades,
  so there is no inactivity timeout.
- If the browser sleeps for more than about 2 hours, data older than the backfill range is not refetched. It is
  outside every window anyway.
