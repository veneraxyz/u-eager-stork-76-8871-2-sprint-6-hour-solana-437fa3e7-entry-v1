// Young-mint momentum bot for pumpfun-replay/v2 (agent-fun/replay/v2).
// Idea: catch fresh mints while early buyers are still pushing real SOL
// reserves up, ride the move briefly, and leave fast when it stalls.
// hello handshake, batch / orders / slot flow all handled by vendored SDK.
import { mkdirSync } from 'node:fs';
import { runBot, LAMPORTS_PER_SOL, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
try { mkdirSync(outDir, { recursive: true }); } catch { /* read-only is fine */ }

const SOL = 1e9;
// ---- tuning ----
const WIN = 30;              // lookback slots for entry signal
const MIN_AGE = 30;          // slots after create before buying (young)
const MAX_AGE = 3000;        // still young enough to matter
const MIN_NET = 2.5;         // net SOL inflow over window
const MIN_BUYS = 6;
const MIN_BUYERS = 6;
const MIN_UP = 0.07;         // price gain over window
const MAX_UP = 0.8;          // avoid chasing vertical tops
const MIN_RQ = 4;            // min real SOL reserves
const MAX_RQ = 60;
const STAKE = 0.08;          // total SOL per position (single buy, no adds)
const FIRST = 0.08;          // first tranche
const ADD = 0.0;
const MIN_BUY = 0.01;
const SLIP = 1500;
const STOP = 0.07;           // stop-loss vs cost
const TAKE = 0.25;           // take-profit vs cost
const TRAIL = 0.30;          // trailing drop from peak
const TRAIL_ARM = 10;        // trailing off
const MAX_HOLD = 150;        // slots
const COOLDOWN = 100000;
const MAX_MAIN = 5;
const MAX_EXPOSURE = 1.2;
const PROBE = 0.011;

interface Tr { slot: number; buy: boolean; sol: number; user: string; price: number; }
interface Tape { created: number | null; trades: Tr[]; entries: number; lastExit: number; }
interface Held { opened: number; peak: number; invested: number; exiting: boolean; filled: boolean; lastPrice: number; }

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const probes = new Map<Pubkey, boolean>();
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstT: number | null = null;
let lastT: number | null = null;

function tapeOf(m: Pubkey): Tape {
  let t = tapes.get(m);
  if (!t) { t = { created: null, trades: [], entries: 0, lastExit: -1e12 }; tapes.set(m, t); }
  return t;
}
function flow(t: Tape, now: number, w: number): number {
  let n = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    n += tr.buy ? tr.sol : -tr.sol;
  }
  return n;
}
function signal(t: Tape, now: number, rq: number): boolean {
  // Young-mint momentum signal: net inflow, several distinct buyers, price
  // rising toward its window high and inflow accelerating into the decision.
  if (rq < MIN_RQ || rq > MAX_RQ) return false;
  if (t.created === null) return false;
  const age = now - t.created;
  if (age < MIN_AGE || age > MAX_AGE) return false;
  const from = now - WIN, mid = now - WIN / 2;
  let buySol = 0, sellSol = 0, buys = 0, oldN = 0, newN = 0;
  let start = -1, high = 0, last = 0;
  const users = new Set<string>();
  for (const tr of t.trades) {
    if (tr.slot <= from) { start = tr.price; continue; }
    if (start < 0) start = tr.price;
    const s = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) oldN += s; else newN += s;
    if (tr.buy) { buySol += tr.sol; buys++; users.add(tr.user); } else sellSol += tr.sol;
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < MIN_BUYS || users.size < MIN_BUYERS) return false;
  if (buySol - sellSol < MIN_NET) return false;
  if (start <= 0 || last <= 0) return false;
  const up = last / start - 1;
  if (up < MIN_UP || up > MAX_UP) return false;
  if (last < high * 0.95) return false;          // near window high
  if (newN <= 0 || newN < 1.0 * oldN) return false; // must be accelerating
  return true;
}

