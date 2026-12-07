// Offline tests: decoding, filters, and an end-to-end run against a fake Solana WebSocket.
// Run: npm test
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import { WebSocketServer } from "ws";

process.env.POOL_NO_START = "1";
for (const d of ["./data-test", "./data-test2", "./data-test3"]) fs.rmSync(d, { recursive:true, force:true });   // no stale snapshots from earlier runs
const { decodePump, decodeAmm, b58 } = await import("./server.js");

let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };

// reference base58 (BigInt, same as the page)
const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58ref = bytes => { let n = 0n, s = ""; for (const x of bytes) n = (n << 8n) + BigInt(x); while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; } for (let j = 0; j < bytes.length && bytes[j] === 0; j++) s = "1" + s; return s; };
let same = true; for (let i = 0; i < 500; i++) { const k = crypto.randomBytes(32); if (i % 50 === 0) k[0] = 0; if (b58(k) !== b58ref(k)) same = false; }
ok(same, "base58 matches reference on 500 random keys (incl. leading zeros)");

const key = () => crypto.randomBytes(32);
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const str = s => { const t = Buffer.from(s); const l = Buffer.alloc(4); l.writeUInt32LE(t.length); return Buffer.concat([l, t]); };
const D = { trade:[189,219,127,211,78,230,97,238], create:[27,114,169,77,222,235,99,118], buy:[103,244,82,31,44,245,119,119], sell:[62,47,55,10,165,3,220,42] };
function tradeEv(mint, user, creator, sol, isBuy) {
  return Buffer.concat([Buffer.from(D.trade), mint, u64(sol), u64(123), Buffer.from([isBuy ? 1 : 0]), user, u64(1700000000),
    u64(1), u64(2), u64(3), u64(4), key(), u64(95), u64(1000), creator, u64(5), u64(50), Buffer.alloc(40)]);
}
function createEv(mint, user, creator) {
  return Buffer.concat([Buffer.from(D.create), str("Test"), str("TST"), str("https://x/y.json"), mint, key(), user, creator, u64(1700000000)]);
}
function ammEv(pool, user, sol, isBuy) {
  const body = Buffer.alloc(420); body.writeBigUInt64LE(BigInt(sol), 56); pool.copy(body, 112); user.copy(body, 144);
  return Buffer.concat([Buffer.from(isBuy ? D.buy : D.sell), body]);
}

{ const m = key(), u = key(), c = key(); const e = decodePump(tradeEv(m, u, c, 250000000, true));
  ok(e && e.t === "trade" && e.mint === b58(m) && e.user === b58(u) && e.creator === b58(c) && e.sol === 250000000 && e.isBuy === true, "TradeEvent decodes mint/user/creator/sol/side");
  const cpi = Buffer.concat([Buffer.from([228,69,165,46,81,203,154,29]), tradeEv(m, u, c, 1, false)]);
  const e2 = decodePump(cpi); ok(e2 && e2.user === b58(u) && e2.isBuy === false, "TradeEvent via event-CPI prefix decodes"); }
{ const m = key(), u = key(), c = key(); const e = decodePump(createEv(m, u, c)); ok(e && e.t === "create" && e.mint === b58(m) && e.creator === b58(c) && e.user === b58(u), "CreateEvent decodes"); }
{ const p = key(), u = key(); const e = decodeAmm(ammEv(p, u, 777, true)); ok(e && e.user === b58(u) && e.pool === b58(p) && e.sol === 777 && e.isBuy, "PumpSwap BuyEvent decodes"); }
ok(decodePump(Buffer.from([1, 2, 3])) === null && decodeAmm(Buffer.alloc(20)) === null, "garbage returns null");

/* ---------------- end to end */
const WS_PORT = 18901, HTTP_PORT = 18902;
const wss = new WebSocketServer({ port:WS_PORT });
let slot = 1000;
const note = (sub, bufs, s = slot) => JSON.stringify({ jsonrpc:"2.0", method:"logsNotification", params:{ subscription:sub, result:{ context:{ slot:s }, value:{ signature:"x", err:null, logs:bufs.map(b => "Program data: " + b.toString("base64")) } } } });
const failNote = JSON.stringify({ jsonrpc:"2.0", method:"logsNotification", params:{ subscription:1, result:{ context:{ slot:1 }, value:{ signature:"x", err:{ InstructionError:[0, "x"] }, logs:["Program data: " + tradeEv(key(), key(), key(), 1, true).toString("base64")] } } } });

