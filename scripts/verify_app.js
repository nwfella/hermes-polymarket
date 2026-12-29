#!/usr/bin/env node
/*
 * verify_app.js — offline gate for the Polymarket Hub portfolio tab.
 *
 * Tier 1: extracts the DOM-free `Core` block from index.html by marker INDEX
 * (never a non-greedy regex) and exercises it against independent fixtures,
 * including an HMAC vector cross-checked with Node's crypto.
 * Tier 1b: static checks over the shipped markup and script wiring.
 *
 *   node scripts/verify_app.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const ROOT = path.resolve(__dirname, "..");
const HTML_PATH = path.join(ROOT, "index.html");
const html = fs.readFileSync(HTML_PATH, "utf8");

let pass = 0, fail = 0;
const failures = [];
function check(label, cond, detail) {
  if (cond) { pass++; console.log("  ok   " + label + (detail ? "  [" + detail + "]" : "")); }
  else { fail++; failures.push(label + (detail ? "  [" + detail + "]" : "")); console.log("  FAIL " + label + (detail ? "  [" + detail + "]" : "")); }
}
function near(a, b, eps) { return Math.abs(a - b) <= (eps == null ? 1e-9 : eps); }

/* ------------------------------------------------------------------ *
 * Tier 1 — extract the Core block and exercise it
 * ------------------------------------------------------------------ */
console.log("\n== Core (pure helpers) ==");
const START = "/* CORE-START */", END = "/* CORE-END */";
check("CORE-START marker exists", html.indexOf(START) >= 0);
check("CORE-END marker exists", html.indexOf(END) >= 0);
if (html.indexOf(START) < 0 || html.indexOf(END) < 0) process.exit(1);
const coreSrc = html.slice(html.indexOf(START) + START.length, html.indexOf(END));

