// Cain Finance · Wallet Pool
// Collector of active pump.fun trader wallets for the PumpFunQuant Airdrop page.
//
// It listens to the same Solana `logsSubscribe` stream the page uses (pump.fun bonding curve
// + PumpSwap), decodes every trade, keeps per-wallet stats in memory, tags snipers, bundles,
// creators, high-frequency bots and exchanges, and serves the filtered list over HTTP.
// The stream is ~2.5 MB/s inbound, and the TCP ACKs for it count as outbound bandwidth, so it
// connects only on demand: a /wallets request opens it for LISTEN_SEC, at most once per REFRESH_MIN.
// No private keys, no sending: it only reads public on-chain data.
//
// Endpoints (CORS for ALLOWED_ORIGINS):
//   GET  /health                      status for keep-alive pings and the page
//   GET  /wallets?limit=500&sinceSec=3600&filter=standard&minTrades=1&minSol=0&sort=recent&format=json
//   POST /wallets  {limit, sinceSec, filter, minTrades, minSol, sort, exclude:[...]}
//   GET  /stats                       counts by flag
//   GET  /pf/...                      read-only pump.fun pass-through (CORS proxy fallback for the page, no key)
//
// Config (environment variables, all optional): see README.md.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";

/* ------------------------------------------------------------------ config */
const env = (k, d) => (process.env[k] ?? "").trim() || d;
const num = (k, d) => { const v = Number(process.env[k]); return Number.isFinite(v) && v > 0 ? v : d; };
const CONFIG = {
  port: num("PORT", 10000),
  // Same default endpoint as the PumpFunQuant page. A dedicated RPC WebSocket
  // (Helius, Triton, QuickNode...) is more reliable: set RPC_WS.
  rpcWs: env("RPC_WS", "wss://rpc.walletconnect.org/v1/?chainId=solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp&projectId=1b446d8bfbc011456375ba38db461186"),
  commitment: env("COMMITMENT", "processed") === "confirmed" ? "confirmed" : "processed",
  trackAmm: env("TRACK_AMM", "1") !== "0",
  listenSec: num("LISTEN_SEC", 60),              // a /wallets request opens the stream for this long...
  refreshMin: num("REFRESH_MIN", 10),            // ...unless the last fetch ended less than this many minutes ago
  windowHours: num("WINDOW_HOURS", 24),          // forget wallets idle longer than this
  maxWallets: num("MAX_WALLETS", 250000),        // hard cap (oldest dropped first); ~100 MB at the cap
  maxCoins: num("MAX_COINS", 40000),
  allowedOrigins: env("ALLOWED_ORIGINS", "https://cain.finance,https://www.cain.finance,http://localhost:8788,http://localhost:3000,http://localhost:5501,http://127.0.0.1:5501")
    .split(",").map(s => s.trim()).filter(Boolean),
  apiKey: env("API_KEY", ""),                    // optional: require ?key=... on /wallets and /stats
  dataDir: env("DATA_DIR", "./data"),            // snapshot location (Render free disks reset on redeploy; that's fine)
  snapshotMin: num("SNAPSHOT_MIN", 5),
  selfPingUrl: env("SELF_PING_URL", process.env.RENDER_EXTERNAL_URL ? process.env.RENDER_EXTERNAL_URL.replace(/\/+$/, "") + "/health" : ""),   // Render sets RENDER_EXTERNAL_URL, so keep-alive is automatic there
  botTradesPerMin: num("BOT_TRADES_PER_MIN", 30),
  botCoinsPerMin: num("BOT_COINS_PER_MIN", 15),
  bundleMin: num("BUNDLE_MIN", 3),               // this many non-creator buyers in the launch slot = bundle
  pfUpstream: env("PF_UPSTREAM", "https://frontend-api-v3.pump.fun").replace(/\/+$/, ""),   // /pf proxy target
};

