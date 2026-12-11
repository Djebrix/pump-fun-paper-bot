// pump-fun-paper-bot — "Burst-Rider".
//
// A momentum/trend paper-trading bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2, 6h forward window, 10 SOL paper capital, no leverage,
// no shorts). It rides early buy bursts on fresh curves and gets out on a
// fixed plan instead of hoping.
//
// How it works, per batch:
//   1. Tape. Every mint keeps a bounded tape of its last 48 trades (slot,
//      side, SOL size, wallet, price = virtual SOL / virtual tokens) plus its
//      launch price, creation slot, and entry/exit bookkeeping.
//   2. Entry ("burst"). A mint traded in this batch qualifies when it is
//      10..900 slots old and, over the last 40 slots, shows at least 6 buys
//      from at least 4 distinct wallets, >= 0.3 SOL of buys, a buy share
//      >= 70%, buy flow accelerating into the last 15 slots, and a price
//      5%..12% above its launch price while sitting within 8% of its
//      40-slot high. (The tight 12% ceiling is deliberate: on this market,
//      buying a coin that already ran 20%+ off launch is buying the top.)
//      Real SOL reserves must sit between 0.3 and 50 SOL.
//      Conviction (0..1) blends buy share, inflow size, price rise and
//      buyer breadth; the stake is 0.03 + 0.12 * conviction SOL, capped by
//      the 1%-of-real-reserve buy cap and by free cash. At most 2 entries
//      per mint, with a 300-slot cooldown after an exit.
//   3. Exits (checked before entries, sells first). A position's value is
//      priced off the curve (constant-product sale value, 1.25% curve fee,
//      one tx fee). It sells half at +30% vs cost, sells everything on a
//      -18% stop loss, on a trailing stop (peak >= +40%, then -20% off the
//      peak), on a dump signal (sell flow >= 2x buy flow over 20 slots while
//      the price is >= 10% off its 20-slot high), or on a time exit
//      (900 slots held and under +15%).
//   4. Rotation ("scouts"). The competition's guardrail needs round trips
//      of >= 0.01 SOL on at least 20 distinct coins. When fewer than 20
//      round trips are banked and no burst entry fired this batch, the bot
//      takes small 0.02 SOL scout positions (at most 2 open) on the
//      highest-buy-flow coins passing relaxed filters, exited on the same
//      plan with a shorter 400-slot time limit, so breadth is earned even
//      in a quiet window.
//
// Robustness: the wire loop is written here, not borrowed from a runner, so
// a malformed line or batch can never kill the run — it is skipped and the
// bot still answers every batch it can read with a valid reply (possibly
// empty). No clock, no environment, no randomness: the same input always
// produces the same replies byte for byte. Replies are capped at the
// protocol's 64 KiB and at hello.caps.max_orders_per_batch.

