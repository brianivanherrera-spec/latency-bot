/**
 * Observadores O1/O3 (src/paper-b-variants.js), WS sin datos (src/ws-stale.js y la marca wsStale de B),
 * resumen del mes de B con filtros y el corte del backtest por WS sin datos.
 * Uso: node test/paper-b-variants.test.js
 */
'use strict';
process.env.LOG_FILE = 'off';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PaperB } = require('../src/paper-b');
const { createVariants, VARIANTS } = require('../src/paper-b-variants');
const wsStale = require('../src/ws-stale');
const { PaperBFilters } = require('../src/paper-b-filters');
const { dropWsStale } = require('../scripts/backtest');

const FEE = 0.072;
const env = { PAPER_B_DELAY_MS: '20', PAPER_CHECK_MS: '10', ORDER_LIMIT_BUFFER: '0.02', TAKER_FEE_RATE: String(FEE), PAPER_B_REST_GUARD: 'off', PAPER_B_REST_FALLBACK: 'off' };
const book = { Y: 0.45, N: 0.56 };
let sinceWatchdog = null;
const polyWs = {
  getBestAskForToken: t => book[t] ?? null,
  getAskSizeUpTo: (t, lim) => (book[t] != null && book[t] <= lim + 1e-9 ? 100 : 0),
  getAskVwapUpTo: (t, lim, size) => (book[t] != null && book[t] <= lim + 1e-9 ? { vwap: book[t], filled: size } : { vwap: null, filled: 0 }),
  msSinceWatchdog: () => sinceWatchdog,
  getTopAge: () => 60000, // top quieto: no alcanza para marcar el intento (solo el watchdog)
};
const fakeFetch = async (url) => {
  const u = new URL(url);
  if (u.pathname === '/book') {
    const a = book[u.searchParams.get('token_id')];
    return { ok: true, json: async () => ({ timestamp: String(Date.now() - 20), bids: [], asks: a == null ? [] : [{ price: String(a), size: '100' }] }) };
  }
  return { ok: true, json: async () => ({ closed: true, outcomePrices: '["1", "0"]' }) };
};
const mkt = (id, endTs = Date.now() + 100_000) => ({ gammaId: id, yesTokenId: 'Y', noTokenId: 'N', endTs, question: `mercado ${id}` });
const sample = (T, p, yesAsk = 0.45, yesBid = 0.44, noAsk = 0.56) => ({ T, yesBid, yesAsk, noAsk, p, src: 1 });
let ok = 0;
const check = (c, msg) => { assert.ok(c, msg); ok++; };