const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const PUMP_AMM = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
const LAMPORTS = 1e9;
const EXCHANGES = new Set([   // widely reported exchange hot wallets (same starter list as the page)
  "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9", "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
  "H8sMJSCQxfKiFTCfDR3DUMLPwcRbM61LGFJ8N4dK3WjS", "2AQdpHJ2JpcEgPiATUXjQxA8QmafFegfQwSLWSprPicm",
  "FWznbcNXWQuHTawe9RxvQ2LdCENssh12dsznf4RiouN5", "5VCwKtCXgCJ6kit5FybXjvriW3xELsFDhYrPSqtJNmcD",
  "AC5RDfQFmDS1deWZos921JfqscXdByf8BKHs5ACWjtW2", "BmFdpraQhkiDQE6SnfG5omcA1VwzqfXrwtNYBwWTymy6",
  "u6PJ8DtQuPFnfmwHbGFULQ4u4EgjDiyYKjVEsynXq2w", "ASTyfSima4LLAdDgoFGkgqoKowG1LZFDr9fAQrg7iaJZ",
]);
const PROGRAMS = new Set([PUMP, PUMP_AMM, "11111111111111111111111111111111", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"]);

/* ------------------------------------------------------------------ base58 / decoding */
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58(bytes) {   // byte-array base58 (fast enough for ~1k keys/s without BigInt)
  const digits = [0];
  for (let i = 0; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) { carry += digits[j] << 8; digits[j] = carry % 58; carry = (carry / 58) | 0; }
    while (carry) { digits.push(carry % 58); carry = (carry / 58) | 0; }
  }
  let s = ""; for (let i = 0; i < bytes.length && bytes[i] === 0; i++) s += "1";
  for (let i = digits.length - 1; i >= 0; i--) s += B58[digits[i]];
  return s;
}
const isAddr = s => typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);

// pump.fun IDL event discriminators (same as the page)
const DISC = { trade:[189,219,127,211,78,230,97,238], create:[27,114,169,77,222,235,99,118] };
const AMM_DISC = { buy:[103,244,82,31,44,245,119,119], sell:[62,47,55,10,165,3,220,42] };
const EVENT_CPI = [228,69,165,46,81,203,154,29];
const discIs = (b, d, o = 0) => { for (let i = 0; i < 8; i++) if (b[o + i] !== d[i]) return false; return true; };

class Reader {
  constructor(b, o) { this.b = b; this.o = o; }
  need(n) { if (this.o + n > this.b.length) throw new RangeError("eof"); }
  pk() { this.need(32); const s = b58(this.b.subarray(this.o, this.o + 32)); this.o += 32; return s; }
  skip(n) { this.need(n); this.o += n; }
  u8() { this.need(1); return this.b[this.o++]; }
  u32() { this.need(4); const v = this.b.readUInt32LE(this.o); this.o += 4; return v; }
  u64() { this.need(8); const v = Number(this.b.readBigUInt64LE(this.o)); this.o += 8; return v; }
  str() { const n = this.u32(); this.skip(n); }
}
function decodePump(b) {
  let o = 0; if (b.length >= 16 && discIs(b, EVENT_CPI)) o = 8;
  if (b.length < o + 8) return null;
  const r = new Reader(b, o + 8);
  try {
    if (discIs(b, DISC.trade, o)) {
      const mint = r.pk(), sol = r.u64(); r.skip(8); const isBuy = r.u8() === 1, user = r.pk();
      r.skip(8 + 32 + 32 + 8 + 8); const creator = r.pk();   // ts, 4 reserves, fee recipient, fee bps, fee
      return { t:"trade", mint, sol, isBuy, user, creator };
    }
    if (discIs(b, DISC.create, o)) {
      r.str(); r.str(); r.str(); const mint = r.pk(); r.skip(32); const user = r.pk(), creator = r.pk();
      return { t:"create", mint, user, creator };
    }
  } catch { return null; }
  return null;
}
function decodeAmm(b) {
  let o = 0; if (b.length >= 16 && discIs(b, EVENT_CPI)) o = 8;
  const isBuy = discIs(b, AMM_DISC.buy, o), isSell = !isBuy && discIs(b, AMM_DISC.sell, o);
  if (!isBuy && !isSell) return null;
  const B = o + 8; if (b.length < B + 352) return null;
  return { t:"amm", isBuy, sol:Number(b.readBigUInt64LE(B + 56)), pool:b58(b.subarray(B + 112, B + 144)), user:b58(b.subarray(B + 144, B + 176)) };
}

