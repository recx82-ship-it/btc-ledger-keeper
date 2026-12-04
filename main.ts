// BTC Ledger keeper bot — trend-following with explicit drawdown control.
//
// Strategy in one paragraph: on each asset's 15-minute candle line (a candle
// quoted in BTC, fields asset/t/open/high/low/close/volume) it follows that
// asset's trend with a fast/slow EMA crossover, buys 33% of total holdings
// when the uptrend is confirmed for two candles in a row, and otherwise
// protects the ledger: a trailing stop sells the whole position when the
// price falls 4% below the best close seen since entry, and an equity
// drawdown guard sells everything when total holdings fall 3% below their
// peak, then waits four steps before buying again. No new buys in the last
// six steps, so a position is never opened with no time to pay for its fee.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   - In: {"asset":"ETH","t":<close, ms>,"open":"...","high":"...","low":"...",
//          "close":"...","volume":"0"} — prices are decimal integer strings
//          in pBTC per whole unit; volume is always "0". One line per asset
//          per 15-minute step, in the order ETH, SOL, RAY.
//   - Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//          (N a whole number 20 to 100). Anything else counts as a hold.
//   - Read lines until end of input, then exit. Deterministic: no clock,
//     no network, no randomness — the same candles always give the same
//     decisions, so the two grading runs agree line for line.
//
// Bookkeeping the bot must do itself, because the replay sends no balance:
// an order decided on a line fills at the open of that asset's next candle,
// so the bot replays its own fills from the opens it is sent, tracking its
// BTC balance and each position in exact integers (BigInt), exactly as the
// engine does: a buy spends floor(E * pct / 100) pBTC with a 0.3% fee and
// buys floor(afterFee(spend) * 10^12 / open) units; a sell of pct sells
// floor(E * pct / 100) worth at the latest close (or the whole position),
// and the proceeds are floored the same way. Total holdings E is the BTC
// balance plus every position at its latest close. A buy is only sent when
// the BTC the bot can actually spend covers it, so the replay never rejects
// it for insufficient BTC.
//
// Laid out like an entrant's repository: the grader runs `node /bot/main.ts`
// with this directory mounted at /bot. One file, no import, erasable
// TypeScript (node 22 runs it as it is). Lines are split on "\n" alone;
// every line read is answered, an empty one or one it cannot read with a hold.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const FEE_BPS = 30n;
const BPS = 10_000n;

// Strategy parameters (swept on the practice window and stress-tested on a
// reversed (downtrend), a shuffled (choppy) and a V-shaped window; the
// optimum is wide and flat — neighbouring values score within ~0.005).
const FAST_EMA = 4; // fast EMA length, in candles (1 hour)
const SLOW_EMA = 12; // slow EMA length, in candles (3 hours)
const CONFIRM = 2; // consecutive candles with fast EMA above slow EMA to buy
const BUY_PCT = 33; // percent of total holdings per buy (one asset)
const STOP_PCT_NUM = 96n; // trailing stop: sell when close < 96% of the
const STOP_PCT_DEN = 100n; //   best close seen while holding (a 4% pullback)
const DD_GUARD_NUM = 97n; // drawdown guard: sell all when equity < 97% of
const DD_GUARD_DEN = 100n; //   its peak (a 3% drawdown)
const COOLDOWN_STEPS = 4; // steps to wait after the guard fires before buying
const TOTAL_STEPS = 288; // the window is 288 fifteen-minute steps, per the rules
const NO_BUY_LAST = 6; // no new buys in the last six steps

const HOLD = '{"action":"hold"}\n';

/** One asset's view: its closes' EMAs, its uptrend streak, its position. */
interface AssetView {
  fast: number | null; // fast EMA of the close (float; closes are < 2^53 pBTC)
  slow: number | null; // slow EMA of the close
  upStreak: number; // consecutive candles with fast EMA above slow EMA
  latestClose: bigint; // latest close seen (0n until the first line)
  peakClose: bigint; // best close seen while holding (0n when flat)
  qty: bigint; // units held, in 10^-12 units
  pending: { side: 'buy' | 'sell'; amount: bigint; t: number } | null;
}

const views = new Map<string, AssetView>();
let btc = PBTC; // BTC balance, pBTC (starts at 1 BTC)
let peakEquity = PBTC; // highest total holdings seen
let firstT: number | null = null; // close time of the first line (step 0)
let coolUntilStep = -1; // no buys while the step index is at or below this

function viewOf(asset: string): AssetView {
  let v = views.get(asset);
  if (v === undefined) {
    v = {
      fast: null,
      slow: null,
      upStreak: 0,
      latestClose: 0n,
      peakClose: 0n,
      qty: 0n,
      pending: null,
    };
    views.set(asset, v);
  }
  return v;
}

