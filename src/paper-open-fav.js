/**
 * Observador OF, "favorito al abrir" (pedido del usuario del 18/12; hipótesis (viii) del backtest). Solo paper, nunca
 * manda órdenes y no toca ninguna cuenta. Mide con el libro REST real lo que el backtest supone (fill al ask de 1 s
 * después): ¿se llenan de verdad las compras del favorito en los primeros segundos de cada mercado de 5 min?
 *
 * Variantes (fijadas el 18/12 ANTES de ver resultados en vivo; docs/ops/OBSERVADORES-O1-O3.md):
 *   OF   a los 3 s de abrir, si el mid del Sí en el libro REST está a ≥ 5¢ de 0,50, compra el lado favorito
 *   OFb  lo mismo a los 30 s, solo si Chainlink va ≥ $40 a favor del favorito (vs el strike)
 *   OFc  a los 3 s, solo si Chainlink ya va ≥ $10 a favor del favorito
 *   OFd  a los 30 s, solo si Chainlink va ≥ $80 a favor del favorito (agregada el 21/12, pedido del usuario; se juzga
 *        solo desde ese día: el umbral salió de mirar 14/12-21/12, ver docs/ops/OBSERVADORES-O1-O3.md)
 * Ejecución: límite = ask REST al decidir + 2¢; a +200 ms se vuelve a pedir el libro REST y llena si alcanza para $5
 * hasta el límite (precio = promedio de los niveles tomados). Comisión taker TAKER_FEE_RATE·p·(1−p).
 * Resultado: el TWAP de Chainlink (RTDS) de apertura y cierre, la misma fuente que usa Polymarket.
 * Para adoptarla: ≥ 30 llenadas, z ≥ 2 y OK del usuario.
 * Las llenadas que esperan el cierre se guardan en el mismo archivo (pending), así un reinicio no las pierde: al volver
 * se liquidan normalmente si el bot ve el cierre; si pasaron más de PENDING_MAX_MS desde la apertura sin cierre, se
 * descartan (la llenada no cuenta, igual que un mercado sin resultado) y se avisa en el log.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { fetchRestBook, restVwapUpTo } = require('./book-check');
const { safeWriteAtomic } = require('./atomic-write');

const VARIANTS = [
  { id: 'OF', t: 3, minGap: null, label: 'a los 3 s' },
  { id: 'OFb', t: 30, minGap: 40, label: 'a los 30 s con Chainlink ≥ $40 a favor' },
  { id: 'OFc', t: 3, minGap: 10, label: 'a los 3 s con Chainlink ≥ $10 a favor' },
  { id: 'OFd', t: 30, minGap: 80, label: 'a los 30 s con Chainlink ≥ $80 a favor' },
];

const PENDING_MAX_MS = 30 * 60000; // mercado de 5 min + TWAP de cierre: de sobra

const r2 = v => Math.round(v * 100) / 100;
const usd = v => `${v < 0 ? '−' : '+'}$${Math.abs(v).toFixed(2)}`;

class PaperOpenFav {
  constructor({ logger, fetchFn = globalThis.fetch, env = process.env, file, label = m => m?.question || '?' } = {}) {
    this.log = logger;
    this.fetch = fetchFn;
    this.label = label;
    this.feeRate = parseFloat(env.TAKER_FEE_RATE || '0.072');
    this.stake = parseFloat(env.PAPER_OF_STAKE || '5');
    this.minFav = 0.55;
    this.limitPad = 0.02;
    this.fillDelayMs = 200;
    // Variantes apagadas (pedido del usuario del 22/12: OF y OFc pierden fuera de muestra, z −1,6 y −2,2;
    // del 23/12: OFd no pasó su control a las 30 llenadas, 23-7, −$11,03, −5,5¢ z −0,73): no entran más y su
    // balance queda congelado en el resumen. PAPER_OF_OFF='' las vuelve a prender.
    this.off = new Set(String(env.PAPER_OF_OFF ?? 'OF,OFc,OFd').split(',').map(x => x.trim()).filter(Boolean));
    this.file = file || path.join(env.DATA_DIR || '/data', 'paper-of.json');
    this.now = () => Date.now();
    this.pending = new Map(); // start → [{ id, side, price, size, lab }]
    this.done = new Set();    // `${start}:${id}` ya intentados
    this.state = this._load();
    this._expire();
  }

  _load() {
    const blank = () => Object.fromEntries(VARIANTS.map(v => [v.id, { tries: 0, fills: 0, noFill: 0, noRest: 0, w: 0, l: 0, pnl: 0, sumPs: 0, sumPs2: 0 }]));
    try {
      const s = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const b = blank();
      const now = new Date().toISOString();
      for (const k of Object.keys(b)) {
        if (s.acc?.[k]) Object.assign(b[k], s.acc[k]);
        else if (s.acc) b[k].since = now; // variante nueva: su balance cuenta desde que se agregó
      }
      for (const [start, list] of Array.isArray(s.pending) ? s.pending : []) {
        const st = Number(start);
        if (!Number.isFinite(st) || !Array.isArray(list)) continue;
        const ok = list.filter(p => p && b[p.id] && (p.side === 'UP' || p.side === 'DOWN') && p.price > 0 && p.size > 0);
        if (!ok.length) continue;
        this.pending.set(st, ok);
        for (const p of ok) this.done.add(`${st}:${p.id}`);
      }
      if (this.pending.size) this.log?.info?.(`[PAPER-OF] recuperadas ${[...this.pending.values()].reduce((n, l) => n + l.length, 0)} llenadas abiertas del archivo`);
      return { since: s.since || new Date().toISOString(), acc: b };
    } catch (_) { return { since: new Date().toISOString(), acc: blank() }; }
  }

  _save() { safeWriteAtomic(this.file, JSON.stringify({ ...this.state, pending: [...this.pending] })); }

  // Llenadas cuyo cierre ya no va a llegar (p. ej. el bot estuvo apagado al cierre): no cuentan
  _expire() {
    const lim = this.now() - PENDING_MAX_MS;
    let n = 0;
    for (const [start, list] of this.pending) {
      if (start >= lim) continue;
      this.pending.delete(start);
      for (const p of list) {
        const A = this.state.acc[p.id];
        if (A) A.fills = Math.max(0, A.fills - 1);
        this.log?.warn?.(`[PAPER-OF] ${p.id} ${p.lab || start}: sin cierre visto (reinicio), no cuenta`);
        n++;
      }
    }
    if (n) this._save();
    return n;
  }

  fee(p) { return this.feeRate * p * (1 - p); }

  // Llamado por OPEN-SNAP a los +t s de cada mercado. snap: { spot_cl, strike, ... } (puede venir sin Chainlink)
  async onSnap(mkt, t, snap) {
    const vs = VARIANTS.filter(v => v.t === t && !this.off.has(v.id));
    if (!vs.length || !mkt?.yesTokenId || !mkt?.noTokenId || !mkt.startTime) return;
    let yes, no;
    try { [yes, no] = await Promise.all([fetchRestBook(this.fetch, mkt.yesTokenId, 1500), fetchRestBook(this.fetch, mkt.noTokenId, 1500)]); } catch (_) { yes = no = null; }
    for (const v of vs) {
      const key = `${mkt.startTime}:${v.id}`;
      if (this.done.has(key)) continue;
      this.done.add(key);
      try { await this._decide(v, mkt, t, snap, yes, no); } catch (e) { this.log.warn(`[PAPER-OF] ${v.id}: ${e.message}`); }
    }
    if (this.done.size > 400) this.done = new Set([...this.done].slice(-200));
  }

  async _decide(v, mkt, t, snap, yes, no) {
    const A = this.state.acc[v.id], lab = this.label(mkt);
    if (!yes || !no || yes.bid == null || yes.ask == null || no.ask == null) { A.noRest++; this._save(); return; }
    const mid = (yes.bid + yes.ask) / 2;
    if (Math.abs(mid - 0.5) < this.minFav - 0.5) return; // sin favorito claro: no opera
    const side = mid > 0.5 ? 'UP' : 'DOWN', sg = side === 'UP' ? 1 : -1;
    const gap = snap?.spot_cl != null && snap?.strike != null ? (snap.spot_cl - snap.strike) * sg : null;
    if (v.minGap != null && (gap == null || gap < v.minGap)) return;
    const ask0 = side === 'UP' ? yes.ask : no.ask, tok = side === 'UP' ? mkt.yesTokenId : mkt.noTokenId;
    const limit = Math.min(0.95, r2(ask0 + this.limitPad));
    const size = Math.floor((this.stake / limit) * 100) / 100;
    A.tries++;
    await new Promise(r => { const h = setTimeout(r, this.fillDelayMs); h.unref?.(); });
    let book = null; try { book = await fetchRestBook(this.fetch, tok, 1500); } catch (_) {}
    const f = restVwapUpTo(book, limit, size);
    const g = gap == null ? 'Chainlink n/a' : `Chainlink ${gap >= 0 ? '+' : '−'}$${Math.abs(gap).toFixed(1)} a favor`;
    if (!book || f.filled + 1e-9 < size) {
      A.noFill++; this._save();
      this.log.info(`[PAPER-OF] ${v.id} ${side} ${lab} | +${t}s | favorito a ${Math.round(Math.max(mid, 1 - mid) * 100)}¢, ${g} | ask REST $${ask0.toFixed(2)}, orden ${size} a $${limit.toFixed(2)} | sin fill (REST a +200 ms: ask ${book?.ask != null ? '$' + book.ask.toFixed(2) : 'n/a'})`);
      return;
    }
    const price = +f.vwap.toFixed(4);
    A.fills++;
    const list = this.pending.get(mkt.startTime) || [];
    list.push({ id: v.id, side, price, size, lab });
    this.pending.set(mkt.startTime, list);
    this._save();
    this.log.info(`[PAPER-OF] ${v.id} ${side} ${lab} | +${t}s | favorito a ${Math.round(Math.max(mid, 1 - mid) * 100)}¢, ${g} | ask REST $${ask0.toFixed(2)}, orden ${size} a $${limit.toFixed(2)} | lleno a $${price.toFixed(3)} (REST a +200 ms)`);
  }

  hasPending(mkt) { return this.pending.has(mkt?.startTime); }

  // Al cierre (resultado por TWAP de Chainlink, como Polymarket; sin Chainlink, el resultado
  // oficial de Polymarket, con src = 'oficial')
  settle(mkt, outcome, src = null) {
    const list = this.pending.get(mkt?.startTime);
    if (!list) { this._expire(); return; }
    this.pending.delete(mkt.startTime);
    for (const p of list) {
      const A = this.state.acc[p.id];
      if (outcome !== 'UP' && outcome !== 'DOWN') { this.log.warn(`[PAPER-OF] ${p.id} ${p.lab}: sin resultado, no cuenta`); A.fills--; continue; }
      const win = p.side === outcome;
      const ps = (win ? 1 : 0) - p.price - this.fee(p.price);
      const pnl = p.size * ps;
      if (win) A.w++; else A.l++;
      A.pnl = r2(A.pnl + pnl); A.sumPs += ps; A.sumPs2 += ps * ps;
      this.log.info(`[PAPER-OF] ${win ? 'WIN' : 'LOSS'} ${p.id} ${p.side} ${p.lab} @ $${p.price.toFixed(3)} ×${p.size} → ${usd(pnl)} | P&L ${p.id} ${usd(A.pnl)} (${A.w}-${A.l})${src === 'oficial' ? ' | resultado oficial de Polymarket (sin TWAP de Chainlink)' : ''}`);
    }
    this._expire();
    this._save();
    this.log.info(this.summary());
  }

  summary() {
    const part = v => {
      const A = this.state.acc[v.id], n = A.w + A.l;
      const mu = n ? A.sumPs / n : null, sd = n > 1 ? Math.sqrt(Math.max(0, (A.sumPs2 - n * mu * mu) / (n - 1))) : null;
      const z = sd ? +(mu / (sd / Math.sqrt(n))).toFixed(2) : null;
      return `${v.id} (${v.label}${this.off.has(v.id) ? ', APAGADA' : ''}${A.since ? `, desde ${A.since.slice(0, 16).replace('T', ' ')} UTC` : ''}): ${usd(A.pnl)} (${A.w}-${A.l}${n ? `, ${Math.round(A.w / n * 100)} %` : ''}) | intentos ${A.tries}, llenadas ${A.fills}, sin fill ${A.noFill}, sin REST ${A.noRest}${mu != null ? ` | EV/acc ${mu >= 0 ? '+' : ''}${(mu * 100).toFixed(1)}¢ z ${z ?? 'n/a'}` : ''}`;
    };
    return `[PAPER-OF] Balance desde ${this.state.since.slice(0, 16).replace('T', ' ')} UTC: ${VARIANTS.map(part).join(' || ')}`;
  }
}

module.exports = { PaperOpenFav, VARIANTS };
