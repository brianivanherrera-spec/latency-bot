/**
 * Observador S15 (pedido del usuario del 23/12): señal de dirección a 15 minutos (docs/ops/SENAL-15M.md). Solo paper: nunca
 * manda órdenes y no toca ninguna cuenta. Mide con el libro REST real lo que la prueba con datos históricos no pudo ver
 * (precio y cantidad disponibles) y si la señal sigue después de NEX.
 *
 * Regla (fijada el 23/12 antes de ver resultados en vivo): al abrir cada mercado "Up or Down" de 15 min de BTC, ETH, SOL, XRP
 * y DOGE, el modelo da la probabilidad de que suba. Con confianza ≥ 56 % compra ese lado por $5 entre los 3 y los 60 s, si el
 * ask REST está entre $0,35 y $0,65. Límite = ask + 2¢ (tope $0,65); a +200 ms se vuelve a pedir el libro y llena si alcanza
 * la cantidad (precio = promedio de los niveles). Si no llena, reintenta cada 3 s hasta los 60 s. Una compra por mercado.
 * Comisión: la que publica cada mercado (tasa·p·(1−p)). Resultado: el oficial de Polymarket.
 * Se juzga a las 4.000 operaciones (~50 días): ganancia por acción > 0 y z ≥ 2, con el error agrupado por ronda porque las
 * cinco monedas se mueven juntas; y OK del usuario.
 * Estado en DATA_DIR/paper-senal15.json (sobrevive reinicios, incluidas las compras abiertas); cada ronda, con los dos libros
 * de las cinco monedas, en DATA_DIR/senal15-rondas.jsonl y en una línea [S15-RONDA]. PAPER_S15=off lo apaga.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { fetchRestBook, restVwapUpTo } = require('./book-check');
const { outcomeOf } = require('./price-to-beat');
const { safeWriteAtomic } = require('./atomic-write');
const { features, predict, MIN_BARS } = require('./senal15-model');

const GAMMA = 'https://gamma-api.polymarket.com';
const KLINES = ['https://api.binance.com', 'https://data-api.binance.vision'];
const MIN = 60000, PERIOD = 15 * MIN;
const KEEP_BARS = MIN_BARS + 120;
const MIN_CONF = 0.56, LO = 0.35, HI = 0.65, PAD = 0.02;
const FIRST_MS = 3000, LAST_MS = 60000, STEP_MS = 3000, FILL_MS = 200;
const SETTLE_AFTER_MS = 45000, DROP_AFTER_MS = 3 * 3600000;

const r2 = v => Math.round(v * 100) / 100;
const usd = v => `${v < 0 ? '−' : '+'}$${Math.abs(v).toFixed(2)}`;
const cents = v => `${v < 0 ? '−' : '+'}${Math.abs(v * 100).toFixed(1)}¢`;
const arg = ms => { const d = new Date(ms - 3 * 3600000).toISOString(); return `${d.slice(8, 10)}/${d.slice(5, 7)} ${d.slice(11, 16)} ARG`; };
const blankAcc = () => ({ n: 0, w: 0, l: 0, pnl: 0, s: 0, s2: 0, sn: 0, n2: 0 });
const parse = v => { try { return typeof v === 'string' ? JSON.parse(v) : v; } catch (_) { return null; } };

class PaperSenal15 {
  constructor({ logger, fetchFn = globalThis.fetch, model = require('./models/senal15m.json'), env = process.env, file,
    now = Date.now, sleep = ms => new Promise(r => { const h = setTimeout(r, ms); h.unref?.(); }) } = {}) {
    Object.assign(this, { log: logger, fetch: fetchFn, model, now, sleep });
    this.stake = parseFloat(env.PAPER_S15_STAKE || '5');
    const dir = env.DATA_DIR || '/data';
    this.file = file || path.join(dir, 'paper-senal15.json');
    this.roundsFile = path.join(dir, 'senal15-rondas.jsonl');
    this.bars = new Map();    // moneda → { t0, c, q, b }
    this.pending = new Map(); // apertura → [{ c, side, conf, price, size, fee, slug }]
    this.done = new Set();
    this.state = this._load();
  }

  _load() {
    const acc = Object.fromEntries(['ALL', 'C58', ...this.model.monedas].map(k => [k, blankAcc()]));
    const st = { since: new Date(this.now()).toISOString(), rounds: 0, signals: 0, fills: 0, noFill: 0, skipped: 0, acc };
    try {
      const s = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const [t, list] of s.pending || []) { this.pending.set(t, list); this.done.add(t); }
      for (const k of Object.keys(acc)) if (s.acc?.[k]) Object.assign(acc[k], s.acc[k]);
      const { pending: _p, ...rest } = s;
      return { ...st, ...rest, acc };
    } catch (_) { return st; }
  }

  _save() { safeWriteAtomic(this.file, JSON.stringify({ ...this.state, pending: [...this.pending] })); }

  async _json(url, ms = 4000) {
    const res = await this.fetch(url, { signal: AbortSignal.timeout(ms) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  // Velas cerradas de una moneda hasta `until` (sin incluir la que abre ahí). true si quedó completa
  async _bars(coin, until) {
    let B = this.bars.get(coin);
    if (!B) this.bars.set(coin, B = { t0: until - KEEP_BARS * MIN, c: [], q: [], b: [] });
    const next = () => B.t0 + B.c.length * MIN;
    while (next() < until) {
      const from = next();
      let rows = null, err;
      for (const host of KLINES) {
        try { rows = await this._json(`${host}/api/v3/klines?symbol=${coin.toUpperCase()}USDT&interval=1m&startTime=${from}&limit=1000`); break; } catch (e) { err = e; }
      }
      if (!rows) throw err;
      for (const k of rows) {
        const t = Number(k[0]);
        if (t < next() || t >= until) continue;
        const c = parseFloat(k[4]);
        while (next() < t) { B.c.push(B.c.length ? B.c[B.c.length - 1] : c); B.q.push(0); B.b.push(0); } // minuto sin vela
        B.c.push(c); B.q.push(parseFloat(k[7])); B.b.push(parseFloat(k[10]));
      }
      if (next() === from) return false; // la vela todavía no está publicada
    }
    const extra = B.c.length - KEEP_BARS;
    if (extra > 0) { B.t0 += extra * MIN; for (const a of [B.c, B.q, B.b]) a.splice(0, extra); }
    return true;
  }

  async sync(until) {
    const ok = await Promise.all(this.model.monedas.map(c => this._bars(c, until).catch(() => false)));
    return ok.every(Boolean);
  }

  async _market(coin, T) {
    const slug = `${coin}-updown-15m-${T / 1000}`;
    const m = (await this._json(`${GAMMA}/events?slug=${slug}`))?.[0]?.markets?.[0];
    const tok = parse(m?.clobTokenIds), outs = parse(m?.outcomes);
    if (!Array.isArray(tok) || tok.length !== 2) return null;
    const up = Array.isArray(outs) && /down/i.test(outs[0]) ? 1 : 0;
    return { slug, UP: tok[up], DOWN: tok[1 - up], fee: Number(m.feeSchedule?.rate) || 0 };
  }

  async _until(t) { const d = t - this.now(); if (d > 0) await this.sleep(d); }
  _book(tok) { return fetchRestBook(this.fetch, tok, 1500).catch(() => null); }

  // Ronda del mercado que abre en T (ms): se llama ~70 s antes
  async round(T) {
    if (this.done.has(T)) return;
    this.done.add(T);
    if (this.done.size > 200) this.done = new Set([...this.done].slice(-100));
    const coins = this.model.monedas;
    await this.sync(T - 2 * MIN);
    const mk = Object.fromEntries(await Promise.all(coins.map(async c => [c, await this._market(c, T).catch(() => null)])));
    await this._until(T + 1000);
    let ok = await this.sync(T);
    for (let i = 0; !ok && i < 10; i++) { await this.sleep(500); ok = await this.sync(T); }
    if (!ok) { this.state.skipped++; this._save(); this.log.warn(`[PAPER-S15] ${arg(T)}: falta la última vela de Binance, ronda salteada`); return; }
    const hour = new Date(T).getUTCHours(), btc = this.bars.get('btc');
    const P = coins.map((c, i) => { const x = features(this.bars.get(c), btc, hour, i); return x && predict(this.model, x); });
    await this._until(T + FIRST_MS);
    const books = await Promise.all(coins.map(async c => {
      if (!mk[c]) mk[c] = await this._market(c, T).catch(() => null);
      return mk[c] ? Promise.all([this._book(mk[c].UP), this._book(mk[c].DOWN)]) : [null, null];
    }));
    this.state.rounds++;
    const a = b => (b?.ask != null ? b.ask : null);
    const row = { t: T, p: Object.fromEntries(coins.map((c, i) => [c, P[i] == null ? null : +P[i].toFixed(4)])), up: books.map(b => a(b[0])), down: books.map(b => a(b[1])) };
    fs.promises.appendFile(this.roundsFile, JSON.stringify(row) + '\n').catch(() => {});
    this.log.info(`[S15-RONDA] ${arg(T)} | ${coins.map((c, i) => `${c.toUpperCase()} sube ${P[i] == null ? 'n/a' : (P[i] * 100).toFixed(1) + ' %'} (ask UP ${a(books[i][0]) ?? '-'} DOWN ${a(books[i][1]) ?? '-'})`).join(' | ')}`);
    const got = await Promise.all(coins.map((c, i) => {
      const conf = P[i] == null ? 0 : Math.max(P[i], 1 - P[i]);
      if (conf < MIN_CONF || !mk[c]) return null;
      const side = P[i] > 0.5 ? 'UP' : 'DOWN';
      this.state.signals++;
      return this._enter(T, c, side, conf, mk[c], books[i][side === 'UP' ? 0 : 1]);
    }));
    const list = got.filter(Boolean);
    if (list.length) this.pending.set(T, list);
    this.state.fills += list.length;
    this._save();
  }

  async _enter(T, c, side, conf, m, book) {
    const head = `${side} ${c.toUpperCase()} ${arg(T)} | confianza ${(conf * 100).toFixed(1)} %`;
    let why = 'sin libro REST';
    for (let t = T + FIRST_MS; t <= T + LAST_MS; t += STEP_MS) {
      await this._until(t);
      const b = t === T + FIRST_MS ? book : await this._book(m[side]);
      if (b?.ask == null) continue;
      if (b.ask < LO || b.ask > HI) { why = `ask $${b.ask.toFixed(2)} fuera de $0.35-0.65`; continue; }
      const limit = Math.min(HI, r2(b.ask + PAD)), size = Math.floor((this.stake / limit) * 100) / 100;
      await this.sleep(FILL_MS);
      const f = restVwapUpTo(await this._book(m[side]), limit, size);
      if (f.filled + 1e-9 < size) { why = `hasta $${limit.toFixed(2)} había ${f.filled.toFixed(1)} de ${size}`; continue; }
      const price = +f.vwap.toFixed(4);
      this.log.info(`[PAPER-S15] ${head} | +${Math.round((t - T) / 1000)} s | ask $${b.ask.toFixed(2)}, orden ${size} a $${limit.toFixed(2)} | lleno a $${price.toFixed(3)} (REST a +200 ms)`);
      return { c, side, conf: +conf.toFixed(4), price, size, fee: m.fee, slug: m.slug };
    }
    this.state.noFill++;
    this.log.info(`[PAPER-S15] ${head} | sin compra en 60 s: ${why}`);
    return null;
  }

  // Liquida las rondas cerradas con el resultado oficial; una ronda se cuenta entera o no se cuenta
  async settle() {
    for (const [T, list] of [...this.pending]) {
      const age = this.now() - T - PERIOD;
      if (age < SETTLE_AFTER_MS) continue;
      const res = await Promise.all(list.map(async p => {
        try {
          const e = (await this._json(`${GAMMA}/events?slug=${p.slug}`))?.[0];
          const op = parse(e?.markets?.[0]?.outcomePrices);
          return Array.isArray(op) && op.every(v => Number(v) === 0 || Number(v) === 1) ? outcomeOf(e) : null; // 0,995 no es resuelto
        } catch (_) { return null; }
      }));
      if (res.some(r => !r)) {
        if (age > DROP_AFTER_MS) { this.pending.delete(T); this.state.fills -= list.length; this._save(); this.log.warn(`[PAPER-S15] ${arg(T)}: sin resultado oficial en 3 h, la ronda no cuenta`); }
        continue;
      }
      this.pending.delete(T);
      const by = {};
      list.forEach((p, i) => {
        const win = p.side === res[i], ps = (win ? 1 : 0) - p.price - p.fee * p.price * (1 - p.price), pnl = p.size * ps;
        for (const k of ['ALL', p.c, ...(p.conf >= 0.58 ? ['C58'] : [])]) { const A = this.state.acc[k]; A[win ? 'w' : 'l']++; A.pnl += pnl; (by[k] = by[k] || []).push(ps); }
        const A = this.state.acc.ALL;
        this.log.info(`[PAPER-S15] ${win ? 'WIN' : 'LOSS'} ${p.side} ${p.c.toUpperCase()} ${arg(T)} @ $${p.price.toFixed(3)} ×${p.size} → ${usd(pnl)} | P&L S15 ${usd(A.pnl)} (${A.w}-${A.l})`);
      });
      for (const [k, v] of Object.entries(by)) this.addRound(this.state.acc[k], v);
      this._save();
    }
  }

  // Suma una ronda (ganancia por acción de cada compra) para el error agrupado por ronda
  addRound(A, v) { const S = v.reduce((x, y) => x + y, 0), n = v.length; A.n += n; A.s += S; A.s2 += S * S; A.sn += S * n; A.n2 += n * n; }

  z(A) {
    if (A.n < 2) return null;
    const m = A.s / A.n, v = A.s2 - 2 * m * A.sn + m * m * A.n2;
    return v > 0 ? m / (Math.sqrt(v) / A.n) : null;
  }

  summary() {
    const S = this.state, one = A => { const z = this.z(A); return `${usd(A.pnl)} (${A.w}-${A.l})${A.n ? `, ${cents(A.s / A.n)} por acción${z == null ? '' : ` z ${z.toFixed(2)}`}` : ''}`; };
    return `[PAPER-S15] Balance desde ${S.since.slice(0, 16).replace('T', ' ')} UTC: ${one(S.acc.ALL)} | ${S.acc.ALL.n} de 4000 | rondas ${S.rounds}, salteadas ${S.skipped}, señales ${S.signals}, llenadas ${S.fills}, sin compra ${S.noFill}, abiertas ${[...this.pending.values()].reduce((n, l) => n + l.length, 0)} || confianza ≥ 58 %: ${one(S.acc.C58)} || ${this.model.monedas.map(c => `${c.toUpperCase()} ${one(S.acc[c])}`).join(' | ')}`;
  }

  start() {
    const warn = e => this.log.warn(`[PAPER-S15] ${e.message}`);
    const every = (ms, fn) => { const h = setInterval(fn, ms); h.unref?.(); };
    this.log.info(`[PAPER-S15] ✅ Observador S15 activo (no toca ninguna cuenta) — señal de dirección a 15 min en ${this.model.monedas.map(c => c.toUpperCase()).join(', ')}; modelo del ${this.model.version}; confianza ≥ 56 %, $${this.stake} por compra, ask $0.35-0.65 entre los 3 y los 60 s, fill con el REST a +200 ms`);
    this.sync(Math.floor(this.now() / MIN) * MIN - MIN).then(ok => this.log.info(`[PAPER-S15] velas de Binance ${ok ? 'listas' : 'incompletas'}: ${this.model.monedas.map(c => `${c.toUpperCase()} ${this.bars.get(c)?.c.length ?? 0}`).join(', ')}`)).catch(warn);
    every(1000, () => { const T = Math.ceil(this.now() / PERIOD) * PERIOD; if (T - this.now() <= 70000 && !this.done.has(T)) this.round(T).catch(warn); });
    let busy = false;
    every(30000, () => { if (busy) return; busy = true; this.settle().catch(warn).finally(() => { busy = false; }); });
    every(60 * MIN, () => this.log.info(this.summary()));
  }
}

module.exports = { PaperSenal15 };