import {
  BotState,
  MAX_BOT_LINE_BYTES,
  type Batch,
  type Done,
  type Hello,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const CURVE_FEE = 0.0125; // 95 bps protocol + 30 bps creator, on both sides.
const MAX_LINE_BYTES = 1_048_576;

// ---- strategy parameters (all in SOL / slots / unitless) -------------------
const ENTRY_WINDOW = 40; // slots of tape an entry looks at
const ENTRY_ACCEL_WINDOW = 15; // slots of the "new half" for acceleration
const MIN_AGE = 10; // slots after creation before an entry is allowed
const MAX_AGE = 900; // slots after creation after which a mint is stale
const MIN_BUYS = 6; // buys in the entry window
const MIN_BUYERS = 4; // distinct buying wallets in the entry window
const MIN_BUY_SOL = 0.3; // buy SOL in the entry window
const MIN_BUY_SHARE = 0.7; // buys / (buys + sells) in the entry window
const MIN_ACCEL = 1.15; // new-half buy SOL vs old-half buy SOL
const MIN_PRICE_UP = 0.05; // price vs launch price, lower bound
const MAX_PRICE_UP = 0.12; // price vs launch price, upper bound
const NEAR_HIGH = 0.92; // price vs entry-window high
const MIN_RQ_SOL = 0.3; // real SOL reserves, lower bound
const MAX_RQ_SOL = 50; // real SOL reserves, upper bound
const MIN_STAKE_SOL = 0.03;
const MAX_STAKE_SOL = 0.15;
const MIN_BUY_LAMPORTS = 10_000_000; // 0.01 SOL: the guardrail's round-trip floor
const BUY_SLIPPAGE_BPS = 2000;
const SELL_SLIPPAGE_BPS = 10_000; // exits must land; accept any price
const TAKE_PROFIT = 0.3; // sell half at +30% vs cost
const STOP_LOSS = 0.18; // sell all at -18% vs cost
const TRAIL_ARM = 0.4; // trailing stop arms at +40% vs cost
const TRAIL_DROP = 0.2; // ... then sells on -20% off the peak
const DUMP_WINDOW = 20; // slots for the dump signal
const MAX_HOLD = 900; // time exit for burst positions
const TIME_EXIT_UP = 0.15; // ... applies while under +15% vs cost
const COOLDOWN = 300; // slots after an exit before the same mint re-enters
const MAX_ENTRIES_PER_MINT = 2;
const SCOUT_STAKE_SOL = 0.02;
const SCOUT_MAX_OPEN = 2;
const SCOUT_MAX_HOLD = 400;
const TARGET_ROUND_TRIPS = 20;
const TAPE_KEEP = 48; // trades kept per mint

// ---- per-mint state ---------------------------------------------------------
interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null; // slot of CreateEvent, else first-seen slot
  firstSeen: number;
  launchPrice: number; // price of the first recorded trade, -1 until then
  trades: TapeTrade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peak: number; // best position value (SOL) seen since entry
  partial: boolean; // the half take-profit already fired
  scout: boolean;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const bought = new Set<string>(); // mints with a filled buy (own orders)
const counted = new Set<string>(); // mints whose round trip is banked
let roundTrips = 0;
let batchesSeen = 0;

function tapeOf(mint: string, now: number): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, firstSeen: now, launchPrice: -1, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n || vq <= 0n) return -1;
  return Number(vq) / Number(vt);
}

/** Current sale value of a held position in SOL (curve + tx fees deducted). */
function positionValueSol(state: BotState, mint: string, txSol: number): number | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined) return null;
  const tokens = Number(pos.token_amount);
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  if (tokens <= 0 || vq <= 0 || vt <= 0) return 0;
  const outLamports = (tokens * vq) / (vt + tokens);
  return (outLamports * (1 - CURVE_FEE)) / LAMPORTS - txSol;
}

function costSol(state: BotState, mint: string): number | null {
  const pos = state.positions.get(mint);
  if (pos === undefined) return null;
  return Number(pos.cost_lamports) / LAMPORTS;
}

// ---- entry signal -----------------------------------------------------------
interface Signal {
  conviction: number;
  stakeSol: number;
}

function burstSignal(state: BotState, mint: string, now: number): Signal | null {
  const t = tapes.get(mint);
  const curve = state.curves.get(mint);
  if (t === undefined || curve === undefined || curve.complete) return null;
  const created = t.created ?? t.firstSeen;
  const age = now - created;
  if (age < MIN_AGE || age > MAX_AGE) return null;
  if (t.launchPrice <= 0) return null;
  const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
  if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return null;

  const from = now - ENTRY_WINDOW;
  const mid = now - ENTRY_ACCEL_WINDOW;
  let buys = 0;
  let buySol = 0;
  let sellSol = 0;
  let buyNew = 0;
  let buyOld = 0;
  let high = 0;
  let last = -1;
  const buyers = new Set<string>();
  for (const tr of t.trades) {
    if (tr.slot <= from) continue;
    if (tr.price > high) high = tr.price;
    last = tr.price;
    if (tr.buy) {
      buys++;
      buySol += tr.sol;
      buyers.add(tr.user);
      if (tr.slot > mid) buyNew += tr.sol;
      else buyOld += tr.sol;
    } else {
      sellSol += tr.sol;
    }
  }
  if (buys < MIN_BUYS || buyers.size < MIN_BUYERS) return null;
  if (buySol < MIN_BUY_SOL) return null;
  const total = buySol + sellSol;
  if (total <= 0 || buySol / total < MIN_BUY_SHARE) return null;
  // Acceleration: the new half must outpace the old half, unless the new
  // half alone already carries real size.
  if (!(buyNew >= MIN_ACCEL * buyOld || buyNew >= 0.25)) return null;
  if (last <= 0) return null;
  const up = last / t.launchPrice - 1;
  if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) return null;
  if (last < high * NEAR_HIGH) return null;

  const conviction =
    0.25 * (buySol / total) +
    0.25 * Math.min(1, buySol / 2) +
    0.25 * Math.min(1, up / 0.5) +
    0.25 * Math.min(1, buyers.size / 10);
  return { conviction, stakeSol: MIN_STAKE_SOL + (MAX_STAKE_SOL - MIN_STAKE_SOL) * conviction };
}

