# ShowUp

ShowUp turns a no-show into a paid empty chair. Customers lock a small Fiber
hold-invoice deposit when they book, get it released when the shop confirms
check-in, and forfeit it on a confirmed no-show (or a dispute resolved for the shop).

中文：ShowUp 把爽约变成「空椅子也有人买单」——客人预约时用 Fiber hold
invoice 锁小额押金，店家确认签到后释放，确认爽约或争议裁决店家胜诉时才赔给店家。

> **Status, stated up front:** the booking state machine, authenticated server
> API and demo flow in this repo are real and tested (37 tests). A two-node
> Pudge testnet hold-invoice spike was run on 2026-12-15: 1h/16h holds ended
> `Failed` and released far later than nominal expiry, 24h/48h holds were
> still `Inflight` at last read (2026-12-18) — so instant auto-release on
> expiry is **not claimed** anywhere below. Public hosting and a demo video
> are submission steps in progress and are not claimed as live here.

## Run the demo

Requires Node.js 18 or newer. There are no dependencies to install.

```sh
npm test    # 37 tests
npm start   # demo page on http://127.0.0.1:4173
```

The demo page runs the real booking state machine (lock → arrival proof with
the in-shop code → check-in release, early cancel, dispute, or
shop-confirmed no-show settlement) through the authenticated server API on a
labelled demo adapter, with a demo clock so the full flow can be tried in
seconds. On loopback with nothing preset, the server mints ephemeral role
tokens for the page and prints the base shop code (the full per-booking code
is base plus a random suffix, visible only in shop/operator views). Warning:
if you preset role tokens or `SHOWUP_SHOP_CODE` in loopback demo mode, those
real values are served unauthenticated by `GET /api/demo-tokens` and printed
in the startup log — never preset real credentials for the loopback demo.
The preimage is generated and held server-side and never reaches the browser.

This build serves **one booking at a time**, in every mode, with fixed values
(shop "Fade Room", service "Haircut", deposit 20 CKB, a slot about 24 hours
out at 10:00 server-local time). An operator `reset` creates a fresh booking
only when no live invoice exists; a locked or unpaid created invoice must be
closed out first (`cancel-open`, settlement or release). On testnet/devnet
(`Fibt`/`Fibd`) and in demo mode the 20 CKB has no USD value and none is
claimed; on mainnet (`Fibb`) it is real money — this README does not quote a
USD equivalent, check the current price before enabling mainnet.
Multi-shop / multi-booking tenancy and per-person identity are not built or
claimed: authentication is shared role tokens, and anyone holding a role
token can act as that role.

## How it works (live flow)

In demo mode the same steps run against `DemoFiberAdapter` and `demo-pay`
instead of a shop node and the customer's wallet; everything else is shared.

1. Operator `reset` creates the booking and a random server-side preimage.
   When the customer calls `lock`, ShowUp asks the shop's Fiber node for a
   **hold invoice** carrying only `payment_hash = sha256(preimage)`
   (`hash_algorithm: sha256`).
2. The customer pays the invoice address from their own wallet. The server
   never pays on the customer's behalf — there is no customer-node endpoint,
   and setting `SHOWUP_CUSTOMER_RPC` or `SHOWUP_CUSTOMER_RPC_TOKEN` is
   rejected at startup. The server verifies `Received` via `get_invoice`
   (hash, amount and status must match or it fails closed) before locking.
   There is no background poller: if the customer never calls `confirm-lock`,
   the next `GET /api/state`, `arrive`, `checkin`, `dispute`,
   `confirm-noshow` or `settle` call locks the booking from that `Received`
   evidence. Funds are then locked in the network: the shop cannot take them
   and the customer cannot claw them back.
3. Check-in (shop confirmation) calls `cancel_invoice` and releases the
   deposit. Arrival proof is timestamped (window opens 30 minutes before the
   slot, closes at grace end), needs the per-booking in-shop code (visible
   only in shop/operator views, never to the customer), and blocks direct
   no-show settlement if the shop refuses to confirm — it does not block a
   dispute resolved for the shop.
4. The shop confirms a no-show after the grace period; only then does the
   operator (the preimage holder) call `settle_invoice`, revealing the
   preimage and paying the shop. The shop alone cannot settle.
5. If the operator goes silent, expiry is designed to auto-release the
   deposit to the customer rather than trap funds. This repo has no expiry
   scheduler — `expire`/`reconcile` are operator actions — so that release
   depends entirely on live node invoice/TLC expiry semantics, whose exact
   hold bound is still being verified on Pudge. It is a design claim, not a
   measured one, and the booking state needs a later operator
   `expire`/`reconcile` to line up with the node.

Trust model, stated plainly: whoever holds the preimage decides release vs
settlement. ShowUp holds it server-side under public rules; the shop does not
see it before settlement (settling reveals it to the shop node). When a state
file is configured, the preimage, archived preimages and shop code sit in it
as plaintext JSON protected only by 0600 file permissions. We do not claim
trustlessness.

## Configuration

Demo mode on loopback needs no configuration. Live mode, and any
non-loopback bind, refuse to start until the required values below are set —
there is no silent fallback to demo credentials.

