/**
 * B con filtros (pedido del usuario del 01/12): una "versión nueva" de B que NO cambia nada de B.
 * B decide y opera igual que siempre; este módulo solo mira cada intento de B (hook onAttempt) y las muestras
 * del shadow, anota los datos extra de cada operación y lleva aparte cómo habría salido B con cada filtro.
 *
 * Datos extra por operación (para el vivo y para decidir los filtros a fin de diciembre):
 *   - spread del libro de Sí al decidir
 *   - distancia al strike en desvíos del modelo (z = probit del P del modelo para el lado comprado; ≈ cuántos
 *     σ·√T está BTC del strike a favor) y en dólares aproximados (z · σ · strike · √T)
 *   - volatilidad de los últimos 30 min: |Δ| medio de strike a strike en los 6 mercados anteriores
 *   - mercado anterior a favor / en contra (subió o bajó el strike del anterior al actual)
 *   - ask 3 s antes (tendencia) y segundos restantes (ya los tiene B)
 *
 * Filtros fijados el 01/12 antes de ver datos de diciembre (docs/ops/FILTROS-B5-DICIEMBRE.md):
 *   F1  no entrar entre 90 y 60 s restantes
 *   F2  no entrar si el ask subió ≥ 2¢ en los 3 s antes
 *   F3  no entrar con BTC quieto: volatilidad 30 min < PAPER_B_FILTER_VOL ($41)
 *   F123 los tres juntos
 *   F4  no entrar con BTC pegado al strike: a menos de PAPER_B_FILTER_NEAR ($6) a favor según Chainlink, o z < 0.25
 *       sin dato de Chainlink (agregado el 02/12; cuenta desde ese deploy y no entra en F123)
 * Desde el 02/12 cada intento anota además BTC de Chainlink al decidir (el precio que usa Polymarket), su distancia
 * real al strike y cuánto se movió en los últimos 10 s, las dos a favor del lado comprado.
 * Cada filtro lleva "B sin las que saca" y "las que saca", con el llenado y el precio del libro REST a +200 ms
 * (la cuenta de B que más se parece a una orden real). Se resuelve con el ganador oficial de Gamma, como B.
 * Estado en DATA_DIR/paper-b-filters.json; cada operación resuelta, con todos los datos, en DATA_DIR/paper-b-ops.jsonl.
 * PAPER_B_FILTERS=off lo apaga. Nunca manda órdenes.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { Logger } = require('./logger');
const wsStale = require('./ws-stale');
const logger = new Logger('B-FILTROS');

const GAMMA = 'https://gamma-api.polymarket.com';
const num = (v, d) => { const n = parseFloat(v); return Number.isFinite(n) ? n : d; };
const usd = v => `${v >= 0 ? '+' : '−'}$${Math.abs(v).toFixed(2)}`;

// Inversa de la normal (Acklam), suficiente para registrar distancias
function probit(p) {
  if (!(p > 0 && p < 1)) return null;
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  if (p < pl) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - pl) return -probit(1 - p);
  const q = p - 0.5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

const FILTERS = [
  { id: 'F1', txt: 'sin 90-60 s', skip: f => f.sl < 90 && f.sl >= 60 },
  { id: 'F2', txt: 'sin ask subiendo ≥ 2¢', skip: f => f.trend != null && f.trend >= 0.02 - 1e-9 },
  { id: 'F3', txt: 'sin BTC quieto', skip: (f, c) => f.vol30 != null && f.vol30 < c.vol },
];
FILTERS.push({ id: 'F123', txt: 'los tres', skip: (f, c) => FILTERS.slice(0, 3).some(x => x.skip(f, c)) });
FILTERS.push({ id: 'F4', txt: 'sin BTC pegado al strike', skip: (f, c) => (f.distCl != null ? f.distCl < c.near : f.z != null && f.z < 0.25) });

class PaperBFilters {
  // spotFn() → { now, last: { ts, value }, ago10 }: BTC de Chainlink (proyectado al momento, último publicado y 10 s antes)
  constructor({ stateFile, env = process.env, fetchFn = globalThis.fetch, spotFn = null } = {}) {
    this.spotFn = spotFn;
    this.stateFile = stateFile || path.join(env.DATA_DIR || '/data', 'paper-b-filters.json');
    this.opsFile = path.join(path.dirname(this.stateFile), 'paper-b-ops.jsonl');
    this.fetch = fetchFn;
    this.cfg = { vol: num(env.PAPER_B_FILTER_VOL, 41), near: num(env.PAPER_B_FILTER_NEAR, 6), feeRate: num(env.TAKER_FEE_RATE, 0.072) };
    this.strikes = new Map();   // inicio del mercado (ms) → strike (TWAP de Chainlink)
    this.last = new Map();      // gammaId → última muestra { T, yesBid, yesAsk, p, sigma, K }
    this.state = this._load();
    if (!fs.existsSync(this.stateFile)) this._save();
    this._timers = [];
  }

  fee(p) { return this.cfg.feeRate * p * (1 - p); }

  describe() {
    return `observa a B sin cambiarlo: ${FILTERS.map(f => `${f.id} ${f.txt}`).join(', ')} (BTC quieto = |Δ| medio de strike a strike en 30 min < $${this.cfg.vol}; pegado = a menos de $${this.cfg.near} a favor según Chainlink); cuentas con el libro REST a +200 ms`;
  }

  start() {
    const a = setInterval(() => this._resolveStale().catch(e => logger.warn(`[B-FILTROS] resolución: ${e.message}`)), 60000);
    const b = setInterval(() => logger.info(this.summary()), 60 * 60000);
    // Resumen del mes con el z exacto (desde paper-b-ops.jsonl): al arrancar y una vez por día a las 00:xx ARG
    const c = setInterval(() => {
      const d = new Date(Date.now() - 3 * 3600000);
      const day = d.toISOString().slice(0, 10);
      if (d.getUTCHours() === 0 && this._monthDay !== day) { this._monthDay = day; this._logMonth(); }
    }, 5 * 60000);
    for (const t of [a, b, c]) { if (t.unref) t.unref(); this._timers.push(t); }
    setTimeout(() => this._logMonth(), 30000).unref?.();
  }

  _logMonth() {
    try { for (const line of this.monthReport()) logger.info(line); }
    catch (e) { logger.warn(`[B-FILTROS] resumen del mes: ${e.message}`); }
  }

  /**
   * Resumen del mes ARG en curso (o `month` = 'AAAA-MM') desde paper-b-ops.jsonl, con el llenado y el precio del
   * libro REST a +200 ms, sin las operaciones con el WS sin datos (marcadas o dentro de los intervalos de
   * src/ws-stale.js). Por filtro: lo que saca (n, ganadas-perdidas, P&L) y la z de que eso pierde
   * (−media / error estándar, con el P&L por operación). Criterio del usuario para adoptar un filtro a fin de
   * diciembre: ≥ 30 operaciones sacadas, P&L de lo sacado negativo y z ≥ 2.
   */
  monthReport(month = null, now = Date.now()) {
    const ARG = 3 * 3600000;
    const mon = month || new Date(now - ARG).toISOString().slice(0, 7);
    let txt = '';
    try { txt = fs.readFileSync(this.opsFile, 'utf8'); } catch (_) { return [`[B-FILTROS] MES ${mon}: sin ${path.basename(this.opsFile)} todavía`]; }
    const stale = wsStale.load(wsStale.fileOf(path.dirname(this.opsFile)));
    const ops = [];
    let dropped = 0;
    for (const line of txt.split('\n')) {
      if (!line) continue;
      let r; try { r = JSON.parse(line); } catch (_) { continue; }
      if (!Number.isFinite(r.t) || new Date(r.t - ARG).toISOString().slice(0, 7) !== mon) continue;
      if (r.pnl200 == null) continue;
      if (r.wsStale || wsStale.inAny(stale, r.t)) { dropped++; continue; }
      ops.push(r);
    }
    const st = list => {
      const n = list.length, w = list.filter(x => x.win).length, sum = list.reduce((a, x) => a + x.pnl200, 0);
      const mean = n ? sum / n : 0;
      const sd = n > 1 ? Math.sqrt(list.reduce((a, x) => a + (x.pnl200 - mean) ** 2, 0) / (n - 1)) : 0;
      const zLose = n > 1 && sd > 0 ? -mean / (sd / Math.sqrt(n)) : null;
      return { n, w, sum, zLose };
    };
    const all = st(ops);
    const lines = [`[B-FILTROS] MES ${mon} (paper-b-ops.jsonl, libro REST +200 ms, sin ${dropped} con el WS sin datos): B ${usd(all.sum)} (${all.w}-${all.n - all.w}, n=${all.n})`];
    for (const f of FILTERS) {
      const out = st(ops.filter(r => (r.skips || []).includes(f.id)));
      const ok = out.n >= 30 && out.sum < 0 && out.zLose != null && out.zLose >= 2;
      const why = ok ? 'CUMPLE (≥ 30, pierde, z ≥ 2)' : `no cumple: ${[out.n < 30 ? `n ${out.n} < 30` : null, out.sum >= 0 ? 'lo sacado gana' : null, out.zLose == null || out.zLose < 2 ? `z ${out.zLose == null ? 'n/a' : out.zLose.toFixed(2)} < 2` : null].filter(Boolean).join(', ')}`;
      lines.push(`[B-FILTROS] MES ${mon} ${f.id} ${f.txt}: saca ${usd(out.sum)} (${out.w}-${out.n - out.w}, n=${out.n}), z de que lo sacado pierde ${out.zLose == null ? 'n/a' : out.zLose.toFixed(2)} → ${why} | B con ${f.id} ${usd(all.sum - out.sum)}`);
    }
    return lines;
  }

  stop() { for (const t of this._timers) clearInterval(t); this._timers = []; }

  // Muestra por segundo del shadow (mismo mercado que B)
  onSample(m, s) {
    if (m?.startTs != null && m.strike != null && m.strikeSource === 'chainlink_twap_60s') {
      if (!this.strikes.has(m.startTs)) {
        this.strikes.set(m.startTs, m.strike);
        if (this.strikes.size > 40) this.strikes.delete(this.strikes.keys().next().value);
      }
    }
    if (m?.gammaId != null) {
      this.last.set(m.gammaId, { T: s.T, yesBid: s.yesBid, yesAsk: s.yesAsk, p: s.p, sigma: s.sigma ?? null, K: m.strike ?? null });
      if (this.last.size > 10) this.last.delete(this.last.keys().next().value);
    }
  }

  // Datos del momento de la decisión
  features(pos, m) {
    const s = this.last.get(pos.gammaId) || {};
    const spread = s.yesBid != null && s.yesAsk != null ? +(s.yesAsk - s.yesBid).toFixed(3) : null;
    const pSide = s.p == null ? null : pos.side === 'UP' ? s.p : 1 - s.p;
    const z = pSide == null ? null : probit(Math.min(0.9999, Math.max(0.0001, pSide)));
    const K = s.K ?? m?.strike ?? null;
    const distUsd = z != null && s.sigma != null && K != null && s.T > 0 ? +(z * s.sigma * K * Math.sqrt(s.T)).toFixed(1) : null;
    const start = m?.startTs ?? (pos.endTs != null ? pos.endTs - 300000 : null);
    let vol30 = null, prev = null;
    if (start != null) {
      const diffs = [];
      for (let j = 1; j <= 6; j++) {
        const a = this.strikes.get(start - j * 300000), b = this.strikes.get(start - (j - 1) * 300000);
        if (a != null && b != null) diffs.push(Math.abs(b - a));
      }
      if (diffs.length >= 4) vol30 = +(diffs.reduce((x, y) => x + y, 0) / diffs.length).toFixed(1);
      const k0 = this.strikes.get(start - 300000), k1 = this.strikes.get(start);
      if (k0 != null && k1 != null && k1 !== k0) prev = (k1 > k0 ? 'UP' : 'DOWN') === pos.side ? 'a favor' : 'en contra';
    }
    // BTC de Chainlink al decidir: distancia real al strike y movimiento de los últimos 10 s, a favor del lado comprado
    let btc = null, distCl = null, mov10 = null;
    try {
      const cl = this.spotFn ? this.spotFn() : null;
      btc = cl?.now ?? cl?.last?.value ?? null;
      const sg = pos.side === 'UP' ? 1 : -1;
      if (btc != null && K != null) distCl = +((btc - K) * sg).toFixed(1);
      if (btc != null && cl?.ago10 != null) mov10 = +((btc - cl.ago10) * sg).toFixed(1);
      if (btc != null) btc = +btc.toFixed(2);
    } catch (_) { btc = null; distCl = null; mov10 = null; /* sin dato de Chainlink: F4 usa la z */ }
    return { sl: pos.secsLeft, trend: pos.trend ?? null, spread, z: z == null ? null : +z.toFixed(2), distUsd, vol30, prev, btc, K, distCl, mov10 };
  }

  // Hook de B: un intento terminado (con el libro REST a +200 ms ya pedido)
  onAttempt(pos, m) {
    const f = this.features(pos, m);
    const skips = FILTERS.filter(x => x.skip(f, this.cfg)).map(x => x.id);
    const rec = {
      gammaId: pos.gammaId, market: pos.market, endTs: pos.endTs, t: pos.t, side: pos.side, ask: pos.ask, pa: pos.pa, edge: pos.edge,
      limit: pos.limit, size: pos.size, ask3: pos.ask3 ?? null, filled: pos.filled, paid: pos.paid,
      restAsk200: pos.restAsk200 ?? null, fill200: pos.restFill200 ?? null, paid200: pos.restPaid200 ?? null, ...f, skips,
      ...(pos.wsStale ? { wsStale: true } : {}),
    };
    this.state.open.push(rec);
    if (this.state.open.length > 100) this.state.open.shift();
    this._save();
    const fx = v => (v == null ? 'n/a' : v);
    const sgn = v => (v == null ? 'n/a' : `${v >= 0 ? '+' : '−'}$${Math.abs(v).toFixed(1)}`);
    logger.info(`[B-FILTROS] ${pos.side} ${pos.market} | ${f.sl} s | spread ${f.spread == null ? 'n/a' : `${Math.round(f.spread * 100)}¢`} | BTC Chainlink ${f.btc == null ? 'n/a' : `$${f.btc.toFixed(2)}`} vs strike ${f.K == null ? 'n/a' : `$${f.K.toFixed(2)}`}: ${sgn(f.distCl)} a favor | BTC últimos 10 s ${sgn(f.mov10)} a favor | distancia al strike z ${fx(f.z)} (~$${fx(f.distUsd)}) | BTC 30 min $${fx(f.vol30)} por mercado | anterior ${fx(f.prev)} | ask 3 s antes ${f.trend == null ? 'n/a' : `${f.trend >= 0 ? '+' : ''}${Math.round(f.trend * 100)}¢`} | ${skips.length ? `lo sacarían: ${skips.join(', ')}` : 'ningún filtro lo saca'}`);
    return rec;
  }

  onResolved(gammaId, winner, source) {
    if ((winner !== 'UP' && winner !== 'DOWN') || !String(source || '').startsWith('gamma')) return;
    const mine = this.state.open.filter(x => x.gammaId === gammaId);
    if (!mine.length) return;
    this.state.open = this.state.open.filter(x => x.gammaId !== gammaId);
    for (const r of mine) this._close(r, winner);
    this._save();
  }

  _close(r, winner) {
    const S = this.state, win = r.side === winner;
    // Cuenta con el libro REST a +200 ms (como "REST +200ms" de B): sin llenado ahí, no hay operación.
    // Con el WS sin datos al decidir (bitácora 14/12) tampoco: queda en paper-b-ops.jsonl marcada y no suma
    const pnl = !r.wsStale && r.fill200 && r.paid200 != null ? (win ? r.size * (1 - r.paid200) : -r.size * r.paid200) - this.fee(r.paid200) * r.size : null;
    try { fs.appendFileSync(this.opsFile, JSON.stringify({ ...r, winner, win, pnl200: pnl == null ? null : +pnl.toFixed(4) }) + '\n'); }
    catch (e) { logger.warn(`[B-FILTROS] no se pudo registrar la operación: ${e.message}`); }
    if (pnl == null) return;
    const add = (X, v) => { X.n++; if (win) X.w++; X.pnl = +(X.pnl + v).toFixed(4); };
    add(S.base, pnl);
    for (const f of FILTERS) add(r.skips.includes(f.id) ? S.f[f.id].out : S.f[f.id].kept, pnl);
    logger.info(`[B-FILTROS] ${win ? 'WIN' : 'LOSS'} ${r.side} ${r.market} @ $${r.paid200} → ${usd(pnl)}${r.skips.length ? ` (la sacarían ${r.skips.join(', ')})` : ''} | ${this.summary(true)}`);
  }

  async _resolveStale(now = Date.now()) {
    const stale = this.state.open.filter(x => x.endTs != null && now - x.endTs > 10 * 60000);
    for (const gammaId of new Set(stale.map(x => x.gammaId))) {
      try {
        const res = await this.fetch(`${GAMMA}/markets/${gammaId}`, { signal: AbortSignal.timeout(5000) });
        if (!res.ok) continue;
        const d = await res.json();
        const prices = typeof d.outcomePrices === 'string' ? JSON.parse(d.outcomePrices) : d.outcomePrices;
        const up = parseFloat(prices?.[0]), dn = parseFloat(prices?.[1]);
        if (d.closed === true && up >= 0.99) this.onResolved(gammaId, 'UP', 'gamma');
        else if (d.closed === true && dn >= 0.99) this.onResolved(gammaId, 'DOWN', 'gamma');
      } catch (_) { /* se reintenta */ }
    }
  }

  summary(short = false) {
    const S = this.state, t = X => `${usd(X.pnl)} (${X.w}-${X.n - X.w})`;
    const parts = FILTERS.map(f => `${f.id} ${f.txt}: ${t(S.f[f.id].kept)}, saca ${t(S.f[f.id].out)}`);
    return `${short ? '' : '[B-FILTROS] '}B con REST +200 ms ${t(S.base)} | ${parts.join(' | ')}${short ? '' : ` | abiertas ${S.open.length} | desde ${new Date(S.startedAt).toISOString().slice(0, 16)} UTC`}`;
  }

  _load() {
    const z = () => ({ n: 0, w: 0, pnl: 0 });
    const fresh = { v: 1, startedAt: Date.now(), base: z(), f: {}, open: [] };
    for (const f of FILTERS) fresh.f[f.id] = { kept: z(), out: z() };
    try {
      if (fs.existsSync(this.stateFile)) {
        const s = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
        for (const f of FILTERS) if (!s.f?.[f.id]) { s.f = s.f || {}; s.f[f.id] = { kept: z(), out: z() }; }
        return { ...fresh, ...s };
      }
    } catch (e) { logger.warn(`[B-FILTROS] estado ilegible (${e.message}) — empieza de cero`); }
    return fresh;
  }

  _save() {
    try {
      const tmp = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state));
      fs.renameSync(tmp, this.stateFile);
    } catch (e) { logger.warn(`[B-FILTROS] no se pudo guardar el estado: ${e.message}`); }
  }
}

module.exports = { PaperBFilters, FILTERS, probit };
