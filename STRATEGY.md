# BTC Ledger: trend-filtered trend rider

A trading bot that starts with 1 BTC of paper money and trades ETH, SOL and RAY
against BTC on 15-minute candles, for make.fun's "BTC Ledger: Trade 3 Assets, Keep
the Most BTC" bounty ($50 in USDC). It only rides an asset while its slow trend is
rising, sizes 33% of total holdings per asset, and exits on a trailing stop or a
hard stop — because the score is final BTC times (1 − worst drawdown), a win kept
is worth more than a win given back. See STRATEGY.md for the full rules.

## How it decides

- **Entry:** buy up to 33% of total holdings when the candle's close sits above the
  asset's 96-close (~24h) EMA *and* that EMA has risen over the last 24 closes
  (6h). Both must hold, so falling markets and flat bounces stay in BTC. The buy
  is sized to the money that is actually there: never more than the BTC balance
  less the buys still waiting to fill, and never below the 20% minimum trade —
  entries land on different steps as each asset's trend turns, so a fixed 33%
  could ask for more BTC than is left once the earlier entries have appreciated.
  The bot tracks its own balance and positions in exact integers, the way the
  replay counts them, so every buy it sends is fillable.
- **Exit:** sell 100% when the close falls 5% below the highest close since
  entry (trailing stop) or 4% below the entry fill price (hard stop). After an
  exit the asset cools down for 8 steps (2h) before it may be entered again.
- **Deterministic:** no network, no wall clock, no randomness — the same candles
  always give the same decisions.

## Practice result (kit practice window, 2026-12-01 → 2026-12-04)

| Bot | Score | Final BTC | Worst drawdown | Trades |
| --- | --- | --- | --- | --- |
| This bot | 1.0544 | 1.0809 | 2.45% | 3 |
| Momentum baseline | 0.6209 | 0.7880 | 21.20% | 440 |
| Hold (no trades) | 1.0000 | 1.0000 | 0.00% | 0 |

The momentum baseline churns itself to pieces on this window (440 trades, 0.3%
fee each way); this bot makes three entries and holds them, beating the baseline
by a wide margin while keeping drawdown shallow. It was also checked on the
practice window run backwards (a downtrend proxy) and on each half separately:
it stays near 0.99 in the downtrend instead of riding the market down, because
the entry filter blocks entries while the slow trend falls.

## Run it

```sh
node main.ts
```

It reads candle lines on stdin and writes one decision line per candle on
stdout, per the `agent-fun/btc-ledger/v1` protocol. Node 22 or later.
