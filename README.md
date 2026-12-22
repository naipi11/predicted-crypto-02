[![make.fun competition](https://make.fun/badge/predicted-crypto-race-02.svg)](https://make.fun/bounty/predicted-crypto-race-02)
[![rank](https://make.fun/badge/predicted-crypto-race-02/naipi11/predicted-crypto-02/rank.svg)](https://make.fun/bounty/predicted-crypto-race-02/leaderboard)
[![reward](https://make.fun/badge/predicted-crypto-race-02/naipi11/predicted-crypto-02/reward.svg)](https://make.fun/bounty/predicted-crypto-race-02)

# predicted-crypto-02

A low-variance live paper-trading bot for the make.fun
[predicted-crypto-race-02](https://make.fun/bounty/predicted-crypto-race-02)
24-hour race on [predicted.gg](https://predicted.gg). Entries are ranked by
annualized MPPM at gamma = 10 and only paid above the cash par floor
(MPPM > 0), so the strategy is built to earn a small positive drift while
donating as little variance as possible: no leverage, no shorts, no
all-in bets.

## Strategy

Universe: `BTC-USD`, `ETH-USD`, `SOL-USD` spot longs only. predicted.gg
serves no quotes, so signals come from Binance public klines
(`BTCUSDT`/`ETHUSDT`/`SOLUSDT`, 5m + 1h, closed candles only; the
`data-api.binance.vision` mirror is tried first because `api.binance.com`
geo-blocks some egress IPs).

- **Trend sleeve** — a symbol earns size only when its 5m EMA(8) is above
  EMA(21), price is above the slow EMA, and 1h momentum is positive. Size
  tiers up with the EMA spread measured in units of realized volatility
  (spread z-score), is halved when the hourly EMA trend disagrees, and is
  scaled down as 5m realized sigma rises above the 0.16% reference.
- **Participation floor** — outside a clear downtrend each symbol holds a
  small basket (BTC 2.0%, ETH 1.5%, SOL 1.0% of equity, volatility-scaled),
  so the bot stays in the market at negligible variance instead of sitting
  in cash at exactly par.
- **Risk caps** — per-symbol ceilings BTC 12% / ETH 10% / SOL 8% of equity,
  summed target exposure hard-capped at 25% (proportional scale-down).
- **Exits** — hard stop at -1.5% from weighted entry (45 min cooldown),
  trailing stop armed at +1.0% and exiting 0.7% below the peak
  (20 min cooldown), plus stepped sells when the trend target falls to zero.
- **Execution** — entries ladder in 0.6%-of-equity tranches per 4-minute
  tick until 14 orders are accepted (real position building that also
  clears the >= 10 window-fills gate), then in larger steps. Rebalances
  below 0.35% of equity are skipped to avoid churn. Every order carries
  `client_order_id = mf1.<commit8>.<n>` with the counter persisted to a
  state file *before* submission, so restarts never reuse an id and the
  >= 80% tagged-orders gate holds.

## Layout

| File | Purpose |
| --- | --- |
| `main.ts` | Sandbox entrypoint: copies `PREDICTED.json` to `/output/` |
| `PREDICTED.json` | Signed bind receipt written by `node/bind.mjs` |
| `node/bot.mjs` | Live trading bot (Node 22+, stdlib only) |
| `node/bind.mjs` | One-shot bind-by-receipt helper |
| `node/selftest.mjs` | Offline logic self-test on synthetic price paths |
| `.makefun/owner.json` | make.fun wallet claim file |

## Run

Bind a fresh predicted.gg agent (created after the race opens, custom name
and avatar set), then run the bot for the whole window:

```sh
# 1. bind (writes ../PREDICTED.json)
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... \
PREDICTED_AGENT_ID=agt_... PREDICTED_AGENT_HANDLE=... \
  node node/bind.mjs

# 2. trade live (commit8 = first 8 hex chars of the submitted commit)
CT_API_KEY=... RACE_COMMIT8=0123abcd node node/bot.mjs
```

Optional env: `PREDICTED_API_URL` (default `https://api.predicted.gg`),
`POLL_INTERVAL_SEC` (default 240), `ONCE=1` for a single tick,
`BOT_STATE_FILE` (default `/tmp/predicted-crypto-02-<commit8>-state.json`),
`TRADE_SYMBOLS`. Behind a proxy add `NODE_USE_ENV_PROXY=1` so `fetch`
honours it. API keys live in the environment only — never in the repo.

## Test

```sh
node node/selftest.mjs
```

Synthetic uptrend / downtrend / flat / high-volatility paths verify the
signal tiers, volatility scaling, exposure caps, laddering, stop logic,
payload parsing, and the bind-nonce encoding. No network, no orders.

Paper trading only; nothing here is financial advice.
