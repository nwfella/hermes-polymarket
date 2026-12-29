#!/usr/bin/env node
/*
 * browser_check.js — real-browser gate for the Polymarket Hub portfolio tab.
 *
 * Zero dependencies: serves the repo on a loopback port, launches headless
 * Chrome and drives it over the DevTools Protocol using Node's built-in fetch
 * and WebSocket. Injects a mock Rabby provider (a real EOA with a Polymarket
 * profile), exercises the live Data API / Gamma / CLOB market endpoints for
 * real, and mocks only the authenticated CLOB endpoints + user-stream socket
 * (which need a wallet signature a headless run cannot produce).
 *
 *   node scripts/browser_check.js
 *   node scripts/browser_check.js --shots=<dir>     # keep PNG screenshots
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const { spawn } = require("child_process");

const argv = process.argv.slice(2);
const SHOT_DIR = (() => {
  const hit = argv.find(a => a.startsWith("--shots="));
  return hit ? path.resolve(hit.slice(8)) : null;
})();

const ROOT = path.resolve(__dirname, "..");
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ------------------------------------------------------------------ *
 * Real fixtures used by the gate
 * ------------------------------------------------------------------ */
const EOA = "0xbe5ba588ab7173b34efc0706b881794951014293";        // real EOA with a Polymarket profile
const PROXY = "0x16cbe223607a6513ae76d1e3751c78e4eabc2704";      // profile proxyWallet ("MRF")
const CLOB_SECRET = "dGVzdC1zZWNyZXQ=";                          // base64url("test-secret")
const CONTRACT_MARKET = "0x024a229b9821173f518a73ec26f6a5b4e9000300000000000000000000000000";
const CONTRACT_MARKET_SLUG = "epl-sun-cry-2026-12-20-sun";

/* ------------------------------------------------------------------ *
 * Static server (loopback origin — file:// sends Origin: null)
 * ------------------------------------------------------------------ */
function serve() {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      let rel = u.pathname === "/" ? "/index.html" : decodeURIComponent(u.pathname);
      const file = path.join(ROOT, rel);
      if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404); res.end("not found"); return;
      }
      const ext = path.extname(file);
      const ct = ext === ".html" ? "text/html; charset=utf-8"
        : ext === ".js" ? "text/javascript; charset=utf-8"
        : ext === ".json" ? "application/json" : "application/octet-stream";
      res.writeHead(200, { "Content-Type": ct });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

/* ------------------------------------------------------------------ *
 * Chrome discovery + CDP
 * ------------------------------------------------------------------ */
function findChrome() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const home = os.homedir();
  const candidates = [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    path.join(home, "AppData/Local/Google/Chrome/Application/chrome.exe"),
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  for (const tools of [path.join(home, "AppData/Local/hermes/tools"), path.join(home, ".hermes/tools")]) {
    if (!fs.existsSync(tools)) continue;
    for (const d of fs.readdirSync(tools)) {
      if (!d.startsWith("chromium")) continue;
      candidates.push(
        path.join(tools, d, "chrome-win64/chrome.exe"),
        path.join(tools, d, "chrome-linux/chrome"),
        path.join(tools, d, "chrome-mac/Chromium.app/Contents/MacOS/Chromium")
      );
    }
  }
  return candidates.find(c => fs.existsSync(c)) || null;
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = [];
    ws.addEventListener("message", ev => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data)); } catch (e) { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      } else if (msg.method) {
        for (const l of this.listeners) l(msg);
      }
    });
  }
  on(fn) { this.listeners.push(fn); }
  send(method, params) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error("CDP timeout: " + method)); }
      }, 45000);
    });
  }
  async eval(expression, awaitPromise) {
    const r = await this.send("Runtime.evaluate", {
      expression, returnByValue: true, awaitPromise: !!awaitPromise, userGesture: true,
    });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error((d.exception && d.exception.description) || d.text);
    }
    return r.result.value;
  }
}

async function launch(url) {
  const chrome = findChrome();
  if (!chrome) throw new Error("no Chrome/Chromium found — set CHROME_PATH");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "pm-gate-"));
  const child = spawn(chrome, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--disable-extensions", "--disable-background-networking", "--hide-scrollbars",
    "--force-device-scale-factor=1", "--window-size=1280,1000",
    "--user-data-dir=" + profile, "--remote-debugging-port=0", "about:blank",
  ], { stdio: "ignore" });

  const close = async () => {
    try { child.kill(); } catch (e) {}
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {}
  };

  try {
    let port = null;
    for (let i = 0; i < 200 && !port; i++) {
      try {
        const raw = fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n");
        if (raw[0] && /^\d+$/.test(raw[0].trim())) port = parseInt(raw[0].trim(), 10);
      } catch (e) {}
      if (!port) await sleep(100);
    }
    if (!port) throw new Error("Chrome never wrote DevToolsActivePort");

    let target = null;
    for (let i = 0; i < 100 && !target; i++) {
      try {
        const list = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
        target = list.find(t => t.type === "page" && t.webSocketDebuggerUrl) || null;
      } catch (e) {}
      if (!target) await sleep(120);
    }
    if (!target) throw new Error("no page target on the CDP port");

    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.addEventListener("open", res, { once: true });
      ws.addEventListener("error", () => rej(new Error("could not open the CDP socket")), { once: true });
    });
    const cdp = new CDP(ws);
    return { cdp, ws, close, profile };
  } catch (e) {
    await close();
    throw e;
  }
}

