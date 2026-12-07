// Trend-filtered BTC-ledger bot (agent-fun/btc-ledger/v1).
//
// Own design, written for this competition. It trades ETH, SOL and RAY against BTC on
// 15-minute candles, starting from 1 BTC of paper money. One file, no imports, no
// network, no wall clock, no randomness: the same candle lines always give the same
// decisions, so the two grading runs agree line for line.
//
// The idea, in one paragraph: only ride an asset while its slow trend is rising, and
// get out on a stop instead of riding it back down. The score is final BTC times
// (1 - worst drawdown), so a win kept is worth more than a win given back: entries are
// gated on a rising 24-hour trend, exits are a trailing stop below the peak since
// entry plus a hard stop below the entry fill, and each asset is capped at one third
// of total holdings so no single asset can sink the book.
//
// The protocol (one JSON object per line each way, nothing else on either stream):
//   - In: {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//     Prices are decimal integer strings in pBTC per whole unit; volume is always "0".
//     Each 15-minute step sends one line per asset in the order ETH, SOL, RAY.
//   - Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//     (N a whole number 20 to 100). Anything else counts as a hold.
//
// What it keeps of the rules, only as far as its decisions need:
//   - An order decided on an asset's line fills at the open of that asset's next
//     candle. So when the asset's next line closes exactly 15 minutes later the order
//     filled: a buy leaves it holding (at this candle's open), a sell of 100% leaves it
//     holding none. When the next line is later (the asset had no candle at the next
//     step) the order was rejected and nothing changed. An order on the last step never
//     fills, and nothing more is read then.
//   - Prices are compared as numbers (floats): the closes are integers far below 2^53,
//     and every comparison is a pure function of the lines read, so two runs decide
//     identically. No float ever decides a fill or a size: pct is a whole number, and
//     the balance the sizing reads is tracked in exact integers (BigInt), the way the
//     replay counts it: the BTC balance plus every position at its latest close, with
//     a buy's spend counted against the balance from the moment it is decided until it
//     fills, so a buy is only ever sized to money that is actually there.
//
// Laid out like an entrant's repository: the grader runs `node /bot/main.ts` with this
// directory mounted at /bot. One file, no import, erasable TypeScript (Node 22 runs it
// as it is). Lines are split on "\n" alone, never on a lone "\r"; every line read is
// answered, an empty one or one it cannot read with a hold.

const STEP_MS = 15 * 60_000;

/** Slow-trend length: 96 closes of 15 minutes is about one day. */
const SLOW_N = 96;
/** The slow trend must have risen over this many closes (6 hours) to count as rising. */
const SLOPE_N = 24;
/** Exit when the close falls this far below the highest close since entry. */
const TRAIL = 0.05;
/** Exit when the close falls this far below the entry fill price. */
const STOP = 0.04;
/** One entry buys this percent of total holdings; three assets at most, so the book
 *  is never more than about 99% invested. */
const BUY_PCT = 33;
/** Steps to wait after an exit before the same asset may be entered again. */
const COOLDOWN = 8;

const HOLD = { action: 'hold' } as const;

/** One asset's view: its slow EMA and its history, whether it holds some, the order
 *  decided on its last line (null: none) and that line's t, the highest close and the
 *  fill price since entry, and the first step it may re-enter at. */
interface AssetView {
  ema: number | null;
  emaHist: number[];
  held: boolean;
  pending: { side: 'buy' | 'sell'; t: number; amount: bigint } | null;
  peak: number | null;
  entry: number | null;
  coolUntil: number;
}

const views = new Map<string, AssetView>();
let t0: number | null = null;

/** Exact-integer books, mirroring the replay: pBTC in the BTC balance, quantities in
 *  10^-12 units, every position at its latest close. */
const PBTC = 1_000_000_000_000n;
const QTY_PER_UNIT = 1_000_000_000_000n;
let btcBalance = PBTC;
const qty = new Map<string, bigint>();
const latestClose = new Map<string, bigint>();
/** Spend of buys decided but not yet filled: still in the balance, already spoken for. */
let pendingBuySpend = 0n;

function value(q: bigint, p: bigint): bigint {
  return (q * p) / QTY_PER_UNIT;
}