const humans = Array.from({ length:600 }, key), creator = key(), devAlt = key(), snipers = [key(), key(), key()], bot = key(), mint = key(), pool = key();
wss.on("connection", sock => {
  sock.on("message", m => {
    const j = JSON.parse(m); sock.send(JSON.stringify({ jsonrpc:"2.0", id:j.id, result:j.id === 1 ? 1 : 2 }));
    if (j.id !== 1) return;
    setTimeout(() => {
      sock.send(note(1, [createEv(mint, creator, creator)], 500));                                // launch at slot 500
      sock.send(note(1, snipers.map(s => tradeEv(mint, s, creator, 1e9, true)), 500));            // 3 buyers in the launch slot = snipers + bundle
      sock.send(note(1, [tradeEv(mint, creator, creator, 2e9, true)], 500));                      // dev buy (creator)
      humans.forEach((h, i) => sock.send(note(i % 7 === 0 ? 2 : 1, [i % 7 === 0 ? ammEv(pool, h, 5e8, true) : tradeEv(key(), h, devAlt, 1e8 + i, i % 2 === 0)], 600 + i)));
      for (let i = 0; i < 40; i++) sock.send(note(1, [tradeEv(key(), bot, devAlt, 1e7, true)], 2000 + i));   // 40 trades in a minute = bot
      sock.send(failNote);
    }, 100);
  });
});

const child = spawn(process.execPath, ["server.js"], { env:{ ...process.env, POOL_NO_START:"", PORT:String(HTTP_PORT), RPC_WS:`ws://127.0.0.1:${WS_PORT}`, DATA_DIR:"./data-test", LISTEN_SEC:"3", ALLOWED_ORIGINS:"https://cain.finance" }, stdio:["ignore", "pipe", "pipe"] });
child.stderr.on("data", d => process.stderr.write(d));
await new Promise(r => setTimeout(r, 800));
const get = async (q, init) => { const r = await fetch(`http://127.0.0.1:${HTTP_PORT}${q}`, init); return { status:r.status, headers:r.headers, body:(r.headers.get("content-type") || "").includes("json") ? await r.json() : await r.text() }; };
try {
  ok((await get("/wallets?limit=1")).body.count === 1, "first /wallets request opens the stream and waits for data");
  await new Promise(r => setTimeout(r, 1000));
  const h = await get("/health");
  ok(h.status === 200 && h.body.connected === true && h.body.wallets >= 600, `health: connected, ${h.body.wallets} wallets`);
  await new Promise(r => setTimeout(r, 2500));   // let the fetch finish
  const s = await get("/wallets?limit=1000&filter=standard", { headers:{ Origin:"https://cain.finance" } });
  const addrs = new Set(s.body.wallets.map(w => w.address));
  ok(s.headers.get("access-control-allow-origin") === "https://cain.finance", "CORS allows https://cain.finance");
  ok(s.body.count === 600 && humans.every(h => addrs.has(b58(h))), `standard filter returns all 600 human wallets (got ${s.body.count})`);
  ok(!addrs.has(b58(creator)) && !snipers.some(x => addrs.has(b58(x))) && !addrs.has(b58(bot)) && !addrs.has(b58(devAlt)), "standard filter excludes creator, launch-slot snipers/bundle, high-frequency bot, coin creators");
  const l = await get("/wallets?limit=5000&filter=light");
  const la = new Set(l.body.wallets.map(w => w.address));
  ok(la.has(b58(bot)) && la.has(b58(creator)) && !snipers.some(x => la.has(b58(x))), "light filter keeps bot/creator, still drops snipers");
  const n = await get("/wallets?limit=5000&filter=none");
  const sn = n.body.wallets.find(w => w.address === b58(snipers[0]));
  ok(sn && sn.flags.includes("sniper") && sn.flags.includes("bundle"), "flags: sniper + bundle reported with filter=none");
  const p = await get("/wallets", { method:"POST", headers:{ "Content-Type":"application/json", Origin:"https://cain.finance" }, body:JSON.stringify({ limit:10, exclude:[b58(humans[599])], sort:"recent" }) });
  ok(p.body.count === 10 && !p.body.wallets.some(w => w.address === b58(humans[599])), "POST with exclude works");
  const pre = await get("/wallets", { method:"OPTIONS", headers:{ Origin:"https://cain.finance", "Access-Control-Request-Method":"POST" } });
  ok(pre.status === 204, "CORS preflight answered");
  const c = await get("/wallets?limit=3&format=csv"); ok(typeof c.body === "string" && c.body.startsWith("address,") && c.body.trim().split("\n").length === 4, "CSV export");
  const nul = await get("/wallets", { method:"POST", body:"null" }); ok(nul.status === 500 && (await get("/health")).status === 200, "POST null body is an error, not a crash");
  const bad = await get("/nope"); ok(bad.status === 404, "unknown path 404");
} finally { child.kill("SIGTERM"); }
await new Promise(r => setTimeout(r, 500));