/* ------------------------------------------------------------------ state */
// Maps keep insertion order; every update re-inserts, so the oldest-touched entries sit first.
const wallets = new Map();   // addr -> {f, l, n, b, s, v, c, cs:[recent mints], sn, bd, cr, bot, mb, mc, mm:[mints this minute]}
const coins = new Map();     // mint -> {slot, creator, at, snip:[wallets]}
const stats = { started:Date.now(), events:0, trades:0, rate:0, rxBytes:0, lastEventAt:0, connectedAt:0, connected:false, reconnects:0, lastError:"" };

// Per-minute bot counts start with the fetch, not the clock, so a 60 s fetch is one full minute.
let fetchStart = 0;
const minuteOf = now => fetchStart + Math.floor((now - fetchStart) / 60000) * 60000;
const newWallet = now => ({ f:now, l:now, n:0, b:0, s:0, v:0, c:0, cs:[], sn:0, bd:0, cr:0, bot:0, mb:0, mc:0, mm:null });
function touch(addr, now) {
  let w = wallets.get(addr);
  if (w) wallets.delete(addr);
  else w = newWallet(now);
  wallets.set(addr, w); w.l = now; return w;
}
function onTrade(user, mint, solLamports, isBuy, slot, now) {
  if (!isAddr(user) || PROGRAMS.has(user)) return;
  const w = touch(user, now), sol = solLamports / LAMPORTS;
  w.n++; isBuy ? w.b++ : w.s++; w.v += sol;
  if (mint && !w.cs.includes(mint)) { w.c++; w.cs.push(mint); if (w.cs.length > 8) w.cs.shift(); }
  const minute = minuteOf(now);   // high-frequency check: trades and distinct coins per minute
  if (w.mb !== minute) { w.mb = minute; w.mc = 0; w.mm = null; }
  w.mc++; if (mint) { const mm = w.mm ||= []; if (mm.length <= CONFIG.botCoinsPerMin && !mm.includes(mint)) mm.push(mint); }
  if (w.mc > CONFIG.botTradesPerMin || (w.mm && w.mm.length > CONFIG.botCoinsPerMin)) w.bot = now;
  if (mint && isBuy && slot != null) {   // launch-slot sniper / bundle
    const c = coins.get(mint);
    if (c && c.slot === slot && user !== c.creator) {
      w.sn++;
      if (!c.snip.includes(user) && c.snip.length < 50) c.snip.push(user);
      if (c.snip.length >= CONFIG.bundleMin) for (const a of c.snip) { const x = wallets.get(a); if (x) x.bd = now; }
    }
  }
}
function onCreate(e, slot, now) {
  if (coins.has(e.mint)) coins.delete(e.mint);
  coins.set(e.mint, { slot, creator:e.creator, at:now, snip:[] });
  for (const a of new Set([e.creator, e.user])) if (isAddr(a) && !PROGRAMS.has(a)) touch(a, now).cr = now;
}
// Every bonding-curve trade names the coin's creator, so creators are flagged even when the launch
// itself happened between fetches. Not touch(): someone else's trade isn't their activity.
function markCreator(a, now) {
  if (!isAddr(a) || PROGRAMS.has(a)) return;
  let w = wallets.get(a); if (!w) wallets.set(a, w = newWallet(now));
  w.cr = now;
}

