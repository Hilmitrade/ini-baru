/*
 * AI Trader Office - server
 * Binance USDT-M Futures monitoring + trading team engine.
 * No external npm dependencies. Node >= 18.
 *
 * SECURITY NOTES
 * - API key/secret are stored only in .data/config.json on this machine (chmod 600).
 * - Secrets are never returned by the API (masked only) and never logged.
 * - Live order execution is gated behind /api/arm and is OFF by default.
 */

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const FAPI = 'https://fapi.binance.com';
const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, '.data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const JOURNAL_FILE = path.join(DATA_DIR, 'journal.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------------------------------------------------------------------------
// Config persistence
// ---------------------------------------------------------------------------

const DEFAULT_CONFIG = {
  apiKey: '',
  apiSecret: '',
  armed: false, // live execution gate - OFF by default
  risk: {
    mode: 'scalping',   // 'scalping' (SL/TP dinamis ATR, cepat) atau 'sop' (margin 100%, SL 15%)
    marginPct: 100,     // % of available balance used as margin cap (SOP)
    slPct: 15,          // [SOP mode] stop loss distance, % of position notional
    rr: 1.5,            // take profit = SL distance * rr
    maxLeverage: 20,    // hard cap
    minConfidence: 65,  // Wahid threshold to enter
    maxLossPct: 2,      // [scalping] max loss per trade, % of equity
    slAtrMult: 0.5,     // [scalping] SL distance = slAtrMult * ATR (min 0.25% of price)
    timeStopMin: 45,    // [scalping] close position after N minutes if SL/TP untouched
  },
  scan: {
    symbolsCount: 50,   // universe: top USDT-M pairs by 24h quote volume
    interval: '5m',     // M5 scalping timeframe
    tickSec: 30,        // analysis/decision cadence
  },
  milestones: {
    initialTarget: 1000,
    days: 7,
    multiplier: 2,
    startBalance: null,
    activeTarget: 1000,
    deadline: null,
    achieved: [],
  },
};

let config = loadConfig();
let journal = loadJournal();

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    const merged = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
    deepMerge(merged, raw);
    return merged;
  } catch {
    return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  }
}

function loadJournal() {
  try {
    const raw = JSON.parse(fs.readFileSync(JOURNAL_FILE, 'utf8'));
    if (Array.isArray(raw.entries)) return raw;
  } catch {}
  return { entries: [] };
}

function saveJournal() {
  try {
    fs.writeFileSync(JOURNAL_FILE, JSON.stringify(journal, null, 2));
  } catch (e) {
    console.error('journal save failed:', e.message);
  }
}

function saveConfig() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { mode: 0o600 });
  } catch (e) {
    console.error('config save failed:', e.message);
  }
}