/** Total holdings: the BTC balance plus every position at its latest close, no fee. */
function equity(): bigint {
  let e = btcBalance;
  for (const [a, q] of qty) if (q > 0n) e += value(q, latestClose.get(a)!);
  return e;
}

function view(asset: string): AssetView {
  let v = views.get(asset);
  if (v === undefined) {
    v = { ema: null, emaHist: [], held: false, pending: null, peak: null, entry: null, coolUntil: 0 };
    views.set(asset, v);
  }
  return v;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays inside
 * its line (the replay never sends one), an empty line is a line, and a last line with
 * no newline is yielded too. Each is answered before the next is read on.
 */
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

/**
 * The decision for one candle line. A line it cannot read (never sent by the replay:
 * not JSON, a price that is not a U64 decimal of at most 20 digits) is answered hold,
 * so it stays in lockstep whatever comes.
 */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tt = t as number;
  if (t0 === null) t0 = tt;
  const step = Math.round((tt - t0) / STEP_MS);
  const v = view(asset as string);
  const o = Number(open);
  const k = Number(close);
  const openB = BigInt(open);
  const closeB = BigInt(close);
  latestClose.set(asset as string, closeB);

  // The order decided on this asset's previous line filled at this candle's open only
  // when this is the very next step; otherwise it was rejected and nothing changed.
  // Either way the pending order is settled by this line.
  if (v.pending !== null) {
    if (tt === v.pending.t + STEP_MS) {
      if (v.pending.side === 'buy') {
        const spend = v.pending.amount;
        const q = ((spend * 9970n) / 10000n) * QTY_PER_UNIT / openB;
        btcBalance -= spend;
        pendingBuySpend -= spend;
        qty.set(asset as string, (qty.get(asset as string) ?? 0n) + q);
        v.held = true;
        v.entry = o;
        v.peak = k;
      } else {
        const q = v.pending.amount;
        const gross = value(q, openB);
        btcBalance += (gross * 9970n) / 10000n;
        qty.set(asset as string, (qty.get(asset as string) ?? 0n) - q);
        v.held = false;
        v.entry = null;
        v.peak = null;
      }
    } else if (v.pending.side === 'buy') {
      pendingBuySpend -= v.pending.amount;
    }
    v.pending = null;
  }

  // Slow EMA of closes, and its history for the slope check.
  const alpha = 2 / (SLOW_N + 1);
  v.ema = v.ema === null ? k : v.ema + alpha * (k - v.ema);
  v.emaHist.push(v.ema);
  if (v.emaHist.length > SLOPE_N + 1) v.emaHist.shift();

  if (v.held && v.peak !== null) v.peak = Math.max(v.peak, k);

  // Exit: trailing stop below the peak since entry, or hard stop below the entry fill.
  if (v.held) {
    const trailHit = v.peak !== null && k < v.peak * (1 - TRAIL);
    const stopHit = v.entry !== null && k < v.entry * (1 - STOP);
    if (trailHit || stopHit) {
      const held = qty.get(asset as string) ?? 0n;
      const want = equity();
      const q = (want * QTY_PER_UNIT) / closeB;
      v.pending = { side: 'sell', t: tt, amount: q >= held ? held : q };
      v.coolUntil = step + COOLDOWN;
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  // Entry: the close sits above a slow EMA that has risen over the last SLOPE_N
  // closes. Both must hold, so a falling market and a flat bounce stay in BTC.
  if (step < v.coolUntil) return HOLD;
  if (v.emaHist.length <= SLOPE_N) return HOLD;
  const rising = v.ema! > v.emaHist[0]!;
  if (k > v.ema && rising) {
    // Size the buy to the money that is actually there: a third of total holdings,
    // but never more than the BTC balance less the buys still waiting to fill, and
    // never below the 20% minimum trade. Entries land on different steps as each
    // asset's trend turns, so a fixed 33% could ask for more BTC than is left once
    // the earlier entries have appreciated; this keeps every buy fillable.
    const e = equity();
    const afford = Number(((btcBalance - pendingBuySpend) * 100n) / e);
    const pct = Math.min(BUY_PCT, afford);
    if (pct < 20) return HOLD;
    const spend = (e * BigInt(pct)) / 100n;
    pendingBuySpend += spend;
    v.pending = { side: 'buy', t: tt, amount: spend };
    return { action: 'buy', pct };
  }
  return HOLD;
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in,
  // in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