function prune() {
  const now = Date.now(), cutoff = now - CONFIG.windowHours * 3600e3;
  const minute = minuteOf(now); for (const w of wallets.values()) if (w.mm && w.mb !== minute) w.mm = null;
  for (const [a, w] of wallets) { if (w.l >= cutoff && wallets.size <= CONFIG.maxWallets) break; wallets.delete(a); }
  const coinCut = now - 2 * 3600e3;
  for (const [m, c] of coins) { if (c.at >= coinCut && coins.size <= CONFIG.maxCoins) break; coins.delete(m); }
}

/* ------------------------------------------------------------------ stream */
const LISTEN_MS = CONFIG.listenSec * 1000, REFRESH_MS = CONFIG.refreshMin * 60000;
let ws = null, backoff = 1, subAmm = null, pingTimer = null, retryTimer = null, fetchTimer = null;
let fetching = false, fetchLive = false, lastFetchAt = 0;   // lastFetchAt: end of the last fetch that went live
function startFetch() {   // the only thing that opens the stream; called by /wallets
  if (fetching || Date.now() - lastFetchAt < REFRESH_MS) return;
  fetching = true; fetchLive = false; backoff = 1;
  fetchTimer = setTimeout(endFetch, LISTEN_MS + 60000);   // give up if the stream never goes live
  connect();
}
function streamLive() {
  stats.connected = true; stats.connectedAt = Date.now(); backoff = 1; log("stream live");
  if (fetchLive) return;   // a reconnect doesn't extend the fetch
  fetchLive = true; fetchStart = stats.connectedAt; clearTimeout(fetchTimer); fetchTimer = setTimeout(endFetch, LISTEN_MS);
}
function endFetch() {
  const old = ws; ws = null; subAmm = null; stats.connected = fetching = false;   // ws = null first: the old socket's close event must not reconnect
  clearTimeout(fetchTimer); clearTimeout(retryTimer); clearInterval(pingTimer);
  try { old?.terminate(); } catch {}
  if (fetchLive) lastFetchAt = Date.now();   // a failed fetch doesn't count: the next request tries again
  log(`${fetchLive ? "fetch done" : "stream never went live"}, ${wallets.size} wallets, disconnected until the next /wallets request`);
}
function connect() {
  stats.connected = false;
  let sock;   // compression is offered; endpoints that don't support it just decline
  try { sock = ws = new WebSocket(CONFIG.rpcWs, { perMessageDeflate:true, maxPayload:8 * 1024 * 1024 }); }
  catch (err) { stats.lastError = "bad RPC_WS: " + err.message; return retry(); }
  sock.on("open", () => {
    sock.send(JSON.stringify({ jsonrpc:"2.0", id:1, method:"logsSubscribe", params:[{ mentions:[PUMP] }, { commitment:CONFIG.commitment }] }));
    if (CONFIG.trackAmm) sock.send(JSON.stringify({ jsonrpc:"2.0", id:2, method:"logsSubscribe", params:[{ mentions:[PUMP_AMM] }, { commitment:CONFIG.commitment }] }));
    clearInterval(pingTimer);
    pingTimer = setInterval(() => { try { sock.readyState === 1 && sock.ping(); } catch {} }, 30000);
  });
  sock.on("message", buf => {
    if (sock !== ws) return;
    stats.rxBytes += buf.length;
    const raw = buf.toString();
    // Most notifications are failed transactions: drop them before JSON.parse (same trick as the page)
    if (raw.charCodeAt(2) === 106 && raw.indexOf('"err":null') < 0 && raw.indexOf('"logsNotification"') > 0) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.id === 1) { if (m.error) { stats.lastError = "subscribe refused: " + (m.error.message || ""); sock.terminate(); return; } streamLive(); return; }
    if (m.id === 2) { if (!m.error) subAmm = m.result; return; }
    const v = m.params?.result?.value; if (!v || v.err) return;
    const now = Date.now(), slot = m.params?.result?.context?.slot ?? null, amm = subAmm != null && m.params.subscription === subAmm;
    for (const l of v.logs || []) {
      if (!l.startsWith("Program data: ")) continue;
      let b; try { b = Buffer.from(l.slice(14), "base64"); } catch { continue; }
      stats.events++; stats.lastEventAt = now;
      if (amm) { const e = decodeAmm(b); if (e) { stats.trades++; onTrade(e.user, e.pool, e.sol, e.isBuy, null, now); } continue; }   // pool stands in for the coin (distinct-coin + bot checks); no slot, so no sniper check
      const e = decodePump(b); if (!e) continue;
      if (e.t === "create") onCreate(e, slot, now);
      else { stats.trades++; onTrade(e.user, e.mint, e.sol, e.isBuy, slot, now); markCreator(e.creator, now); }
    }
  });
  sock.on("error", err => { if (sock === ws) stats.lastError = "stream error: " + (err?.message || err); });
  sock.on("close", () => { if (sock !== ws) return; stats.connected = false; clearInterval(pingTimer); subAmm = null; retry(); });
}
function retry() {
  stats.reconnects++; const wait = backoff; backoff = Math.min(backoff * 2, 60);
  log(`stream closed, retrying in ${wait}s`); retryTimer = setTimeout(connect, wait * 1000);
}

