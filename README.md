# Polymarket Hub — Portfolio Tracker + Opportunity Scanner

A live browser dashboard for tracking your real Polymarket positions and open orders, and scanning for scalp & asymmetric betting opportunities across BTC, ETH, and SOL daily/weekly markets.

## Live Demo

👉 **https://nwfella.github.io/hermes-polymarket**

Open directly in any browser. No install required.

## Features

### 📊 Portfolio Tab — Rabby wallet, live positions, live orders
- **Connect Rabby** (EIP-1193): asks only for your public address — no transactions, no approvals, no private keys. Any injected EVM wallet works (MetaMask is a fallback); Rabby is preferred when present.
- **Automatic Polymarket wallet resolution**: your signer EOA is mapped to the Polymarket account wallet (proxy / Safe / deposit wallet) via Gamma `public-profiles`. Prefer a different wallet? Paste its address under *"Using a different Polymarket wallet address?"* — stored locally per signer.
- **Live positions** from Polymarket Data API v2 (`/v2/positions`): size, average entry, current price, cost basis, value, unrealized P&L, redeemable/mergeable status, resolution date, and a link to the market.
- **Real-time marks**: open positions are repriced from the CLOB `/midpoint` endpoint every 5 seconds; positions themselves refresh every 15 seconds and on incoming trade events.
- **Live open orders**: click **Enable live orders** and sign one free, gasless `ClobAuth` message. The page derives CLOB API credentials (kept in `sessionStorage`, cleared on disconnect or tab close) and streams your open orders over the authenticated CLOB user WebSocket, with 5-second polling as fallback. Shows market, side, outcome, limit price, filled/remaining size, order value, timestamp, and expiry/status.
- **Reconnect-safe**: reloading auto-reconnects from the saved signer address and reuses the tab's session credentials without asking for another signature.
- Caps the grid at the top 60 positions by value with a **Show all** button for very large books.

### 🔍 Opportunity Scanner
- **Scalp Plays** — Buy "No" on near-certain markets (0.1–2% return, near-zero risk, resolves in 1–2 days)
- **Asymmetric Plays** — Buy "Yes" on undervalued markets (5–20x upside if you're right)
- Live BTC/ETH/SOL spot prices from CoinGecko
- Safety analysis: calculates the price move needed to invalidate your bet
- Orderbook depth check (CLI only)

### 🤖 Daily Cron (Hermes Agent)
- Auto-scans Polymarket every morning at 7:00 AM PT
- Delivers a ranked briefing of the day's best plays

## Quick Start (Local)

```bash
# Serve the dashboard (any static server works; an http origin avoids Origin: null)
python -m http.server 8088
# open http://127.0.0.1:8088/

# Or run the CLI scanner
python3 scanner.py --brief
```

### CLI Scanner Options

```bash
python3 scanner.py                    # Full scan with details
python3 scanner.py --brief            # Compact table format
python3 scanner.py --top 3            # Show top 3 plays
```

## How Portfolio Reading Works

1. **Connect** — `eth_requestAccounts` returns your signer EOA. Nothing is signed or sent.
2. **Resolve account** — `gamma-api.polymarket.com/public-profiles?address=<eoa>` returns the Polymarket account wallet (`proxyWallet`) and display name. Positions live on that wallet, not the signer.
3. **Positions** — `data-api.polymarket.com/v2/positions?user=<wallet>` (cursor-paginated, `status=OPEN` includes redeemable winners/losers). Open tokens with a live quote are marked every 5s via `clob.polymarket.com/midpoint`.
4. **Orders (optional)** — **Enable live orders** asks the wallet to sign EIP-712 `ClobAuth` for `ClobAuthDomain` (chain 137). The signature is exchanged at `clob.polymarket.com/auth/derive-api-key` (or `/auth/api-key`) for CLOB API credentials. Requests to `/data/wallet-open-orders` and `/data/orders` are signed with L2 HMAC-SHA256 headers. Updates stream from `wss://ws-subscriptions-clob.polymarket.com/ws/user` and fall back to polling every 5s.

Security notes:
- The page is read-only: it never calls `eth_sendTransaction` or `personal_sign`, never requests a private key or seed phrase, and never touches token approvals.
- CLOB API credentials live only in `sessionStorage` for the current tab and are removed by **Forget key**, **Disconnect**, or closing the tab.
- The site is static (GitHub Pages); no server ever sees your address or credentials.

## Gates

```bash
node scripts/verify_app.js      # 58 offline checks: Core helpers, HMAC vectors, static wiring
node scripts/browser_check.js   # 47 real-browser checks via headless Chrome/CDP
```

`scripts/browser_check.js` serves the repo on a loopback port, injects a mock Rabby provider (a real EOA with a Polymarket profile), exercises the live Data API / Gamma / CLOB market endpoints, and mocks only the signature-gated CLOB auth/order endpoints plus the user-stream socket. Pass `--shots=<dir>` to keep PNG screenshots.

## Data Sources

- **Polymarket Data API v2** — wallet positions and P&L (`data-api.polymarket.com/v2`)
- **Polymarket Gamma API** — market discovery and EOA → account-wallet profiles
- **Polymarket CLOB API** — real-time prices, orderbooks, authenticated open orders, user stream
- **CoinGecko API** — BTC/ETH/SOL spot prices

## Repo Structure

```
├── index.html              # Full browser dashboard (Portfolio + Scanner)
├── scanner.py              # CLI scanner for terminal / cron jobs
├── refresh_markets.py      # Regenerates the baked scanner market list
├── scripts/
│   ├── verify_app.js       # Offline tier-1/static gate
│   └── browser_check.js    # Headless Chrome/CDP gate
└── README.md
```

## License

MIT — do whatever you want with it.