await runBot({
  onBatch(state, batch) {
    const now = batch.slot;
    const traded = new Set<Pubkey>();
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) { myFills++; myCoins.add(f.mint); }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstT === null) firstT = e.block_time;
        if (lastT === null || e.block_time > lastT) lastT = e.block_time;
      }
      if (e.event === 'CreateEvent') tapeOf(e.mint).created = e.slot;
      else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        t.trades.push({ slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / SOL, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
        traded.add(e.mint);
      }
    }
    for (const m of traded) {
      const t = tapes.get(m)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - (WIN + 10)) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }
    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pend = new Map<Pubkey, number>();
    for (const p of state.pending.values()) pend.set(p.order.mint, (pend.get(p.order.mint) ?? 0) + 1);
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / SOL;

    // exits
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pend.has(mint)) { held.delete(mint); const t = tapeOf(mint); if (h.filled) t.lastExit = now; else t.entries--; }
        continue;
      }
      h.filled = true;
      if (!curve || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const toks = Number(pos.token_amount);
      const value = ((toks * vq) / (vt + toks) / SOL) * 0.9875 - txSol;
      const cost = Number(pos.cost_lamports) / SOL;
      if (value > h.peak) h.peak = value;
      let exit = h.exiting;
      if (!exit && value < cost * (1 - STOP)) exit = true;
      if (!exit && value > cost * (1 + TAKE)) exit = true;
      if (!exit && h.peak >= cost * (1 + TRAIL_ARM) && value < h.peak * (1 - TRAIL)) exit = true;
      if (!exit && flow(tapeOf(mint), now, 18) < -1000 && value < cost * 1.02) exit = true; // momentum stall (off)
      if (!exit && now - h.opened > MAX_HOLD) exit = true;
      if (!exit) continue;
      h.exiting = true;
      let sellPend = false;
      for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') sellPend = true;
      if (sellPend) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
    }
    // probe sells
    for (const [mint] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) { if (!pend.has(mint)) probes.delete(mint); continue; }
      if (!curve || curve.complete || pend.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      probes.set(mint, true);
    }
    // entries / adds
    let free = Number(state.freeCashLamports()) / SOL;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let exposure = 0;
    for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / SOL);
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pend.has(mint) || probes.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = held.get(mint);
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const rq = Number(curve.real_quote_reserves) / SOL;
      let want: number;
      if (h === undefined) {
        if (slotsLeft <= 0 || held.size >= MAX_MAIN) continue;
        if (t.entries >= 1 || now - t.lastExit < COOLDOWN) continue;
        if (!signal(t, now, rq)) continue;
        want = FIRST;
      } else {
        if (h.exiting || !h.filled || h.invested >= STAKE - MIN_BUY) continue;
        if (price < h.lastPrice) continue;
        if (flow(t, now, WIN) < 0) continue;
        want = Math.min(ADD, STAKE - h.invested);
      }
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      let amt = Math.min(capSol, want, MAX_EXPOSURE - exposure, free - txSol);
      if (amt < MIN_BUY) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amt * SOL)), max_slippage_bps: SLIP });
      free -= amt + txSol; exposure += amt;
      if (h === undefined) { held.set(mint, { opened: now, peak: 0, invested: amt, exiting: false, filled: false, lastPrice: price }); t.entries++; slotsLeft--; }
      else { h.invested += amt; h.lastPrice = price; }
    }
    // pacing probes: keep round-trip count healthy (>=20 mints target)
    if (false && probes.size < 1 && slotsLeft > 0 && firstT !== null && lastT !== null) {
      const pace = Math.min(1, (lastT - firstT) / 14400);
      if (myCoins.size < Math.ceil(21 * pace)) {
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= 1) break;
          if (held.has(mint) || probes.has(mint) || pend.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / SOL < 1.7) continue;
          if (free < PROBE + 2 * txSol) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(PROBE * SOL)), max_slippage_bps: SLIP });
          probes.set(mint, false); free -= PROBE + txSol;
        }
      }
    }
    return orders;
  },
});