function scoutSignal(state: BotState, mint: string, now: number): number | null {
  const t = tapes.get(mint);
  const curve = state.curves.get(mint);
  if (t === undefined || curve === undefined || curve.complete) return null;
  const created = t.created ?? t.firstSeen;
  if (now - created > MAX_AGE) return null;
  if (t.launchPrice <= 0) return null;
  const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
  if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return null;
  const from = now - ENTRY_WINDOW;
  let buys = 0;
  let buySol = 0;
  let sellSol = 0;
  let last = -1;
  const buyers = new Set<string>();
  for (const tr of t.trades) {
    if (tr.slot <= from) continue;
    last = tr.price;
    if (tr.buy) {
      buys++;
      buySol += tr.sol;
      buyers.add(tr.user);
    } else {
      sellSol += tr.sol;
    }
  }
  if (buys < 4 || buyers.size < 3 || buySol < 0.2) return null;
  const total = buySol + sellSol;
  if (total <= 0 || buySol / total < 0.6) return null;
  if (last <= 0) return null;
  const up = last / t.launchPrice - 1;
  if (up < 0.02 || up > 1.5) return null;
  return buySol;
}

// ---- the decision -----------------------------------------------------------
function decide(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  batchesSeen++;
  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;
  const txSol = Number(state.txFeeLamports()) / LAMPORTS;
  const events = Array.isArray(batch.events) ? batch.events : [];
  const fills = Array.isArray(batch.fills) ? batch.fills : [];

  // Round-trip accounting from this batch's fills.
  for (const f of fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy' && !f.client_id.startsWith('_')) bought.add(f.mint);
    if (f.side === 'sell' && bought.has(f.mint) && !counted.has(f.mint)) {
      counted.add(f.mint);
      roundTrips++;
    }
  }

  // Ingest events into tapes; collect the mints that traded this batch.
  const traded = new Set<string>();
  for (const e of events) {
    if (e === null || typeof e !== 'object') continue;
    if (e.event === 'CreateEvent') {
      const t = tapeOf(e.mint, now);
      if (t.created === null) t.created = e.slot;
    } else if (e.event === 'TradeEvent') {
      const t = tapeOf(e.mint, now);
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (t.launchPrice < 0 && price > 0) t.launchPrice = price;
      t.trades.push({
        slot: e.slot,
        buy: e.is_buy === true,
        sol: Number(e.sol_amount) / LAMPORTS,
        user: typeof e.user === 'string' ? e.user : '',
        price,
      });
      if (t.trades.length > TAPE_KEEP) t.trades.splice(0, t.trades.length - TAPE_KEEP);
      traded.add(e.mint);
    } else if (e.event === 'CompleteEvent') {
      tapeOf(e.mint, now);
      traded.add(e.mint);
    }
  }

  // Drop stale tapes so memory stays bounded over a long window.
  if (batchesSeen % 2000 === 0 && tapes.size > 5000) {
    for (const [mint, t] of tapes) {
      const lastSlot = t.trades.length > 0 ? t.trades[t.trades.length - 1]!.slot : t.firstSeen;
      if (!state.positions.has(mint) && now - lastSlot > 10_000) tapes.delete(mint);
    }
  }

  // Pending orders by mint, so we never stack a buy on a buy or sell on a sell.
  const pendingBuy = new Set<string>();
  const pendingSell = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
    else pendingSell.add(p.order.mint);
  }

  // --- exits first -----------------------------------------------------------
  for (const [mint, pos] of state.positions) {
    if (orders.length >= cap) break;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (pendingSell.has(mint)) continue;
    const value = positionValueSol(state, mint, txSol);
    const cost = costSol(state, mint);
    if (value === null || cost === null || cost <= 0) continue;
    let h = held.get(mint);
    if (h === undefined) {
      // A scout's flag is carried from the buy decision to the held entry
      // here, the first batch the position is visible.
      h = { opened: now, peak: value, partial: false, scout: scoutMints.has(mint) };
      scoutMints.delete(mint);
      held.set(mint, h);
    }
    if (value > h.peak) h.peak = value;
    const t = tapes.get(mint);
    const maxHold = h.scout ? SCOUT_MAX_HOLD : MAX_HOLD;

    // Partial take-profit: bank half at +30%.
    if (!h.partial && value >= cost * (1 + TAKE_PROFIT)) {
      const half = BigInt(pos.token_amount) / 2n;
      if (half > 0n) {
        orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: SELL_SLIPPAGE_BPS });
        h.partial = true;
        continue;
      }
    }

    let exit = false;
    if (value <= cost * (1 - STOP_LOSS)) exit = true; // hard stop
    // Trailing stop, armed only after the peak cleared +60% and only while
    // the half take-profit has not already shrunk the position.
    if (!exit && !h.partial && h.peak >= cost * (1 + TRAIL_ARM) && value <= h.peak * (1 - TRAIL_DROP)) exit = true;
    // Dump signal: sell flow dominates and the price fell off its high.
    if (!exit && t !== undefined) {
      const dfrom = now - DUMP_WINDOW;
      let bSol = 0;
      let sSol = 0;
      let high = 0;
      let last = -1;
      for (const tr of t.trades) {
        if (tr.slot <= dfrom) continue;
        if (tr.price > high) high = tr.price;
        last = tr.price;
        if (tr.buy) bSol += tr.sol;
        else sSol += tr.sol;
      }
      if (last > 0 && high > 0 && sSol >= 2 * bSol && sSol > 0 && last <= high * 0.9) exit = true;
    }
    // Time exit: too long held without a real gain.
    if (!exit && now - h.opened > maxHold && value < cost * (1 + TIME_EXIT_UP)) exit = true;

    if (exit) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      h.peak = value; // the exit is decided; keep bookkeeping consistent
      const tt = tapes.get(mint);
      if (tt !== undefined) tt.lastExit = now;
      held.delete(mint);
    }
  }

  // Forget held bookkeeping for positions that are gone with nothing pending.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !pendingBuy.has(mint) && !pendingSell.has(mint)) {
      const tt = tapes.get(mint);
      if (tt !== undefined && tt.lastExit < 0) tt.lastExit = now;
      held.delete(mint);
    }
  }
  // Drop scout marks whose buy never landed (failed / rejected).
  for (const mint of [...scoutMints]) {
    if (!state.positions.has(mint) && !pendingBuy.has(mint)) scoutMints.delete(mint);
  }

  // --- burst entries ---------------------------------------------------------
  let free = Number(state.freeCashLamports()) / LAMPORTS;
  let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
  const candidates: { mint: string; signal: Signal }[] = [];
  for (const mint of traded) {
    if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
    if (held.has(mint)) continue;
    const t = tapes.get(mint);
    if (t === undefined || t.entries >= MAX_ENTRIES_PER_MINT || now - t.lastExit < COOLDOWN) continue;
    const s = burstSignal(state, mint, now);
    if (s !== null) candidates.push({ mint, signal: s });
  }
  // Deterministic order: conviction first, mint as tiebreak.
  candidates.sort((a, b) => b.signal.conviction - a.signal.conviction || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
  let entriesFired = 0;
  for (const { mint, signal } of candidates) {
    if (orders.length >= cap || slotsLeft <= 0) break;
    const capLamports = state.maxBuyLamports(mint);
    let amountSol = Math.min(signal.stakeSol, Number(capLamports) / LAMPORTS, free - txSol);
    if (amountSol < MIN_BUY_LAMPORTS / LAMPORTS) continue;
    const lamports = BigInt(Math.floor(amountSol * LAMPORTS));
    if (lamports < BigInt(MIN_BUY_LAMPORTS)) continue;
    orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIPPAGE_BPS });
    free -= amountSol + txSol;
    slotsLeft--;
    entriesFired++;
    const t = tapes.get(mint);
    if (t !== undefined) t.entries++;
  }

  // --- scouts for breadth ----------------------------------------------------
  if (roundTrips < TARGET_ROUND_TRIPS && entriesFired === 0 && slotsLeft > 0) {
    let scoutsOpen = 0;
    for (const h of held.values()) if (h.scout) scoutsOpen++;
    if (scoutsOpen < SCOUT_MAX_OPEN) {
      const scored: { mint: string; flow: number }[] = [];
      for (const mint of traded) {
        if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        if (held.has(mint)) continue;
        const t = tapes.get(mint);
        if (t === undefined || t.entries >= MAX_ENTRIES_PER_MINT || now - t.lastExit < COOLDOWN) continue;
        const flow = scoutSignal(state, mint, now);
        if (flow !== null) scored.push({ mint, flow });
      }
      scored.sort((a, b) => b.flow - a.flow || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
      for (const { mint } of scored) {
        if (orders.length >= cap || slotsLeft <= 0 || scoutsOpen >= SCOUT_MAX_OPEN) break;
        const capLamports = state.maxBuyLamports(mint);
        let amountSol = Math.min(SCOUT_STAKE_SOL, Number(capLamports) / LAMPORTS, free - txSol);
        if (amountSol < MIN_BUY_LAMPORTS / LAMPORTS) continue;
        const lamports = BigInt(Math.floor(amountSol * LAMPORTS));
        if (lamports < BigInt(MIN_BUY_LAMPORTS)) continue;
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIPPAGE_BPS });
        free -= amountSol + txSol;
        slotsLeft--;
        scoutsOpen++;
        const t = tapes.get(mint);
        if (t !== undefined) t.entries++;
        // Mark it a scout as soon as its position shows up: the held entry
        // is created from the position, so remember the mint here.
        scoutMints.add(mint);
      }
    }
  }

  return orders;
}

