# Cain Wallet Pool

A collector of **active pump.fun trader wallets** for the Airdrop page on
[cain.finance/PumpFunQuant](https://cain.finance/PumpFunQuant).

It listens to the same live Solana stream the page uses (pump.fun bonding curve + PumpSwap),
decodes every trade, and keeps per-wallet stats in memory. It also tags launch-slot snipers,
bundles, coin creators, high-frequency bots and known exchange wallets. When you press **Scan** on the
Airdrop page, the page asks this service, which returns the filtered wallets it has and
fetches fresh ones.

To save bandwidth it only connects to the stream when someone asks for wallets; see [Bandwidth](#bandwidth).

It only reads public on-chain data. **It never holds private keys and never sends anything.**

## Deploy on Render (free plan, 512 MB)

1. Create a new GitHub repository and upload these files (keep the folder structure).
2. In Render: **New → Blueprint**, pick the repository. `render.yaml` sets everything up.
   (Or **New → Web Service**: Runtime *Node*, Build `npm install --omit=dev`, Start `npm start`,
   Health check path `/health`.)
3. Optional environment variables (Render dashboard → your service → Environment):
   - `RPC_WS`: a dedicated Solana RPC WebSocket URL (Helius, Triton, QuickNode...). More reliable. Defaults to the same public WalletConnect endpoint the page uses.
   - `SELF_PING_URL`: not needed on Render. The service reads Render's `RENDER_EXTERNAL_URL` and pings
     its own `/health` every 10 minutes so a free instance doesn't go to sleep. Set it only on other hosts.
   - `API_KEY`: if set, `/wallets` and `/stats` require `?key=<API_KEY>`.
4. Open `https://<your-service>.onrender.com/health`. `"connected": false` is normal: the stream is
   closed until someone asks. Open `/wallets?limit=1000`, then `/health` again: `"connected": true` and `"wallets"` climbing
   means it's working.
5. Send the URL to the Cain Finance page setup ("Wallet pool server URL" in Settings).

### Keeping a free instance awake

Render's free web services sleep after about 15 minutes with no incoming HTTP requests. The live
stream is an *outgoing* connection, so it doesn't count. Use either:
- the built-in self ping (automatic on Render), or
- an external pinger (cron-job.org, UptimeRobot) hitting `/health` every 5 to 10 minutes.

Free instances get 750 hours a month, enough for one service running all month. If the instance
restarts, it reloads the last snapshot saved within the last 5 minutes (free disks are wiped on redeploy;
the pool simply refills from the stream).

### Bandwidth

The service sends almost nothing itself, but the Solana stream is about 2.5 MB/s *inbound* (over 200 GB a
day), and every received packet has to be acknowledged. Those TCP acknowledgements leave the service, so
Render counts them as **Service-Initiated** outbound bandwidth: roughly 1.2 GB a day when always connected.

So the stream stays closed until a `/wallets` request (a **Scan** or **Check server fetches** on the page):

- The request opens the stream for `LISTEN_SEC` (60 s). If memory can't fill `limit`, the reply waits up to
  4 s to collect wallets, because the page gives up after 6 s. The fetch then finishes in the background, so
  asking again a minute later returns the full set (3,000 to 7,000 wallets in test runs, a few hundred in the first reply).
- For `REFRESH_MIN` (10 min) after a fetch, requests are answered from memory without opening the stream.
- `/health`, `/stats`, `/pf` and the keep-alive ping never open it.

One fetch is 55 to 130 MB inbound, an estimated 1 MB or less outbound. With nobody asking, the stream costs nothing.
Constant requests around the clock are capped by `REFRESH_MIN` at about 3.5 GB a month; set `API_KEY` to stop
strangers from triggering fetches (the page doesn't send a key today, so it would need one too).

What this costs: trade counts and volume only cover fetches, a wallet that sniped or bundled between fetches
isn't flagged for it, and the quick first reply has seen only a few seconds of trades, so fast bots may not be
flagged yet. Keep `LISTEN_SEC` at 60 or more, or the per-minute bot check sees less than a minute.
`/health` reports `streamMB`, the stream data received since start.

## API

All responses are JSON unless `format` says otherwise. CORS allows the origins in
`ALLOWED_ORIGINS` (default: cain.finance and www.cain.finance).

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | `{ok, connected, lastFetchAgoSec, streamMB, wallets, coins, eventsPerSec, lastEventAgoSec, uptimeSec, reconnects, lastError, memoryMB, windowHours}` |
| GET | `/wallets` | Filtered wallet list (query parameters below) |
| POST | `/wallets` | Same, with a JSON body, plus `exclude: [addresses]` |
| GET | `/stats` | Counts by flag (sniper, bundle, creator, bot, exchange, clean) |

`/wallets` parameters:

| Name | Default | Meaning |
|---|---|---|
| `limit` | 500 | 1 to 20,000 wallets |
| `sinceSec` | 3600 | only wallets that traded in the last N seconds (max = `WINDOW_HOURS`) |
| `filter` | `standard` | `standard` drops snipers, bundles, creators, bots and exchanges · `light` drops snipers and exchanges · `none` keeps all (flags still reported) |
| `minTrades` | 1 | minimum trades |
| `minSol` | 0 | minimum total SOL traded |
| `sort` | `recent` | `recent` (last trade), `active` (most trades), `volume` (most SOL) |
| `format` | `json` | `csv` or `txt` (addresses only) for direct downloads |

Each wallet: `{address, trades, buys, sells, sol, coins, first, last, flags}`. `first` and `last` are
epoch milliseconds; `sol` is total SOL traded.

## pump.fun proxy (/pf)

Browsers can't call pump.fun's frontend API from cain.finance (no CORS), so the server offers a
small read-only pass-through the page can fall back to. In the page settings, set the proxy to:

    https://cain-wallet-pool.onrender.com/pf

Only these routes exist (GET and OPTIONS only; anything else under `/pf` is 404, bad parameters
are 400 and never reach pump.fun). Unknown query parameters are dropped.

| Path | Upstream | Allowed query |
|---|---|---|
| `/pf/home-feed/new` | `/home-feed/new` | `pageToken` (`<10-20 digits>:<36-char uuid>`), `chain` (2-20 lowercase letters) |
| `/pf/callout/:id` | `/callout/:id` | `id` must be a UUID |
| `/pf/callout/list/:id` | `/callout/list/:id` | `limit` 1-200, `sortBy` (`TIMESTAMP`, `createdAt`, `created_at`, `timestamp`, `likes`, `score`, `marketCap`, `market_cap`), `sortOrder` (`asc`, `desc`, `ASC`, `DESC`) |
| `/pf/coins/currently-live` | `/coins/currently-live` | `offset` 0-9999, `limit` 0-9999, `includeNsfw` `true` or `false` |

Upstream is `PF_UPSTREAM` (default `https://frontend-api-v3.pump.fun`). The upstream status, body and
content type pass through unchanged (including `429` with `Retry-After`); a network failure or a
10 s timeout returns `502 {ok:false, error}`. Successful responses are cached in memory for 3 s
(header `X-Proxy-Cache: HIT` or `MISS`), and concurrent identical requests share one upstream call.
Each IP may make 120 `/pf` requests per 10 s (then `429`). `/pf` uses the same `ALLOWED_ORIGINS`
CORS rules and does not need `API_KEY`.

## How wallets are flagged

- **sniper**: bought in the same slot the coin was created (and isn't its creator)
- **bundle**: one of `BUNDLE_MIN` (3) or more non-creator buyers in a coin's launch slot
- **creator**: created a coin (dev wallet), seen at launch or named as creator in a later bonding-curve trade
- **bot**: more than `BOT_TRADES_PER_MIN` (30) trades, or more than `BOT_COINS_PER_MIN` (15) different coins, within one minute
- **exchange**: a widely reported exchange hot wallet (same starter list as the page)

## All settings

| Variable | Default | |
|---|---|---|
| `PORT` | 10000 | Render sets this |
| `RPC_WS` | WalletConnect public | Solana WebSocket RPC |
| `COMMITMENT` | processed | or `confirmed` |
| `TRACK_AMM` | 1 | also follow PumpSwap (graduated coins) |
| `LISTEN_SEC` | 60 | how long a `/wallets` request keeps the stream open |
| `REFRESH_MIN` | 10 | minimum minutes between fetches; requests in between are answered from memory |
| `WINDOW_HOURS` | 24 | forget wallets idle longer than this |
| `MAX_WALLETS` | 250000 | hard cap, oldest dropped first (~290 MB at the cap; lower it if Render reports memory warnings) |
| `MAX_COINS` | 40000 | launch-slot tracking cap |
| `ALLOWED_ORIGINS` | cain.finance, www, localhost dev ports | comma list, or `*` |
| `API_KEY` | (none) | require `?key=` on `/wallets` and `/stats` (not `/pf`) |
| `PF_UPSTREAM` | `https://frontend-api-v3.pump.fun` | target of the `/pf` proxy |
| `DATA_DIR` | ./data | snapshot folder |
| `SNAPSHOT_MIN` | 5 | snapshot interval |
| `SELF_PING_URL` | `RENDER_EXTERNAL_URL` + /health on Render | keep-alive self ping |
| `BOT_TRADES_PER_MIN`, `BOT_COINS_PER_MIN`, `BUNDLE_MIN` | 30, 15, 3 | filter thresholds |

## Local run and tests

```
npm install
npm test        # offline: decoding, filters, end-to-end against a fake Solana stream
npm start       # http://localhost:10000/health
```
