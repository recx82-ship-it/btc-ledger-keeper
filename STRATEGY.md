# STRATEGY.md — how the BTC Ledger keeper bot decides

## The game

The bot starts with 1 BTC of paper money and answers one 15-minute candle
line at a time — ETH, SOL and RAY, each quoted in BTC — with exactly one
decision per line: `hold`, or `buy`/`sell` with a whole percent of total
holdings (`pct` 20–100). Every trade pays a 0.3% fee and fills at the next
candle's open. The score is the final BTC times one minus the worst
drawdown, so a strategy that rides a rally and then gives half of it back
scores worse than one that banks most of the rally and steps aside. The
final window is recorded after entries close, so the bot cannot know which
way it will go: it must be long in an uptrend and mostly in BTC in a
downtrend, and it must never be whipsawed into paying fees on noise.

## The rule, per asset

Each asset is tracked independently, from its own closes only:

1. **Trend.** A fast EMA (4 candles, 1 hour) and a slow EMA (12 candles,
   3 hours) of the close. An uptrend is fast above slow.
2. **Buy.** When the uptrend has held for two candles in a row and the
   price is at or above the fast EMA, buy **33% of total holdings** — one
   third of the ledger per asset, so a fully confirmed market holds about
   99% in the three assets and keeps a small BTC buffer. A buy is only
   sent when the BTC the bot can actually spend covers it (balance less
   the spends of buys still waiting to fill), so the replay never rejects
   it for insufficient funds. No new buys in the last six steps: a
   position opened there would have no time to pay for its fee before the
   forced sale at the end.
3. **Trailing stop.** While holding, the bot remembers the best close
   seen. If the close falls **4% below that peak**, it sells the whole
   position. Four percent is about ten times the typical 15-minute move,
   so ordinary noise does not trigger it, but a real reversal does.
4. **Drawdown guard.** The bot tracks total holdings (BTC balance plus
   every position at its latest close) against their peak. If holdings
   fall **3% below the peak**, it sells the whole position in every asset
   and waits four steps before buying again. This is the rule that keeps
   the worst drawdown shallow when the whole market turns.
5. **Otherwise hold.** No other exits. In particular the bot does not
   sell on a single down candle: the kit's momentum baseline does exactly
   that, trades 440 times on the practice window, and scores 0.62.

## Why this shape

On the practice window (1–4 December 2026, all three assets up 7–10%
against BTC) the bot scores **1.0555 BTC** (final 1.0804 BTC, worst
drawdown 2.30%, 5 trades), against 1.0000 for holding and 0.6209 for the
momentum baseline. A blind buy-and-hold of one asset scores a little
higher on that window (1.0689 for ETH) — but it is a one-way bet: on the
same window run backwards (a steady downtrend) it scores 0.8150, while
this bot scores 0.9348, because the trailing stop and the drawdown guard
get it out early. The parameters were swept on the practice window and
stress-tested on reversed, shuffled and V-shaped copies of it; the
optimum is wide and flat (stops of 3–5% and guards of 3–5% all land
within ~0.005 of each other), so the bot is not tuned to one lucky set
of numbers.

## Bookkeeping and determinism

The replay sends no balance, so the bot replays its own fills: an order
decided on a line fills at the open of that asset's next candle, with
the same integer arithmetic the engine uses (spend floored, 0.3% fee,
quantities in 10^-12 units, all in BigInt). The trend math is plain
floating-point EMA over the closes, which are small enough to be exact
in a double. There is no clock, no network and no randomness anywhere,
so the two grading runs give identical decisions on every line.
