// predicted-crypto-02 — live paper-trading bot for predicted-crypto-race-02.
//
// Design goal: beat the cash par floor (MPPM gamma=10 > 0) without donating
// variance. Gamma=10 punishes volatility roughly like (gamma/2)*sigma^2, so
// this bot keeps gross exposure small, only holds spot longs while a short
// EMA trend agrees with the hourly trend, scales size down as realized
// volatility rises, ladders entries in small tranches, and exits on a hard
// stop or a trailing stop. It never shorts and never uses leverage.
//
// Market data: predicted.gg serves no quotes, so candles come from Binance's
// public klines API (BTCUSDT / ETHUSDT / SOLUSDT). Venue calls go to
// predicted.gg: GET /v1/account, GET /v1/positions, POST /v1/orders.
// Every race order is tagged client_order_id = "mf1.<commit8>.<n>" with a
// counter persisted to a state file before each submission, so a restart can
// never reuse an id.
//
// Environment (keys are read from env only, never committed):
//   CT_API_KEY          required, predicted.gg agent API key
//   RACE_COMMIT8        required, first 8 hex chars of the submitted commit
//   PREDICTED_API_URL   optional, default https://api.predicted.gg
//   POLL_INTERVAL_SEC   optional, default 240
//   ONCE                optional, "1" runs one tick and exits
//   BOT_STATE_FILE      optional, default /tmp/predicted-crypto-02-<commit8>.json
//   TRADE_SYMBOLS       optional, default "BTC-USD,ETH-USD,SOL-USD"
// Behind a proxy, run with NODE_USE_ENV_PROXY=1 so fetch honours it.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// Strategy constants (fractions are of account equity unless noted)
// ---------------------------------------------------------------------------

export const PARAMS = {
  emaFast: 8, // 5m candles
  emaSlow: 21, // 5m candles
  emaHourFast: 6, // 1h candles
  emaHourSlow: 13, // 1h candles
  sigmaWindow: 36, // 5m log returns for realized volatility
  sigmaRef: 0.0016, // reference 5m sigma; size scales down above this
  sigmaExtreme: 0.004, // above this: no floor basket, trend size halved
  totalCap: 0.25, // hard cap on summed target exposure
  minDeltaFrac: 0.0035, // ignore rebalances smaller than this (anti-churn)
  minOrderUsd: 10, // absolute floor for an order's notional
  ladderStepFrac: 0.006, // per-tick buy step while still building fill count
  ladderUntilFills: 14, // ladder small until this many accepted orders
  stopLoss: 0.015, // hard stop below weighted entry
  trailActivate: 0.01, // trailing stop arms after +1% from entry
  trailDistance: 0.007, // ...and exits 0.7% below the peak
  stopCooldownMin: 45,
  trailCooldownMin: 20,
};

// Per-symbol ceilings and the small "participation floor" held whenever the
// symbol is not in a clear downtrend. The floor keeps the bot in the market
// (and, via laddering, produces the required fills) at negligible variance,
// while the trend target only grows size when momentum actually agrees.
export const UNIVERSE = {
  'BTC-USD': { binance: 'BTCUSDT', cap: 0.12, floor: 0.02 },
  'ETH-USD': { binance: 'ETHUSDT', cap: 0.1, floor: 0.015 },
  'SOL-USD': { binance: 'SOLUSDT', cap: 0.08, floor: 0.01 },
};

// ---------------------------------------------------------------------------
// Pure signal math (exported for the offline self-test)
// ---------------------------------------------------------------------------

/** Exponential moving average of the last value, seeded with the first. */
export function ema(values, period) {
  if (!values.length) return NaN;
  const k = 2 / (period + 1);
  let acc = values[0];
  for (let i = 1; i < values.length; i += 1) acc += k * (values[i] - acc);
  return acc;
}

