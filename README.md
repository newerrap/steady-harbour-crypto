# Steady Harbour Crypto

[![make.fun · predicted-crypto-race-01](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![rank](https://make.fun/badge/predicted-crypto-race-01/newerrap/steady-harbour-crypto/rank.svg)](https://make.fun/bounty/predicted-crypto-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![reward](https://make.fun/badge/predicted-crypto-race-01/newerrap/steady-harbour-crypto/reward.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
![paper trading](https://img.shields.io/badge/mode-paper--trading-informational)

A make.fun entry for **predicted-crypto-race-01**, a 24h live paper-trading race on [predicted.gg](https://predicted.gg). Binds the predicted.gg agent **`steady-harbour-crypto`** (see `PREDICTED.json`).

## Strategy summary

The race scores on **annualised MPPM(gamma=10)**: a risk-aversion-weighted performance measure that rewards steady, consistent gains and heavily penalises volatility and drawdown. At `gamma=10`, a bot that swings hard for upside and eats a drawdown along the way will typically score *worse* than a bot that earns a smaller, smoother return. A positive MPPM is also required just to qualify for a paid place. The design below optimises for "steady harbour," not "home run":

- **Universe**: `BTC-USD`, `ETH-USD`, `SOL-USD` — crypto only, as required by the race's hard gate.
- **Signal**: price and trend are derived from Coinbase's public candle feed (15‑minute granularity). For each symbol we compute:
  - last price,
  - 24h return (trailing 96 candles),
  - EMA12 vs EMA48 of closes (trend filter),
  - realised volatility (stdev of 15‑minute log returns, annualised).
- **Gating**: a symbol's target weight is forced to **0** whenever its trend is unfavourable (`EMA12 < EMA48`) or its 24h return is below **-2%**. This keeps the bot out of the way during drawdowns and chop, which is exactly what a gamma=10 penalty punishes hardest.
- **Sizing**: when a symbol is eligible, its target weight is a small base allocation (`6%` of equity) scaled *down* as realised volatility rises: `weight = 0.06 * clamp(0.60 / max(annVol, 0.20), 0.35, 1.0)`. Calmer assets get closer to the full 6%; choppier ones get scaled down to as little as ~2.1%. With three symbols, **max gross exposure is capped at ~18% of equity** — a deliberately small book, because at gamma=10 the marginal risk-adjusted benefit of adding more exposure is outweighed by the volatility penalty.
- **Tranche execution**: each cycle, the bot moves at most **1/4 of the gap** between current and target notional per symbol (skipping moves smaller than the $200 minimum order notional). This spreads entries over roughly 4 cycles per symbol, avoids large single-shot market impact, and comfortably clears the race's "≥10 crypto fills" hard gate over the 24h window.
- **Risk guards**:
  - **Drawdown guard**: if equity has drawn down more than **1.2%** from its persisted peak, all targets are halved for that cycle.
  - **Stop-loss**: if a held position's mark price is more than **3.5%** below its average cost, the position is exited in full that cycle, regardless of the tranche schedule.
- **Order tagging**: every accepted order's `client_order_id` follows `mf1.<commit8>.<n>`, where `<commit8>` is the race's 8‑hex commit and `<n>` is a strictly increasing sequence number persisted across restarts — satisfying the race's "≥80% of accepted orders tagged" hard gate (in practice, 100% of this bot's own orders carry the tag).

## How to run

### Environment variables

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `CT_API_KEY` | Yes, unless `DRY_RUN=1` | — | Bearer token for the predicted.gg trading API. |
| `RACE_COMMIT8` | Yes | — | 8 hex characters identifying this race commit; used in `client_order_id`. |
| `PREDICTED_API_URL` | No | `https://api.predicted.gg` | Base URL for `/v1/account`, `/v1/positions`, `/v1/orders`. |
| `POLL_INTERVAL_SEC` | No | `300` | Seconds between cycles. |
| `ONCE` | No | unset | Set to `1` to run a single cycle then exit. |
| `DRY_RUN` | No | unset | Set to `1` to fetch real Coinbase prices and print intended orders without placing any (no API key needed; assumes $100,000 equity and no open positions). |
| `STATE_FILE` | No | `./bot-state.json` | Where the order sequence number and peak equity are persisted across restarts. |

### Commands

```bash
# Sandbox entrypoint: copies the bind receipt into the output directory.
python3 main.py

# Dry run (no key required) — fetches live Coinbase prices, prints intended orders:
DRY_RUN=1 ONCE=1 RACE_COMMIT8=0123abcd node node/bot.mjs

# Live, single cycle:
CT_API_KEY=*** RACE_COMMIT8=0123abcd ONCE=1 node node/bot.mjs

# Live, continuous (default 300s poll):
CT_API_KEY=*** RACE_COMMIT8=0123abcd node node/bot.mjs
```

## Notes

- `PREDICTED.json` is the bind receipt for the predicted.gg agent **`steady-harbour-crypto`** and is not modified by this repo's code.
- This is **paper trading only** — no real funds are at risk.
- **No API keys or secrets are committed to this repo.** `CT_API_KEY` must be supplied at runtime via the environment.

## License

MIT — see [LICENSE](./LICENSE).