/* ------------------------------------------------------------------ query */
const FILTERS = {
  none:     () => true,
  light:    (a, w) => !w.sn && !EXCHANGES.has(a),
  standard: (a, w) => !w.sn && !w.bd && !w.cr && !w.bot && !EXCHANGES.has(a),
};
function flagsOf(a, w) {
  const f = []; if (w.sn) f.push("sniper"); if (w.bd) f.push("bundle"); if (w.cr) f.push("creator"); if (w.bot) f.push("bot"); if (EXCHANGES.has(a)) f.push("exchange"); return f;
}
function query(p) {
  const now = Date.now();
  const limit = Math.max(1, Math.min(20000, Math.floor(Number(p.limit) || 500)));
  const sinceSec = Math.max(10, Math.min(CONFIG.windowHours * 3600, Number(p.sinceSec) || 3600));
  const filter = FILTERS[p.filter] ? p.filter : "standard", keep = FILTERS[filter];
  const minTrades = Math.max(0, Number(p.minTrades) || 0), minSol = Math.max(0, Number(p.minSol) || 0);
  const sort = ["recent", "active", "volume"].includes(p.sort) ? p.sort : "recent";
  const exclude = new Set(Array.isArray(p.exclude) ? p.exclude.filter(isAddr).slice(0, 50000) : []);
  const cutoff = now - sinceSec * 1000, rows = [];
  for (const [a, w] of wallets) {
    if (w.l < cutoff || w.n < Math.max(1, minTrades) || w.v < minSol || exclude.has(a) || !keep(a, w)) continue;
    rows.push([a, w]);
  }
  if (sort === "recent") rows.sort((x, y) => y[1].l - x[1].l);
  else if (sort === "active") rows.sort((x, y) => y[1].n - x[1].n || y[1].l - x[1].l);
  else rows.sort((x, y) => y[1].v - x[1].v || y[1].l - x[1].l);
  const out = rows.slice(0, limit).map(([a, w]) => ({ address:a, trades:w.n, buys:w.b, sells:w.s, sol:+w.v.toFixed(4), coins:w.c, first:w.f, last:w.l, flags:flagsOf(a, w) }));
  return { ok:true, limit, filter, sinceSec, total:rows.length, count:out.length, generatedAt:now, wallets:out };
}
function health() {
  const now = Date.now();
  return { ok:true, connected:stats.connected, lastFetchAgoSec:lastFetchAt ? Math.round((now - lastFetchAt) / 1000) : null, streamMB:Math.round(stats.rxBytes / 1e6), wallets:wallets.size, coins:coins.size, eventsPerSec:+stats.rate.toFixed(1),
    lastEventAgoSec:stats.lastEventAt ? Math.round((now - stats.lastEventAt) / 1000) : null, uptimeSec:Math.round((now - stats.started) / 1000),
    reconnects:stats.reconnects, lastError:stats.lastError || null, memoryMB:Math.round(process.memoryUsage().rss / 1048576), windowHours:CONFIG.windowHours };
}
function flagStats() {
  const c = { wallets:wallets.size, sniper:0, bundle:0, creator:0, bot:0, exchange:0, clean:0 };
  for (const [a, w] of wallets) { const f = flagsOf(a, w); f.forEach(k => c[k]++); if (!f.length) c.clean++; }
  return { ok:true, ...c };
}

