// Offline tests: decoding, filters, and an end-to-end run against a fake Solana WebSocket.
// Run: npm test
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { WebSocketServer } from "ws";

process.env.POOL_NO_START = "1";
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

const child = spawn(process.execPath, ["server.js"], { env:{ ...process.env, POOL_NO_START:"", PORT:String(HTTP_PORT), RPC_WS:`ws://127.0.0.1:${WS_PORT}`, DATA_DIR:"./data-test", ALLOWED_ORIGINS:"https://cain.finance" }, stdio:["ignore", "pipe", "pipe"] });
child.stderr.on("data", d => process.stderr.write(d));
await new Promise(r => setTimeout(r, 1800));
const get = async (q, init) => { const r = await fetch(`http://127.0.0.1:${HTTP_PORT}${q}`, init); return { status:r.status, headers:r.headers, body:(r.headers.get("content-type") || "").includes("json") ? await r.json() : await r.text() }; };
try {
  const h = await get("/health");
  ok(h.status === 200 && h.body.connected === true && h.body.wallets >= 600, `health: connected, ${h.body.wallets} wallets`);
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
  const bad = await get("/nope"); ok(bad.status === 404, "unknown path 404");
} finally { child.kill("SIGTERM"); wss.close(); }
await new Promise(r => setTimeout(r, 500));
console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
