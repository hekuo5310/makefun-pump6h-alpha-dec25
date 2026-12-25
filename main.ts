// Second Wave Sniper — Pump.fun 6H paper-trading bot.
// Bounty: u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b
//
// The first prints of a new coin are noise, so this bot waits for
// the second wave: a young curve (born within roughly the last
// 20 minutes of slots) that already holds 1.5 SOL of real
// reserve, has six or more distinct buyers, buy flow of at least
// 57.5% of volume, and a price 15% to 4x above its first trade.
// That is momentum with confirmation, not a vertical to chase.
//
// Stake is 0.05 SOL, clipped by the per-batch size cap, and a
// coin is only ever entered once. Exits give the rare runner
// room: take profit at +120%, stop at -45%, trail out when a
// +60% peak fades by 30%, or leave after about an hour, because
// a pump that has not paid by then is somebody else's exit.
//
// Everything is derived from the feed alone: no clock, no randomness.
import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const STAKE = LAMPORTS_PER_SOL / 20n;           // 0.05 SOL per entry
const MIN_BUY = (LAMPORTS_PER_SOL * 3n) / 100n; // skip until cap allows 0.03
const BUY_SLIPPAGE_BPS = 2_500;
const SELL_SLIPPAGE_BPS = 5_000;

type Coin = {
  born: number; firstPrice: number; lastPrice: number;
  buys: number; sells: number; buyers: Set<string>;
  buySol: number; sellSol: number; trades: number; lastSlot: number;
};

const coins = new Map<string, Coin>();
const enteredAt = new Map<string, number>();
const peakRatio = new Map<string, number>();
const exiting = new Set<string>();
const traded = new Set<string>();

function blankCoin(slot: number): Coin {
  return {
    born: slot, firstPrice: 0, lastPrice: 0, buys: 0, sells: 0,
    buyers: new Set(), buySol: 0, sellSol: 0, trades: 0, lastSlot: slot,
  };
}

function priceOf(virtualQuote: string, virtualToken: string): number {
  const token = Number(virtualToken);
  return token > 0 ? Number(virtualQuote) / token : 0;
}

await runBot({
  onBatch(state, batch) {
    // Fold this batch into the per-coin flow statistics.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) coins.set(e.mint, blankCoin(e.slot));
      } else if (e.event === 'TradeEvent') {
        let coin = coins.get(e.mint);
        if (!coin) {
          coin = blankCoin(e.slot);
          coins.set(e.mint, coin);
        }
        const price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
        if (coin.firstPrice === 0 && price > 0) coin.firstPrice = price;
        if (price > 0) coin.lastPrice = price;
        coin.trades += 1;
        coin.lastSlot = e.slot;
        const sol = Number(e.quote_amount) / 1e9;
        if (e.is_buy) { coin.buys += 1; coin.buySol += sol; coin.buyers.add(e.user); }
        else { coin.sells += 1; coin.sellSol += sol; }
      }
    }
    // Occasionally drop stale coins we do not hold, to bound memory.
    if (batch.seq % 500 === 0) {
      for (const [mint, coin] of coins) {
        if (batch.slot - coin.lastSlot > 9_000 && !state.positions.has(mint)) {
          coins.delete(mint);
        }
      }
    }

    const orders: OrderInput[] = [];
    const capOrders = state.hello.caps.max_orders_per_batch;

    // Exits before entries: profit, stop, trailing fade, time.
    for (const [mint, holding] of state.positions) {
      if (exiting.has(mint) || orders.length >= capOrders) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || holding.token_amount === 0n) continue;
      const spot = Number(holding.token_amount) *
        (Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves));
      const ratio = holding.cost_lamports > 0n
        ? spot / Number(holding.cost_lamports) : 1;
      const peak = Math.max(peakRatio.get(mint) ?? ratio, ratio);
      peakRatio.set(mint, peak);
      const heldSlots = batch.slot - (enteredAt.get(mint) ?? batch.slot);
      const shouldExit =
        ratio >= 2.2 ||                       // take profit, +120%
        ratio <= 0.55 ||                      // stop loss, -45%
        (peak >= 1.6 && ratio <= peak * 0.7) || // trailing fade
        heldSlots > 9_000;                    // roughly an hour held
      if (shouldExit) {
        orders.push({
          side: 'sell', mint, token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        exiting.add(mint);
      }
    }
    for (const mint of [...exiting]) {
      if (!state.positions.has(mint)) { exiting.delete(mint); peakRatio.delete(mint); }
    }

    // Entries: second-wave candidates ranked by buy-flow share.
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    if (slots > 0 && orders.length < capOrders) {
      const candidates: { mint: string; score: number }[] = [];
      for (const [mint, coin] of coins) {
        if (traded.has(mint) || state.positions.has(mint)) continue;
        const age = batch.slot - coin.born;
        if (age > 3_000 || coin.trades < 8 || coin.buyers.size < 6) continue;
        if (coin.firstPrice === 0 || coin.lastPrice === 0) continue;
        const move = coin.lastPrice / coin.firstPrice;
        if (move < 1.15 || move > 4) continue;
        const flow = coin.buySol + coin.sellSol;
        const buyShare = flow > 0 ? coin.buySol / flow : 0;
        if (buyShare < 0.575) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const reserveSol = Number(curve.real_quote_reserves) / 1e9;
        if (reserveSol < 1.5 || reserveSol > 60) continue;
        if (state.maxBuyLamports(mint) < MIN_BUY) continue;
        candidates.push({ mint, score: buyShare * Math.min(move, 2) + coin.buyers.size / 100 });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const { mint } of candidates) {
        if (slots <= 0 || orders.length >= capOrders) break;
        const cap = state.maxBuyLamports(mint);
        const amount = cap < STAKE ? cap : STAKE;
        if (amount < MIN_BUY || free < amount + tx) continue;
        orders.push({
          side: 'buy', mint, quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        traded.add(mint);
        enteredAt.set(mint, batch.slot);
        free -= amount + tx;
        slots -= 1;
      }
    }
    return orders;
  },
});