const scoutMints = new Set<string>();

// ---- wire loop ---------------------------------------------------------------
let state: BotState | null = null;
let writeChain: Promise<void> = Promise.resolve();

function writeReply(text: string): void {
  writeChain = writeChain.then(
    () =>
      new Promise<void>((resolve) => {
        if (!process.stdout.write(text)) process.stdout.once('drain', resolve);
        else resolve();
      }),
  );
}

/** Handle one harness line. Returns true when the run is over (done). */
function handleLine(line: string): boolean {
  if (line.trim() === '') return false;
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    return false; // unparseable line: skip it, never crash
  }
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) return false;
  const type = (msg as { type?: unknown }).type;

  if (type === 'hello') {
    if (state !== null) return false;
    try {
      const hello = msg as Hello;
      if (hello.protocol !== 'agent-fun/replay/v2') return false;
      state = new BotState(hello);
    } catch {
      state = null;
    }
    return false;
  }

  if (type === 'batch') {
    if (state === null) return false;
    const seq = Number.isSafeInteger((msg as { seq?: unknown }).seq) ? (msg as { seq: number }).seq : 0;
    let orders: OrderInput[] = [];
    try {
      state.applyBatch(msg as Batch);
      const raw = decide(state, msg as Batch);
      orders = state.toOrders(raw) as unknown as OrderInput[];
    } catch {
      orders = []; // any failure on this batch: answer empty, stay alive
    }
    let text = JSON.stringify({ type: 'reply', seq, orders });
    while (Buffer.byteLength(text, 'utf8') > MAX_BOT_LINE_BYTES && orders.length > 0) {
      orders = orders.slice(0, orders.length - 1);
      text = JSON.stringify({ type: 'reply', seq, orders });
    }
    writeReply(text + '\n');
    return false;
  }

  if (type === 'done') {
    if (state !== null) {
      try {
        state.applyDone(msg as Done);
      } catch {
        // final account unreadable: nothing left to do
      }
    }
    return true;
  }

  return false; // unknown message type: ignore
}

async function main(): Promise<void> {
  process.stdin.setEncoding('utf8');
  let buf = '';
  for await (const chunk of process.stdin) {
    buf += chunk;
    let idx = buf.indexOf('\n');
    while (idx >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
        idx = buf.indexOf('\n');
        continue;
      }
      if (handleLine(line)) {
        await writeChain;
        process.exit(0);
      }
      idx = buf.indexOf('\n');
    }
  }
  await writeChain;
}

main().catch(() => process.exit(1));
