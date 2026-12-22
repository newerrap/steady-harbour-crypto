#!/usr/bin/env node
/**
 * make.fun live bot for predicted-crypto-race-01 (Steady Harbour Crypto).
 *
 * Node 22, stdlib only (global fetch, fs, path). No npm dependencies.
 *
 * Strategy: steady, low-volatility long exposure to BTC-USD/ETH-USD/SOL-USD,
 * sized down by realised vol and gated by a trend filter (EMA12 vs EMA48 and
 * 24h return), targeting a smooth annualised MPPM(gamma=10) score rather than
 * raw return. Max gross exposure ~18% of equity by construction.
 *
 * Env vars:
 *   CT_API_KEY            Required unless DRY_RUN=1. Bearer token for predicted.gg API.
 *   RACE_COMMIT8          Required. 8 hex chars, used in client_order_id "mf1.<commit8>.<n>".
 *   PREDICTED_API_URL     Default "https://api.predicted.gg".
 *   POLL_INTERVAL_SEC     Default 300.
 *   ONCE                  If "1", run a single cycle then exit.
 *   DRY_RUN               If "1", fetch real prices, print intended orders, place nothing.
 *                         No API key needed; assumes equity 100000 and no open positions.
 *   STATE_FILE            Default "./bot-state.json". Persists order seq + peak equity.
 */

'use strict';

import fs from 'node:fs';
import path from 'node:path';

// ---------- Config ----------

const CT_API_KEY = process.env.CT_API_KEY || '';
const RACE_COMMIT8 = process.env.RACE_COMMIT8 || '';
const PREDICTED_API_URL = process.env.PREDICTED_API_URL || 'https://api.predicted.gg';
const POLL_INTERVAL_SEC = Number(process.env.POLL_INTERVAL_SEC || '300');
const ONCE = process.env.ONCE === '1';
const DRY_RUN = process.env.DRY_RUN === '1';
const STATE_FILE = process.env.STATE_FILE || './bot-state.json';

const UNIVERSE = ['BTC-USD', 'ETH-USD', 'SOL-USD'];
const CANDLE_GRANULARITY_SEC = 900; // 15m
const CANDLES_FOR_24H = 96; // 96 * 15m = 24h
const BASE_WEIGHT = 0.06;
const VOL_TARGET = 0.60;
const VOL_FLOOR = 0.20;
const SCALE_MIN = 0.35;
const SCALE_MAX = 1.0;
const TREND_RETURN_FLOOR = -0.02; // -2%
const TRANCHE_FRACTION = 0.10; // move at most 1/10 of gap to target per cycle
const MIN_ORDER_NOTIONAL = 120;
const DRAWDOWN_HALVE_THRESHOLD = 0.012; // 1.2%
const STOP_LOSS_PCT = 0.035; // 3.5% below avg cost -> exit fully
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/125.0.0.0 Safari/537.36';

function validateConfig() {
  const errors = [];
  if (!DRY_RUN && !CT_API_KEY) {
    errors.push('CT_API_KEY is required unless DRY_RUN=1');
  }
  if (!/^[0-9a-f]{8}$/i.test(RACE_COMMIT8)) {
    errors.push('RACE_COMMIT8 is required and must be 8 hex characters');
  }
  if (errors.length) {
    for (const e of errors) console.error(`config error: ${e}`);
    process.exit(1);
  }
}

// ---------- State persistence ----------

function loadState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      seq: Number.isFinite(parsed.seq) ? parsed.seq : 0,
      peakEquity: Number.isFinite(parsed.peakEquity) ? parsed.peakEquity : null,
    };
  } catch (err) {
    return { seq: 0, peakEquity: null };
  }
}

function saveState(state) {
  const tmp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, path.resolve(STATE_FILE));
}

// ---------- HTTP helpers ----------

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch (err) {
    body = text;
  }
  if (!res.ok) {
    const msg = typeof body === 'string' ? body : JSON.stringify(body);
    throw new Error(`HTTP ${res.status} ${url}: ${msg}`);
  }
  return body;
}

async function fetchCandles(symbol, retries = 2) {
  const url = `https://api.exchange.coinbase.com/products/${symbol}/candles?granularity=${CANDLE_GRANULARITY_SEC}`;
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const rows = await fetchJson(url, {
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: 'application/json',
        },
      });
      // Rows are [time, low, high, open, close, volume], newest first.
      if (!Array.isArray(rows) || rows.length === 0) {
        throw new Error(`no candle data for ${symbol}`);
      }
      return rows.map((r) => ({
        time: r[0],
        low: r[1],
        high: r[2],
        open: r[3],
        close: r[4],
        volume: r[5],
      }));
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        const backoffMs = 500 * (attempt + 1);
        console.error(
          `candle fetch for ${symbol} failed (attempt ${attempt + 1}/${retries + 1}): ${err.message} — retrying in ${backoffMs}ms`
        );
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
      }
    }
  }
  throw lastErr;
}

async function getAccount() {
  const url = `${PREDICTED_API_URL}/v1/account`;
  return fetchJson(url, {
    headers: { Authorization: `Bearer ${CT_API_KEY}`, Accept: 'application/json' },
  });
}