function deepMerge(target, src) {
  for (const k of Object.keys(src)) {
    if (src[k] && typeof src[k] === 'object' && !Array.isArray(src[k]) && target[k]) {
      deepMerge(target[k], src[k]);
    } else {
      target[k] = src[k];
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function requestJson(url, { method = 'GET', headers = {}, timeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request(
      u,
      { method, headers, timeout: timeoutMs },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try { resolve(JSON.parse(data)); } catch { resolve(data); }
          } else {
            reject(new Error(`HTTP ${res.statusCode}: ${String(data).slice(0, 300)}`));
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function fapiPublic(pathname, params = {}) {
  const qs = new URLSearchParams(params).toString();
  return requestJson(`${FAPI}${pathname}${qs ? '?' + qs : ''}`);
}

async function fapiSigned(pathname, params = {}, method = 'GET') {
  if (!config.apiKey || !config.apiSecret) {
    throw new Error('API key belum diatur. Buka menu Pengaturan.');
  }
  const full = {
    ...params,
    timestamp: Date.now(),
    recvWindow: 10000,
  };
  const qs = new URLSearchParams(full).toString();
  const sig = crypto.createHmac('sha256', config.apiSecret).update(qs).digest('hex');
  return requestJson(`${FAPI}${pathname}?${qs}&signature=${sig}`, {
    method,
    headers: { 'X-MBX-APIKEY': config.apiKey },
  });
}

// ---------------------------------------------------------------------------
// Agent state
// ---------------------------------------------------------------------------

const agents = {
  ablay: { name: 'Ablay', role: 'Analyzer', status: 'idle', activity: 'Menunggu data market', since: Date.now(), pairsDone: 0 },
  wahid: { name: 'Wahid', role: 'Executor', status: 'idle', activity: 'Menunggu analisa dari Ablay', since: Date.now() },
  jesly: { name: 'Jesly', role: 'Risk Manager', status: 'idle', activity: 'Memantau aturan risiko', since: Date.now() },
  rido: { name: 'Rido', role: 'Journalist', status: 'idle', activity: 'Menyusun laporan', since: Date.now() },
};

function setAgent(key, status, activity) {
  const a = agents[key];
  if (a.status !== status) a.since = Date.now();
  a.status = status;
  a.activity = activity || a.activity;
}

// ---------------------------------------------------------------------------
// Market data & analysis (Ablay)
// ---------------------------------------------------------------------------

let tickerCache = { at: 0, data: [] };
let ipCache = { at: 0, ip: null };
let balanceCache = { at: 0, data: null };
let accountError = null;
let symbolInfoCache = { at: 0, data: {} };

async function getSymbolInfo(symbol) {
  if (Date.now() - symbolInfoCache.at > 60 * 60 * 1000 || !symbolInfoCache.data[symbol]) {
    const info = await fapiPublic('/fapi/v1/exchangeInfo');
    const map = {};
    for (const s of info.symbols) {
      const lot = (s.filters || []).find((f) => f.filterType === 'LOT_SIZE') || {};
      const minNot = (s.filters || []).find((f) => f.filterType === 'MIN_NOTIONAL') || {};
      map[s.symbol] = {
        qtyPrecision: s.quantityPrecision != null ? s.quantityPrecision : 3,
        pricePrecision: s.pricePrecision != null ? s.pricePrecision : 2,
        minQty: Number(lot.minQty || 0),
        minNotional: Number(minNot.notional || 0),
      };
    }
    symbolInfoCache = { at: Date.now(), data: map };
  }
  return symbolInfoCache.data[symbol] || { qtyPrecision: 3, pricePrecision: 2, minQty: 0, minNotional: 0 };
}

function floorTo(value, precision) {
  const f = Math.pow(10, precision);
  return Math.floor(value * f) / f;
}

async function getPublicIp() {
  if (Date.now() - ipCache.at < 10 * 60 * 1000 && ipCache.ip) return ipCache.ip;
  try {
    const r = await requestJson('https://api.ipify.org?format=json');
    ipCache = { at: Date.now(), ip: r.ip };
  } catch (e) {
    try {
      const r2 = await requestJson('https://ifconfig.me/ip');
      ipCache = { at: Date.now(), ip: String(r2).trim() };
    } catch {
      ipCache = { at: Date.now(), ip: null };
    }
  }
  return ipCache.ip;
}

async function getTickers() {
  if (Date.now() - tickerCache.at < 10 * 1000) return tickerCache.data;
  const all = await fapiPublic('/fapi/v1/ticker/24hr');
  const usdt = all
    .filter((t) => t.symbol.endsWith('USDT'))
    .sort((a, b) => Number(b.quoteVolume) - Number(a.quoteVolume))
    .slice(0, config.scan.symbolsCount);
  tickerCache = { at: Date.now(), data: usdt };
  return usdt;
}

async function getAccount() {
  if (Date.now() - balanceCache.at < 15 * 1000 && balanceCache.data) {
    return { ...balanceCache.data, error: accountError };
  }
  try {
    const balances = await fapiSigned('/fapi/v2/balance');
    const usdt = balances.find((b) => b.asset === 'USDT');
    let startBalance = config.milestones.startBalance;
    if (startBalance == null && usdt) {
      startBalance = Number(usdt.balance);
      config.milestones.startBalance = startBalance;
      if (!config.milestones.deadline) {
        config.milestones.deadline = Date.now() + config.milestones.days * 24 * 3600 * 1000;
      }
      if (!config.milestones.activeTarget) {
        config.milestones.activeTarget = config.milestones.initialTarget;
      }
      saveConfig();
    }
    balanceCache = {
      at: Date.now(),
      data: {
        balance: usdt ? Number(usdt.balance) : 0,
        available: usdt ? Number(usdt.availableBalance) : 0,
        unrealizedPnl: usdt ? Number(usdt.crossUnPnl) : 0,
        startBalance,
      },
    };
    accountError = null;
  } catch (e) {
    accountError = e.message;
  }
  return { ...balanceCache.data, error: accountError };
}

// --- indicators ------------------------------------------------------------

function ema(values, period) {
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

function rsi(closes, period = 14) {
  let gain = 0, loss = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d; else loss -= d;
  }
  if (loss === 0) return 100;
  const rs = gain / loss;
  return 100 - 100 / (1 + rs);
}

function atr(candles, period = 14) {
  const trs = [];
  for (let i = candles.length - period; i < candles.length; i++) {
    const c = candles[i];
    const prev = candles[i - 1];
    trs.push(Math.max(c[2] - c[3], Math.abs(c[2] - prev[4]), Math.abs(c[3] - prev[4])));
  }
  return trs.reduce((a, b) => a + b, 0) / trs.length;
}

// Analyze one symbol on the configured timeframe. Returns a precision report.
async function analyzeSymbol(symbol) {
  const kl = await fapiPublic('/fapi/v1/klines', { symbol, interval: config.scan.interval, limit: 100 });
  const closes = kl.map((k) => Number(k[4]));
  const vols = kl.map((k) => Number(k[5]));
  const price = closes[closes.length - 1];

  const emaFast = ema(closes.slice(-30), 9);
  const emaSlow = ema(closes.slice(-60), 21);
  const r = rsi(closes, 14);
  const a = atr(kl, 14);
  const volAvg = vols.slice(-20).reduce((x, y) => x + y, 0) / 20;
  const volNow = vols[vols.length - 1];
  const momentum = (closes[closes.length - 1] - closes[closes.length - 6]) / closes[closes.length - 6];

  let score = 0;
  const reasons = [];
  if (emaFast > emaSlow) { score += 22; reasons.push('EMA9 > EMA21 (bullish)'); }
  else { score -= 22; reasons.push('EMA9 < EMA21 (bearish)'); }
  if (momentum > 0.001) { score += 18; reasons.push(`Momentum +${(momentum * 100).toFixed(2)}%`); }
  else if (momentum < -0.001) { score -= 18; reasons.push(`Momentum ${(momentum * 100).toFixed(2)}%`); }
  if (r > 55 && r < 75) { score += 15; reasons.push(`RSI ${r.toFixed(1)} (kuat sehat)`); }
  else if (r < 45 && r > 25) { score -= 15; reasons.push(`RSI ${r.toFixed(1)} (lemah sehat)`); }
  else if (r >= 75) { score -= 6; reasons.push(`RSI ${r.toFixed(1)} overbought`); }
  else if (r <= 25) { score += 6, reasons.push(`RSI ${r.toFixed(1)} oversold`); }
  if (volNow > volAvg * 1.3) { score += 14; reasons.push(`Volume ${(volNow / volAvg).toFixed(1)}x rata-rata`); }
  const trendStrength = Math.abs(emaFast - emaSlow) / price;
  if (trendStrength > 0.0015) { score += 12; reasons.push('Trend jelas'); }
  else { reasons.push('Trend sideways'); }

  const side = score > 0 ? 'LONG' : 'SHORT';
  const confidence = Math.min(95, Math.max(0, Math.round(50 + Math.abs(score) / 2)));
  return {
    symbol,
    price,
    side: confidence >= 55 ? side : 'NEUTRAL',
    confidence,
    emaFast,
    emaSlow,
    rsi: Number(r.toFixed(1)),
    atr: a,
    atrPct: Number(((a / price) * 100).toFixed(3)),
    volumeRatio: Number((volNow / volAvg).toFixed(2)),
    momentumPct: Number((momentum * 100).toFixed(3)),
    reasons,
    at: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Jesly - risk / sizing
// ---------------------------------------------------------------------------

function jeslyPlan(analysis, account) {
  const { marginPct, slPct, rr, maxLeverage, mode, maxLossPct, slAtrMult } = config.risk;
  const balance = account.available || account.balance || 0;
  const entry = analysis.price;

  if (mode === 'scalping') {
    // Scalping M5: tight dynamic SL based on volatility (ATR), never wider than 1.2%.
    const slDist = Math.min(
      Math.max(analysis.atr * (slAtrMult || 0.5), entry * 0.0025),
      entry * 0.012
    );
    const slPctNotional = slDist / entry;
    const riskBudget = balance * ((maxLossPct || 2) / 100); // loss at SL = fixed % of equity
    let notional = riskBudget / slPctNotional;
    const marginCap = balance * (marginPct / 100) * 0.95; // keep room for taker fees
    const leverage = Math.max(1, Math.min(maxLeverage, Math.ceil(notional / marginCap)));
    notional = Math.min(notional, marginCap * leverage);
    const margin = notional / leverage;
    const isLong = analysis.side === 'LONG';
    const sl = isLong ? entry - slDist : entry + slDist;
    const tpDist = slDist * rr;
    const tp = isLong ? entry + tpDist : entry - tpDist;
    const lossAtSl = notional * slPctNotional;
    return {
      mode,
      leverage,
      margin,
      notional,
      qty: Number((notional / entry).toFixed(6)),
      entry,
      sl: Number(sl.toFixed(entry > 100 ? 1 : 4)),
      tp: Number(tp.toFixed(entry > 100 ? 1 : 4)),
      lossAtSl: Number(lossAtSl.toFixed(2)),
      profitAtTp: Number((lossAtSl * rr).toFixed(2)),
      lossPctOfEquity: Number(((lossAtSl / balance) * 100).toFixed(1)),
      slPctNotional: Number((slPctNotional * 100).toFixed(2)),
      compliant: balance > 0 && lossAtSl <= balance,
    };
  }

  // SOP mode: fixed SL% of notional, leverage clamped so SL fires before liquidation.
  const safeLev = Math.max(1, Math.min(maxLeverage, Math.floor(98 / slPct)));
  const margin = balance * (marginPct / 100) * 0.95; // keep room for taker fees
  const notional = margin * safeLev;
  const qty = notional / entry;
  const slDist = entry * (slPct / 100);
  const tpDist = entry * ((slPct * rr) / 100);
  const isLong = analysis.side === 'LONG';
  const sl = isLong ? entry - slDist : entry + slDist;
  const tp = isLong ? entry + tpDist : entry - tpDist;
  const lossAtSl = notional * (slPct / 100);
  return {
    mode,
    leverage: safeLev,
    margin,
    notional,
    qty: Number(qty.toFixed(6)),
    entry,
    sl: Number(sl.toFixed(entry > 100 ? 1 : 4)),
    tp: Number(tp.toFixed(entry > 100 ? 1 : 4)),
    lossAtSl: Number(lossAtSl.toFixed(2)),
    profitAtTp: Number((notional * ((slPct * rr) / 100)).toFixed(2)),
    lossPctOfEquity: Number(((lossAtSl / balance) * 100).toFixed(1)),
    slPctNotional: slPct,
    compliant: lossAtSl < balance,
  };
}

// ---------------------------------------------------------------------------
// Engine loop: Ablay -> Wahid -> Jesly -> execute (gated) -> Rido
// ---------------------------------------------------------------------------

let engine = {
  running: false,
  tick: 0,
  analyses: {},        // symbol -> latest analysis
  decisions: [],       // Wahid log
  position: null,      // open position journal entry
  scanCursor: 0,
  tradeCount: 0,
};

const CLOSED_LIMIT = 200;

function pushDecision(d) {
  engine.decisions.unshift({ at: Date.now(), ...d });
  engine.decisions = engine.decisions.slice(0, 100);
}

async function engineTick() {
  if (engine.running) return;
  engine.running = true;
  engine.tick++;
  try {
    const tickers = await getTickers();
    const symbols = tickers.map((t) => t.symbol);

    // --- Ablay: analyze a rotating batch (keep API weight sane) ---
    setAgent('ablay', 'working', `Menganalisa ${symbols.length} pair di TF ${config.scan.interval}`);
    const batch = 8;
    const batchSymbols = [];
    for (let i = 0; i < Math.min(batch, symbols.length); i++) {
      batchSymbols.push(symbols[(engine.scanCursor + i) % symbols.length]);
    }
    engine.scanCursor = (engine.scanCursor + batch) % Math.max(1, symbols.length);

    let done = 0;
    await Promise.all(batchSymbols.map(async (s) => {
      try {
        engine.analyses[s] = await analyzeSymbol(s);
        done++;
        setAgent('ablay', 'working', `Analisa presisi M5: ${done}/${batchSymbols.length} batch (${s} selesai)`);
      } catch {}
    }));
    agents.ablay.pairsDone += done;
    setAgent('ablay', 'idle', `Batch selesai. Total pair dianalisa: ${agents.ablay.pairsDone}`);

    // --- Wahid: pick best candidate, one-position rule ---
    setAgent('wahid', 'thinking', 'Mengukur probabilitas hasil analisa Ablay');
    const ranked = Object.values(engine.analyses)
      .filter((a) => a.side !== 'NEUTRAL')
      .sort((a, b) => b.confidence - a.confidence);

    let decision;
    if (engine.position) {
      decision = { action: 'HOLD', symbol: engine.position.symbol, reason: 'Aturan 1 entry: posisi masih berjalan, menunggu TP/SL' };
      setAgent('wahid', 'monitoring', `Memantau entry ${engine.position.symbol} sampai hit TP/SL`);
    } else {
      const best = ranked[0];
      if (!best || best.confidence < config.risk.minConfidence) {
        decision = { action: 'NO-ENTRY', reason: best ? `Probabilitas tertinggi ${best.confidence}% < ambang ${config.risk.minConfidence}%` : 'Belum ada sinyal layak' };
        setAgent('wahid', 'idle', 'Tidak ada setup layak. Menunggu analisa berikutnya.');
      } else {
        decision = { action: 'ENTRY', symbol: best.symbol, side: best.side, confidence: best.confidence, reason: `Probabilitas ${best.confidence}% melewati ambang` };
        setAgent('wahid', 'deciding', `Kandidat: ${best.side} ${best.symbol} @ ${best.confidence}%`);
      }
    }
    pushDecision(decision);

    // --- Jesly: risk plan (always computed for display) ---
    let riskPlan = null;
    const account = await getAccount();
    if (decision.action === 'ENTRY' && !engine.position && !account.error) {
      setAgent('jesly', 'working', `Menghitung leverage & ukuran posisi untuk ${decision.symbol}`);
      riskPlan = jeslyPlan(engine.analyses[decision.symbol], account);
      setAgent('jesly', 'idle', `Plan ${config.risk.mode === 'scalping' ? 'SCALPING' : 'SOP'}: ${riskPlan.leverage}x, SL -${riskPlan.slPctNotional}% (risiko $${riskPlan.lossAtSl}), TP +${((riskPlan.tp - riskPlan.entry) / riskPlan.entry * 100 * (decision.side === 'LONG' ? 1 : -1)).toFixed(2)}%`);
    } else if (engine.position) {
      setAgent('jesly', 'monitoring', `Mengawasi risiko posisi ${engine.position.symbol}`);
    } else {
      setAgent('jesly', 'idle', 'Semua aturan risiko terpantau, tidak ada pelanggaran');
    }

    // --- Execute (only when armed) ---
    if (
      decision.action === 'ENTRY' &&
      !engine.position &&
      config.armed &&
      riskPlan &&
      riskPlan.compliant
    ) {
      await openPosition(decision, riskPlan);
    }

    // --- Rido ---
    setAgent('rido', 'working', 'Memperbarui jurnal, winrate & laporan milestone');
    updateMilestones(account);
    setAgent('rido', 'idle', journalSummaryText());
  } catch (e) {
    setAgent('rido', 'idle', 'Laporan tertunda: sumber data market bermasalah');
    console.error('engineTick:', e.message);
  } finally {
    engine.running = false;
  }
}

function journalSummaryText() {
  const s = stats();
  const wl = s.closed ? `${s.wins}W/${s.losses}L` : 'belum ada trade';
  return `Winrate ${s.winrate}% | ${wl} | P&L $${s.pnl.toFixed(2)} | ${journal.entries.length} transaksi tercatat`;
}

// --- live order execution (gated) ------------------------------------------

async function openPosition(decision, plan) {
  const symbol = decision.symbol;
  const side = decision.side; // LONG -> BUY, SHORT -> SELL
  const orderSide = side === 'LONG' ? 'BUY' : 'SELL';
  try {
    setAgent('wahid', 'executing', `Mengirim order ${side} ${symbol}`);
    const fresh = await getAccount(true);
    if (fresh.error || !(fresh.available > 0)) {
      pushDecision({ action: 'ORDER-FAILED', symbol, reason: 'Saldo tidak terbaca dari Binance: ' + (fresh.error || 'available = 0') });
      setAgent('wahid', 'idle', 'Entry dibatalkan: saldo tidak terbaca/0');
      return;
    }
    plan = jeslyPlan(engine.analyses[symbol], { available: fresh.available, balance: fresh.balance });
    const info = await getSymbolInfo(symbol);
    const qty = floorTo(plan.qty, info.qtyPrecision);
    const sl = Number(plan.sl.toFixed(info.pricePrecision));
    const tp = Number(plan.tp.toFixed(info.pricePrecision));
    if (!qty || qty < info.minQty) {
      pushDecision({ action: 'ORDER-FAILED', symbol, reason: `Kuantitas ${qty} di bawah minimum ${info.minQty}` });
      setAgent('wahid', 'idle', `Entry dibatalkan: kuantitas terlalu kecil untuk ${symbol}`);
      return;
    }
    if (qty * plan.entry < info.minNotional) {
      pushDecision({ action: 'ORDER-FAILED', symbol, reason: `Notional $${(qty * plan.entry).toFixed(2)} di bawah minimum $${info.minNotional}` });
      setAgent('wahid', 'idle', `Entry dibatalkan: notional di bawah minimum ${symbol}`);
      return;
    }
    plan.qty = qty;
    plan.sl = sl;
    plan.tp = tp;
    await fapiSigned('/fapi/v1/leverage', { symbol, leverage: plan.leverage }, 'POST');
    await fapiSigned('/fapi/v1/marginType', { symbol, marginType: 'ISOLATED' }, 'POST').catch(() => {});
    let order;
    try {
      order = await fapiSigned('/fapi/v1/order', {
        symbol,
        side: orderSide,
        type: 'MARKET',
        quantity: qty,
      }, 'POST');
    } catch (e) {
      if (binanceErrorCode(e.message) === -2019) {
        const halfQty = floorTo(qty / 2, info.qtyPrecision);
        if (halfQty >= info.minQty) {
          pushDecision({ action: 'ADJUST', symbol, reason: 'Margin kurang (-2019) — mencoba ulang dengan ukuran setengah' });
          plan.qty = halfQty;
          plan.margin = Number((plan.margin / 2).toFixed(2));
          order = await fapiSigned('/fapi/v1/order', {
            symbol,
            side: orderSide,
            type: 'MARKET',
            quantity: halfQty,
          }, 'POST');
        } else {
          throw e;
        }
      } else {
        throw e;
      }
    }

    // Recompute SL/TP from the REAL fill price to avoid -2021 (would immediately trigger)
    const isLong = side === 'LONG';
    const actualEntry = Number(order.avgPrice) || plan.entry;
    const slDist = Math.abs(plan.entry - plan.sl);
    const tpDist = Math.abs(plan.tp - plan.entry);
    const finalSl = Number((isLong ? actualEntry - slDist : actualEntry + slDist).toFixed(info.pricePrecision));
    const finalTp = Number((isLong ? actualEntry + tpDist : actualEntry - tpDist).toFixed(info.pricePrecision));
    plan.sl = finalSl;
    plan.tp = finalTp;

    const closeSide = orderSide === 'BUY' ? 'SELL' : 'BUY';
    const slRes = await fapiSigned('/fapi/v1/order', {
      symbol, side: closeSide, type: 'STOP_MARKET',
      stopPrice: finalSl, closePosition: 'true', workingType: 'MARK_PRICE',
    }, 'POST').catch((e) => { console.error('SL order failed:', e.message); return null; });
    const tpRes = await fapiSigned('/fapi/v1/order', {
      symbol, side: closeSide, type: 'TAKE_PROFIT_MARKET',
      stopPrice: finalTp, closePosition: 'true', workingType: 'MARK_PRICE',
    }, 'POST').catch((e) => { console.error('TP order failed:', e.message); return null; });
    if (!slRes || !tpRes) {
      pushDecision({ action: 'ORDER-FAILED', symbol, reason: 'Order pelindung SL/TP sebagian gagal — akan dicoba dipasang ulang otomatis' });
    } else {
      setAgent('jesly', 'monitoring', `Pelindung ${symbol} terpasang: SL ${finalSl} & TP ${finalTp} terkonfirmasi Binance`);
    }

    const entry = {
      id: `T${++engine.tradeCount}`,
      openedAt: Date.now(),
      symbol,
      side,
      qty: plan.qty,
      leverage: plan.leverage,
      margin: plan.margin,
      entryPrice: actualEntry,
      sl: plan.sl,
      tp: plan.tp,
      confidence: decision.confidence,
      status: 'open',
      slOrderId: slRes ? slRes.orderId : null,
      tpOrderId: tpRes ? tpRes.orderId : null,
      slConfirmed: Boolean(slRes),
      tpConfirmed: Boolean(tpRes),
    };
    engine.position = entry;
    journal.entries.unshift(entry);
    saveJournal();
    setAgent('wahid', 'monitoring', `Entry ${side} ${symbol} @ ${entry.entryPrice} (${plan.leverage}x) berjalan`);
    setAgent('rido', 'working', `Mencatat transaksi ${entry.id}: ${side} ${symbol}`);
  } catch (e) {
    setAgent('wahid', 'idle', `Order gagal: ${String(e.message).slice(0, 120)}`);
    pushDecision({ action: 'ORDER-FAILED', symbol, reason: e.message });
  }
}

// --- position monitor -------------------------------------------------------

// Re-place SL/TP if they are missing from open orders (self-healing)
function binanceErrorCode(msg) {
  const m = /"code":(-?\d+)/.exec(String(msg));
  return m ? Number(m[1]) : null;
}

async function currentMarkPrice(symbol) {
  const r = await fapiPublic('/fapi/v1/premiumIndex', { symbol });
  return Number(r.markPrice);
}

async function placeProtective(pos, kind) {
  const isSL = kind === 'SL';
  const closeSide = pos.side === 'LONG' ? 'SELL' : 'BUY';
  const type = isSL ? 'STOP_MARKET' : 'TAKE_PROFIT_MARKET';
  const retriesKey = isSL ? 'slRetries' : 'tpRetries';
  if ((pos[retriesKey] || 0) >= 3) return null;
  pos[retriesKey] = (pos[retriesKey] || 0) + 1;

  const info = await getSymbolInfo(pos.symbol);
  let stopPrice = isSL ? pos.sl : pos.tp;
  const send = (price) => fapiSigned('/fapi/v1/order', {
    symbol: pos.symbol, side: closeSide, type,
    stopPrice: Number(price.toFixed(info.pricePrecision)),
    closePosition: 'true', workingType: 'MARK_PRICE',
  }, 'POST');

  let r = await send(stopPrice).catch((e) => ({ __err: e.message }));
  if (r && r.__err && binanceErrorCode(r.__err) === -2021) {
    // Level already crossed (price moved past it) - recompute from current mark price, same distance.
    const mp = await currentMarkPrice(pos.symbol).catch(() => null);
    if (mp) {
      const dist = Math.abs((isSL ? pos.entryPrice - pos.sl : pos.tp - pos.entryPrice)) || mp * 0.0025;
      const retryPrice = isSL
        ? (pos.side === 'LONG' ? mp - dist : mp + dist)
        : (pos.side === 'LONG' ? mp + dist : mp - dist);
      pos[isSL ? 'sl' : 'tp'] = Number(retryPrice.toFixed(info.pricePrecision));
      setAgent('jesly', 'working', `${kind} ${pos.symbol} dihitung ulang dari mark price ${mp.toFixed(info.pricePrecision)}`);
      r = await send(pos[isSL ? 'sl' : 'tp']).catch((e) => ({ __err: e.message }));
    }
  }
  if (r && !r.__err) {
    pos[isSL ? 'slOrderId' : 'tpOrderId'] = r.orderId;
    pos[isSL ? 'slConfirmed' : 'tpConfirmed'] = true;
    setAgent('jesly', 'working', `${kind} ${pos.symbol} dipasang @ ${pos[isSL ? 'sl' : 'tp']} (percobaan ${pos[retriesKey]})`);
    return r;
  }
  const errMsg = r && r.__err ? r.__err : 'unknown';
  pushDecision({ action: 'ORDER-FAILED', symbol: pos.symbol, reason: `${kind} gagal dipasang ulang: ${String(errMsg).slice(0, 140)}` });
  return null;
}

async function ensureProtectiveOrders(pos) {
  try {
    const open = await fapiSigned('/fapi/v1/openOrders', { symbol: pos.symbol });
    const hasSL = open.some((o) => o.type === 'STOP_MARKET' && String(o.closePosition) === 'true');
    const hasTP = open.some((o) => o.type === 'TAKE_PROFIT_MARKET' && String(o.closePosition) === 'true');
    if (hasSL && hasTP) {
      pos.slConfirmed = true;
      pos.tpConfirmed = true;
      return;
    }
    let placed = false;
    if (!hasSL) placed = (await placeProtective(pos, 'SL')) || placed;
    if (!hasTP) placed = (await placeProtective(pos, 'TP')) || placed;
    if (placed) saveJournal();
  } catch (e) {
    console.error('ensureProtectiveOrders:', e.message);
  }
}

async function monitorPosition() {
  const pos = engine.position;
  if (!pos) return;
  try {
    const tsMin = config.risk.mode === 'scalping' ? (config.risk.timeStopMin || 0) : 0;
    if (tsMin && Date.now() - pos.openedAt > tsMin * 60 * 1000 && !pos.timeExitSent) {
      pos.timeExitSent = true;
      const closeSide = pos.side === 'LONG' ? 'SELL' : 'BUY';
      await fapiSigned('/fapi/v1/order', {
        symbol: pos.symbol, side: closeSide, type: 'MARKET', closePosition: 'true',
      }, 'POST');
      pos.timeExit = true;
      setAgent('wahid', 'executing', `Time stop: scalp ${pos.symbol} melebihi ${tsMin} menit, ditutup paksa di market`);
      setAgent('rido', 'reporting', `Melaporkan time stop ${pos.id} (${pos.symbol})`);
      return;
    }
    const risks = await fapiSigned('/fapi/v2/positionRisk', { symbol: pos.symbol });
    const r = risks.find((x) => x.symbol === pos.symbol);
    const amt = r ? Math.abs(Number(r.positionAmt)) : 0;
    if (amt === 0) {
      let pnl = 0;
      try {
        const income = await fapiSigned('/fapi/v1/income', { symbol: pos.symbol, incomeType: 'REALIZED_PNL', limit: 20 });
        const since = income.filter((i) => Number(i.time) >= pos.openedAt);
        pnl = since.reduce((a, b) => a + Number(b.income), 0);
      } catch {}
      pos.status = 'closed';
      pos.closedAt = Date.now();
      pos.exitPrice = null;
      pos.pnl = Number(pnl.toFixed(2));
      pos.result = pnl >= 0 ? 'WIN' : 'LOSS';
      pos.closeReason = pos.timeExit ? 'Time stop' : (pnl >= 0 ? 'TP tercapai' : 'SL tersentuh');
      engine.position = null;
      saveJournal();
      setAgent('wahid', 'idle', `Entry selesai: ${pos.result} ($${pos.pnl}) — siap entry berikutnya`);
      setAgent('rido', 'working', `Melaporkan hasil ${pos.id}: ${pos.result} $${pos.pnl}`);
    } else {
      const upnl = Number(r.unRealizedProfit);
      await ensureProtectiveOrders(pos);
      setAgent('wahid', 'monitoring', `Posisi ${pos.symbol} berjalan | PnL mengambang $${upnl.toFixed(2)}`);
      setAgent('jesly', 'monitoring', `Risiko ${pos.symbol}: SL ${pos.slConfirmed ? '✓ terpasang' : '… dipasang ulang'} | TP ${pos.tpConfirmed ? '✓ terpasang' : '… dipasang ulang'}`);
      setAgent('rido', 'reporting', `Live: ${pos.side} ${pos.symbol} | PnL $${upnl.toFixed(2)}`);
    }
  } catch (e) {
    console.error('monitorPosition:', e.message);
  }
}

// --- milestones --------------------------------------------------------------

function stats() {
  const closed = journal.entries.filter((e) => e.status === 'closed');
  const wins = closed.filter((e) => e.result === 'WIN').length;
  const losses = closed.length - wins;
  const pnl = closed.reduce((a, b) => a + (b.pnl || 0), 0);
  return {
    closed: closed.length,
    wins,
    losses,
    winrate: closed.length ? Number(((wins / closed.length) * 100).toFixed(1)) : 0,
    pnl: Number(pnl.toFixed(2)),
    open: journal.entries.filter((e) => e.status === 'open').length,
  };
}

function updateMilestones(account) {
  const m = config.milestones;
  if (m.startBalance == null || !account || account.error) return;
  const profit = (account.balance || 0) - m.startBalance;
  if (profit >= m.activeTarget) {
    m.achieved.push({
      target: m.activeTarget,
      reachedAt: Date.now(),
      profit: Number(profit.toFixed(2)),
    });
    m.activeTarget = Number((m.activeTarget * m.multiplier).toFixed(2));
    m.deadline = Date.now() + m.days * 24 * 3600 * 1000;
    saveConfig();
    setAgent('rido', 'working', `MILESTONE ${m.achieved[m.achieved.length - 1].target}$ TERCAPAI! Target baru: $${m.activeTarget}`);
  }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); }
    });
  });
}

function maskedKey() {
  if (!config.apiKey) return null;
  const k = config.apiKey;
  return k.slice(0, 4) + '••••••' + k.slice(-4);
}

async function buildState() {
  const account = await getAccount();
  const m = config.milestones;
  const milestone = {
    startBalance: m.startBalance,
    activeTarget: m.activeTarget,
    deadline: m.deadline,
    achieved: m.achieved,
    days: m.days,
    multiplier: m.multiplier,
    profitSoFar: m.startBalance != null && !account.error ? Number(((account.balance || 0) - m.startBalance).toFixed(2)) : null,
    progressPct:
      m.startBalance != null && !account.error
        ? Number((Math.max(0, ((account.balance || 0) - m.startBalance) / m.activeTarget) * 100).toFixed(1))
        : 0,
  };
  return {
    agents,
    armed: config.armed,
    risk: config.risk,
    scan: { ...config.scan },
    account: account.error ? { error: account.error } : account,
    ip: await getPublicIp(),
    apiKeyMasked: maskedKey(),
    hasKeys: Boolean(config.apiKey && config.apiSecret),
    analyses: Object.values(engine.analyses)
      .sort((a, b) => b.confidence - a.confidence)
      .slice(0, 60),
    decisions: engine.decisions,
    position: engine.position,
    journal: journal.entries.slice(0, 60),
    stats: stats(),
    milestone,
    serverTime: Date.now(),
  };
}

async function handleApi(req, res, pathname) {
  try {
    if (req.method === 'GET' && pathname === '/api/state') {
      return sendJson(res, 200, await buildState());
    }
    if (req.method === 'GET' && pathname === '/api/ip') {
      return sendJson(res, 200, { ip: await getPublicIp() });
    }
    if (req.method === 'GET' && pathname === '/api/tickers') {
      const t = await getTickers();
      return sendJson(res, 200, t.map((x) => ({
        symbol: x.symbol, lastPrice: x.lastPrice, priceChangePercent: x.priceChangePercent, quoteVolume: x.quoteVolume,
      })));
    }

    if (req.method === 'POST' && pathname === '/api/settings') {
      const body = await readBody(req);
      if (typeof body.apiKey === 'string' && body.apiKey.trim()) config.apiKey = body.apiKey.trim();
      if (typeof body.apiSecret === 'string' && body.apiSecret.trim()) config.apiSecret = body.apiSecret.trim();
      if (typeof body.apiKey === 'string' && body.apiKey.trim() === '') { config.apiKey = ''; config.apiSecret = ''; }
      if (body.risk) deepMerge(config.risk, body.risk);
      if (body.scan) deepMerge(config.scan, body.scan);
      saveConfig();
      return sendJson(res, 200, { ok: true, apiKeyMasked: maskedKey(), hasKeys: Boolean(config.apiKey && config.apiSecret) });
    }

    if (req.method === 'POST' && pathname === '/api/arm') {
      const body = await readBody(req);
      if (body.armed === true) {
        if (body.confirmation !== 'AKTIFKAN LIVE TRADING') {
          return sendJson(res, 400, { ok: false, error: 'Teks konfirmasi tidak cocok.' });
        }
        if (!config.apiKey || !config.apiSecret) {
          return sendJson(res, 400, { ok: false, error: 'Atur API key dulu di menu Pengaturan.' });
        }
        config.armed = true;
        setAgent('wahid', 'idle', 'AUTO-TRADING AKTIF oleh user. Siap mengeksekusi sinyal.');
      } else {
        config.armed = false;
        setAgent('wahid', 'idle', 'AUTO-TRADING dimatikan. Hanya memantau.');
      }
      saveConfig();
      return sendJson(res, 200, { ok: true, armed: config.armed });
    }

    if (req.method === 'POST' && pathname === '/api/account/test') {
      const account = await getAccount(true);
      return sendJson(res, 200, account.error ? { ok: false, error: account.error } : { ok: true, balance: account.balance, available: account.available });
    }

    if (req.method === 'POST' && pathname === '/api/analyze') {
      const body = await readBody(req);
      const symbol = String(body.symbol || 'BTCUSDT').toUpperCase();
      const a = await analyzeSymbol(symbol);
      engine.analyses[symbol] = a;
      return sendJson(res, 200, a);
    }

    if (req.method === 'POST' && pathname === '/api/journal/reset') {
      journal = { entries: [] };
      engine.position = null;
      engine.tradeCount = 0;
      saveJournal();
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    return sendJson(res, 500, { error: e.message });
  }
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = url.pathname;
  if (pathname.startsWith('/api/')) return handleApi(req, res, pathname);
  let file = pathname === '/' ? '/index.html' : pathname;
  file = path.join(PUBLIC_DIR, path.normalize(file).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

server.listen(PORT, () => {
  console.log(`AI Trader Office running on http://localhost:${PORT}`);
  console.log(`Live trading gate: ${config.armed ? 'ARMED' : 'OFF (default)'}`);
});

setInterval(() => engineTick().catch(() => {}), Math.max(10, config.scan.tickSec) * 1000);
setInterval(() => monitorPosition().catch(() => {}), 10 * 1000);
getPublicIp().catch(() => {});
setTimeout(() => engineTick().catch(() => {}), 3000);
