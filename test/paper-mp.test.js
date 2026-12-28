/**
 * Observador MP (22/12): modelo puro, sin anclar al precio de Polymarket, mirando solo a los 120, 90, 60 y 30 s; y la
 * hipótesis (ix) del backtest, que usa la misma regla. B no cambia.
 * Uso: node test/paper-mp.test.js
 */
'use strict';
process.env.LOG_FILE = 'off';
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { PaperB } = require('../src/paper-b');
const { snapMark } = require('../src/snap-mark');
const { createVariants } = require('../src/paper-b-variants');
const { firstFire } = require('../scripts/backtest');

const fee = p => 0.072 * p * (1 - p);
const env = { PAPER_B_DELAY_MS: '20', PAPER_CHECK_MS: '10', TAKER_FEE_RATE: '0.072', PAPER_B_LIMIT: 'fair', PAPER_B_CATCHUP_MS: '0' };
const book = { Y: 0.45, N: 0.56 }, rest = { Y: 0.45, N: 0.56 };
const polyWs = {
  getBestAskForToken: t => book[t] ?? null,
  getAskSizeUpTo: (t, lim) => (book[t] <= lim + 1e-9 ? 100 : 0),
  getAskVwapUpTo: (t, lim, size) => ({ vwap: book[t], filled: size }),
};
const fetchFn = async url => ({ ok: true, json: async () => ({ timestamp: String(Date.now()), bids: [], asks: [{ price: String(rest[new URL(url).searchParams.get('token_id')]), size: '100' }] }) });
const mkt = id => ({ gammaId: id, yesTokenId: 'Y', noTokenId: 'N', endTs: Date.now() + 100000, question: `mercado ${id}` });
const smp = (T, p, src = 1) => ({ T, yesBid: 0.44, yesAsk: 0.45, noAsk: 0.56, p, src });

