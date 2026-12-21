/**
 * Observador MK, "maker" (pedido del usuario del 21/12). Solo paper: nunca manda órdenes y no toca ninguna cuenta.
 *
 * Idea: en vez de salir a tomar precios atrasados (B), dejar una oferta de compra quieta un poco abajo del precio justo
 * y esperar que alguien nos venda. Desde NEX (14/12) poner y cancelar órdenes tarda milisegundos y al que toma lo hacen
 * esperar 100 ms: el lado favorecido es el que deja la orden. El maker no paga comisión en Polymarket.
 *
 * Variantes (fijadas el 21/12 ANTES de ver resultados en vivo; docs/ops/OBSERVADORES-O1-O3.md):
 *   MK   entre 120 y 30 s restantes (la ventana de B), oferta en los dos lados a precio justo − 5 pts
 *   MKa  entre 270 y 30 s restantes, igual
 * Precio justo: el modelo del bot (Chainlink, con el promedio de cierre), solo con fuente Chainlink. Cada segundo la oferta
 * se vuelve a poner a floor(justo − 5 pts) al centavo, entre $0.05 y $0.95, y nunca a la altura del ask (sería tomar):
 * como máximo ask − 1¢. Una llenada por lado y mercado, $5, sin comisión.
 * Llenado (conservador): un trade del WS que ATRAVIESA la oferta mientras está puesta: en el token propio, el que toma
 * vende a un precio menor que la oferta; o en el otro token, el que toma compra a más de 1 − oferta (cruce Sí/No).
 * Un trade justo al precio de la oferta no cuenta (podíamos estar atrás en la fila); se anota aparte ("tocó").
 * Resultado: el ganador oficial (Gamma), como B. Si se llenan los dos lados del mismo mercado, el par paga $1 seguro.
 * Para adoptarla: ≥ 30 llenadas, z ≥ 2 y OK del usuario.
 * 21/12 ~14:40 ARG: arreglo. Si faltaba Chainlink un segundo, la oferta se borraba con su marca de "lado ya llenado"
 * y al volver se ofrecía de nuevo: hubo mercados con dos llenadas por lado. Ahora la marca vive aparte (filled) y
 * dura todo el mercado. El balance arranca de cero en paper-mk-v2.json (el de antes queda en paper-mk.json).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { safeWriteAtomic } = require('./atomic-write');

const VARIANTS = [
  { id: 'MK', tMax: 120, tMin: 30, margin: 0.05, label: '120-30 s restantes, justo − 5 pts' },
  { id: 'MKa', tMax: 270, tMin: 30, margin: 0.05, label: '270-30 s restantes, justo − 5 pts' },
];
const PENDING_MAX_MS = 60 * 60000; // sin resultado en 1 h desde el cierre: no cuenta

const r2 = v => Math.round(v * 100) / 100;
const usd = v => `${v < 0 ? '−' : '+'}$${Math.abs(v).toFixed(2)}`;

class PaperMaker {
  constructor({ logger, env = process.env, file, label = m => m?.question || '?', now = () => Date.now() } = {}) {
    this.log = logger;
    this.label = label;
    this.now = now;
    this.stake = parseFloat(env.PAPER_MK_STAKE || '5');
    this.file = file || path.join(env.DATA_DIR || '/data', 'paper-mk-v2.json');
    this.filled = new Map();  // `${gammaId}:${id}` → Set de lados ya llenados (dura todo el mercado)
    this.quotes = new Map();  // `${gammaId}:${id}` → { UP: precio | null, DOWN: precio | null }
    this.pending = new Map(); // gammaId → { end, fills: [{ id, side, price, size, t, p, ask, lab }] }
    this.state = this._load();
  }

  _blank() {
    return Object.fromEntries(VARIANTS.map(v => [v.id, { fills: 0, w: 0, l: 0, pnl: 0, sumPs: 0, sumPs2: 0, pairs: 0, touch: 0, markets: 0 }]));
  }

  _load() {
    const b = this._blank();
    try {
      const s = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const k of Object.keys(b)) if (s.acc?.[k]) Object.assign(b[k], s.acc[k]);
      for (const [g, rec] of Array.isArray(s.pending) ? s.pending : []) if (rec?.fills?.length) this.pending.set(g, rec);
      return { since: s.since || new Date(this.now()).toISOString(), acc: b };
    } catch (_) { return { since: new Date(this.now()).toISOString(), acc: b }; }
  }

  _save() { try { safeWriteAtomic(this.file, JSON.stringify({ ...this.state, pending: [...this.pending] })); } catch (_) {} }

  describe() {
    return `observador maker, solo paper (no toca ninguna cuenta): ${VARIANTS.map(v => `${v.id} ${v.label}`).join('; ')} | oferta en los dos lados, $${this.stake}, sin comisión, llena solo si un trade atraviesa la oferta`;
  }

  // Cada segundo desde el shadow: s = { T, p, src, yesAsk, noAsk }
  onSample(m, s) {
    if (!m?.gammaId) return;
    for (const v of VARIANTS) {
      const key = `${m.gammaId}:${v.id}`;
      const inWin = s.T != null && s.T <= v.tMax && s.T >= v.tMin;
      if (!inWin || s.p == null || s.src !== 1) { this.quotes.delete(key); continue; }
      if (!this.filled.has(key)) this.filled.set(key, new Set());
      const done = this.filled.get(key);
      const q = this.quotes.get(key) || { UP: null, DOWN: null, done: { UP: done.has('UP'), DOWN: done.has('DOWN') } };
      if (!this.quotes.has(key)) { this.quotes.set(key, q); this.state.acc[v.id].markets++; }
      for (const [side, fair, ask] of [['UP', s.p, s.yesAsk], ['DOWN', 1 - s.p, s.noAsk]]) {
        if (q.done[side]) { q[side] = null; continue; }
        let b = Math.floor((fair - v.margin) * 100 + 1e-9) / 100;
        if (ask != null) b = Math.min(b, Math.round((ask - 0.01) * 100) / 100);
        q[side] = b >= 0.05 && b <= 0.95 ? b : null;
      }
      q.p = s.p; q.yesAsk = s.yesAsk; q.noAsk = s.noAsk; q.T = s.T;
    }
  }

  // Cada trade del WS del mercado en curso: { tokenId, price, size, side (del que toma), ts }
  onTrade(m, tr) {
    if (!m?.gammaId || !(tr?.price > 0)) return;
    const yes = tr.tokenId === m.yesTokenId;
    if (!yes && tr.tokenId !== m.noTokenId) return;
    const buy = String(tr.side).toUpperCase() === 'BUY';
    for (const v of VARIANTS) {
      const q = this.quotes.get(`${m.gammaId}:${v.id}`);
      if (!q) continue;
      for (const side of ['UP', 'DOWN']) {
        const b = q[side];
        if (b == null || q.done[side]) continue;
        const own = (side === 'UP') === yes;
        // propio token vendido por debajo de la oferta, o el otro comprado por arriba de 1 − oferta
        const px = own ? (buy ? null : tr.price) : (buy ? 1 - tr.price : null);
        if (px == null) continue;
        if (px > b + 1e-9) continue;
        if (px > b - 1e-9) { this.state.acc[v.id].touch++; continue; } // justo al precio: no cuenta
        this._fill(v, m, q, side, b);
      }
    }
  }

  _fill(v, m, q, side, price) {
    q.done[side] = true; q[side] = null;
    const fk = `${m.gammaId}:${v.id}`;
    if (!this.filled.has(fk)) this.filled.set(fk, new Set());
    this.filled.get(fk).add(side);
    const size = Math.floor((this.stake / price) * 100) / 100;
    const A = this.state.acc[v.id];
    A.fills++;
    const rec = this.pending.get(m.gammaId) || { end: m.endTs, fills: [] };
    const fair = side === 'UP' ? q.p : 1 - q.p;
    const ask = side === 'UP' ? q.yesAsk : q.noAsk;
    const lab = this.label(m);
    rec.fills.push({ id: v.id, side, price, size, t: Math.round(q.T), p: +fair.toFixed(3), ask, lab });
    this.pending.set(m.gammaId, rec);
    if (rec.fills.filter(f => f.id === v.id).length === 2) A.pairs++;
    this._save();
    this.log.info(`[PAPER-MK] ${v.id} ${side} ${lab} | ${Math.round(q.T)} s restantes | oferta $${price.toFixed(2)} (justo ${(fair * 100).toFixed(1)}%, ask ${ask != null ? '$' + ask.toFixed(2) : 'n/a'}) | llenada: un trade la atravesó | ${size} acciones`);
  }

  // Resultado oficial (como B)
  onResolved(gammaId, winner) {
    for (const k of [...this.quotes.keys()]) if (k.startsWith(`${gammaId}:`)) this.quotes.delete(k);
    for (const k of [...this.filled.keys()]) if (k.startsWith(`${gammaId}:`)) this.filled.delete(k);
    if (this.filled.size > 200) this.filled = new Map([...this.filled].slice(-100));
    const rec = this.pending.get(gammaId);
    if (!rec) { this._expire(); return; }
    this.pending.delete(gammaId);
    for (const f of rec.fills) {
      const A = this.state.acc[f.id];
      if (!A) continue;
      if (winner !== 'UP' && winner !== 'DOWN') { A.fills = Math.max(0, A.fills - 1); this.log.warn(`[PAPER-MK] ${f.id} ${f.lab}: sin resultado, no cuenta`); continue; }
      const win = f.side === winner;
      const ps = (win ? 1 : 0) - f.price; // maker: sin comisión
      const pnl = f.size * ps;
      if (win) A.w++; else A.l++;
      A.pnl = r2(A.pnl + pnl); A.sumPs += ps; A.sumPs2 += ps * ps;
      this.log.info(`[PAPER-MK] ${win ? 'WIN' : 'LOSS'} ${f.id} ${f.side} ${f.lab} @ $${f.price.toFixed(2)} ×${f.size} → ${usd(pnl)} | P&L ${f.id} ${usd(A.pnl)} (${A.w}-${A.l})`);
    }
    this._expire();
    this._save();
    this.log.info(this.summary());
  }

  _expire() {
    const lim = this.now() - PENDING_MAX_MS;
    for (const [g, rec] of this.pending) {
      if (!(rec.end < lim)) continue;
      this.pending.delete(g);
      for (const f of rec.fills) { const A = this.state.acc[f.id]; if (A) A.fills = Math.max(0, A.fills - 1); }
      this.log.warn(`[PAPER-MK] ${rec.fills[0]?.lab || g}: sin resultado en 1 h, no cuenta`);
    }
  }

  summary() {
    const part = v => {
      const A = this.state.acc[v.id], n = A.w + A.l;
      const mu = n ? A.sumPs / n : null, sd = n > 1 ? Math.sqrt(Math.max(0, (A.sumPs2 - n * mu * mu) / (n - 1))) : null;
      const z = sd ? +(mu / (sd / Math.sqrt(n))).toFixed(2) : null;
      return `${v.id} (${v.label}): ${usd(A.pnl)} (${A.w}-${A.l}${n ? `, ${Math.round(A.w / n * 100)} %` : ''}) | mercados con oferta ${A.markets}, llenadas ${A.fills}, pares ${A.pairs}, tocadas sin contar ${A.touch}${mu != null ? ` | EV/acc ${mu >= 0 ? '+' : ''}${(mu * 100).toFixed(1)}¢ z ${z ?? 'n/a'}` : ''}`;
    };
    return `[PAPER-MK] Balance desde ${this.state.since.slice(0, 16).replace('T', ' ')} UTC: ${VARIANTS.map(part).join(' || ')}`;
  }
}

module.exports = { PaperMaker, VARIANTS };