(async () => {
  // ─── O1 y O3: archivos y reglas propios ───
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-o-'));
  const [o1, o3] = createVariants({ polyWs, env: { ...env, DATA_DIR: dir }, fetchFn: fakeFetch });
  check(o1.tag === 'PAPER-O1' && o3.tag === 'PAPER-O3' && VARIANTS.length === 5, 'observadores con su etiqueta (O1, O3, BR, B25 y MP)');
  check(o1.stateFile.endsWith('paper-o1.json') && o1.attFile.endsWith('paper-o1-attempts.jsonl'), 'O1 con sus propios archivos');
  check(o3.stateFile.endsWith('paper-o3.json') && o3.attFile.endsWith('paper-o3-attempts.jsonl'), 'O3 con sus propios archivos');
  check(!fs.existsSync(path.join(dir, 'paper-b.json')) && !fs.existsSync(path.join(dir, 'paper-b-attempts.jsonl')), 'no tocan los archivos de B');
  check(o1.cfg.tMax === 300 && o1.cfg.tMin === 121 && o1.cfg.fair === 'anchored', 'O1: regla B entre 300 y 121 s');
  check(o3.cfg.tMax === 270 && o3.cfg.fair === 'model' && o3.cfg.minModelP === 0.8413, 'O3: modelo, p ≥ 0.8413, 270-121 s');
  check(o1.cfg.edge === 0.08 && o1.cfg.lo === 0.30 && o1.cfg.hi === 0.70 && o1.cfg.stake === 5, 'O1 conserva ventaja, rango y tamaño de B');
  check(/precio justo = modelo con p del lado ≥ 0.8413/.test(o3.describe()) && /300-121 s/.test(o1.describe()), 'describe dice la regla');
  check(o1.summary().startsWith('[PAPER-O1] Balance O1:'), 'su propia línea de resumen');

  // O1: B no entraría a 200 s; O1 sí (ancla a 250 s, el modelo sube 15 pts a 200 s)
  const a = mkt('a1');
  o1.onSample(a, sample(250, 0.50));
  check(o1.state.attempts === 0, 'O1: sin ventaja todavía');
  o1.onSample(a, sample(200, 0.65));
  await o1.markets.get('a1').done;
  check(o1.state.attempts === 1 && o1.state.open[0].side === 'UP' && o1.state.open[0].secsLeft === 200, 'O1 entra a 200 s');
  check(fs.readFileSync(o1.attFile, 'utf8').includes('"sl":200'), 'el intento de O1 va a su archivo');
  o1.onSample(mkt('a2'), sample(100, 0.50));
  o1.onSample(mkt('a2'), sample(90, 0.90));
  check(o1.state.attempts === 1, 'O1 no mira la ventana de B (120-30 s)');

  // O3: con p del lado < 0.8413 no entra aunque haya ventaja contra el modelo; con p ≥ 0.8413 entra al precio del modelo
  book.Y = 0.60;
  const b = mkt('b1');
  o3.onSample(b, sample(250, 0.80, 0.60, 0.59, 0.41));
  check(o3.state.attempts === 0, 'O3: BTC todavía a menos de 1 desvío (p 0.80)');
  o3.onSample(b, sample(240, 0.90, 0.60, 0.59, 0.41));
  await o3.markets.get('b1').done;
  const p3 = o3.state.open[0];
  check(o3.state.attempts === 1 && p3.side === 'UP' && Math.abs(p3.pa - 0.90) < 1e-9, 'O3 compra el lado que va ganando, precio justo = modelo');
  check(Math.abs(p3.edge - (0.90 - 0.60 - FEE * 0.6 * 0.4)) < 1e-4, 'ventaja contra el modelo, neta de comisión');
  const o3b = mkt('b2');
  o3.onSample(o3b, sample(250, 0.95, 0.80, 0.79, 0.21));
  check(o3.state.attempts === 1, 'O3 respeta el rango de ask $0.30-$0.70');
  // Ganador: O1 y O3 resuelven solo lo suyo
  o1.onResolved('a1', 'UP', 'gamma'); o3.onResolved('b1', 'UP', 'gamma');
  check(o1.state.w === 1 && o3.state.w === 1 && o1.state.open.length === 0 && o3.state.open.length === 0, 'cada uno con su balance');
  book.Y = 0.45;

  // ─── B con el WS sin datos: entra igual, pero queda fuera de las cuentas REST ───
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-b-st-'));
  const pb = new PaperB({ polyWs, stateFile: path.join(dirB, 'paper-b.json'), env, fetchFn: fakeFetch });
  check(pb.tag === 'PAPER-B' && pb.summary().startsWith('[PAPER-B] Balance B:'), 'B sigue con su etiqueta de siempre');
  sinceWatchdog = 5000; // el watchdog reconectó hace 5 s
  const c = mkt('c1');
  pb.onSample(c, sample(150, 0.50));
  pb.onSample(c, sample(100, 0.65));
  await pb.markets.get('c1').done;
  const pc = pb.state.open[0];
  check(pb.state.attempts === 1 && pc && pc.wsStale === true, 'B entra igual (no cambia) y el intento queda marcado');
  check(pb.state.wsStale.n === 1, 'contador de intentos con el WS sin datos');
  const att = JSON.parse(fs.readFileSync(path.join(dirB, 'paper-b-attempts.jsonl'), 'utf8').trim().split('\n').pop());
  check(att.wsStale === true, 'el intento marcado va al registro del backtest');
  // otro intento que solo llena con REST: no entra a las cuentas REST
  const d = mkt('d1');
  pb.onSample(d, sample(150, 0.50));
  pb.onSample(d, sample(100, 0.65));
  setTimeout(() => { book.Y = 0.60; }, 15);
  await pb.markets.get('d1').done;
  book.Y = 0.45;
  check(pb.state.rest200Open.length === 0 && pb.state.restOpen.length === 0, 'con el WS sin datos no abre posiciones solo-REST');
  pb.onResolved('c1', 'UP', 'gamma');
  check(pb.state.w === 1, 'el P&L de B cuenta igual');
  check(pb.state.rest200.n === 0 && pb.state.rest.n === 0, 'pero no entra en las cuentas con el libro REST');
  check(pb.state.wsStale.w === 1, 'cómo salió, aparte');
  check(/WS sin datos al decidir: 2 \(llenadas 1-0/.test(pb.summary()), 'resumen con los intentos marcados');
  sinceWatchdog = 120000; // hace 2 min: ya no cuenta
  const e = mkt('e1');
  pb.onSample(e, sample(150, 0.50));
  pb.onSample(e, sample(100, 0.65));
  await pb.markets.get('e1').done;
  check(pb.state.open.find(x => x.gammaId === 'e1').wsStale === false, 'watchdog viejo: intento normal');
  pb.onResolved('e1', 'UP', 'gamma');
  check(pb.state.rest200.n === 1, 'y vuelve a las cuentas REST');

  // ─── ws-stale: intervalos ───
  const m = wsStale.merge([{ from: 10, to: 20 }, { from: 15, to: 30 }, { from: 40, to: 50 }]);
  check(m.length === 2 && m[0].to === 30, 'une intervalos que se tocan');
  check(wsStale.inAny(m, 25) && !wsStale.inAny(m, 35) && wsStale.overlaps(m, 31, 41) && !wsStale.overlaps(m, 31, 39), 'adentro / cruce');
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-stale-'));
  const log = new wsStale.WsStaleLog({ file: wsStale.fileOf(sdir) });
  const t0 = Date.parse('2026-12-20T12:00:00Z');
  log.record(t0, 'sin datos'); log.record(t0 + 16000, 'sin datos');
  const iv = wsStale.load(wsStale.fileOf(sdir));
  check(iv.some(x => x.from === t0 - wsStale.PAD_MS && x.to === t0 + 16000 + wsStale.PAD_MS), 'reconexiones seguidas = un intervalo');
  check(wsStale.inAny(iv, Date.parse('2026-12-14T07:00:00Z')), 'incluye el incidente del 14/12');

  // ─── Backtest: mercados con el WS sin datos, afuera ───
  const mk = [{ start: Date.parse('2026-12-14T06:00:00Z') }, { start: Date.parse('2026-12-14T12:00:00Z') }, { start: Date.parse('2026-12-14T05:46:00Z') }];
  const r = dropWsStale(mk, wsStale.load(path.join(sdir, 'no-existe.jsonl')));
  check(r.dropped === 2 && r.kept.length === 1 && r.kept[0].start === mk[1].start, 'saca los que se cruzan con el incidente (también el que termina adentro)');

  // ─── Resumen del mes de B con filtros ───
  const fdir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-bf-mes-'));
  const bf = new PaperBFilters({ stateFile: path.join(fdir, 'paper-b-filters.json'), env: {} });
  const T = Date.parse('2026-12-10T15:00:00Z');
  const lines = [];
  // F4 saca 40 operaciones: 10 ganan +1, 30 pierden −2 → pierde, z alta; F1 saca 5 que ganan
  for (let i = 0; i < 40; i++) lines.push({ t: T + i * 60000, win: i < 10, pnl200: i < 10 ? 1 : -2, skips: ['F4'] });
  for (let i = 0; i < 5; i++) lines.push({ t: T + i * 60000, win: true, pnl200: 3, skips: ['F1'] });
  lines.push({ t: T, win: true, pnl200: 100, skips: ['F4'], wsStale: true });                        // marcada: afuera
  lines.push({ t: Date.parse('2026-12-14T07:00:00Z'), win: true, pnl200: 100, skips: ['F4'] });     // en el incidente: afuera
  lines.push({ t: Date.parse('2026-11-20T15:00:00Z'), win: true, pnl200: 100, skips: ['F4'] });     // otro mes
  lines.push({ t: T, win: false, pnl200: null, skips: ['F4'] });                                     // sin llenado a +200 ms
  fs.writeFileSync(bf.opsFile, lines.map(x => JSON.stringify(x)).join('\n') + '\n');
  const rep = bf.monthReport('2026-12');
  const f4 = rep.find(x => / F4 /.test(x)), f1 = rep.find(x => / F1 /.test(x));
  check(/sin 2 con el WS sin datos/.test(rep[0]) && /n=45/.test(rep[0]), 'cuenta solo el mes, sin las del WS sin datos ni las sin llenado');
  check(/saca −\$50\.00 \(10-30, n=40\)/.test(f4) && /CUMPLE/.test(f4), `F4 cumple: ${f4}`);
  check(/no cumple: n 5 < 30, lo sacado gana/.test(f1), `F1 no cumple: ${f1}`);
  check(/B con F4 \+\$15\.00/.test(f4), 'B con F4 = B sin lo que saca');
  check(/sin paper-b-ops/.test(new PaperBFilters({ stateFile: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'x-')), 'f.json'), env: {} }).monthReport('2026-12')[0]), 'sin archivo todavía');

  console.log(`paper-b-variants: ${ok} ok`);
})().catch(e => { console.error(e); process.exit(1); });
