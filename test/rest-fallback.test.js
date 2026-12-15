/**
 * Respaldo REST con el WS de Polymarket sin datos y guarda REST activa por defecto (bitácora 15/12):
 * src/paper-b.js (fill con el libro REST) y src/shadow.js (libro REST en las muestras, cierre de Chainlink).
 * Uso: node test/rest-fallback.test.js
 */
'use strict';
process.env.LOG_FILE = 'off';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rest-fb-'));
process.env.DATA_DIR = dir;
const { PaperB } = require('../src/paper-b');
const { Shadow } = require('../src/shadow');

const FEE = 0.072;
const env = { PAPER_B_DELAY_MS: '20', PAPER_CHECK_MS: '10', ORDER_LIMIT_BUFFER: '0.02', TAKER_FEE_RATE: String(FEE) };
let ok = 0;
const check = (c, msg) => { assert.ok(c, msg); ok++; };

// WS congelado en 0.45 (llenaría siempre); el REST manda
const book = { Y: 0.45, N: 0.56 };
let sinceWd = null;
const polyWs = {
  getBestAskForToken: t => book[t] ?? null,
  getAskSizeUpTo: (t, lim) => (book[t] != null && book[t] <= lim + 1e-9 ? 100 : 0),
  getAskVwapUpTo: (t, lim, size) => (book[t] != null && book[t] <= lim + 1e-9 ? { vwap: book[t], filled: size } : { vwap: null, filled: 0 }),
  msSinceWatchdog: () => sinceWd,
};
let restSeq = []; // asks REST sucesivos para Y (al decidir, +checkMs, +delayMs); el último se repite
let restCalls = 0;
const fakeFetch = async (url) => {
  const u = new URL(url);
  if (u.pathname === '/book') {
    const tok = u.searchParams.get('token_id');
    let a = book[tok];
    if (tok === 'Y' && restSeq.length) a = restSeq[Math.min(restCalls++, restSeq.length - 1)];
    return { ok: true, json: async () => ({ timestamp: String(Date.now()), bids: [{ price: String(+(a - 0.01).toFixed(2)), size: '100' }], asks: a == null ? [] : [{ price: String(a), size: '100' }] }) };
  }
  return { ok: true, json: async () => ({ closed: true, outcomePrices: '["1", "0"]' }) };
};
const mkt = (id) => ({ gammaId: id, yesTokenId: 'Y', noTokenId: 'N', endTs: Date.now() + 100_000, question: `mercado ${id}` });
const sample = (T, p, yesAsk = 0.45, yesBid = 0.44, noAsk = 0.56) => ({ T, yesBid, yesAsk, noAsk, p, src: 1 });
const run = async (pb, id) => { const m = mkt(id); pb.onSample(m, sample(150, 0.50)); pb.onSample(m, sample(100, 0.65)); await pb.markets.get(id).done; return m; };