/** Total holdings E: BTC balance plus every position at its latest close. */
function totalHoldings(): bigint {
  let e = btc;
  for (const v of views.values()) {
    if (v.qty > 0n && v.latestClose > 0n) e += (v.qty * v.latestClose) / PBTC;
  }
  return e;
}

/** BTC the bot can actually spend on a new buy: balance less the spends of buys still waiting to fill. */
function spendableBtc(): bigint {
  let waiting = 0n;
  for (const v of views.values()) {
    if (v.pending !== null && v.pending.side === 'buy') waiting += v.pending.amount;
  }
  return btc - waiting;
}

/** Every line of stdin, split on "\n" alone and decoded as UTF-8. */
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
 * The decision for one candle line. A line it cannot read (not JSON, a price
 * that is not a U64 decimal of at most 20 digits) is answered hold, so the
 * bot stays in lockstep whatever comes.
 */
function decide(line: string): string {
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
  const tNum = t as number;
  if (firstT === null) firstT = tNum;
  const step = Math.round((tNum - firstT) / STEP_MS);
  const v = viewOf(asset as string);
  const o = BigInt(open);
  const k = BigInt(close);

  // The order decided on this asset's previous line filled at this candle's
  // open when this is the very next step; when the next line is later (the
  // asset had no candle at the next step) the order was rejected and nothing
  // changed. Either way the pending order is settled now.
  if (v.pending !== null) {
    if (tNum === v.pending.t + STEP_MS) {
      if (v.pending.side === 'buy') {
        const afterFee = (v.pending.amount * (BPS - FEE_BPS)) / BPS;
        const q = (afterFee * PBTC) / o;
        if (q > 0n) {
          btc -= v.pending.amount;
          v.qty += q;
        }
      } else {
        const gross = (v.pending.amount * o) / PBTC;
        btc += (gross * (BPS - FEE_BPS)) / BPS;
        v.qty -= v.pending.amount;
      }
    }
    v.pending = null;
  }

  v.latestClose = k;
  if (v.qty > 0n && k > v.peakClose) v.peakClose = k;
  if (v.qty === 0n) v.peakClose = 0n;

  // Trend state: incremental EMAs of the close, and the uptrend streak.
  const kf = 2 / (FAST_EMA + 1);
  const ks = 2 / (SLOW_EMA + 1);
  const closeNum = Number(k);
  v.fast = v.fast === null ? closeNum : closeNum * kf + v.fast * (1 - kf);
  v.slow = v.slow === null ? closeNum : closeNum * ks + v.slow * (1 - ks);
  const up = v.fast > v.slow;
  v.upStreak = up ? v.upStreak + 1 : 0;

  const e = totalHoldings();
  if (e <= 0n) return HOLD;
  if (e > peakEquity) peakEquity = e;

  // Drawdown guard: total holdings 3% below their peak — sell this asset's
  // whole position and wait four steps before buying anything again.
  if (e * DD_GUARD_DEN < peakEquity * DD_GUARD_NUM) {
    if (v.qty > 0n) {
      coolUntilStep = step + COOLDOWN_STEPS;
      v.pending = { side: 'sell', amount: v.qty, t: tNum };
      return '{"action":"sell","pct":100}\n';
    }
    return HOLD;
  }

  // Trailing stop: the price has fallen 4% below the best close seen while
  // holding this position — sell the whole position.
  if (v.qty > 0n && v.peakClose > 0n && k * STOP_PCT_DEN < v.peakClose * STOP_PCT_NUM) {
    v.pending = { side: 'sell', amount: v.qty, t: tNum };
    return '{"action":"sell","pct":100}\n';
  }

  // Buy: a confirmed uptrend (fast EMA above slow EMA for two candles, price
  // at or above the fast EMA), not flat-out of time, not cooling down, and
  // only with BTC the bot can actually spend.
  if (
    v.qty === 0n &&
    step < TOTAL_STEPS - NO_BUY_LAST &&
    step > coolUntilStep &&
    up &&
    v.upStreak >= CONFIRM &&
    closeNum >= v.fast
  ) {
    const spendable = spendableBtc();
    if (spendable <= 0n) return HOLD;
    let pct = BUY_PCT;
    const afford = Number((spendable * 100n) / e);
    if (afford < pct) pct = afford;
    if (pct < 20) return HOLD;
    const spend = (e * BigInt(pct)) / 100n;
    v.pending = { side: 'buy', amount: spend, t: tNum };
    return `{"action":"buy","pct":${pct}}\n`;
  }

  return HOLD;
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(decide(line))) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
