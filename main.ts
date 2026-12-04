// BTC Ledger trend bot: per-asset EMA crossover (fast 6 / slow 24) + momentum
// confirmation (close vs close 8 candles ago, +100 bps), trailing stop 5%,
// 3% modelled-equity drawdown guard with 24-step pause, 30% sizing, at most
// 2 concurrent positions, ~60% max exposure, no buys in the final 6 steps.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   - In: one closed 15-minute candle per line, quoted in BTC, keys in order:
//       {"asset":"ETH","t":<close, ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//     Prices are decimal integer strings in pBTC per whole unit; volume is "0".
//     Lines arrive per step in the order ETH, SOL, RAY; a missing candle = no line.
//   - Out: exactly one decision per input line: {"action":"hold"} |
//     {"action":"buy","pct":N} | {"action":"sell","pct":N} (N whole, 20..100).
//   - Read lines until end of input, then exit.
//
// Deterministic: a pure function of the input lines. No randomness, no clock,
// no network, no file reads. All price/money math in BigInt; EMAs in scaled
// integers. Malformed lines are answered hold; nothing is ever written to stderr.

const STEP_MS = 15 * 60_000;
const TOTAL_STEPS = 288; // the window's step count (rules)
const START_PBTC = 1_000_000_000_000n;
const QTY_PER_UNIT = 1_000_000_000_000n;
const FEE_BPS = 30n;
const BPS = 10_000n;
const SCALE = 1_000_000n; // EMA fixed-point scale

// Tuned parameters (first half of practice only; validated on the second half).
const FAST = 6; // fast EMA period (candles)
const SLOW = 24; // slow EMA period (candles)
const MOM_N = 8; // momentum lookback (candles)
const MOM_MIN_BPS = 100; // entry needs close >= close[MOM_N] * 1.01
const BUY_PCT = 30; // % of modelled total holdings per entry
const TRAIL_BPS = 500; // trailing stop: sell if close < entry-high * 0.95
const DD_GUARD_BPS = 9700; // liquidate all + pause if equity < peak * 0.97
const DD_RESUME_BPS = 9950; // resume early if equity recovers above peak * 0.995
const DD_PAUSE_STEPS = 24; // ... or after 24 steps
const VOL_PCTILE = 95; // skip buys when range is above the 95th percentile
const VOL_MIN_HIST = 12; // ... of recent ranges (needs this much history first)
const LATE_STEPS = 6; // no new buys in the final 6 steps
const MAX_POS = 2; // at most 2 concurrent positions
const MAX_EXPOSURE_BPS = 6000; // cap committed exposure at ~60% of holdings

const HOLD = { action: 'hold' } as const;
const ORDER = ['ETH', 'SOL', 'RAY'] as const;
type Asset = (typeof ORDER)[number];
const IDX: Record<string, number> = { ETH: 0, SOL: 1, RAY: 2 };

const afterFee = (x: bigint): bigint => (x * (BPS - FEE_BPS)) / BPS;
const value = (qty: bigint, price: bigint): bigint => (qty * price) / QTY_PER_UNIT;

interface Pending { side: 'buy' | 'sell'; amount: bigint; step: number }

const st = {
  firstT: null as number | null,
  btc: START_PBTC,
  qty: { ETH: 0n, SOL: 0n, RAY: 0n } as Record<Asset, bigint>,
  latest: {} as Record<string, bigint>,
  pending: {} as Record<string, Pending | undefined>,
  emaF: {} as Record<string, bigint>,
  emaS: {} as Record<string, bigint>,
  closes: {} as Record<string, Map<number, bigint>>,
  ranges: {} as Record<string, bigint[]>,
  highSinceEntry: {} as Record<string, bigint | undefined>,
  peakE: START_PBTC,
  paused: false,
  pauseStep: -1,
};

function equity(): bigint {
  let e = st.btc;
  for (const a of ORDER) if (st.qty[a] > 0n) e += value(st.qty[a], st.latest[a]);
  return e;
}

function reservedBuys(): bigint {
  let s = 0n;
  for (const a of ORDER) {
    const p = st.pending[a];
    if (p && p.side === 'buy') s += p.amount;
  }
  return s;
}

function positions(): number {
  let n = 0;
  for (const a of ORDER) {
    if (st.qty[a] > 0n) n++;
    else if (st.pending[a] && st.pending[a]!.side === 'buy') n++;
  }
  return n;
}

function exposureBps(E: bigint): bigint {
  let v = 0n;
  for (const a of ORDER) if (st.qty[a] > 0n) v += value(st.qty[a], st.latest[a]);
  v += reservedBuys();
  return E === 0n ? 0n : (v * 10000n) / E;
}

// Resolve orders waiting to fill, given a new line (step s, asset, its open).
// An order decided on step p fills at this asset's next candle open (step p+1).
// If the asset has no candle at step p+1 the order was rejected (no_candle):
// that is known once a later asset's line of step p+1 arrives (lines come in
// universe order), or once any line of a later step arrives.
function resolvePending(s: number, asset: string, open: bigint): void {
  for (const a of ORDER) {
    const pd = st.pending[a];
    if (!pd) continue;
    if (s > pd.step + 1) { delete st.pending[a]; continue; }
    if (s === pd.step + 1) {
      if (a === asset) {
        if (pd.side === 'buy') {
          const q = (afterFee(pd.amount) * QTY_PER_UNIT) / open;
          if (q > 0n) {
            st.btc -= pd.amount;
            st.qty[a] += q;
            st.highSinceEntry[a] = st.latest[a];
          }
        } else {
          const gross = value(pd.amount, open);
          st.btc += afterFee(gross);
          st.qty[a] -= pd.amount;
          if (st.qty[a] === 0n) delete st.highSinceEntry[a];
        }
        delete st.pending[a];
      } else if (IDX[asset] > IDX[a]) {
        delete st.pending[a];
      }
    }
  }
}