| Variable | Required when | Meaning |
|---|---|---|
| `SHOWUP_MODE` | optional (`demo` default) | `demo` or `live` |
| `HOST` / `PORT` | optional | Bind address / port (default `127.0.0.1:4173`) |
| `SHOWUP_SHOP_TOKEN` | live or non-loopback | Shop role token |
| `SHOWUP_CUSTOMER_TOKEN` | live or non-loopback | Customer role token |
| `SHOWUP_OPERATOR_TOKEN` | live or non-loopback | Operator role token |
| `SHOWUP_SHOP_CODE` | live or non-loopback | Base in-shop code; each booking gets a random suffix |
| `SHOWUP_STATE_FILE` | live or non-loopback | State file path (atomic write, mode 0600, must live outside the static root, parent directory must already exist and be writable) so the preimage survives restarts |
| `SHOWUP_SHOP_RPC` | live | Shop FNN RPC endpoint; remote endpoints must be HTTPS |
| `SHOWUP_SHOP_RPC_TOKEN` | live + remote RPC | Auth token for the shop RPC endpoint |
| `SHOWUP_CURRENCY` | optional (`Fibt` default) | `Fibt` (testnet), `Fibd` (devnet), or `Fibb` (mainnet) |
| `SHOWUP_ALLOW_MAINNET` | `Fibb` only | Must be `1` to confirm real-money mainnet use |
| `SHOWUP_TLS_TERMINATED` | non-loopback | Must be `1`, asserting a TLS proxy terminates in front |

Whenever role tokens or the shop code are set — in any mode, including
loopback demo — they are validated: each token 20+ chars, all three mutually
distinct, shop code 8+ chars. `SHOWUP_CUSTOMER_RPC` and
`SHOWUP_CUSTOMER_RPC_TOKEN` are rejected if set at all.

Example live start (testnet, behind a TLS proxy; create the state directory
first, e.g. `mkdir -p /var/lib/showup`):

```sh
SHOWUP_MODE=live \
SHOWUP_SHOP_RPC=https://your-shop-node.example/rpc \
SHOWUP_SHOP_RPC_TOKEN=... \
SHOWUP_SHOP_TOKEN=... SHOWUP_CUSTOMER_TOKEN=... SHOWUP_OPERATOR_TOKEN=... \
SHOWUP_SHOP_CODE=... SHOWUP_STATE_FILE=/var/lib/showup/state.json \
HOST=0.0.0.0 SHOWUP_TLS_TERMINATED=1 \
npm start
```

## API

All actions are `POST /api/<action>` with `Authorization: Bearer <role
token>`; `GET /api/state` returns the caller's role-scoped view.
`GET /api/demo-tokens` exists only for the loopback demo page.

| Role | Actions |
|---|---|
| customer | `lock`, `demo-pay` (demo mode only), `arrive`, `cancel`, `dispute` |
| shop | `checkin`, `confirm-noshow`, `cancel-open` |
| operator | `reset`, `settle`, `resolve`, `expire`, `release-arrival`, `reconcile` |
| any role | `confirm-lock` |

## Real vs demo

- **Real today:** booking state machine with role/time guards behind shared
  role-token authentication (shop/customer/operator; no per-person identity
  binding), server-side preimage custody — atomic 0600 state persistence with
  rollback on persist failure when `SHOWUP_STATE_FILE` is configured (required
  in live/non-loopback; the default loopback demo keeps state in memory only
  and does not survive restarts) — per-booking arrival code with progressive
  wrong-guess delay (the delay itself never locks out the correct code; the
  per-role rate limit and arrival window still apply), dispute pause and
  resolution, grace/expiry rules, no-show calculator, demo/live adapter
  boundary with node-reply verification (hash, amount and status must match
  or it fails closed; currency, hash algorithm and expiry are verified when
  the node returns them), 37 tests.
- **Demo today:** payment execution uses `DemoFiberAdapter` with a real
  SHA-256 payment hash and the same Open → Received → Cancelled/Paid invoice
  transitions. The page labels this and its demo clock.
- **Live path (wired, unverified until the FNN spike):** the server API drives
  `LiveFiberAdapter` JSON-RPC `new_invoice` / `get_invoice` /
  `cancel_invoice` / `settle_invoice`, with hex-encoded amounts in shannons,
  `0x`-prefixed hashes and expiry in seconds, per the Fiber docs. Remote RPC
  endpoints require HTTPS plus an auth token. Mainnet (`Fibb`) additionally
  requires `SHOWUP_ALLOW_MAINNET=1`.
- **Not claimed:** instant auto-release on hold expiry (the Pudge spike
  showed late release), mainnet payment, hosted deployment or demo video
  until their links are published in the submission, multi-shop/multi-booking
  tenancy. Those are stated limits, not hidden mocks.

## Layout

- `src/core.js` — deposit rules and state machine (no I/O)
- `src/fiber-adapter.js` — demo adapter + live FNN RPC adapter
- `src/index.html` — demo page (shop/customer/operator flow + calculator)
- `src/server.js` — authenticated booking API + static demo server, state persistence
- `test/core.test.js` — state machine, calculator and adapter tests
- `docs/SUBMISSION-EN-ZH.md` — submission draft (English with Chinese对照)

## License

MIT — see `LICENSE`.