/* ------------------------------------------------------------------ http */
function cors(req) {
  const o = req.headers.origin || "";
  const allow = CONFIG.allowedOrigins.includes("*") ? "*" : CONFIG.allowedOrigins.includes(o) ? o : null;
  const h = { "Vary":"Origin" };
  if (allow) Object.assign(h, { "Access-Control-Allow-Origin":allow, "Access-Control-Allow-Methods":"GET, POST, OPTIONS", "Access-Control-Allow-Headers":"Content-Type", "Access-Control-Max-Age":"86400" });
  return h;
}
function send(res, status, body, headers, type = "application/json") {
  const data = type === "application/json" ? JSON.stringify(body) : body;
  res.writeHead(status, { "Content-Type":type + "; charset=utf-8", "Cache-Control":"no-store", ...headers });
  res.end(data);
}
function toCsv(r) {
  return "address,trades,buys,sells,sol_volume,coins,first_seen,last_seen,flags\n" +
    r.wallets.map(w => [w.address, w.trades, w.buys, w.sells, w.sol, w.coins, new Date(w.first).toISOString(), new Date(w.last).toISOString(), w.flags.join("|")].join(",")).join("\n") + "\n";
}
/* ------------------------------------------------------------------ pump.fun proxy (/pf) */
// Read-only pass-through for a few pump.fun endpoints the page cannot call cross-origin.
// Strict allowlist, 3 s memory cache, in-flight coalescing, per-IP rate limit.
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const PF_ROUTES = [   // [path regex, query param rules]
  [/^\/home-feed\/new$/, { pageToken:/^[0-9]{10,20}:[0-9a-f-]{36}$/, chain:/^[a-z]{2,20}$/ }],
  [/^\/callout\/list\/([^/]+)$/, { limit:/^(?:[1-9]\d?|1\d\d|200)$/, sortBy:/^(?:TIMESTAMP|createdAt|created_at|timestamp|likes|score|marketCap|market_cap)$/, sortOrder:/^(?:asc|desc|ASC|DESC)$/ }],
  [/^\/callout\/([^/]+)$/, {}],
  [/^\/coins\/currently-live$/, { offset:/^\d{1,4}$/, limit:/^\d{1,4}$/, includeNsfw:/^(?:true|false)$/ }],
];
const PF_HEADERS = { "Accept":"application/json", "Origin":"https://pump.fun", "Referer":"https://pump.fun/",
  "User-Agent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" };
