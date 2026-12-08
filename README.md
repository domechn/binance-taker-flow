# Binance Taker Flow

**See who is really pushing the price: buyers or sellers.**

A candle tells you how much traded, but not who started the trades. A big green candle can be mostly sellers
filling buy orders that were already waiting in the book. This Chrome extension puts a small panel on Binance's
**spot** and **USD-M futures** trading pages that splits every trade into **aggressive buying** and
**aggressive selling**, for the last 1 minute, 15 minutes, 1 hour and the candle size you picked on the chart.

![The panel on the Binance BTC/USDT trade page](docs/screenshots/overview.png)

## What the numbers mean

Every trade has two sides: someone who was **waiting** in the order book, and someone who **came in and took** that
order. The one who came in is the *taker*. Takers show who is in a hurry.

- **Buy** (green), *taker buy*: a buyer took the cheapest ask. Someone wanted in badly enough to pay the asking price.
- **Sell** (red), *taker sell*: a seller hit the highest bid. Someone wanted out badly enough to accept the bid.
- **Buy % / Sell %**: each side's share of the traded value (in USDT for a USDT pair), shown as the green/red bar.
  Above 50% buy means buyers were more aggressive than sellers in that period.
- **Δ (delta)**: buy minus sell. A positive (green) delta means more was bought aggressively than sold.
  It is shown in the coin (e.g. BTC) and in the quote currency (e.g. USDT).
- **trades**: how many trades each side started.
- **avg**: the average price taker buyers paid and taker sellers got (volume-weighted); Δ is the gap in bps
  (0.01%). Buyers' avg above sellers' avg (green) = buyers chasing the price up; below (red) = sellers pushing it down.
- **open → last** and **% change**: the price of the first trade in the window and the latest price, with the change
  in percent (green up, red down). For a closed candle it is **open → close**, the same prices as Binance's candle.
  In Rolling mode the line says **first → last**: the first trade of the last 1, 15 or 60 minutes.
  A yellow **open≈** means the panel was opened after that candle started, so it did not see the real opening trade;
  the price shown is the first one it saw (the same moment as the yellow "since" note).

Each block covers one time window:

- **1m / 15m / 1h (open candle)**: the candle that is forming right now, with the same start times as Binance's chart
  (UTC). Below it, **last closed** shows the candle that just finished. The header shows the time left until the
  candle closes (`0:23`, `12:34`, `3h 12m`) and a thin bar fills up as the candle runs; it turns yellow in the last
  5 seconds (last minute for 4h and longer candles). Rolling mode has no countdown.
- **Chart 4h** (or 5m, 1D, ...): follows the interval you selected on the Binance chart. If you pick 1m, 15m or 1h,
  that block gets a yellow `· chart` marker instead of a duplicate. With the line chart ("Time") the row is hidden.
- The **Candle / Rolling** button switches to rolling windows: simply "the last 1, 15 or 60 minutes" up to now.

| Candle mode (default) | Rolling mode |
|---|---|
| ![Candle mode](docs/screenshots/panel-candle.png) | ![Rolling mode](docs/screenshots/panel-rolling.png) |

### Reading examples

1. **Price is flat, but 1m shows 70% buy and a big positive delta.** Buyers keep taking the asks, but someone is
   refilling them. A large seller may be absorbing the demand. If the asks run out, price usually jumps.
2. **Price drops sharply on a 15m candle with 80% sell.** That is a real sell-off: sellers dumped into the bids.
   If the next candle shows sell % falling back toward 50% while the price stops dropping, the selling is drying up.
3. **Price makes a new high, but the 1h block shows buy % below 50% and a negative delta.** The new high was not
   driven by aggressive buyers. Moves like that often do not hold.
4. **Sellers are heavy, but the price is up.** The 15m block shows 65% sell and a negative delta, yet
   open → last is +0.4%. Sellers kept hitting the bids and the price still climbed: the selling is being absorbed by
   patient buyers with limit orders. That is usually a sign of strength. The opposite, buyers heavy but price down,
   means the buying is being absorbed by sellers.

These are hints, not signals. Use them together with the chart and the order book.

## Spot and futures

The panel works on spot pages (`/trade/BTC_USDT`) and on USD-M futures pages (`/futures/BTCUSDT`, also quarterly
contracts such as `/futures/BTCUSDT_261225`). Spot and futures are **separate markets with separate trades**: on a
futures page the panel only counts futures trades, on a spot page only spot trades. The title tells you which one you
are looking at: **BTC/USDT spot** or **BTCUSDT perp** (a quarterly contract shows its name, e.g. *BTCUSDT_261225
futures*). On futures the amounts are in the coin (BTC) and the value in the margin currency (USDT or USDC), like on the
futures page itself. Futures usually trade far more than spot, so expect bigger numbers there.