// Record a 100% sell of this asset's whole position, to fill at the next open.
function sellAll(a: Asset, s: number): { action: 'sell'; pct: 100 } {
  st.pending[a] = { side: 'sell', amount: st.qty[a], step: s };
  return { action: 'sell', pct: 100 };
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; high?: unknown; low?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, high, low, close } = c;
  if (
    typeof asset !== 'string' || (asset !== 'ETH' && asset !== 'SOL' && asset !== 'RAY') ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' || typeof high !== 'string' || typeof low !== 'string' || typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(high) ||
    !/^[0-9]{1,20}$/.test(low) || !/^[0-9]{1,20}$/.test(close)
  ) return HOLD;
  const a = asset as Asset;
  const tt = t as number;
  const o = BigInt(open);
  const h = BigInt(high);
  const l = BigInt(low);
  const k = BigInt(close);
  if (st.firstT === null) st.firstT = tt;
  const s = Math.floor((tt - st.firstT) / STEP_MS);

  resolvePending(s, a, o);
  st.latest[a] = k;

  // EMA update (scaled integers): ema = (2*close + (N-1)*ema) / (N+1).
  const cS = k * SCALE;
  if (st.emaF[a] === undefined) { st.emaF[a] = cS; st.emaS[a] = cS; }
  else {
    st.emaF[a] = (2n * cS + BigInt(FAST - 1) * st.emaF[a]) / BigInt(FAST + 1);
    st.emaS[a] = (2n * cS + BigInt(SLOW - 1) * st.emaS[a]) / BigInt(SLOW + 1);
  }
  // Close history by step (for the momentum lookback).
  if (!st.closes[a]) st.closes[a] = new Map<number, bigint>();
  st.closes[a].set(s, k);
  if (st.closes[a].size > 64) {
    let oldest = Infinity;
    for (const key of st.closes[a].keys()) if (key < oldest) oldest = key;
    st.closes[a].delete(oldest);
  }
  // Range history, in bps of close (high/low are widened ratios: relative only).
  const rangeBps = ((h - l) * 10000n) / k;
  if (!st.ranges[a]) st.ranges[a] = [];
  st.ranges[a].push(rangeBps);
  if (st.ranges[a].length > 48) st.ranges[a].shift();

  const E = equity();
  if (E > st.peakE) st.peakE = E;

  const held = st.qty[a] > 0n;
  if (held) {
    if (st.highSinceEntry[a] === undefined || k > st.highSinceEntry[a]!) st.highSinceEntry[a] = k;
  }

  // --- Drawdown guard: liquidate everything and pause new entries. ---
  if (!st.paused && E * 10000n < st.peakE * BigInt(DD_GUARD_BPS)) {
    st.paused = true;
    st.pauseStep = s;
  }
  if (st.paused) {
    const recovered = E * 10000n > st.peakE * BigInt(DD_RESUME_BPS);
    const timedOut = s - st.pauseStep >= DD_PAUSE_STEPS;
    if (recovered || timedOut) {
      st.paused = false;
      // Rebase the peak to current equity on resume: otherwise the guard
      // would re-trip on the very next line (equity is still below the old
      // peak while flat in BTC) and the bot would stay dead. The guard
      // re-arms from the new level: a further 3% drop trips it again.
      if (E < st.peakE) st.peakE = E;
    } else {
      if (held && !st.pending[a]) return sellAll(a, s);
      return HOLD;
    }
  }

  const pendingHere = st.pending[a];

  // --- Exits: trailing stop, or fast EMA crossing back below slow EMA. ---
  if (held && !pendingHere) {
    const trailHit = st.highSinceEntry[a] !== undefined &&
      k * 10000n < st.highSinceEntry[a]! * BigInt(10000 - TRAIL_BPS);
    const reversal = st.emaF[a] < st.emaS[a];
    if (trailHit || reversal) return sellAll(a, s);
    return HOLD;
  }
  if (pendingHere) return HOLD; // waiting for a fill; do nothing
  if (held) return HOLD;

  // --- Entries: trend + momentum + volatility filter + sizing caps. ---
  if (s >= TOTAL_STEPS - LATE_STEPS) return HOLD; // final steps: no new buys
  if (positions() >= MAX_POS) return HOLD;
  if (st.emaF[a] <= st.emaS[a]) return HOLD;
  const ago = st.closes[a].get(s - MOM_N);
  if (ago === undefined) return HOLD;
  if (k * 10000n < ago * BigInt(10000 + MOM_MIN_BPS)) return HOLD;
  const hist = st.ranges[a];
  if (hist.length >= VOL_MIN_HIST) {
    const sorted = [...hist].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
    const idx = Math.floor((VOL_PCTILE / 100) * (sorted.length - 1));
    if (rangeBps > sorted[idx]) return HOLD;
  }
  const spend = (E * BigInt(BUY_PCT)) / 100n;
  if (spend > st.btc - reservedBuys()) return HOLD;
  if (exposureBps(E) + BigInt(BUY_PCT * 100) > BigInt(MAX_EXPOSURE_BPS)) return HOLD;
  st.pending[a] = { side: 'buy', amount: spend, step: s };
  return { action: 'buy', pct: BUY_PCT };
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