/* ---------------- on demand: only /wallets opens the stream (2 s per fetch, 3 s cooldown) */
{
  const W_WS = 18905, W_HTTP = 18906, conns = [], W_CREATOR = key(); let live = 0, refuse = false;
  const w = new WebSocketServer({ port:W_WS });
  w.on("connection", sock => {
    const c = { at:Date.now(), end:0 }; conns.push(c); live++;
    let t; sock.on("close", () => { c.end = Date.now(); live--; clearInterval(t); });
    sock.on("message", m => { const j = JSON.parse(m);
      if (refuse && j.id === 1) return sock.send(JSON.stringify({ jsonrpc:"2.0", id:1, error:{ message:"busy" } }));
      sock.send(JSON.stringify({ jsonrpc:"2.0", id:j.id, result:j.id }));
      if (j.id === 1) t = setInterval(() => sock.send(note(1, [tradeEv(key(), key(), W_CREATOR, 1e8, true)])), 50); });
  });
  const until = async (f, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await new Promise(r => setTimeout(r, 25)); } return false; };
  const child3 = spawn(process.execPath, ["server.js"], { env:{ ...process.env, POOL_NO_START:"", PORT:String(W_HTTP), RPC_WS:`ws://127.0.0.1:${W_WS}`, DATA_DIR:"./data-test3", LISTEN_SEC:"2", REFRESH_MIN:"0.05", API_KEY:"k" }, stdio:["ignore", "pipe", "pipe"] });
  child3.stderr.on("data", d => process.stderr.write(d));
  const j = async q => (await fetch(`http://127.0.0.1:${W_HTTP}${q}`)).json();
  try {
    const nap = ms => new Promise(r => setTimeout(r, ms)), W = "/wallets?key=k&limit=1000";
    await nap(800); await j("/health"); await j("/stats?key=k"); await j("/wallets?limit=5"); await nap(700);
    ok(conns.length === 0, "no stream at startup, on /health, /stats or a /wallets request without the key");
    const t0 = Date.now(), [a, b] = await Promise.all([j(W), j(W)]), took = Date.now() - t0;
    ok(conns.length === 1 && a.count > 25 && b.count > 25 && took < 5000, `two requests share one fetch and get fresh wallets (${a.count}, ${took} ms)`);
    ok(await until(() => live === 0, 3000) && conns[0].end - conns[0].at > 1500 && conns[0].end - conns[0].at < 3000, `stream closes after LISTEN_SEC (${conns[0].end - conns[0].at} ms)`);
    const t1 = Date.now(), q = await j(W), h = await j("/health");
    ok(q.count > 25 && Date.now() - t1 < 500 && conns.length === 1, `inside REFRESH_MIN: answered from memory at once, no new stream (${q.count} wallets)`);
    ok(h.connected === false && h.lastFetchAgoSec != null && h.reconnects === 0, "health shows the stream closed, not as a reconnect");
    const all = await j(W + "&filter=none");
    ok(h.wallets === all.count + 1 && !all.wallets.some(x => x.address === b58(W_CREATOR)), "creator named by a trade is flagged without counting as a trader");
    await nap(3500); ok(conns.length === 1, "stays closed after REFRESH_MIN until someone asks");
    const t2 = Date.now(), f = await j("/wallets?key=k&limit=5");
    ok(f.count === 5 && Date.now() - t2 < 500 && await until(() => conns.length === 2, 1000), "enough wallets in memory: instant answer, refresh runs in the background");
    await until(() => live === 0, 4000); await nap(3200); refuse = true; const n = conns.length; j(W).catch(() => {});
    ok(await until(() => conns.length >= n + 2, 5000) && conns[n].end - conns[n].at < 1000, "refused subscription drops the connection and retries");
  } finally { child3.kill("SIGTERM"); w.close(); }
  await new Promise(r => setTimeout(r, 300));
}

