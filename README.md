# Cain Wallet Pool

An always-on collector of **active pump.fun trader wallets** for the Airdrop page on
[cain.finance/PumpFunQuant](https://cain.finance/PumpFunQuant).

It listens to the same live Solana stream the page uses (pump.fun bonding curve + PumpSwap),
decodes every trade, and keeps per-wallet stats in memory. It also tags launch-slot snipers,
bundles, coin creators, high-frequency bots and known exchange wallets. When you press **Scan** on the
Airdrop page, the page asks this service first, so a scan returns thousands of filtered wallets
instantly instead of waiting for new trades.

It only reads public on-chain data. **It never holds private keys and never sends anything.**

## Deploy on Render (free plan, 512 MB)

1. Create a new GitHub repository and upload these files (keep the folder structure).
2. In Render: **New → Blueprint**, pick the repository. `render.yaml` sets everything up.
   (Or **New → Web Service**: Runtime *Node*, Build `npm install --omit=dev`, Start `npm start`,
   Health check path `/health`.)
3. Optional environment variables (Render dashboard → your service → Environment):
   - `RPC_WS`: a dedicated Solana RPC WebSocket URL (Helius, Triton, QuickNode...). Recommended
     for 24/7 use. Defaults to the same public WalletConnect endpoint the page uses.
   - `SELF_PING_URL`: `https://<your-service>.onrender.com/health`. The service pings itself every
     10 minutes so a free instance doesn't go to sleep.
   - `API_KEY`: if set, `/wallets` and `/stats` require `?key=<API_KEY>`.
4. Open `https://<your-service>.onrender.com/health`. Once it shows `"connected": true` and
   `"wallets"` climbing, it's working.
5. Send the URL to the Cain Finance page setup ("Wallet pool server URL" in Settings).

### Keeping a free instance awake

Render's free web services sleep after about 15 minutes with no incoming HTTP requests. The live
stream is an *outgoing* connection, so it doesn't count. Use either:
- `SELF_PING_URL` (built in), or
- an external pinger (cron-job.org, UptimeRobot) hitting `/health` every 5 to 10 minutes.

Free instances get 750 hours a month, enough for one service running all month. If the instance
restarts, it reloads the last snapshot saved within the last 5 minutes (free disks are wiped on redeploy;
the pool simply refills from the stream).

## API

All responses are JSON unless `format` says otherwise. CORS allows the origins in
`ALLOWED_ORIGINS` (default: cain.finance and www.cain.finance).

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | `{ok, connected, wallets, coins, eventsPerSec, lastEventAgoSec, uptimeSec, reconnects, lastError, memoryMB, windowHours}` |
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

## How wallets are flagged

- **sniper**: bought in the same slot the coin was created (and isn't its creator)
- **bundle**: one of `BUNDLE_MIN` (3) or more non-creator buyers in a coin's launch slot
- **creator**: created a coin (dev wallet)
- **bot**: more than `BOT_TRADES_PER_MIN` (30) trades, or more than `BOT_COINS_PER_MIN` (15) different coins, within one minute
- **exchange**: a widely reported exchange hot wallet (same starter list as the page)

## All settings

| Variable | Default | |
|---|---|---|
| `PORT` | 10000 | Render sets this |
| `RPC_WS` | WalletConnect public | Solana WebSocket RPC |
| `COMMITMENT` | processed | or `confirmed` |
| `TRACK_AMM` | 1 | also follow PumpSwap (graduated coins) |
| `WINDOW_HOURS` | 24 | forget wallets idle longer than this |
| `MAX_WALLETS` | 250000 | hard cap, oldest dropped first (~290 MB at the cap; lower it if Render reports memory warnings) |
| `MAX_COINS` | 40000 | launch-slot tracking cap |
| `ALLOWED_ORIGINS` | cain.finance, www, localhost dev ports | comma list, or `*` |
| `API_KEY` | (none) | require `?key=` |
| `DATA_DIR` | ./data | snapshot folder |
| `SNAPSHOT_MIN` | 5 | snapshot interval |
| `SELF_PING_URL` | (none) | keep-alive self ping |
| `BOT_TRADES_PER_MIN`, `BOT_COINS_PER_MIN`, `BUNDLE_MIN` | 30, 15, 3 | filter thresholds |

## Local run and tests

```
npm install
npm test        # offline: decoding, filters, end-to-end against a fake Solana stream
npm start       # http://localhost:10000/health
```
