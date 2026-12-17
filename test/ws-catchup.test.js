/**
 * Alcance del WS al REST (17/12): tiempo hasta que el WS muestra el precio del REST, o null si no llega.
 * Uso: node test/ws-catchup.test.js
 */
'use strict';
process.env.LOG_FILE = 'off';
const assert = require('assert');
const { watchCatchup, catchupSummary } = require('../src/ws-catchup');

const keep = setInterval(() => {}, 1000); // los timers del módulo no retienen el proceso
(async () => {
  // 1) El WS llega al ask del REST a los ~150 ms
  let top = { ask: 0.45 };
  const t0 = Date.now();
  const r1 = await new Promise(res => {
    watchCatchup({ getTop: () => top, target: { ask: 0.63 }, fromTs: t0, timeoutMs: 2000, stepMs: 10, done: res });
    setTimeout(() => { top = { ask: 0.52 }; }, 60);
    setTimeout(() => { top = { ask: 0.62 }; }, 150); // a 1¢ cuenta como alcanzado
  });
  assert.ok(r1.ms != null && r1.ms >= 140 && r1.ms < 600, `ms ${r1.ms}`);
  assert.ok(r1.firstChangeMs != null && r1.firstChangeMs >= 50 && r1.firstChangeMs < r1.ms, `first ${r1.firstChangeMs}`);

  // 2) Nunca llega: null, con el último top y sin cambio
  const r2 = await new Promise(res => watchCatchup({ getTop: () => ({ bid: 0.4, ask: 0.45 }), target: { bid: 0.6, ask: 0.61 }, timeoutMs: 120, stepMs: 10, done: res }));
  assert.strictEqual(r2.ms, null);
  assert.strictEqual(r2.firstChangeMs, null);
  assert.strictEqual(r2.last.ask, 0.45);

  // 3) Ya igual al arrancar: 0 ms; sin lados comparables no hace nada
  const r3 = await new Promise(res => watchCatchup({ getTop: () => ({ ask: 0.5 }), target: { ask: 0.5 }, fromTs: Date.now(), done: res }));
  assert.ok(r3.ms != null && r3.ms < 50);
  assert.strictEqual(watchCatchup({ getTop: () => ({}), target: {}, done: () => assert.fail('no debía llamar') }), null);

  // 4) Un getTop que tira no rompe nada
  const r4 = await new Promise(res => watchCatchup({ getTop: () => { throw new Error('x'); }, target: { ask: 0.5 }, timeoutMs: 60, stepMs: 10, done: res }));
  assert.strictEqual(r4.ms, null);

  const s = catchupSummary([100, null, 300, 200, null]);
  assert.deepStrictEqual(s, { n: 5, ok: 3, miss: 2, p50: 200, p90: 300, max: 300 });
  console.log('ws-catchup: ok');
  clearInterval(keep);
})().catch(e => { console.error(e); process.exit(1); });