(async () => {
  // 1) Guarda REST activa por defecto: el REST al decidir ya está en 0.60 → no entra
  const g = new PaperB({ polyWs, stateFile: path.join(dir, 'g.json'), env: { ...env, PAPER_B_LIMIT: 'fair' }, fetchFn: fakeFetch });
  check(g.describe().includes('no entra si el REST al decidir está más de 2¢ arriba del WS'), g.describe());
  restSeq = [0.60]; restCalls = 0;
  await run(g, 'a1');
  check(g.state.attempts === 0 && g.state.phantom.n === 1, 'precio viejo: no entra, se cuenta aparte');
  // PAPER_B_REST_GUARD=off: vuelve a solo medir
  const go = new PaperB({ polyWs, stateFile: path.join(dir, 'go.json'), env: { ...env, PAPER_B_REST_GUARD: 'off' }, fetchFn: fakeFetch });
  check(go.describe().includes('solo se mide'), go.describe());

  // 2) WS sin datos (watchdog hace 5 s) con respaldo REST: fill con el libro REST, cuenta normal
  sinceWd = 5000;
  const r = new PaperB({ polyWs, stateFile: path.join(dir, 'r.json'), env, fetchFn: fakeFetch });
  restSeq = [0.45, 0.46, 0.46]; restCalls = 0;
  await run(r, 'b1');
  const p = r.state.open[0];
  check(r.state.attempts === 1 && r.state.filled === 1, 'entra y llena con el REST');
  check(p.restMode === true && p.wsStale === false, 'marcado como respaldo REST, no como WS sin datos');
  check(p.ask400 === 0.46 && p.paid === 0.46, `ask y precio del REST a +delayMs (${p.ask400}, ${p.paid})`);
  check(r.state.wsStale.n === 0 && r.state.restMode === 1, 'no queda afuera de las cuentas REST');
  r.onResolved('b1', 'UP', 'gamma');
  check(r.state.rest200.n === 1 && r.state.rest200.w === 1, 'cuenta en REST +200 ms');
  check(r.summary().includes('con respaldo REST (fill con el libro REST, cuentan normal): 1'), r.summary());

  // 3) WS congelado en 0.45 pero el REST se fue a 0.60 a +delayMs → no llena (el WS habría dicho que sí)
  const r2 = new PaperB({ polyWs, stateFile: path.join(dir, 'r2.json'), env: { ...env, PAPER_B_REST_GUARD: 'off' }, fetchFn: fakeFetch });
  restSeq = [0.45, 0.60, 0.60]; restCalls = 0;
  await run(r2, 'b2');
  check(r2.state.attempts === 1 && r2.state.filled === 0, 'con el REST lejos no llena aunque el WS congelado diga que sí');

  // 4) PAPER_B_REST_FALLBACK=off: como antes (fill con el WS, marcado WS sin datos, fuera de las cuentas REST)
  const r3 = new PaperB({ polyWs, stateFile: path.join(dir, 'r3.json'), env: { ...env, PAPER_B_REST_FALLBACK: 'off' }, fetchFn: fakeFetch });
  restSeq = [0.45, 0.60, 0.60]; restCalls = 0;
  await run(r3, 'b3');
  check(r3.state.filled === 1 && r3.state.open[0].wsStale === true && !r3.state.open[0].restMode, 'sin respaldo: WS y marcado');
  sinceWd = null;

  // 5) Shadow: con el WS sin datos, las muestras usan el libro REST; sin degradación, el WS
  const sh = new Shadow({ fairValue: { lastPrice: null, lastTs: 0, sigma: () => null, priceAt: () => null }, polyWs: { ...polyWs, _connected: true, _yesTokenId: 'Y', _topOfBook: new Map() } });
  sh.fetchFn = fakeFetch;
  check(sh.wsDegraded() === false, 'sin watchdog reciente no está degradado');
  sinceWd = 3000;
  check(sh.wsDegraded() === true, 'watchdog hace 3 s: degradado');
  restSeq = []; book.Y = 0.52;
  sh._pollRest('Y'); sh._pollRest('N');
  await new Promise(res => setTimeout(res, 30));
  const ry = sh._restTop('Y', Date.now()), rn = sh._restTop('N', Date.now());
  check(ry && ry.ask === 0.52 && ry.bid === 0.51 && rn && rn.ask === 0.56, 'libro REST guardado por token');
  check(sh._restTop('Y', Date.now() + 5000) === null, 'el dato REST vence a los 2,5 s');
  sinceWd = null;

  // 6) Cierre de Chainlink en el resumen: strike TWAP del mercado siguiente
  const t0 = Date.now() - 600_000;
  const prev = { gammaId: 'p', marketId: 'p', question: 'Bitcoin Up or Down - x', startTs: t0, endTs: t0 + 300_000, strike: 100, strikeSource: 'chainlink_twap_60s',
    rows: [], path: {}, first: {}, firstConf: {}, firstAgree: {}, maxEdge: { UP: null, DOWN: null }, gateCmp: {}, signals: {}, trades: [], srcCount: [0, 0], restSamples: 4 };
  sh.cur = { startTs: t0 + 300_000, strike: 99.5, strikeSource: 'chainlink_twap_60s' };
  let line = null;
  const orig = console.log; // el logger escribe por consola
  const lines = [];
  console.log = (...a) => { lines.push(a.join(' ')); };
  try { sh._write(prev, 'DOWN', 'gamma'); } finally { console.log = orig; }
  line = lines.find(l => l.includes('[SHADOW-JSON]'));
  check(line, 'escribe el resumen');
  const js = JSON.parse(line.split('[SHADOW-JSON] ')[1]);
  check(js.chainlink_close === 99.5 && js.chainlink_winner === 'DOWN' && js.btc_close_source === 'binance', JSON.stringify({ c: js.chainlink_close, w: js.chainlink_winner }));
  check(js.book_rest_samples === 4, 'muestras con libro REST');

  console.log(`rest-fallback: ${ok} ok`);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