// DOM-free / network-free core (strip comments before probing banned globals).
const coreNoComments = coreSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
for (const [label, re] of [
  ["core has no document.* access", /\bdocument\.(getElementById|querySelector|createElement|body|documentElement)\b/],
  ["core has no window.* access", /\bwindow\.(addEventListener|document|location|innerWidth|devicePixelRatio)\b/],
  ["core has no fetch()", /\bfetch\s*\(/],
  ["core has no XMLHttpRequest", /\bXMLHttpRequest\b/],
  ["core has no localStorage", /\blocalStorage\s*\./],
  ["core has no sessionStorage", /\bsessionStorage\s*\./],
]) check(label, !re.test(coreNoComments));

const Core = new Function(
  "atob", "btoa", "crypto", "TextEncoder",
  coreSrc + "\nreturn Core;"
)(globalThis.atob, globalThis.btoa, globalThis.crypto, globalThis.TextEncoder);
check("Core namespace returned", Core && typeof Core === "object");

// Address helpers + escaping
check("isAddr accepts a 40-hex address", Core.isAddr("0xbe5ba588ab7173b34efc0706b881794951014293") === true);
check("isAddr rejects short / non-hex", Core.isAddr("0x1234") === false && Core.isAddr("not-an-address") === false);
check("shortAddr trims 0xbe5b…4293", Core.shortAddr("0xbe5ba588ab7173b34efc0706b881794951014293") === "0xbe5b…4293");
const xss = '<img src=x onerror="alert(1)">&\'';
const escaped = Core.esc(xss);
check("esc neutralises tag + quotes + ampersand",
  !/[<>"']/.test(escaped) && escaped.includes("&lt;img") && escaped.includes("&amp;") && escaped.includes("&#39;"),
  escaped);

// Provider picking (Rabby wins even when MetaMask is also injected)
const mm = { isMetaMask: true, tag: "mm" };
const rabby = { isRabby: true, isMetaMask: true, tag: "rabby" };
check("pickProvider returns null with no provider", Core.pickProvider(null) === null && Core.pickProvider(undefined) === null);
check("pickProvider prefers Rabby among providers[]", Core.pickProvider({ providers: [mm, rabby], isMetaMask: true }).tag === "rabby");
check("pickProvider handles single injected Rabby", Core.pickProvider({ isRabby: true }).isRabby === true);
check("pickProvider falls back to MetaMask", Core.pickProvider({ providers: [mm] }).tag === "mm");
check("providerLabel names Rabby", Core.providerLabel(rabby) === "Rabby" && Core.providerLabel(mm) === "MetaMask");

// ClobAuth EIP-712 payload
const td = Core.clobAuthTypedData("0xabc0000000000000000000000000000000000001", 1798541264, 0);
check("ClobAuth domain name/version/chainId",
  td.domain.name === "ClobAuthDomain" && td.domain.version === "1" && td.domain.chainId === 137);
check("ClobAuth primaryType + field order",
  td.primaryType === "ClobAuth" &&
  td.types.ClobAuth.map(f => f.name + ":" + f.type).join(",") === "address:address,timestamp:string,nonce:uint256,message:string");
check("ClobAuth message shape",
  td.message.address === "0xabc0000000000000000000000000000000000001" &&
  td.message.timestamp === "1798541264" && td.message.nonce === 0 &&
  td.message.message === "This message attests that I control the given wallet");
// Browser wallets hash via eth-sig-util: a missing EIP712Domain becomes an EMPTY domain type,
// producing a signature the CLOB rejects with 401 "Invalid L1 Request headers".
check("ClobAuth declares EIP712Domain explicitly for wallet-side hashing",
  Array.isArray(td.types.EIP712Domain) &&
  td.types.EIP712Domain.map(f => f.name + ":" + f.type).join(",") === "name:string,version:string,chainId:uint256");

// normalizePosition — independent fixture, hand-computed expectations
const posRow = {
  token_id: "tok-1", condition_id: "0xcond1", title: "Will X happen?", outcome: "No",
  current_size: 100, avg_price: 0.40, current_price: 0.55,
  entry_cost_usdc: 40, current_value: 55, unrealized_pnl: 15, percent_pnl: 37.5,
  status: "OPEN", redeemable: false, end_date: "2027-01-01", event_slug: "will-x", slug: "will-x-happen",
};
const p = Core.normalizePosition(posRow);
check("normalizePosition maps fields",
  p.tokenId === "tok-1" && p.conditionId === "0xcond1" && p.outcome === "NO" &&
  p.title === "Will X happen?" && p.eventSlug === "will-x" && p.endDate === "2027-01-01");
check("normalizePosition keeps API pnl/cost",
  near(p.cost, 40) && near(p.value, 55) && near(p.pnl, 15) && near(p.pnlPct, 37.5));
const derived = Core.normalizePosition({ token_id: "tok-2", current_size: 10, avg_price: 0.2, current_price: 0.5 });
check("normalizePosition derives cost/value/pnl when API fields missing",
  near(derived.cost, 2) && near(derived.value, 5) && near(derived.pnl, 3) && near(derived.pnlPct, 150));
const redeem = Core.normalizePosition({ token_id: "t", status: "REDEEMABLE", redeemable: true, current_size: 50, avg_price: 0.3, current_price: 0 });
check("normalizePosition marks redeemable", redeem.redeemable === true && redeem.status === "REDEEMABLE");

// applyPrice — live midpoint recompute
const live = Core.applyPrice(p, 0.60);
check("applyPrice recomputes value/pnl/pct from size × price",
  near(live.value, 60) && near(live.pnl, 20) && near(live.pnlPct, 50) && live.cost === p.cost && live.cur === 0.60);
check("applyPrice ignores NaN / null", Core.applyPrice(p, null) === p && Core.applyPrice(p, NaN) === p);
const zeroCost = Core.applyPrice({ ...p, cost: 0, size: 10 }, 0.5);
check("applyPrice handles zero cost basis without NaN", zeroCost.pnlPct === 0 && near(zeroCost.value, 5));

// summarize — totals across the display set
const s = Core.summarize([
  { value: 55, cost: 40, pnl: 15, redeemable: false },
  { value: 50, cost: 100, pnl: -50, redeemable: true },
]);
check("summarize totals value/cost/pnl/count/redeemable",
  near(s.value, 105) && near(s.cost, 140) && near(s.pnl, -35) && near(s.pnlPct, -25) && s.count === 2 && s.redeemable === 1);

// normalizeOrder — remaining / value / metadata fill
const ord = Core.normalizeOrder({
  id: "0xord", status: "live", side: "buy", original_size: "100", size_matched: "25",
  price: "0.42", outcome: "", market: "0xcond", asset_id: "tok-1", created_at: "1798500000000",
  expiration: "0", order_type: "GTC", signer_address: "0xsigner",
}, { title: "Will X happen?", outcome: "Yes", slug: "will-x-happen" });
check("normalizeOrder computes remaining + value",
  near(ord.remaining, 75) && near(ord.value, 31.5) && near(ord.original, 100) && near(ord.matched, 25));
check("normalizeOrder uppercases + fills market info",
  ord.side === "BUY" && ord.status === "LIVE" && ord.outcome === "YES" &&
  ord.title === "Will X happen?" && ord.slug === "will-x-happen" && ord.signer === "0xsigner");
const overMatched = Core.normalizeOrder({ original_size: "10", size_matched: "12", price: "0.5" });
check("normalizeOrder clamps remaining at 0", overMatched.remaining === 0 && overMatched.value === 0);

// L2 message + HMAC vector
check("l2Message = timestamp + METHOD + path (no query, no body)",
  Core.l2Message(1798541264, "get", "/data/orders") === "1798541264GET/data/orders");
check("l2Message appends exact body for writes",
  Core.l2Message(123, "post", "/order", '{"a":1}') === "123POST/order{\"a\":1}");
const SECRET = "dGVzdC1zZWNyZXQ="; // base64url("test-secret")
const decoded = Core.b64UrlDecode(SECRET);
check("b64UrlDecode round-trips through b64UrlEncode (padding preserved)",
  Buffer.from(decoded).toString("utf8") === "test-secret" && Core.b64UrlEncode(decoded) === SECRET);

(async () => {
  const msg = Core.l2Message(1798541264, "GET", "/data/orders");
  const got = await Core.hmacSign(SECRET, msg);
  const expected = crypto.createHmac("sha256", Buffer.from("test-secret"))
    .update(msg).digest("base64").replace(/\+/g, "-").replace(/\//g, "_");
  check("hmacSign matches Node crypto reference (urlsafe base64 with padding)",
    got === expected && got === "uCSmKo2nNFUMLRh1ykvXgs_41OL0oJ047eO_btw2jtw=", got);
  const gotWallet = await Core.hmacSign(SECRET, Core.l2Message(1798541264, "GET", "/data/wallet-open-orders"));
  check("hmacSign matches second endpoint vector",
    gotWallet === "GUYdzrbxg2zOxcEOgx2hm8l1AaVFXks46f6hhnT2O4M=", gotWallet);

  // Time formatting helpers
  check("fmtDateTime handles '0' as em dash", Core.fmtDateTime("0") === "—" && Core.fmtDateTime(null) === "—");
  check("orderTime parses ms, seconds and ISO",
    Core.orderTime("1798541264000") === 1798541264000 &&
    Core.orderTime(1798541264) === 1798541264000 &&
    Core.orderTime("2026-12-29T00:00:00Z") === Date.parse("2026-12-29T00:00:00Z"));

  // display formatters
  check("usd / signedUsd / cents / pctStr",
    Core.usd(-1.5) === "-$1.50" && Core.usd(23350.663) === "$23350.66" &&
    Core.signedUsd(6) === "+$6.00" && Core.signedUsd(-212.9937) === "-$212.99" &&
    Core.cents(0.9215) === "92.2¢" && Core.cents(0.07) === "7.0¢" &&
    Core.pctStr(12.34) === "+12.3%" && Core.pctStr(-3.7) === "-3.7%");

  /* ------------------------------------------------------------------ *
   * Tier 1b — static checks on markup + wiring
   * ------------------------------------------------------------------ */
  console.log("\n== Static markup / wiring ==");
  const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/);
  const js = scriptMatch ? scriptMatch[1] : "";
  const markup = html.split("<script>")[0];
  const staticIds = new Set([...markup.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));

  check("required portfolio ids exist in markup",
    ["walletBar", "portfolioGrid", "ordersContainer", "orderMode", "currentValue",
     "portfolioPnl", "positionCount", "pfRefreshBtn", "pfAlert", "pfLastUpdated"]
      .every(id => staticIds.has(id)));
  check("wallet connect button present", /id="pfConnectBtn"/.test(markup) && /onclick="connectRabby\(\)"/.test(markup));

  // Every literal getElementById must resolve to markup or a known runtime id.
  const runtimeIds = new Set(["pfEnableOrdersBtn", "manualWalletInput"]);
  const getIds = [...new Set([...js.matchAll(/getElementById\(\s*['"]([^'"]+)['"]\s*\)/g)].map(m => m[1]))]
    .filter(id => !id.endsWith("' + name") && !id.includes("+"));
  const unresolved = getIds.filter(id => !staticIds.has(id) && !runtimeIds.has(id));
  check("all getElementById ids resolve", unresolved.length === 0, unresolved.join(",") || getIds.length + " ids");
  const tabIds = ["tab-portfolio", "tab-scanner", "content-portfolio", "content-scanner"];
  check("tab ids exist for switchTab", tabIds.every(id => staticIds.has(id)));

  check("old static POSITIONS demo array removed", !/const POSITIONS\s*=\s*\[/.test(js) && !/LIVE_PRICES/.test(js));
  check("uses Data API v2 positions + gamma public-profiles",
    /data-api\.polymarket\.com\/v2/.test(js) && /\/public-profiles\?address=/.test(js));
  check("uses CLOB auth derive-api-key + api-key",
    /\/auth\/derive-api-key/.test(js) && /\/auth\/api-key/.test(js));
  check("reads both order endpoints + user WS stream",
    /\/data\/wallet-open-orders/.test(js) && /\/data\/orders/.test(js) &&
    /wss:\/\/ws-subscriptions-clob\.polymarket\.com\/ws\/user/.test(js));
  check("only asks wallet to sign: no sendTransaction / personal_sign / private key",
    /eth_signTypedData_v4/.test(js) && !/eth_sendTransaction/.test(js) &&
    !/personal_sign/.test(js) && !/privateKey|private_key|mnemonic/i.test(js));
  check("no hardcoded wallet addresses in shipped page", !/0x[a-fA-F0-9]{40}/.test(html));
  check("no external script tags", !/<script[^>]+src=/.test(html));
  check("inline favicon shipped (prevents /favicon.ico 404)", /rel="icon"[^>]*href="data:/.test(html));
  check("CORE markers survive inside the script", js.indexOf(START) >= 0 && js.indexOf(END) >= 0);
  check("exposes window.PM test hook", /window\.PM\s*=\s*\{/.test(js) && /Core,\s*state:\s*W/.test(js));
  check("boot calls initPortfolio()", /^\s*initPortfolio\(\);/m.test(js));
  check("sessionStorage scoped key for CLOB creds", /CREDS_PREFIX\s*=\s*'pm_clob_creds_'/.test(js));
  check("no undefined placeholder ids in templates",
    !/id="undefined"|id="NaN"/.test(html));

  console.log("\n" + (fail === 0 ? "\x1b[32mGREEN\x1b[0m" : "\x1b[31mRED\x1b[0m") +
    ` — ${pass} passed, ${fail} failed`);
  if (fail) { for (const f of failures) console.log("  - " + f); process.exit(1); }
})();