![The panel on the Binance BTCUSDT perpetual futures page](docs/screenshots/futures.png)

## Install (4 steps)

1. Get the files: download the latest `binance-taker-flow-<version>.zip` from the **Releases** page of this repository
   and unzip it, or clone the repository.
2. Open `chrome://extensions` in Chrome (or another Chromium browser such as Edge or Brave).
3. Turn on **Developer mode** (switch in the top right corner).
4. Click **Load unpacked** and select the unzipped folder (the one that contains `manifest.json`).

Now open a spot trading page such as `https://www.binance.com/en/trade/BTC_USDT`, or a futures page such as
`https://www.binance.com/en/futures/BTCUSDT`. The panel appears in the top right.
Drag it by its title bar, collapse it with `–`. It remembers where you put it.

## FAQ

**It says "connecting" for a long time.**
Some networks block the port Binance uses by default (9443). The extension tries other connections on its own
(port 443 and Binance's `data-stream.binance.vision`), usually in about a second. If WebSockets are blocked completely,
it switches to normal web requests and shows `● live (REST)`; the numbers are still correct.
Futures data comes from `fstream.binance.com`, which has no alternative server; if it is blocked, the panel falls back
to web requests in the same way (updated every 2 seconds).

**Why do the numbers start small, with a yellow "since 15:39:01 (collecting)"?**
The panel counts trades from the moment you open the page. A window that started before that is incomplete, and the
yellow note tells you from when it has data. For the same reason its start price is marked **open≈**: it is the first
price the panel saw, not the candle's real open. After the window has fully passed (e.g. 15 minutes for 15m) the note
disappears. "not collected" means that candle ended before the page was opened.
If you want complete numbers right away, tick **Backfill history (slow)** at the bottom of the panel: it downloads the
past trades (up to the current 1-day candle). Longer candles such as 1W or 1M still only count from when the page was
opened, and say so.

![Right after opening the page](docs/screenshots/panel-just-opened.png)

**Which pairs work?**
Any spot pair on binance.com (`/trade/BTC_USDT`, `/trade/ETH_BTC`, ...) and any USD-M futures contract
(`/futures/BTCUSDT`, `/futures/ETHUSDC`, `/futures/BTCUSDT_261225`, ...). Switching pairs, or going from spot to
futures, switches the panel too. COIN-M futures (`/delivery/BTCUSD_PERP`), options and other domains (such as
binance.us) are not supported.

**Does it need my Binance account or an API key?**
No. It only reads Binance's public trade feed, the same one the website uses. You do not need to be logged in.

**Does it send my data anywhere?**
No. Nothing leaves your browser. The extension only connects to Binance's public market data servers, and it saves
nothing but the panel position and your settings, locally in Chrome.

**Are the numbers the same as Binance's?**
Yes. They use the same definition as the "taker buy volume" field in Binance's own candle data. On spot, closed
candles match Binance's candle data exactly. On futures, the panel matches Binance's futures trade data exactly, but
Binance's futures candles also count liquidation trades and sometimes put a trade near the candle edge into the
neighbouring candle, so a 1-minute candle can differ by a percent or two (over an hour, almost nothing).

**Does it use much memory if I leave the tab open all day?**
No. Memory stays flat: in a 6-hour test at 2000 trades per second it stayed at about 1.7 MB of script memory per tab
plus a fixed 4.4 MB of trade buckets, and about 0.5 MB in the extension's background worker.

## Troubleshooting

- **No panel at all.** Make sure the address is a spot trade page (`.../trade/XXX_YYY`) or a USD-M futures page
  (`.../futures/XXXUSDT`) and that the extension is
  switched on in `chrome://extensions`. Reload the Binance tab after installing or updating the extension.
- **Stuck on "connecting" with a yellow message.** The yellow line under the title tells you what is wrong:
  - `timeout`: that server did not answer; the next one is tried automatically. Give it a few seconds.
  - `HTTP 451 geo-blocked`: Binance does not serve your region (for example the US). You need a network that
    Binance.com allows.
  - `network error`: your network, proxy or firewall does not let the connection through. Try another network or
    turn the VPN/proxy off and on.
- **All values are 0.** Very quiet pairs may have no trades for a while. Check that the order book on the page moves.
- **Something else.** Open `chrome://extensions`, find **Binance Taker Flow**, click **service worker** and open the
  **Console** tab. Connections, failures and fallbacks are logged with the prefix `[taker-flow]`. Please include those lines when you open an
  issue.

## For developers

Architecture, tests and how buy/sell is classified from the raw data are described in
[docs/DEVELOPING.md](docs/DEVELOPING.md).

## License

[MIT](LICENSE)