const pfCache = new Map(), pfInflight = new Map(), pfHits = new Map();
function pfTarget(pathname, params) {   // -> upstream URL, or {status, error}
  const sub = pathname.slice(3);
  for (const [re, rules] of PF_ROUTES) {
    const m = re.exec(sub); if (!m) continue;
    if (m[1] !== undefined && !UUID.test(m[1])) return { status:400, error:"bad id" };
    const out = new URLSearchParams();
    for (const [k, rx] of Object.entries(rules)) {
      const v = params.get(k); if (v == null || v === "") continue;
      if (!rx.test(v)) return { status:400, error:"bad " + k };
      out.set(k, v);
    }
    const q = out.toString();
    return CONFIG.pfUpstream + sub + (q ? "?" + q : "");
  }
  return { status:404, error:"not found" };
}
function pfLimited(req) {   // 120 requests / 10 s per IP, fixed window
  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "?", now = Date.now();
  let e = pfHits.get(ip);
  if (!e || now - e.t >= 10000) { if (pfHits.size >= 20000) pfHits.clear(); e = { t:now, n:0 }; pfHits.set(ip, e); }
  return ++e.n > 120;
}
async function pfUpstream(target) {
  const ac = new AbortController(), timer = setTimeout(() => ac.abort(), 10000);
  try {
    const r = await fetch(target, { headers:PF_HEADERS, signal:ac.signal });
    const body = Buffer.from(await r.arrayBuffer());
    return { status:r.status, type:r.headers.get("content-type") || "application/json", retryAfter:r.headers.get("retry-after"), body };
  } finally { clearTimeout(timer); }
}
function pfGet(target) {   // cached / coalesced upstream call -> [result, "HIT" | "MISS"]
  const now = Date.now(), c = pfCache.get(target);
  if (c && c.exp > now) return Promise.resolve([c.r, "HIT"]);
  let p = pfInflight.get(target);
  if (!p) {
    p = pfUpstream(target).then(r => {
      if (r.status >= 200 && r.status < 300) {
        if (pfCache.size >= 300) { for (const [k, v] of pfCache) if (v.exp <= Date.now()) pfCache.delete(k); if (pfCache.size >= 300) pfCache.clear(); }
        pfCache.set(target, { r, exp:Date.now() + 3000 });
      }
      return r;
    }).finally(() => pfInflight.delete(target));
    pfInflight.set(target, p);
  }
  return p.then(r => [r, "MISS"]);
}
async function pfProxy(req, res, url, h) {
  const hh = { ...h, "Access-Control-Expose-Headers":"Retry-After, X-Proxy-Cache" };
  if (req.method !== "GET") return send(res, 405, { ok:false, error:"method not allowed" }, hh);
  if (pfLimited(req)) return send(res, 429, { ok:false, error:"rate limited" }, { ...hh, "Retry-After":"10" });
  const target = pfTarget(url.pathname, url.searchParams);
  if (typeof target !== "string") return send(res, target.status, { ok:false, error:target.error }, hh);
  try {
    const [r, cache] = await pfGet(target);
    res.writeHead(r.status, { ...hh, "Content-Type":r.type, "Cache-Control":"no-store", "X-Proxy-Cache":cache, ...(r.retryAfter ? { "Retry-After":r.retryAfter } : {}) });
    res.end(r.body);
  } catch (err) { send(res, 502, { ok:false, error:"upstream failed: " + (err?.name === "AbortError" ? "timeout" : String(err?.message || err)) }, hh); }
}

