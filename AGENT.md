# AGENT.md — predicted-crypto-02

Entry for make.fun `predicted-crypto-race-02`: a live crypto paper-trading
bot on predicted.gg, ranked by MPPM (gamma = 10), paid only above par.

- `main.ts` is the offline sandbox entrypoint; it only copies
  `PREDICTED.json` to `/output/PREDICTED.json`. No secrets, no network.
- `node/bot.mjs` trades live from the entrant's machine: Binance public
  klines for signals, predicted.gg `GET /v1/account`, `GET /v1/positions`,
  `POST /v1/orders` (`asset_class: "crypto"`, `time_in_force: "gtc"`).
  Every order is tagged `mf1.<commit8>.<n>`; the counter persists in
  `BOT_STATE_FILE` (outside the repo) and is saved before each submission.
- `node/bind.mjs` places the far-below-touch resting limit carrying the
  `mf1:<40-char base32>` bind nonce and writes the signed receipt to
  `PREDICTED.json`. It refuses to overwrite a real receipt without `FORCE=1`.
- Keys come from env only (`CT_API_KEY`, `RACE_COMMIT8`); never commit them.
- Strategy invariants: long-only spot, per-symbol cap <= 12% of equity,
  total target exposure <= 25%, hard + trailing stops, laddered entries.
  Do not raise exposure to chase return — gamma = 10 punishes variance.
- Verify changes offline with `node node/selftest.mjs` before running live.