/* ------------------------------------------------------------------ *
 * Injected page scripts (mock Rabby + mocked authenticated CLOB)
 * ------------------------------------------------------------------ */
const PROVIDER_SCRIPT = `
(function () {
  window.__errs = [];
  window.addEventListener('error', function (e) { window.__errs.push(String(e.message)); });
  window.addEventListener('unhandledrejection', function (e) { window.__errs.push(String(e.reason)); });
  var ACCOUNT = '${EOA}';
  var listeners = {};
  var provider = {
    isRabby: true,
    request: function (args) {
      var method = args.method, params = args.params;
      window.__reqLog = window.__reqLog || [];
      window.__reqLog.push(method);
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return Promise.resolve([ACCOUNT]);
      if (method === 'eth_chainId') return Promise.resolve('0x89');
      if (method === 'wallet_switchEthereumChain') return Promise.resolve(null);
      if (method === 'eth_signTypedData_v4') {
        window.__lastTypedData = JSON.parse(params[1]);
        return Promise.resolve('0x' + 'ab'.repeat(65));
      }
      return Promise.reject(new Error('unsupported ' + method));
    },
    on: function (ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
    removeListener: function () {},
    __emit: function (ev, val) { (listeners[ev] || []).forEach(function (f) { f(val); }); }
  };
  Object.defineProperty(window, 'ethereum', { value: provider, configurable: true, writable: true });
})();
`;

const ORDERS_SCRIPT = `
(function () {
  window.__orderReqs = [];
  window.__wsList = [];
  var realFetch = window.fetch.bind(window);
  var SECRET = '${CLOB_SECRET}';
  var CREDS = { apiKey: 'test-api-key', secret: SECRET, passphrase: 'test-pass' };
  var ORDERS = [
    { id: '0xord1', status: 'LIVE', owner: 'test-api-key', maker_address: '${PROXY}',
      market: '${CONTRACT_MARKET}',
      asset_id: '1035611234148738607904148271337742199048523186128035680120392447726133968896',
      side: 'BUY', original_size: '100', size_matched: '25', price: '0.42', outcome: 'Yes',
      expiration: '0', order_type: 'GTC', created_at: String(Date.now() - 3600e3) },
    { id: '0xord2', status: 'LIVE', owner: 'test-api-key', maker_address: '${PROXY}',
      market: '${CONTRACT_MARKET}',
      asset_id: '1035611234148738607904148271337742199048523186128035680120392447726133968897',
      side: 'SELL', original_size: '50', size_matched: '0', price: '0.58', outcome: 'No',
      expiration: '0', order_type: 'GTC', created_at: String(Date.now() - 7200e3) }
  ];
  window.__ordersFixture = ORDERS;
  window.fetch = function (url, opts) {
    var u = String(url);
    if (u.indexOf('/auth/derive-api-key') >= 0) {
      return Promise.resolve(new Response(JSON.stringify(CREDS), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    if (u.indexOf('/auth/api-key') >= 0) {
      return Promise.resolve(new Response(JSON.stringify(CREDS), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    if (u.indexOf('/data/wallet-open-orders') >= 0) {
      window.__orderReqs.push({ url: u, headers: opts && opts.headers });
      return Promise.resolve(new Response(JSON.stringify({ error: 'no deposit wallet' }), { status: 403, headers: { 'Content-Type': 'application/json' } }));
    }
    if (u.indexOf('/data/orders') >= 0) {
      window.__orderReqs.push({ url: u, headers: opts && opts.headers });
      var data = window.__ordersFixture || [];
      return Promise.resolve(new Response(JSON.stringify({ limit: 100, next_cursor: 'LTE=', count: data.length, data: data }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    return realFetch(url, opts);
  };
  function FakeWS(url) {
    this.url = url;
    this.readyState = 0;
    this.onopen = this.onmessage = this.onclose = this.onerror = null;
    window.__wsList.push(this);
    var self = this;
    setTimeout(function () { self.readyState = 1; if (self.onopen) self.onopen({}); }, 80);
  }
  FakeWS.prototype.send = function (d) { this.sent = d; };
  FakeWS.prototype.close = function () { this.readyState = 3; if (this.onclose) this.onclose({}); };
  window.WebSocket = FakeWS;
})();
`;

/* ------------------------------------------------------------------ *
 * Gate
 * ------------------------------------------------------------------ */
