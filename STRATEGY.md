# Strategy — BTC Ledger trend bot

## Competition

"BTC Ledger: Trade 14 Assets, Keep the Most BTC" — the bot trades ETH, SOL and
RAY quoted in BTC on 15-minute candles, starting from 1 BTC, 0.3% fee per
trade, fills at the next candle's open. Score = `floor(final BTC × (1 − worst
drawdown))`. At least one filled trade is required to rank. The final window
(Dec 11–14) is unknowable, so the bot is built to generalise: it follows
trends, never chases a single candle, and defends the drawdown side of the
score as hard as the gains side.

## Decision rules (per asset, independent state)

**Entry (long only, no shorts exist in the protocol).** Buy 30% of modelled
total holdings when all of these hold:

1. **Trend:** fast EMA (6 candles) above slow EMA (24 candles) on closes.
2. **Momentum confirmation:** close at least 1% above the close 8 candles ago.
   This is the filter that does most of the work: without it the bot churns
   on every EMA wiggle (43 trades, score 0.92T on practice); with it the bot
   trades 10–11 times and scores 1.03T.
3. **Volatility filter:** skip the buy when the candle's (high−low)/close is
   above the 95th percentile of the last ~48 ranges. High/low are widened
   ratios, used only as a relative whipsaw guard, never as prices.
4. **Sizing caps:** at most 2 concurrent positions; committed exposure
   (positions at latest closes + buys waiting to fill) capped at ~60% of
   modelled holdings; the buy's spend must fit the BTC balance after
   reserving buys already waiting to fill.
5. **Late window:** no new buys in the final 6 steps — a late entry has no
   time to pay for its 0.3% fee before the forced closing sale.

**Exits.** Sell 100% of the position when either fires:

- **Trend reversal:** fast EMA crosses back below slow EMA.
- **Trailing stop:** close falls 5% below the highest close since entry.

**Drawdown guard (modelled equity).** The bot tracks its own BTC balance,
positions and pending orders with the ledger's exact fill arithmetic (buys
fill at the next candle's open, sells likewise; an order whose asset has no
candle at the next step was rejected). It marks every position at its latest
close and tracks the running equity peak. If modelled equity falls below
peak × 0.97, it liquidates all positions (sell 100% per asset as lines
arrive) and pauses new entries until equity recovers above peak × 0.995 or
24 steps pass — at which point the peak is rebased to current equity so the
guard re-arms from the new level instead of re-tripping forever. This guard
never fired on the practice window; it is insurance for a sharp reversal in
the final window, not a fitted parameter.

## Fill / equity model

- A buy decided on line *t* fills at the next candle's open: spend is
  reserved at decision time, the BTC balance falls and the quantity
  (`floor(afterFee(spend) × 10¹² / open)`) appears only when the asset's
  next line arrives at exactly *t* + 15 min. If that line is later, the
  order was rejected (`no_candle`) and nothing changes.
- A sell of 100% closes the whole position at the next open, fee 0.3%.
- Total holdings E = BTC balance + every position at its latest close;
  pending buys still count as BTC (the balance falls only at the fill), so
  the bot's E matches the ledger's exactly.
- Missing candles and rejected orders are handled by the same pending
  resolution: a pending order that cannot fill is dropped, freeing its
  reservation.

## Determinism and safety

Pure function of the input lines: no randomness, no clock, no network, no
file reads. All price and money math is `BigInt`; EMAs use scaled integers
(`×10⁶`). Malformed lines are answered `hold`; nothing is written to stderr;
the bot exits cleanly at EOF. One JSON answer per input line, in lockstep.

## Practice validation (local simulator, exact ledger semantics)

Verified against the kit grader: the simulator reproduces the momentum
baseline's official grade-local result to the pBTC (score 620,892,344,722;
final 787,967,223,127; 440 trades).

| Window | This bot | Momentum baseline |
|---|---|---|
| Dec 1–2.5 (first half, tuning) | score 983,013,283,572 (5 trades) | 757,463,466,560 (223 trades) |
| Dec 2.5–4 (second half, validation) | score 1,035,480,747,152 (4 trades) | 816,143,969,421 (216 trades) |
| Full practice (Dec 1–4), `grade-local` | **score 1,028,427,488,916**; final 1,043,112,592,947 pBTC; worst drawdown 14,078 ppm (1.41%); 10 trades (ETH 0, SOL 1, RAY 9); 0 rejected; fees 10,873,577,459 pBTC | score 620,892,344,722; final 787,967,223,127 pBTC; worst drawdown 212,032 ppm (21.2%); 440 trades; fees 232,407,921,365 pBTC |

Two consecutive `grade-local` runs print identical `result_sha256`
(`5667c68e6891ac339dbad5ac0546b649070bedeaa980c4da88a23f1dc3376227`), and
the local simulator reproduces the official grade to the pBTC on all three
windows. The bot beats momentum by +30% on the first half, +27% on the
second half, and +66% on the full practice window, while paying ~21× less in
fees.

Regime behaviour: the first half was flat (ETH +0.06%, SOL −0.88%, RAY
+0.39% vs BTC) — the bot lost only ~0.7% while momentum lost 24%. The
second half was a strong uptrend (+8–9%) — the bot captured most of it at
60% max exposure. On a time-reversed (falling) practice window the bot makes
zero trades and keeps exactly 1 BTC (score 1,000,000,000,000, drawdown 0),
while momentum scores 827B and buy-and-hold ETH 818B. On a rally-then-crash
synthetic (uptrend half followed by its own reversal) it scores 1.024T with
a 1.4% worst drawdown.

Known limitation: when signals fire for all three assets on the same step,
the exposure cap admits them in line order (ETH, SOL, RAY), not by momentum
strength — the protocol answers each line before the next is seen, so a
cross-asset ranking within one step is not possible in lockstep. In practice
this never bound: at most two signals ever fired on one step in the practice
window.

## Parameters

| Parameter | Value |
|---|---|
| Fast / slow EMA | 6 / 24 candles |
| Momentum lookback / minimum | 8 candles / +100 bps |
| Buy size | 30% of modelled holdings |
| Trailing stop | 5% below entry high |
| Drawdown guard / resume / pause | 0.97 / 0.995 / 24 steps |
| Volatility filter | range above 95th pct of last 48 |
| Max positions / max exposure | 2 / ~60% |
| No new buys | final 6 steps |