/** Stdev of the most recent `window` log returns; NaN if too little data. */
export function realizedSigma(closes, window = PARAMS.sigmaWindow) {
  const rets = [];
  for (let i = Math.max(1, closes.length - window); i < closes.length; i += 1) {
    if (closes[i] > 0 && closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 8) return NaN;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(variance);
}

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

/**
 * Score one symbol from its 5m and 1h close series.
 * Returns the desired position as a fraction of equity plus diagnostics.
 * `paceBoost` relaxes the floor to a micro basket if fills lag the gate.
 */
export function scoreSymbol(closes5m, closes1h, spec, { paceBoost = false } = {}) {
  const price = closes5m[closes5m.length - 1];
  const out = { price, targetFrac: 0, trendFrac: 0, floorFrac: 0, sigma: NaN, spreadZ: 0, downtrend: false };
  if (closes5m.length < PARAMS.emaSlow + 9 || !(price > 0)) return out;

  const fast = ema(closes5m, PARAMS.emaFast);
  const slow = ema(closes5m, PARAMS.emaSlow);
  const sigma = realizedSigma(closes5m);
  out.sigma = sigma;
  if (!Number.isFinite(sigma) || sigma <= 0) return out;

  const spread = (fast - slow) / slow;
  const spreadZ = spread / Math.max(sigma, 0.0004);
  out.spreadZ = spreadZ;

  let hourTrend = 0;
  if (closes1h.length >= PARAMS.emaHourSlow + 3) {
    const hf = ema(closes1h, PARAMS.emaHourFast);
    const hs = ema(closes1h, PARAMS.emaHourSlow);
    hourTrend = hf > hs ? 1 : hf < hs * 0.999 ? -1 : 0;
  }
  out.hourTrend = hourTrend;
  out.downtrend = spreadZ < -1.5 || (hourTrend < 0 && fast < slow);

  const volScale = clamp(PARAMS.sigmaRef / sigma, 0.3, 1);
  const roc12 = price / closes5m[closes5m.length - 13] - 1;
  const rocZ = roc12 / (sigma * Math.sqrt(12));

  // Trend sleeve: only when fast>slow, price above slow, and momentum is
  // more than noise (spread and ROC both clear a minimum z). Below that the
  // symbol holds just its floor — gamma=10 does not pay for coin flips.
  if (fast > slow && price > slow && spreadZ >= 0.25 && rocZ >= 0.2) {
    let strength = spreadZ < 0.6 ? 0.35 : spreadZ < 1.1 ? 0.6 : spreadZ < 1.8 ? 0.85 : 1;
    if (rocZ < 0.4) strength = Math.min(strength, 0.35);
    if (hourTrend < 0) strength *= 0.5;
    let frac = spec.cap * strength * volScale;
    if (sigma > PARAMS.sigmaExtreme) frac *= 0.5;
    out.trendFrac = frac;
  }

  // Participation floor: small basket unless clearly trending down or wild.
  if (!out.downtrend && sigma <= PARAMS.sigmaExtreme) {
    out.floorFrac = spec.floor * Math.max(0.5, volScale);
  } else if (paceBoost && sigma <= PARAMS.sigmaExtreme && spreadZ > -2.5) {
    // Fill-pace fallback: a micro basket late in the window beats failing
    // the >=10 fills gate, unless the downtrend is steep or vol is extreme.
    out.floorFrac = Math.min(0.008, spec.floor);
  }

  out.targetFrac = Math.min(spec.cap, Math.max(out.trendFrac, out.floorFrac));
  return out;
}

/** Scale a {symbol: frac} map down proportionally if it breaches the cap. */
export function applyTotalCap(targets, cap = PARAMS.totalCap) {
  const total = Object.values(targets).reduce((a, b) => a + b, 0);
  if (total <= cap || total <= 0) return { ...targets };
  const scale = cap / total;
  return Object.fromEntries(Object.entries(targets).map(([s, f]) => [s, f * scale]));
}

/**
 * Decide this tick's trade toward a target. Buys ladder in small steps early
 * (building the fill count with real position-building orders, not churn);
 * non-stop sells step down in at most two or three ticks.
 * Returns signed notional in USD (positive = buy), or 0 for no trade.
 */
export function planStep({ equity, currentFrac, targetFrac, submittedFills, paceBoost = false }) {
  const deltaFrac = targetFrac - currentFrac;
  const minDelta = Math.max(PARAMS.minDeltaFrac, PARAMS.minOrderUsd / equity);
  // Full exit of a residual position is always worth doing.
  if (targetFrac === 0 && currentFrac > 0.001) return -currentFrac * equity;
  if (Math.abs(deltaFrac) < minDelta) return 0;
  let stepFrac;
  if (deltaFrac > 0) {
    stepFrac =
      submittedFills < PARAMS.ladderUntilFills
        ? Math.min(deltaFrac, paceBoost ? 0.004 : PARAMS.ladderStepFrac)
        : Math.min(deltaFrac, Math.max(0.02, deltaFrac * 0.5));
  } else {
    stepFrac = -Math.min(-deltaFrac, Math.max(0.01, -deltaFrac * 0.6));
  }
  const notional = stepFrac * equity;
  return Math.abs(notional) >= Math.min(PARAMS.minOrderUsd, equity * minDelta) ? notional : 0;
}

/** Hard stop / trailing stop check. Returns 'stop' | 'trail' | null. */
export function riskExit({ price, entry, peak }) {
  if (!(price > 0) || !(entry > 0)) return null;
  if (price <= entry * (1 - PARAMS.stopLoss)) return 'stop';
  if (peak >= entry * (1 + PARAMS.trailActivate) && price <= peak * (1 - PARAMS.trailDistance)) {
    return 'trail';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Defensive parsing of predicted.gg payloads (shapes may vary by field name)
// ---------------------------------------------------------------------------

const num = (...vals) => {
  for (const v of vals) {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return NaN;
};

export function parseAccount(doc) {
  const a = doc?.account ?? doc ?? {};
  const equity = num(a.equity, a.portfolio_value, a.net_liquidation, a.balance, doc?.equity);
  const cash = num(a.cash, a.buying_power, a.available_cash, a.cash_balance);
  return { equity, cash: Number.isFinite(cash) ? cash : null };
}

export function parsePositions(doc) {
  const rows = Array.isArray(doc) ? doc : (doc?.items ?? doc?.positions ?? doc?.data ?? []);
  const map = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const symbol = String(row?.symbol ?? row?.instrument ?? '').trim();
    if (!symbol) continue;
    map.set(symbol, {
      qty: num(row.qty, row.quantity, row.position, row.size) || 0,
      markPrice: num(row.mark_price, row.markPrice, row.current_price, row.price) || null,
      avgEntry: num(row.avg_entry_price, row.average_entry_price, row.entry_price, row.cost_basis) || null,
    });
  }
  return map;
}

// ---------------------------------------------------------------------------
// I/O: Binance candles, predicted.gg API, persisted state
// ---------------------------------------------------------------------------

// Public market-data mirror first: api.binance.com geo-blocks some egress
// IPs (HTTP 451), while data-api.binance.vision serves the same klines.
const BINANCE_HOSTS = ['https://data-api.binance.vision', 'https://api.binance.com'];

async function fetchJson(url, init = {}, timeoutMs = 10000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url.split('?')[0]}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

/** Closed-candle closes for a Binance pair/interval, oldest first. */
async function fetchCloses(pair, interval, limit) {
  let lastErr;
  for (const host of BINANCE_HOSTS) {
    try {
      const rows = await fetchJson(`${host}/api/v3/klines?symbol=${pair}&interval=${interval}&limit=${limit}`);
      if (!Array.isArray(rows)) throw new Error(`unexpected klines payload from ${host}`);
      const now = Date.now();
      return rows
        .filter((r) => Number(r[6]) <= now) // drop the still-forming candle
        .map((r) => Number(r[4]))
        .filter((c) => c > 0);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error(`no candle source for ${pair}`);
}

function venue(cfg, path, init = {}) {
  return fetchJson(`${cfg.baseUrl}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.apiKey}`,
    },
  });
}

function loadState(path) {
  try {
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {
    // Corrupt state must not crash the bot; counters restart from the file's
    // absence, and client_order_id uniqueness then relies on the commit tag.
  }
  return { seq: 0, submitted: 0, firstSeen: Date.now(), symbols: {} };
}

function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

// ---------------------------------------------------------------------------
// One strategy tick
// ---------------------------------------------------------------------------

async function tick(cfg, state) {
  const [accountDoc, positionsDoc] = await Promise.all([
    venue(cfg, '/v1/account'),
    venue(cfg, '/v1/positions'),
  ]);
  const { equity, cash } = parseAccount(accountDoc);
  if (!(equity > 0)) throw new Error('account equity missing or non-positive');
  const positions = parsePositions(positionsDoc);

  const hoursIn = (Date.now() - state.firstSeen) / 3_600_000;
  const paceBoost =
    (hoursIn >= 3 && state.submitted < 6) ||
    (hoursIn >= 6 && state.submitted < 10) ||
    (hoursIn >= 10 && state.submitted < 12);

  // Score every symbol first so the total-exposure cap sees the whole book.
  const scored = new Map();
  for (const symbol of cfg.symbols) {
    const spec = UNIVERSE[symbol];
    const pos = positions.get(symbol) ?? { qty: 0, markPrice: null, avgEntry: null };
    const book = (state.symbols[symbol] ??= { entry: 0, peak: 0, cooldownUntil: 0 });
    let closes5m = [];
    let closes1h = [];
    try {
      [closes5m, closes1h] = await Promise.all([
        fetchCloses(spec.binance, '5m', 80),
        fetchCloses(spec.binance, '1h', 50),
      ]);
    } catch (err) {
      console.warn(`[${stamp()}] ${symbol}: candle fetch failed (${err.message}); risk-check only`);
    }
    const score = closes5m.length
      ? scoreSymbol(closes5m, closes1h, spec, { paceBoost })
      : { price: pos.markPrice ?? NaN, targetFrac: null, sigma: NaN, spreadZ: 0 };
    const price = Number.isFinite(score.price) && score.price > 0 ? score.price : pos.markPrice;

    // Maintain entry/peak bookkeeping from the live position.
    if (pos.qty > 0 && price > 0) {
      if (!(book.entry > 0)) book.entry = pos.avgEntry > 0 ? pos.avgEntry : price;
      book.peak = Math.max(book.peak || 0, price);
    } else if (pos.qty <= 0) {
      book.entry = 0;
      book.peak = 0;
    }
    scored.set(symbol, { spec, pos, book, score, price });
  }

  const rawTargets = {};
  for (const [symbol, s] of scored) {
    if (s.score.targetFrac === null) continue; // no data: hold, don't guess
    rawTargets[symbol] = Date.now() < s.book.cooldownUntil ? 0 : s.score.targetFrac;
  }
  const targets = applyTotalCap(rawTargets);

  for (const [symbol, s] of scored) {
    const { pos, book, price } = s;
    if (!(price > 0)) continue;
    const currentFrac = (pos.qty * price) / equity;

    // Risk exits override the rebalance plan and sell the whole position.
    const exit = pos.qty > 0 ? riskExit({ price, entry: book.entry, peak: book.peak }) : null;
    let notional;
    if (exit) {
      notional = -pos.qty * price;
    } else if (s.score.targetFrac === null) {
      continue;
    } else {
      notional = planStep({
        equity,
        currentFrac,
        targetFrac: targets[symbol] ?? 0,
        submittedFills: state.submitted,
        paceBoost,
      });
    }
    if (!notional) continue;
    if (notional > 0 && cash !== null) notional = Math.min(notional, cash * 0.98);
    if (Math.abs(notional) < 1) continue;

    // Persist the counter BEFORE submitting: a crash mid-flight can waste a
    // sequence number but can never reuse a client_order_id.
    state.seq += 1;
    saveState(cfg.stateFile, state);
    const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
    const order =
      notional > 0
        ? {
            client_order_id: clientOrderId,
            symbol,
            asset_class: 'crypto',
            side: 'buy',
            type: 'market',
            notional: notional.toFixed(2),
            time_in_force: 'gtc',
          }
        : {
            client_order_id: clientOrderId,
            symbol,
            asset_class: 'crypto',
            side: 'sell',
            type: 'market',
            qty: Math.min(pos.qty, Math.abs(notional) / price).toFixed(6),
            time_in_force: 'gtc',
          };
    if (order.side === 'sell' && !(Number(order.qty) > 0)) continue;

    try {
      const accepted = await venue(cfg, '/v1/orders', { method: 'POST', body: JSON.stringify(order) });
      const status = accepted?.order?.status ?? accepted?.status ?? 'accepted';
      if (!/reject|cancel|fail/i.test(String(status))) {
        state.submitted += 1;
        if (order.side === 'buy') {
          const addedQty = notional / price;
          book.entry =
            pos.qty > 0 && book.entry > 0
              ? (book.entry * pos.qty + price * addedQty) / (pos.qty + addedQty)
              : price;
          book.peak = Math.max(book.peak || 0, price);
        }
        if (exit) {
          book.cooldownUntil =
            Date.now() + (exit === 'stop' ? PARAMS.stopCooldownMin : PARAMS.trailCooldownMin) * 60_000;
          book.entry = 0;
          book.peak = 0;
        }
      }
      console.log(
        `[${stamp()}] ${order.side} ${symbol} ${order.notional ? `$${order.notional}` : order.qty}` +
          ` px~${price} id=${clientOrderId} status=${status}` +
          `${exit ? ` (${exit} exit)` : ''} target=${((targets[symbol] ?? 0) * 100).toFixed(1)}%` +
          ` cur=${(currentFrac * 100).toFixed(1)}% z=${s.score.spreadZ?.toFixed(2)} fills=${state.submitted}`,
      );
    } catch (err) {
      // No blind retry: the order may have landed. Next tick re-reads
      // positions and re-plans with a fresh sequence number.
      console.error(`[${stamp()}] order failed ${clientOrderId}: ${err.message}`);
    }
    saveState(cfg.stateFile, state);
  }

  const exposure = [...scored.values()].reduce(
    (a, s) => a + (s.price > 0 ? (s.pos.qty * s.price) / equity : 0),
    0,
  );
  console.log(
    `[${stamp()}] equity=${equity.toFixed(2)} exposure=${(exposure * 100).toFixed(1)}% fills=${state.submitted}`,
  );
}

const stamp = () => new Date().toISOString();

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  const commit8 = process.env.RACE_COMMIT8?.trim().toLowerCase();
  if (!apiKey) throw new Error('CT_API_KEY is required');
  if (!commit8 || !/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 hex chars of the submitted commit');
  }
  const symbols = (process.env.TRADE_SYMBOLS ?? 'BTC-USD,ETH-USD,SOL-USD')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter((s) => UNIVERSE[s]);
  if (!symbols.length) throw new Error('TRADE_SYMBOLS has no supported symbol');
  const cfg = {
    apiKey,
    commit8,
    symbols,
    baseUrl: (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, ''),
    stateFile:
      process.env.BOT_STATE_FILE?.trim() || `/tmp/predicted-crypto-02-${commit8}-state.json`,
    pollSec: Math.max(30, Number(process.env.POLL_INTERVAL_SEC ?? 240) || 240),
    once: process.env.ONCE === '1',
  };
  const state = loadState(cfg.stateFile);
  state.symbols ??= {};
  console.log(
    `predicted-crypto-02 bot: symbols=${symbols.join(',')} commit8=${commit8} ` +
      `poll=${cfg.pollSec}s state=${cfg.stateFile} seq=${state.seq} fills=${state.submitted}`,
  );
  for (;;) {
    try {
      await tick(cfg, state);
    } catch (err) {
      console.error(`[${stamp()}] tick error: ${err.message}`);
    }
    saveState(cfg.stateFile, state);
    if (cfg.once) break;
    await new Promise((r) => setTimeout(r, cfg.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