const WAIT_MS = 4000;
const server = http.createServer((req, res) => {
  const h = cors(req), url = new URL(req.url, "http://x");
  if (req.method === "OPTIONS") { res.writeHead(204, h); return res.end(); }
  const authed = !CONFIG.apiKey || url.searchParams.get("key") === CONFIG.apiKey;
  if (url.pathname === "/pf" || url.pathname.startsWith("/pf/")) return void pfProxy(req, res, url, h).catch(() => { try { res.destroy(); } catch {} });
  try {
    if (url.pathname === "/" || url.pathname === "/health") return send(res, 200, health(), h);
    if (url.pathname === "/stats") return authed ? send(res, 200, flagStats(), h) : send(res, 401, { ok:false, error:"bad or missing key" }, h);
    if (url.pathname === "/wallets") {
      if (!authed) return send(res, 401, { ok:false, error:"bad or missing key" }, h);
      const reply = async p => {
        // Short on wallets while the stream is open: collect for a few seconds first (the page gives up after 6 s).
        const until = Date.now() + WAIT_MS; let r = query(p);
        startFetch();
        while (fetching && r.count < r.limit && Date.now() < until && !res.destroyed) { await new Promise(ok => setTimeout(ok, 250)); r = query(p); }
        const fmt = url.searchParams.get("format");
        if (fmt === "csv") return send(res, 200, toCsv(r), { ...h, "Content-Disposition":"attachment; filename=wallets.csv" }, "text/csv");
        if (fmt === "txt") return send(res, 200, r.wallets.map(w => w.address).join("\n") + "\n", h, "text/plain");
        return send(res, 200, r, h);
      };
      const fail = err => { if (!res.headersSent) send(res, 500, { ok:false, error:String(err?.message || err) }, h); };
      if (req.method === "GET") return void reply(Object.fromEntries(url.searchParams)).catch(fail);
      if (req.method === "POST") {
        let body = ""; req.on("data", c => { body += c; if (body.length > 4e6) req.destroy(); });
        req.on("end", () => { let p; try { p = JSON.parse(body || "{}"); } catch { return send(res, 400, { ok:false, error:"invalid JSON" }, h); } reply(p).catch(fail); });
        return;
      }
      return send(res, 405, { ok:false, error:"method not allowed" }, h);
    }
    send(res, 404, { ok:false, error:"not found" }, h);
  } catch (err) { send(res, 500, { ok:false, error:String(err?.message || err) }, h); }
});

/* ------------------------------------------------------------------ snapshot, timers, start */
const snapFile = () => path.join(CONFIG.dataDir, "pool.json");
function saveSnapshot() {
  try {
    fs.mkdirSync(CONFIG.dataDir, { recursive:true });
    const rows = []; for (const [a, w] of wallets) rows.push([a, w.f, w.l, w.n, w.b, w.s, +w.v.toFixed(4), w.c, w.sn, w.bd, w.cr, w.bot]);
    fs.writeFileSync(snapFile() + ".tmp", JSON.stringify({ v:1, at:Date.now(), rows }));
    fs.renameSync(snapFile() + ".tmp", snapFile());
  } catch (err) { log("snapshot failed: " + err.message); }
}
function loadSnapshot() {
  try {
    const j = JSON.parse(fs.readFileSync(snapFile(), "utf8")), cutoff = Date.now() - CONFIG.windowHours * 3600e3;
    for (const [a, f, l, n, b, s, v, c, sn, bd, cr, bot] of j.rows || []) if (l >= cutoff && isAddr(a))
      wallets.set(a, { f, l, n, b, s, v, c, cs:[], sn, bd, cr, bot, mb:0, mc:0, mm:null });
    log(`loaded ${wallets.size} wallets from snapshot`);
  } catch {}
}
function log(s) { console.log(new Date().toISOString(), s); }

let lastEvents = 0;
setInterval(() => { const d = stats.events - lastEvents; lastEvents = stats.events; if (stats.connected) stats.rate = stats.rate ? stats.rate * 0.7 + (d / 5) * 0.3 : d / 5; }, 5000).unref();
setInterval(prune, 60000).unref();
setInterval(saveSnapshot, CONFIG.snapshotMin * 60000).unref();
setInterval(() => { if (stats.connected && Date.now() - Math.max(stats.lastEventAt, stats.connectedAt) > 120000) { log("no events for 2 min, reconnecting"); try { ws?.terminate(); } catch {} } }, 30000).unref();
if (CONFIG.selfPingUrl) { log("keep-alive ping: " + CONFIG.selfPingUrl); setInterval(() => { fetch(CONFIG.selfPingUrl).catch(() => {}); }, 10 * 60000).unref(); }
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { log(sig + ": saving snapshot"); saveSnapshot(); process.exit(0); });

export { decodePump, decodeAmm, b58, query, onTrade, onCreate, wallets, coins };   // for tests

if (process.env.POOL_NO_START !== "1") {
  loadSnapshot();
  server.listen(CONFIG.port, () => log(`wallet pool listening on :${CONFIG.port}`));
}
