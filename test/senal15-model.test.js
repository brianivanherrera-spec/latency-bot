'use strict';
// Señal de 15 min: los datos de entrada y el modelo dan lo mismo en Node que en Python (velas sintéticas, test/fixtures/senal15.json)
const assert = require('assert');
const { features, predict, MIN_BARS } = require('../src/senal15-model');
const model = require('../src/models/senal15m.json');
const fx = require('./fixtures/senal15.json');

function syn(seed, n) {
  let s = seed, p = 100 * seed; const c = [], q = [], b = [];
  const r = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  for (let i = 0; i < n; i++) { p *= Math.exp((r() - 0.5) * 0.002); const v = 1000 + 9000 * r(); c.push(p); q.push(v); b.push(v * r()); }
  return { c, q, b };
}
const S = [1, 2, 3, 4, 5].map(k => syn(k, fx.n));
fx.esperado.forEach((e, k) => {
  const x = features(S[k], S[0], fx.hora, k);
  assert.strictEqual(x.length, 24);
  x.forEach((v, j) => assert.ok(Math.abs(v - e.x[j]) <= 1e-5 * Math.max(1, Math.abs(e.x[j])), `moneda ${k} dato ${j}: ${v} ≠ ${e.x[j]}`));
  assert.ok(Math.abs(predict(model, x) - e.p) < 1e-6, `moneda ${k}: ${predict(model, x)} ≠ ${e.p}`);
});
// con menos velas de las necesarias no hay señal
assert.strictEqual(features({ c: S[1].c.slice(-MIN_BARS + 1), q: S[1].q.slice(-MIN_BARS + 1), b: S[1].b.slice(-MIN_BARS + 1) }, S[0], 1, 1), null);
console.log('senal15-model OK');