(async () => {
  // Marcas: la primera muestra a ≤ 2 s de cada 30
  assert.deepStrictEqual([120.4, 119.6, 119.4, 118.4, 117.4, 91, 90.2, 88, 87, 30.4, 29.6].map(t => snapMark(t, 30)),
    [120, 120, 120, 120, null, null, 90, 90, null, 30, 30]);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-'));
  const mk = extra => createVariants({ polyWs, env: { ...env, DATA_DIR: dir, ...extra }, fetchFn });
  const mp = mk({ PAPER_MP: 'on' }).find(v => v.name === 'MP');
  assert.ok(mp && mp.tag === 'PAPER-MP' && mp.bookSource === 'ws');
  assert.ok(mp.stateFile.endsWith('paper-mp.json') && mp.attFile.endsWith('paper-mp-attempts.jsonl'), 'archivos propios');
  const c = mp.cfg;
  assert.deepStrictEqual([c.fair, c.snapS, c.edge, c.lo, c.hi, c.tMax, c.tMin, c.stake, c.minModelP], ['model', 30, 0.08, 0.30, 0.70, 120, 30, 5, 0]);
  assert.ok(/precio justo = modelo: ventaja ≥ 8 pts/.test(mp.describe()) && /120-30 s restantes \(mira solo a los 120, 90, 60, 30 s\)/.test(mp.describe()), mp.describe());
  // Apagado por defecto desde el 28/12 (no pasó su control a las 100); solo PAPER_MP=on lo prende
  for (const extra of [{}, { PAPER_MP: 'off' }, { PAPER_MP: '' }]) assert.deepStrictEqual(mk(extra).map(v => v.name), ['O1', 'O3', 'BR', 'B25'], 'sin PAPER_MP=on, MP apagado y los demás siguen');
  assert.strictEqual(mk({ PAPER_MP: 'on' }).length, 5, 'PAPER_MP=on lo vuelve a prender');

  // Fuera de las marcas no mira, aunque haya ventaja; en la marca entra con la p del modelo
  const a = mkt('a');
  for (const T of [130, 121, 117, 110, 100, 92, 91]) mp.onSample(a, smp(T, 0.80));
  assert.strictEqual(mp.markets.get('a').tried, false, 'entre marcas no entra');
  mp.onSample(a, smp(90, 0.80));
  await mp.markets.get('a').done;
  assert.strictEqual(mp.state.attempts, 1); assert.strictEqual(mp.state.filled, 1);
  const pos = mp.state.open[0];
  assert.strictEqual(pos.side, 'UP'); assert.strictEqual(pos.secsLeft, 90);
  assert.ok(Math.abs(pos.pa - 0.80) < 1e-9 && Math.abs(pos.edge - (0.80 - 0.45 - fee(0.45))) < 1e-4, 'ventaja contra el modelo, neta de comisión');
  assert.strictEqual(pos.restFill200, true);
  mp.onSample(a, smp(60, 0.95));
  assert.strictEqual(mp.state.attempts, 1, 'un intento por mercado');

  // Una sola muestra por marca: la segunda dentro de la misma marca no cuenta
  const b = mkt('b');
  mp.onSample(b, smp(120, 0.46)); mp.onSample(b, smp(119, 0.80));
  assert.strictEqual(mp.markets.get('b').tried, false);
  // Sin modelo Chainlink/Pyth en la marca, usa la muestra siguiente (hasta 2 s después)
  mp.onSample(b, smp(90, null)); mp.onSample(b, smp(89, 0.20));
  assert.strictEqual(mp.markets.get('b').tried, true);
  await mp.markets.get('b').done;
  assert.strictEqual(mp.state.open[1].side, 'DOWN');
  // En 29,6 s (redondea a 30) todavía mira
  const d = mkt('d'); mp.onSample(d, smp(29.6, 0.80)); assert.strictEqual(mp.markets.get('d').tried, true); await mp.markets.get('d').done;

  // Precio viejo del WS: la guarda REST lo frena, igual que a B
  rest.Y = 0.60;
  const e = mkt('e'); mp.onSample(e, smp(60, 0.80)); await mp.markets.get('e').done;
  assert.strictEqual(mp.state.phantom.n, 1); assert.strictEqual(mp.state.attempts, 3); rest.Y = 0.45;

  // Resultado y cuenta con el REST a +200 ms
  mp.onResolved('a', 'UP', 'gamma');
  assert.strictEqual(mp.state.w, 1); assert.strictEqual(mp.state.rest200.n, 1); assert.ok(mp.state.rest200.pnl > 0);

  // B sigue igual: ancla y mira cada segundo
  const pb = new PaperB({ polyWs, env: { ...env, DATA_DIR: dir }, fetchFn });
  assert.strictEqual(pb.cfg.snapS, 0); assert.ok(!/mira solo/.test(pb.describe()));
  const f = mkt('f'); pb.onSample(f, smp(101, 0.60)); assert.strictEqual(pb.markets.get('f').tried, false, 'B no entra por el nivel del modelo');
  pb.onSample(f, smp(100, 0.75)); assert.strictEqual(pb.markets.get('f').tried, true, 'B entra a los 100 s por el salto del modelo');
  await pb.markets.get('f').done;

  // Backtest (ix): misma regla
  const row = (sl, p) => ({ sl, p, pAdj: 0.445, yb: 0.44, ya: 0.45, nb: 0.55, na: 0.56 });
  const M = { start: 1, winner: 'UP', rows: [row(100, 0.8), row(99, 0.8), null, row(90.3, 0.8), row(89.3, 0.8), row(60, 0.8)] };
  const cfg = { kind: 'model', e: 0.08, lo: 0.3, hi: 0.7, tMax: 120, tMin: 30 };
  assert.strictEqual(firstFire(M, cfg).i, 0, 'cada segundo: entra en el primero');
  const s = firstFire(M, { ...cfg, snap: 30 });
  assert.ok(s.i === 3 && s.side === 'UP' && s.ask === 0.45, 'fotos: entra en la marca de 90 s');
  assert.strictEqual(firstFire(M, { ...cfg, kind: 'anchored' }), null);
  console.log('paper-mp ok');
})().catch(err => { console.error(err); process.exitCode = 1; });