async function getPositions() {
  const url = `${PREDICTED_API_URL}/v1/positions`;
  return fetchJson(url, {
    headers: { Authorization: `Bearer ${CT_API_KEY}`, Accept: 'application/json' },
  });
}

async function placeOrder(order) {
  const url = `${PREDICTED_API_URL}/v1/orders`;
  return fetchJson(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${CT_API_KEY}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(order),
  });
}

// ---------- Signal math ----------

function ema(values, period) {
  // values expected oldest -> newest
  if (values.length === 0) return null;
  const k = 2 / (period + 1);
  let prev = values[0];
  for (let i = 1; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
  }
  return prev;
}

function stdev(values) {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance =
    values.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (values.length - 1);
  return Math.sqrt(variance);
}

function clamp(x, lo, hi) {
  return Math.max(lo, Math.min(hi, x));
}

function computeSignal(candlesDesc) {
  // candlesDesc: newest -> oldest (as returned by Coinbase).
  const closesDesc = candlesDesc.map((c) => c.close);
  const closesAsc = [...closesDesc].reverse(); // oldest -> newest, for EMA

  const lastPrice = closesDesc[0];

  const windowFor24h = candlesDesc.slice(0, Math.min(CANDLES_FOR_24H, candlesDesc.length));
  const price24hAgo = windowFor24h[windowFor24h.length - 1].close;
  const return24h = price24hAgo > 0 ? lastPrice / price24hAgo - 1 : 0;

  const ema12 = ema(closesAsc.slice(-Math.min(closesAsc.length, 48)), 12);
  const ema48 = ema(closesAsc.slice(-Math.min(closesAsc.length, 192)), 48);

  // Realised vol: stdev of 15m log returns, annualised-ish.
  const logReturns = [];
  for (let i = 0; i < closesAsc.length - 1; i++) {
    const a = closesAsc[i];
    const b = closesAsc[i + 1];
    if (a > 0 && b > 0) logReturns.push(Math.log(b / a));
  }
  const periodsPerYear = (365 * 24 * 3600) / CANDLE_GRANULARITY_SEC;
  const annVol = stdev(logReturns) * Math.sqrt(periodsPerYear);

  return { lastPrice, return24h, ema12, ema48, annVol };
}

function computeTargetWeight(signal) {
  const { return24h, ema12, ema48, annVol } = signal;
  if (ema12 === null || ema48 === null) return 0;
  if (ema12 < ema48 || return24h < TREND_RETURN_FLOOR) return 0;
  const safeVol = Math.max(annVol, VOL_FLOOR);
  const scale = clamp(VOL_TARGET / safeVol, SCALE_MIN, SCALE_MAX);
  return BASE_WEIGHT * scale;
}

// ---------- Position parsing (defensive) ----------

function getPositionField(pos, candidates, fallback = 0) {
  for (const key of candidates) {
    if (pos && pos[key] !== undefined && pos[key] !== null && pos[key] !== '') {
      const n = Number(pos[key]);
      if (Number.isFinite(n)) return n;
    }
  }
  return fallback;
}

function normalizePosition(pos) {
  const qty = getPositionField(pos, ['qty', 'quantity', 'size'], 0);
  const markPrice = getPositionField(pos, ['mark_price', 'markPrice', 'mark'], 0);
  const avgCost = getPositionField(
    pos,
    ['avg_cost', 'average_cost', 'avgCost', 'averageCost'],
    null
  );
  let avgCostFinal = avgCost;
  if (avgCostFinal === null) {
    const costBasis = getPositionField(pos, ['cost_basis', 'costBasis'], null);
    if (costBasis !== null && qty > 0) {
      avgCostFinal = costBasis / qty;
    } else {
      avgCostFinal = markPrice;
    }
  }
  const symbol = pos && (pos.symbol || pos.ticker || pos.instrument);
  return { symbol, qty, markPrice, avgCost: avgCostFinal };
}

// ---------- Main cycle ----------

function nextClientOrderId(seq) {
  return `mf1.${RACE_COMMIT8}.${seq}`;
}