/* ---------------- /pf pump.fun proxy against a fake upstream (second instance, API_KEY set) */
const UP_PORT = 18903, PF_PORT = 18904;
const upHits = []; let upMode = "ok";
const up = http.createServer((req, res) => {
  upHits.push({ url:req.url, headers:req.headers });
  if (upMode === "429") { res.writeHead(429, { "Content-Type":"application/json", "Retry-After":"7" }); return res.end('{"error":"slow down"}'); }
  setTimeout(() => { res.writeHead(200, { "Content-Type":"application/json; charset=utf-8" }); res.end(JSON.stringify({ path:req.url, n:upHits.length })); }, 150);
});
await new Promise(r => up.listen(UP_PORT, r));
const child2 = spawn(process.execPath, ["server.js"], { env:{ ...process.env, POOL_NO_START:"", PORT:String(PF_PORT), RPC_WS:`ws://127.0.0.1:${WS_PORT}`, DATA_DIR:"./data-test2", ALLOWED_ORIGINS:"https://cain.finance", API_KEY:"secret", PF_UPSTREAM:`http://127.0.0.1:${UP_PORT}/` }, stdio:["ignore", "pipe", "pipe"] });
child2.stderr.on("data", d => process.stderr.write(d));
await new Promise(r => setTimeout(r, 1200));
const pf = async (q, init) => { const r = await fetch(`http://127.0.0.1:${PF_PORT}${q}`, init); return { status:r.status, headers:r.headers, body:(r.headers.get("content-type") || "").includes("json") ? await r.json() : await r.text() }; };
const ID = "3f2b8c1e-9a4d-4e7f-8b6a-1c2d3e4f5a6b", TOK = "1733100000000:3f2b8c1e-9a4d-4e7f-8b6a-1c2d3e4f5a6b";
const last = () => upHits[upHits.length - 1]?.url;
try {
  const ORIG = { headers:{ Origin:"https://cain.finance" } };
  let r = await pf(`/pf/home-feed/new?pageToken=${encodeURIComponent(TOK)}&chain=solana&junk=1`, ORIG);
  ok(r.status === 200 && last() === `/home-feed/new?pageToken=${encodeURIComponent(TOK)}&chain=solana`, `home-feed/new forwards path+query, drops unknown params (${last()})`);
  ok(r.headers.get("access-control-allow-origin") === "https://cain.finance" && /X-Proxy-Cache/.test(r.headers.get("access-control-expose-headers") || ""), "/pf CORS allow + expose headers for https://cain.finance");
  ok(r.headers.get("x-proxy-cache") === "MISS", "first call is a cache MISS");
  const hd = upHits[upHits.length - 1].headers;
  ok(hd.origin === "https://pump.fun" && hd.referer === "https://pump.fun/" && hd.accept === "application/json" && /Chrome\//.test(hd["user-agent"]), "upstream gets pump.fun Origin/Referer/Accept/Chrome UA");
  r = await pf("/pf/home-feed/new"); ok(r.status === 200 && last() === "/home-feed/new", "home-feed/new without params");
  r = await pf(`/pf/callout/${ID}`); ok(r.status === 200 && last() === `/callout/${ID}` && r.body.path === `/callout/${ID}`, "callout/:id forwards");
  r = await pf(`/pf/callout/list/${ID}?limit=200&sortBy=TIMESTAMP&sortOrder=DESC`); ok(r.status === 200 && last() === `/callout/list/${ID}?limit=200&sortBy=TIMESTAMP&sortOrder=DESC`, "callout/list/:id forwards limit/sortBy/sortOrder");
  r = await pf("/pf/coins/currently-live?offset=0&limit=48&includeNsfw=false"); ok(r.status === 200 && last() === "/coins/currently-live?offset=0&limit=48&includeNsfw=false", "coins/currently-live forwards");
  const n0 = upHits.length;
  r = await pf("/pf/coins/currently-live?offset=0&limit=48&includeNsfw=false"); ok(r.status === 200 && r.headers.get("x-proxy-cache") === "HIT" && upHits.length === n0, "second identical call is a cache HIT (no upstream call)");
  const n1 = upHits.length;
  for (const q of ["/pf/home-feed/new?pageToken=abc", "/pf/home-feed/new?chain=SOL", "/pf/callout/not-a-uuid", `/pf/callout/list/${ID}?limit=0`, `/pf/callout/list/${ID}?limit=201`, `/pf/callout/list/${ID}?sortBy=evil`, `/pf/callout/list/${ID}?sortOrder=up`, "/pf/coins/currently-live?offset=10000", "/pf/coins/currently-live?includeNsfw=yes"]) {
    r = await pf(q); ok(r.status === 400, `400 for ${q}`);
  }
  ok(upHits.length === n1, "bad input never reaches upstream");
  for (const q of ["/pf", "/pf/coins", "/pf/coins/currently-live/x", "/pf/home-feed", "/pf/home-feed/new/x", "/pf/coins/currently-live/"]) { r = await pf(q); ok(r.status === 404, `404 for ${q}`); }
  ok(upHits.length === n1, "unknown /pf paths never reach upstream");
  r = await pf(`/pf/callout/${ID}`, { method:"POST" }); ok(r.status === 405, "POST on /pf -> 405");
  const pre = await pf("/pf/home-feed/new", { method:"OPTIONS", headers:{ Origin:"https://cain.finance", "Access-Control-Request-Method":"GET" } });
  ok(pre.status === 204 && pre.headers.get("access-control-allow-origin") === "https://cain.finance", "OPTIONS preflight on /pf -> 204 with CORS");
  const n2 = upHits.length, q2 = `/pf/callout/list/${ID}?limit=5`;
  const [a, b] = await Promise.all([pf(q2), pf(q2)]);
  ok(a.status === 200 && b.status === 200 && upHits.length === n2 + 1 && a.body.n === b.body.n, `2 concurrent identical calls -> 1 upstream hit (${upHits.length - n2})`);
  upMode = "429"; const n3 = upHits.length;
  r = await pf("/pf/coins/currently-live?limit=7");
  ok(r.status === 429 && r.headers.get("retry-after") === "7" && /Retry-After/.test(r.headers.get("access-control-expose-headers") || "") && r.body.error === "slow down", "429 + Retry-After passed through and exposed");
  r = await pf("/pf/coins/currently-live?limit=7"); ok(r.status === 429 && upHits.length === n3 + 2 && r.headers.get("x-proxy-cache") === "MISS", "429 is not cached");
  upMode = "ok";
  await new Promise(res => up.close(res)); up.closeAllConnections?.();
  r = await pf("/pf/coins/currently-live?limit=9"); ok(r.status === 502 && r.body.ok === false && typeof r.body.error === "string", `upstream down -> 502 (${r.body.error})`);
  r = await pf("/health"); ok(r.status === 200 && r.body.ok === true, "/health unaffected");
  r = await pf("/wallets?limit=1"); ok(r.status === 401, "/wallets still requires API_KEY when set");
  r = await pf("/wallets?limit=1&key=secret"); ok(r.status === 200 && r.body.ok === true, "/wallets works with key");
  const many = await Promise.all(Array.from({ length:130 }, () => pf("/pf/nope")));
  ok(many.filter(x => x.status === 429).length >= 1 && many.filter(x => x.status === 404).length <= 120, "per-IP rate limit kicks in after 120 requests / 10 s");
} finally { child2.kill("SIGTERM"); wss.close(); up.close(); }
await new Promise(r => setTimeout(r, 500));
for (const d of ["./data-test", "./data-test2", "./data-test3"]) fs.rmSync(d, { recursive:true, force:true });
console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