let pass = 0, fail = 0;
const failures = [];
function check(label, cond, detail) {
  if (cond) { pass++; console.log("  ok   " + label + (detail ? "  [" + detail + "]" : "")); }
  else { fail++; failures.push(label + (detail ? "  [" + detail + "]" : "")); console.log("  FAIL " + label + (detail ? "  [" + detail + "]" : "")); }
}
async function waitFor(fn, timeoutMs, label) {
  const t0 = Date.now();
  for (;;) {
    let v = false;
    try { v = await fn(); } catch (e) { v = false; }
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error("timed out waiting for " + label);
    await sleep(150);
  }
}
function hmacReference(ts, method, path) {
  return crypto.createHmac("sha256", Buffer.from("test-secret"))
    .update(String(ts) + method + path)
    .digest("base64").replace(/\+/g, "-").replace(/\//g, "_");
}

(async () => {
  const { server, port } = await serve();
  const pageUrl = "http://127.0.0.1:" + port + "/index.html?gate=1";
  let session = null;
  try {
    console.log("\n== Browser gate ==");
    session = await launch(pageUrl);
    const { cdp } = session;
    const errors = [];
    cdp.on(m => {
      if (m.method === "Runtime.exceptionThrown") {
        const d = m.params.exceptionDetails;
        errors.push((d.exception && d.exception.description) || d.text);
      }
      if (m.method === "Log.entryAdded" && m.params.entry.level === "error") {
        const entry = m.params.entry;
        // Delisted/illiquid tokens can 404 on /midpoint; the page catches and ignores those.
        if (/\/midpoint/.test(entry.url || "") || /midpoint/.test(entry.text || "")) return;
        errors.push(entry.text + (entry.url ? " @ " + entry.url : ""));
      }
      if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
        const text = (m.params.args || []).map(a => a.value || a.description || "").join(" ");
        if (/midpoint/.test(text)) return;
        errors.push("console.error: " + text);
      }
    });
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    await cdp.send("Page.enable");
    await cdp.send("Network.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: PROVIDER_SCRIPT });
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: ORDERS_SCRIPT });
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });

    const nav = async (url) => {
      await cdp.send("Page.navigate", { url });
      await waitFor(() => cdp.eval("document.readyState === 'complete' && !!window.PM && !!window.PM.state"), 25000, "page ready");
    };
    const shot = async (name) => {
      if (!SHOT_DIR) return;
      fs.mkdirSync(SHOT_DIR, { recursive: true });
      const r = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
      const f = path.join(SHOT_DIR, name);
      fs.writeFileSync(f, Buffer.from(r.data, "base64"));
      console.log("  shot " + f);
    };

    await nav(pageUrl);

    /* --- 1. disconnected state -------------------------------------- */
    const boot = await cdp.eval(`(() => ({
      title: document.title,
      walletTitle: (document.querySelector('.wallet-title') || {}).textContent || '',
      connectText: (document.getElementById('pfConnectBtn') || {}).textContent || '',
      empty: !!document.querySelector('#portfolioGrid .empty-state'),
      summary: Array.prototype.map.call(document.querySelectorAll('.summary-card .value'), e => e.textContent),
      orderMode: (document.getElementById('orderMode') || {}).textContent || '',
      ordersCta: (document.getElementById('ordersContainer') || {}).textContent || '',
      pnlEmpty: (document.getElementById('pnlEmpty') || {}).textContent || ''
    }))()`);
    check("page title", /Hermes Polymarket/.test(boot.title), boot.title);
    check("disconnected: connect Rabby CTA rendered", /Connect Rabby/.test(boot.connectText) && /Connect your Rabby wallet/i.test(boot.walletTitle));
    check("disconnected: empty positions state", boot.empty === true);
    check("disconnected: summary shows em dashes", boot.summary.every(t => t === "—"), boot.summary.join("|"));
    check("disconnected: orders off + CTA", /not connected/.test(boot.orderMode) && /Enable live orders/.test(boot.ordersCta));
    check("disconnected: PnL chart shows connect prompt", /Connect your wallet/.test(boot.pnlEmpty), boot.pnlEmpty);

    /* --- 2. connect Rabby + real positions ------------------------- */
    await cdp.eval("(() => { document.getElementById('pfConnectBtn').click(); return 'ok'; })()");
    await waitFor(() => cdp.eval("!!(window.PM.state.eoa && window.PM.state.positions.length > 0 && !window.PM.state.busyPos)"), 35000, "positions to load");
    await waitFor(() => cdp.eval("Object.keys(window.PM.state.prices).length > 0"), 25000, "live midpoint prices");

    const live = await cdp.eval(`(() => {
      const s = window.PM.state;
      const cards = Array.prototype.slice.call(document.querySelectorAll('#portfolioGrid .pos-card'));
      const first = cards[0];
      const rows = s.positions.map(p => s.prices[p.tokenId] != null ? PM.Core.applyPrice(p, s.prices[p.tokenId]) : p)
        .sort((a, b) => b.value - a.value);
      const expectedTopPrice = rows[0] ? (rows[0].cur * 100).toFixed(1) + '¢' : null;
      return {
        eoa: s.eoa, wallet: s.wallet, profile: s.profile && s.profile.name,
        walletTitle: ((document.querySelector('.wallet-title') || {}).textContent || '').replace(/\\s+/g, ' ').trim(),
        pills: Array.prototype.map.call(document.querySelectorAll('.addr-pill'), e => e.textContent.trim()),
        summary: Array.prototype.map.call(document.querySelectorAll('.summary-card .value'), e => e.textContent),
        subs: Array.prototype.map.call(document.querySelectorAll('.summary-card .sub'), e => e.textContent),
        count: (document.getElementById('positionCount') || {}).textContent,
        nCards: cards.length,
        nPositions: s.positions.length,
        showAllNote: !!Array.prototype.find.call(document.querySelectorAll('#portfolioGrid .empty-state'), e => /Showing the top/.test(e.textContent)),
        firstOutcome: first ? first.querySelector('.outcome-pill').textContent : '',
        firstTitle: first ? first.querySelector('.card-title').textContent.trim().slice(0, 50) : '',
        firstPnl: first ? first.querySelector('.pnl').textContent : '',
        firstPrice: first ? first.querySelectorAll('.price-value')[1].textContent : '',
        expectedTopPrice: expectedTopPrice,
        nPrices: Object.keys(s.prices).length,
        footer: (document.getElementById('pfLastUpdated') || {}).textContent || '',
        alert: (document.getElementById('pfAlert') || {}).textContent || '',
        enableBtn: !!document.getElementById('pfEnableOrdersBtn')
      };
    })()`);
    check("wallet connected to expected EOA", live.eoa === EOA, live.eoa);
    check("EOA resolved to Polymarket proxy wallet via gamma public-profiles", live.wallet === PROXY && live.profile === "MRF", live.wallet + " / " + live.profile);
    check("wallet bar shows Rabby + profile name", /Rabby connected/.test(live.walletTitle) && /MRF/.test(live.walletTitle), live.walletTitle);
    check("wallet pills show signer + polymarket wallet", live.pills.join(" ").includes("polymarket") && live.pills.join(" ").includes("0x16cb…2704"), live.pills.join(" | "));
    check("real positions fetched from Data API v2", live.nPositions >= 1 && live.count === String(live.nPositions), live.nPositions + " positions");
    check("portfolio value rendered", /^\$/.test(live.summary[0]) && parseFloat(live.summary[0].slice(1)) > 0, live.summary[0]);
    check("unrealized P&L rendered with sign", /^[+-]\$/.test(live.summary[1]), live.summary[1] + " / " + live.subs[1]);
    check("position cards capped at 60 with Show all note when larger", live.nCards === Math.min(60, live.nPositions) && live.showAllNote === (live.nPositions > 60), live.nCards + " cards");
    check("first card shows outcome, title, P&L", /^(YES|NO)$/.test(live.firstOutcome) && live.firstTitle.length > 0 && /[+-]\$/.test(live.firstPnl), live.firstOutcome + " · " + live.firstTitle);
    check("live CLOB midpoint applied to top card", live.firstPrice === live.expectedTopPrice, live.firstPrice + " vs " + live.expectedTopPrice);
    check("footer reports positions timestamp", /positions .*· wallet 0x16cb…2704/.test(live.footer), live.footer);
    check("no profile-mismatch alert", live.alert === "");
    check("Enable live orders button shown when no key", live.enableBtn === true);
    await shot("01-connected.png");

    /* --- 2b. PnL chart: real history + live tail + range switching --- */
    await waitFor(() => cdp.eval("!!(window.PM.state.pnlSeries['24H'] && window.PM.state.pnlSeries['24H'].points.length > 0 && window.PM.state.pnlAnchor)"), 30000, "PnL series 24H");
    await sleep(300);
    const pnl = await cdp.eval(`(() => {
      const s = window.PM.state;
      const c = document.getElementById('pnlCanvas');
      const ctx = c.getContext('2d');
      const img = ctx.getImageData(0, 0, c.width, c.height).data;
      let ink = 0;
      for (let i = 3; i < img.length; i += 16) if (img[i] > 10) ink++;
      const pts = window.PM.pnlWindowPoints();
      const geom = s.pnlGeom;
      const hoverIdx = geom && geom.coords.length > 3 ? 3 : 0;
      if (geom && geom.coords[hoverIdx]) {
        const r = c.getBoundingClientRect();
        c.dispatchEvent(new MouseEvent('mousemove', { clientX: r.left + geom.coords[hoverIdx][0], clientY: r.top + geom.coords[hoverIdx][1], bubbles: true }));
      }
      const tip = document.getElementById('pnlTip');
      return {
        range: s.pnlRange,
        n24: s.pnlSeries['24H'].points.length,
        nWin: pts.length,
        lastAgeSec: pts.length ? Math.floor(Date.now() / 1000) - pts[pts.length - 1].t : null,
        nowText: (document.getElementById('pnlNow') || {}).textContent || '',
        chgText: (document.getElementById('pnlChange') || {}).textContent || '',
        meta: (document.getElementById('pnlMeta') || {}).textContent || '',
        emptyHidden: document.getElementById('pnlEmpty').style.display === 'none',
        liveVisible: document.getElementById('pnlLiveState').style.display !== 'none',
        canvasW: c.width, canvasH: c.height, ink,
        tooltip: { shown: tip.style.display !== 'none', text: tip.textContent || '' },
        activeBtn: (function () { const a = document.querySelector('#pnlRanges .pnl-range.active'); return a && a.getAttribute('data-range'); })()
      };
    })()`);
    check("PnL chart loads real 24H history from Data API v2 /user-pnl",
      pnl.n24 >= 20 && pnl.range === "24H" && pnl.activeBtn === "24H", pnl.n24 + " points");
    check("PnL header shows signed live total + range change",
      /^[+-]\$/.test(pnl.nowText) && /24H/.test(pnl.chgText) && /Polymarket Data API/.test(pnl.meta),
      pnl.nowText + " · " + pnl.chgText);
    check("PnL canvas drew the line (non-blank) with a live tail point",
      pnl.ink > 200 && pnl.canvasW > 300 && pnl.lastAgeSec !== null && pnl.lastAgeSec <= 5 && pnl.emptyHidden && pnl.liveVisible,
      "ink=" + pnl.ink + " age=" + pnl.lastAgeSec + "s n=" + pnl.nWin);
    check("PnL hover tooltip shows a timestamped value",
      pnl.tooltip.shown && /[+-]\$/.test(pnl.tooltip.text), pnl.tooltip.text.replace(/\s+/g, " ").slice(0, 70));
    await shot("01b-pnl-chart.png");

    for (const spec of [["6H", 5, 0.2], ["7D", 100, 5], ["MAX", 100, 30]]) {
      const range = spec[0], minPts = spec[1], minDays = spec[2];
      await cdp.eval("PM.setPnlRange('" + range + "'); 'ok'");
      await waitFor(() => cdp.eval("!!(window.PM.state.pnlSeries['" + range + "'] && window.PM.state.pnlSeries['" + range + "'].points.length >= " + minPts + ")"), 30000, "PnL series " + range);
      const rng = await cdp.eval("(() => { const s = window.PM.state; const ser = s.pnlSeries['" + range + "']; const act = document.querySelector('#pnlRanges .pnl-range.active'); return { range: s.pnlRange, n: ser.points.length, active: act && act.getAttribute('data-range'), spanDays: (ser.points[ser.points.length - 1].t - ser.points[0].t) / 86400 }; })()");
      check("PnL range " + range + " fetches the matching window",
        rng.range === range && rng.active === range && rng.spanDays >= minDays,
        rng.n + " pts, " + rng.spanDays.toFixed(1) + "d");
    }

    await cdp.eval("PM.setPnlRange('1H'); 'ok'");
    await waitFor(() => cdp.eval("!!(window.PM.state.pnlSeries['1H'] && window.PM.state.pnlSeries['1H'].points.length >= 4)"), 30000, "PnL series 1H");
    await cdp.eval("PM.refreshPortfolio(); 'ok'");
    await waitFor(() => cdp.eval("window.PM.state.pnlLive.length >= 1"), 15000, "live PnL sample");
    const oneh = await cdp.eval(`(() => {
      const s = window.PM.state;
      const pts = window.PM.pnlWindowPoints();
      const now = Math.floor(Date.now() / 1000);
      return {
        n: pts.length, liveN: s.pnlLive.length,
        withinHour: pts.every(p => p.t >= now - 3600),
        hasLiveTail: pts.length > 0 && now - pts[pts.length - 1].t <= 5,
        stored: !!localStorage.getItem('pm_pnl_samples_${EOA.toLowerCase()}')
      };
    })()`);
    check("1H view slices the last hour and appends live samples",
      oneh.n >= 2 && oneh.withinHour && oneh.hasLiveTail && oneh.liveN >= 1,
      oneh.n + " pts / " + oneh.liveN + " live samples");
    check("live PnL samples persisted under signer-scoped localStorage key", oneh.stored === true);
    await cdp.eval("PM.setPnlRange('24H'); 'ok'");

    /* --- 3. enable live orders (mock L1/L2 endpoints) -------------- */
    await cdp.eval("(() => { document.getElementById('pfEnableOrdersBtn').click(); return 'ok'; })()");
    await waitFor(() => cdp.eval("!!(window.PM.state.creds && window.PM.state.orders.length === 2 && !window.PM.state.busyOrd)"), 20000, "orders to load");
    await waitFor(() => cdp.eval("window.PM.state.wsStatus === 'live'"), 5000, "order stream to attach");

    const ord = await cdp.eval(`(() => {
      const s = window.PM.state;
      const ws = window.__wsList[0];
      return {
        typed: window.__lastTypedData,
        orders: s.orders.map(o => ({ id: o.id, side: o.side, outcome: o.outcome, price: o.price, remaining: o.remaining, value: o.value, title: o.title, slug: o.slug })),
        rows: Array.prototype.map.call(document.querySelectorAll('.orders-table tbody tr'), tr => Array.prototype.map.call(tr.children, td => td.textContent.replace(/\\s+/g, ' ').trim())),
        mode: (document.getElementById('orderMode') || {}).textContent || '',
        summarySub: (document.getElementById('positionSub') || {}).textContent || '',
        sessionKeys: Object.keys(sessionStorage),
        localKeys: Object.keys(localStorage),
        wsUrl: ws && ws.url,
        wsSent: ws && ws.sent,
        orderReqs: window.__orderReqs.map(r => ({ url: r.url, headers: Object.assign({}, r.headers) })),
        linkHref: (document.querySelector('.orders-table .ord-title a') || {}).getAttribute ? document.querySelector('.orders-table .ord-title a').getAttribute('href') : null
      };
    })()`);
    check("ClobAuth typed data domain/primaryType",
      ord.typed && ord.typed.domain.name === "ClobAuthDomain" && ord.typed.domain.version === "1" && ord.typed.domain.chainId === 137 && ord.typed.primaryType === "ClobAuth");
    check("ClobAuth declares EIP712Domain matching the domain (wallet-side hashing)",
      ord.typed && Array.isArray(ord.typed.types.EIP712Domain) &&
      ord.typed.types.EIP712Domain.map(f => f.name + ":" + f.type).join(",") === "name:string,version:string,chainId:uint256");
    check("ClobAuth message fields",
      ord.typed && ord.typed.message.address === EOA && /^\d+$/.test(ord.typed.message.timestamp) &&
      ord.typed.message.nonce === 0 && ord.typed.message.message === "This message attests that I control the given wallet");
    check("orders normalized (remaining, value, outcome)",
      ord.orders.length === 2 && ord.orders[0].remaining === 75 && Math.abs(ord.orders[0].value - 31.5) < 1e-9 &&
      ord.orders[0].side === "BUY" && ord.orders[0].outcome === "YES" && ord.orders[1].side === "SELL" && ord.orders[1].outcome === "NO");
    check("market title resolved from real CLOB /markets", /Sunderland AFC/.test(ord.orders[0].title || ""), ord.orders[0].title);
    check("orders table rendered 2 rows", ord.rows.length === 2);
    check("BUY row shows price, filled progress, value, LIVE",
      /BUY/.test(ord.rows[0].join(" ")) && /42\.0¢/.test(ord.rows[0].join(" ")) && /75 of 100/.test(ord.rows[0].join(" ")) &&
      /25 matched/.test(ord.rows[0].join(" ")) && /\$31\.50/.test(ord.rows[0].join(" ")) && /LIVE/.test(ord.rows[0].join(" ")), ord.rows[0].join(" | "));
    check("order row links to market slug", /polymarket\.com\/market\/epl-sun-cry-2026-12-20-sun/.test(ord.linkHref || ""), ord.linkHref);
    check("order stream reported live", /live stream/.test(ord.mode), ord.mode);
    check("summary sub shows open order count", ord.summarySub === "2 open orders", ord.summarySub);
    check("CLOB creds stored in sessionStorage only",
      ord.sessionKeys.length === 1 && ord.sessionKeys[0] === "pm_clob_creds_" + EOA &&
      !ord.localKeys.some(k => k.indexOf("pm_clob_creds_") === 0), ord.localKeys.join(",") || "no creds in localStorage");
    check("WebSocket points at CLOB user stream", ord.wsUrl === "wss://ws-subscriptions-clob.polymarket.com/ws/user", ord.wsUrl || "none");
    let sent = null;
    try { sent = JSON.parse(ord.wsSent); } catch (e) {}
    check("WS subscription carries auth creds + type user",
      sent && sent.type === "user" && sent.auth && sent.auth.apiKey === "test-api-key" &&
      sent.auth.secret === CLOB_SECRET && sent.auth.passphrase === "test-pass");
    check("L2 requests carry POLY_ headers for both endpoints",
      ord.orderReqs.length >= 2 &&
      ord.orderReqs.every(r => r.headers.POLY_ADDRESS === EOA && r.headers.POLY_API_KEY === "test-api-key" && /^\d+$/.test(r.headers.POLY_TIMESTAMP)),
      ord.orderReqs.map(r => new URL(r.url).pathname).join(","));
    const hmacOk = ord.orderReqs.every(r => {
      const pathname = new URL(r.url).pathname;
      return r.headers.POLY_SIGNATURE === hmacReference(r.headers.POLY_TIMESTAMP, "GET", pathname);
    });
    check("L2 HMAC signatures match Node crypto reference", hmacOk,
      (ord.orderReqs[0] && ord.orderReqs[0].headers.POLY_SIGNATURE) || "");
    await shot("02-orders.png");

    /* --- 4. user-stream event triggers refresh --------------------- */
    const evt = await cdp.eval(`(async () => {
      const ws = window.__wsList[window.__wsList.length - 1];
      const before = window.__orderReqs.length;
      window.__ordersFixture = [{
        id: '0xord1', status: 'LIVE', owner: 'test-api-key', maker_address: '${PROXY}',
        market: '${CONTRACT_MARKET}',
        asset_id: '1035611234148738607904148271337742199048523186128035680120392447726133968896',
        side: 'BUY', original_size: '100', size_matched: '100', price: '0.42', outcome: 'Yes',
        expiration: '0', order_type: 'GTC', created_at: String(Date.now() - 3600e3)
      }];
      ws.onmessage({ data: JSON.stringify({ type: 'order', payload: { id: '0xord1' } }) });
      await new Promise(r => setTimeout(r, 1500));
      return {
        delta: window.__orderReqs.length - before,
        nOrders: window.PM.state.orders.length,
        remaining: window.PM.state.orders[0] && window.PM.state.orders[0].remaining,
        rows: document.querySelectorAll('.orders-table tbody tr').length,
        row0: (document.querySelector('.orders-table tbody tr') || {}).textContent.replace(/\\s+/g, ' ').trim() || ''
      };
    })()`, true);
    check("WS order event refetches orders", evt.delta >= 2, "requests +" + evt.delta);
    check("WS order event updates matched/remaining in UI",
      evt.nOrders === 1 && evt.remaining === 0 && evt.rows === 1 && /0 of 100/.test(evt.row0) && /100 matched/.test(evt.row0) && /\$0\.00/.test(evt.row0),
      evt.row0);

    /* --- 5. reload: auto-reconnect + session creds reused ---------- */
    await cdp.send("Page.reload", { ignoreCache: true });
    // After a reload the injected script re-seeds the 2-order fixture; what matters is that
    // the page reconnects and reloads orders using the cached session creds with no new signature.
    await waitFor(() => cdp.eval("!!(document.readyState === 'complete' && window.PM && window.PM.state.eoa && window.PM.state.orders.length === 2 && !window.PM.state.busyOrd)"), 35000, "auto-reconnect after reload");
    await waitFor(() => cdp.eval("window.PM.state.wsStatus === 'live'"), 5000, "order stream after reload");
    const reloaded = await cdp.eval(`(() => ({
      eoa: window.PM.state.eoa,
      wallet: window.PM.state.wallet,
      signedAgain: !!window.__lastTypedData,
      creds: !!window.PM.state.creds,
      rows: document.querySelectorAll('.orders-table tbody tr').length,
      mode: (document.getElementById('orderMode') || {}).textContent || ''
    }))()`);
    check("reload auto-reconnects from saved EOA", reloaded.eoa === EOA && reloaded.wallet === PROXY, reloaded.wallet);
    check("reload reuses session CLOB creds without new signature", reloaded.creds === true && reloaded.signedAgain === false && reloaded.rows === 2);
    check("order stream re-attached after reload", /live stream/.test(reloaded.mode), reloaded.mode);

    /* --- 6. forget key + manual override + disconnect -------------- */
    const forgot = await cdp.eval(`(async () => {
      const btn = Array.prototype.find.call(document.querySelectorAll('#walletBar button'), b => /Forget key/.test(b.textContent));
      if (btn) btn.click();
      await new Promise(r => setTimeout(r, 200));
      return {
        clicked: !!btn,
        creds: !!window.PM.state.creds,
        sessionKeys: Object.keys(sessionStorage),
        mode: (document.getElementById('orderMode') || {}).textContent || '',
        cta: (document.getElementById('ordersContainer') || {}).textContent || ''
      };
    })()`, true);
    check("Forget key clears creds + sessionStorage",
      forgot.clicked && forgot.creds === false && forgot.sessionKeys.length === 0 && /orders off/.test(forgot.mode), forgot.mode);
    check("orders section returns to enable CTA", /Enable live orders/.test(forgot.cta));

    const manual = await cdp.eval(`(async () => {
      const input = document.getElementById('manualWalletInput');
      input.value = 'not-an-address';
      applyManualWallet();
      const badAlert = (document.getElementById('pfAlert') || {}).textContent || '';
      input.value = '${PROXY}';
      applyManualWallet();
      const manualStored = localStorage.getItem('pm_manual_wallet_${EOA.toLowerCase()}');
      const walletAfter = window.PM.state.wallet;
      resetManualWallet();
      await new Promise(r => setTimeout(r, 150));
      return {
        badAlert: badAlert,
        manualStored: manualStored,
        walletAfter: walletAfter,
        afterResetKey: localStorage.getItem('pm_manual_wallet_${EOA.toLowerCase()}'),
        afterResetWallet: window.PM.state.wallet
      };
    })()`, true);
    check("manual wallet rejects invalid address", /valid 0x/.test(manual.badAlert), manual.badAlert.slice(0, 60));
    check("manual wallet override persists + resets",
      manual.manualStored === PROXY && manual.walletAfter === PROXY && manual.afterResetKey === null && manual.afterResetWallet === PROXY);

    const disc = await cdp.eval(`(() => {
      const btn = Array.prototype.find.call(document.querySelectorAll('#walletBar button'), b => /Disconnect/.test(b.textContent));
      if (btn) btn.click();
      return {
        clicked: !!btn,
        eoa: window.PM.state.eoa,
        lastEoa: localStorage.getItem('pm_last_eoa'),
        empty: !!document.querySelector('#portfolioGrid .empty-state'),
        summary: Array.prototype.map.call(document.querySelectorAll('.summary-card .value'), e => e.textContent),
        orders: (document.getElementById('ordersContainer') || {}).textContent || ''
      };
    })()`);
    check("disconnect resets wallet state + storage",
      disc.clicked && disc.eoa === null && disc.lastEoa === null && disc.empty === true &&
      disc.summary.every(t => t === "—") && /Connect your wallet/.test(disc.orders));

    /* --- 6b. scanner opportunities deep-link to the market --------- */
    const scan = await cdp.eval(`(() => {
      window.__opened = [];
      const realOpen = window.open;
      window.open = function (u, t, f) { window.__opened.push([u, t, f]); return null; };
      const host = document.getElementById('scannerResults');
      PM.renderScannerResults(host, [
        { question: 'Will BTC dip to $45,000 · Dec 30?', slug: 'btc-dip-45k-dec-30', volume: 12000, noP: 0.98, yesP: 0.02,
          playType: '💰 SCALP', playLabel: '💰 Scalp', badgeClass: 'badge-scalp', resolveStr: 'Dec 30', daysLeft: 1,
          isSafe: true, moveNeededPct: 30, safetyLabel: 'Needs -30.0% dump', safetyColor: '#4ade80',
          book: { returnPct: 2.04, totalCost: 490 }, spotPrice: 65000, asset: 'btc' },
        { question: 'Will ETH reach $10k?', slug: 'eth-reach-10k', volume: 5000, noP: 0.9, yesP: 0.1,
          playType: '🎯 ASYMMETRIC', playLabel: '🎯 Asymmetric', badgeClass: 'badge-asymmetric', resolveStr: 'Dec 31', daysLeft: 2,
          isSafe: true, moveNeededPct: 12, safetyLabel: 'Needs +12.0% pump', safetyColor: '#4ade80',
          spotPrice: 3200, asset: 'eth' }
      ], { btc: { usd: 65000 }, eth: { usd: 3200 } });
      const row = host.querySelector('tr.scan-row');
      const rowLink = host.querySelector('tr.scan-row a.scan-link');
      const card = host.querySelector('a.scan-card');
      if (row) row.click();
      window.open = realOpen;
      return {
        rowHref: row && row.getAttribute('data-href'),
        rowLinkHref: rowLink && rowLink.getAttribute('href'),
        rowTarget: rowLink && rowLink.getAttribute('target'),
        rowRel: rowLink && rowLink.getAttribute('rel'),
        cardHref: card && card.getAttribute('href'),
        cardTarget: card && card.getAttribute('target'),
        cardRel: card && card.getAttribute('rel'),
        opened: window.__opened,
        nRows: host.querySelectorAll('tr.scan-row').length,
        nCards: host.querySelectorAll('a.scan-card').length,
        openLabel: !!host.querySelector('.scan-open')
      };
    })()`);
    check("scanner scalp rows are clickable market deep links",
      scan.nRows === 1 && scan.rowHref === "https://polymarket.com/market/btc-dip-45k-dec-30" &&
      scan.rowLinkHref === scan.rowHref && scan.rowTarget === "_blank" && /noopener/.test(scan.rowRel || "") &&
      scan.opened.some(o => o[0] === scan.rowHref && o[1] === "_blank"), scan.rowLinkHref);
    check("scanner asymmetric cards are anchors to the market in a new tab",
      scan.nCards === 1 && scan.cardHref === "https://polymarket.com/market/eth-reach-10k" &&
      scan.cardTarget === "_blank" && /noopener/.test(scan.cardRel || "") && scan.openLabel,
      scan.cardHref);

    /* --- 7. responsive (390px) with real cards --------------------- */
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
    await sleep(200);
    await cdp.eval("(() => { document.getElementById('pfConnectBtn').click(); return 'ok'; })()");
    await waitFor(() => cdp.eval("!!(window.PM.state.eoa && window.PM.state.positions.length > 0 && !window.PM.state.busyPos)"), 35000, "positions after reconnect");

    const resp = await cdp.eval(`(() => {
      const cards = Array.prototype.slice.call(document.querySelectorAll('#portfolioGrid .pos-card'));
      const rects = cards.slice(0, 4).map(c => c.getBoundingClientRect());
      const wallet = document.querySelector('.wallet-card').getBoundingClientRect();
      const offenders = Array.prototype.slice.call(document.querySelectorAll('#content-portfolio *'))
        .filter(el => el.getClientRects().length > 0)
        .filter(el => { const r = el.getBoundingClientRect(); return r.right > window.innerWidth + 1; })
        .slice(0, 5).map(el => el.className || el.tagName);
      return {
        innerWidth: window.innerWidth,
        docScrollWidth: document.documentElement.scrollWidth,
        nCards: cards.length,
        cardRightMax: Math.max.apply(null, rects.map(r => r.right)),
        cardLeftMin: Math.min.apply(null, rects.map(r => r.left)),
        stacked: rects.length > 1 ? (Math.abs(rects[0].left - rects[1].left) < 2 && rects[1].top > rects[0].top) : true,
        walletRight: wallet.right,
        offenders: offenders
      };
    })()`);
    check("390px: emulated width applied", resp.innerWidth === 390, String(resp.innerWidth));
    check("390px: no horizontal page overflow", resp.docScrollWidth <= 391 && resp.offenders.length === 0,
      "scrollWidth " + resp.docScrollWidth + (resp.offenders.length ? " offenders " + resp.offenders.join(",") : ""));
    check("390px: cards fit and stack in one column",
      resp.nCards > 0 && resp.cardRightMax <= 391 && resp.cardLeftMin >= 0 && resp.stacked && resp.walletRight <= 391,
      "cards=" + resp.nCards + " maxRight=" + Math.round(resp.cardRightMax));
    await shot("03-mobile-390.png");

    /* --- 8. clean console + app error collector -------------------- */
    const pageErrs = await cdp.eval("window.__errs || []");
    check("no uncaught page errors (window error collector)", Array.isArray(pageErrs) && pageErrs.length === 0, (pageErrs || []).join(" | "));
    check("no CDP exceptions / console errors", errors.length === 0, errors.slice(0, 3).join(" | "));

    console.log("\n" + (fail === 0 ? "\x1b[32mGREEN\x1b[0m" : "\x1b[31mRED\x1b[0m") + " — " + pass + " passed, " + fail + " failed");
    if (fail) { for (const f of failures) console.log("  - " + f); process.exitCode = 1; }
  } catch (e) {
    console.log("\x1b[31mharness error:\x1b[0m " + (e && e.message ? e.message : e));
    if (session && session.cdp) {
      try {
        const errs = await session.cdp.eval("JSON.stringify(window.__errs || [])");
        console.log("page __errs: " + errs);
      } catch (e2) {}
    }
    process.exitCode = 1;
  } finally {
    if (session) await session.close();
    server.close();
    setTimeout(() => process.exit(process.exitCode || 0), 200);
  }
})();