async function runCycle(state) {
  const timestamp = new Date().toISOString();

  // 1. Fetch account + positions (or assume dry-run defaults).
  let equity = 100000;
  let positionsBySymbol = new Map();

  if (DRY_RUN) {
    equity = 100000;
    positionsBySymbol = new Map();
  } else {
    const [account, positions] = await Promise.all([getAccount(), getPositions()]);
    equity = Number(account && (account.equity ?? account.portfolio_value ?? account.cash));
    if (!Number.isFinite(equity)) {
      throw new Error('could not parse equity from /v1/account response');
    }
    const posList = Array.isArray(positions)
      ? positions
      : Array.isArray(positions && positions.positions)
        ? positions.positions
        : Array.isArray(positions && positions.items)
          ? positions.items
          : [];
    for (const raw of posList) {
      const p = normalizePosition(raw);
      if (p.symbol) positionsBySymbol.set(p.symbol, p);
    }
  }

  // 2. Update peak equity + drawdown guard.
  if (state.peakEquity === null || equity > state.peakEquity) {
    state.peakEquity = equity;
  }
  const drawdown = state.peakEquity > 0 ? 1 - equity / state.peakEquity : 0;
  const drawdownHalve = drawdown > DRAWDOWN_HALVE_THRESHOLD;

  // 3. Fetch candles + compute signals for each symbol.
  const signals = {};
  for (const symbol of UNIVERSE) {
    try {
      const candles = await fetchCandles(symbol);
      signals[symbol] = computeSignal(candles);
    } catch (err) {
      console.error(`[${timestamp}] error fetching candles for ${symbol}: ${err.message}`);
      signals[symbol] = null;
    }
  }

  // 4. Compute target weights + notionals, apply risk guards, build orders.
  const orders = [];
  const perSymbolLog = [];

  for (const symbol of UNIVERSE) {
    const signal = signals[symbol];
    const pos = positionsBySymbol.get(symbol);
    const qtyHeld = pos ? pos.qty : 0;
    const markPrice = signal ? signal.lastPrice : pos ? pos.markPrice : 0;

    if (!signal) {
      perSymbolLog.push(`${symbol} signal=ERROR qty_held=${qtyHeld}`);
      continue;
    }

    let targetWeight = computeTargetWeight(signal);
    if (drawdownHalve) targetWeight *= 0.5;

    const targetNotional = targetWeight * equity;
    const currentNotional = qtyHeld * markPrice;

    // Stop-loss: if held and mark is far below avg cost, exit fully this cycle.
    let stopLossTriggered = false;
    if (pos && pos.qty > 0 && pos.avgCost > 0) {
      const dropPct = 1 - markPrice / pos.avgCost;
      if (dropPct > STOP_LOSS_PCT) {
        stopLossTriggered = true;
      }
    }

    let action = 'hold';
    let orderNotional = 0;
    let orderQty = 0;
    let side = null;

    if (stopLossTriggered) {
      side = 'sell';
      orderQty = qtyHeld;
      orderNotional = orderQty * markPrice;
      action = 'stop_loss_exit';
    } else {
      const gap = targetNotional - currentNotional;
      const trancheNotional = gap * TRANCHE_FRACTION;

      if (Math.abs(trancheNotional) >= MIN_ORDER_NOTIONAL) {
        if (trancheNotional > 0) {
          side = 'buy';
          orderNotional = trancheNotional;
          orderQty = markPrice > 0 ? orderNotional / markPrice : 0;
          action = 'tranche_buy';
        } else {
          side = 'sell';
          orderNotional = Math.abs(trancheNotional);
          orderQty = markPrice > 0 ? orderNotional / markPrice : 0;
          orderQty = Math.min(orderQty, qtyHeld); // never sell more than held, never short
          orderNotional = orderQty * markPrice;
          action = 'tranche_sell';
          if (orderQty <= 0) action = 'hold';
        }
      }
    }

    if (side && orderQty > 0) {
      const clientOrderId = nextClientOrderId(state.seq);
      state.seq += 1;
      const order = {
        symbol,
        side,
        type: 'market',
        asset_class: 'crypto',
        time_in_force: 'gtc',
        client_order_id: clientOrderId,
        ...(side === 'buy' ? { notional: orderNotional.toFixed(2) } : { qty: orderQty.toFixed(8) }),
      };
      orders.push(order);
    }

    perSymbolLog.push(
      `${symbol} price=${markPrice.toFixed(2)} ret24h=${(signal.return24h * 100).toFixed(2)}% ` +
        `ema12${signal.ema12 >= signal.ema48 ? '>=' : '<'}ema48 annVol=${(signal.annVol * 100).toFixed(1)}% ` +
        `target_w=${targetWeight.toFixed(4)} target_$=${targetNotional.toFixed(0)} current_$=${currentNotional.toFixed(0)} action=${action}`
    );
  }

  console.log(
    `[${timestamp}] equity=${equity.toFixed(2)} peak=${state.peakEquity.toFixed(2)} ` +
      `drawdown=${(drawdown * 100).toFixed(2)}%${drawdownHalve ? ' (HALVING TARGETS)' : ''}`
  );
  for (const line of perSymbolLog) console.log(`[${timestamp}] ${line}`);

  // 5. Place (or print) orders.
  for (const order of orders) {
    if (DRY_RUN) {
      console.log(`[${timestamp}] DRY_RUN intended order: ${JSON.stringify(order)}`);
      continue;
    }
    try {
      const result = await placeOrder(order);
      const status = result && (result.status || result.order?.status) || 'unknown';
      console.log(
        `[${timestamp}] order placed client_order_id=${order.client_order_id} status=${status}`
      );
    } catch (err) {
      console.error(
        `[${timestamp}] order failed client_order_id=${order.client_order_id}: ${err.message}`
      );
    }
  }

  saveState(state);
}

async function main() {
  validateConfig();
  const state = loadState();

  for (;;) {
    try {
      await runCycle(state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (ONCE) break;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_SEC * 1000));
  }
}

main().catch((err) => {
  console.error(`fatal: ${err.message}`);
  process.exit(1);
});
