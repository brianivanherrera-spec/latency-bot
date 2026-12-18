'use strict';
// Hipótesis (viii): comprar al abrir el lado favorito del mercado
const assert = require('assert');
const { openFavTrades, tradeStats } = require('../scripts/backtest');

const row = (sl, ya, yb, na) => ({ sl, p: 0.5, ya, yb, nb: 1 - ya, na });
const mk = (start, winner, rows) => ({ start, winner, period: 300000, rows });

// favorito UP (mid 0.645 a los 3 s), compra al ask de 1 s después (0.66)
const m1 = mk(1, 'UP', [null, row(299, 0.6, 0.59, 0.41), row(298, 0.6, 0.59, 0.41), row(297, 0.65, 0.64, 0.36), row(296, 0.66, 0.65, 0.35)]);
// favorito DOWN (mid 0.30), pierde
const m2 = mk(2, 'UP', [row(297, 0.31, 0.29, 0.71), row(296, 0.30, 0.28, 0.72)]);
// parejo (mid 0.505): no opera
const m3 = mk(3, 'DOWN', [row(297, 0.51, 0.50, 0.50), row(296, 0.51, 0.50, 0.50)]);
// 15 min: se ignora
const m4 = { ...mk(4, 'UP', [row(897, 0.7, 0.69, 0.31), row(896, 0.7, 0.69, 0.31)]), period: 900000 };

const t = openFavTrades([m1, m2, m3, m4]);
assert.strictEqual(t.length, 2);
assert.strictEqual(t[0].a, 0.66); assert.strictEqual(t[0].win, true);
assert.strictEqual(t[1].a, 0.72); assert.strictEqual(t[1].win, false);
const fee = p => 0.072 * p * (1 - p); // TAKER_FEE_RATE por defecto del backtest
assert.ok(Math.abs(t[0].perShare - (1 - 0.66 - fee(0.66))) < 1e-9);
const s = tradeStats(t, 4);
assert.strictEqual(s.n, 2); assert.strictEqual(s.wr, 0.5);
assert.deepStrictEqual(tradeStats([], 0).n, 0);
console.log('backtest-openfav ok');

// Variantes con Chainlink reconstruido del modelo
const { clGap, invNorm } = require('../scripts/backtest');
assert.ok(Math.abs(invNorm(0.975) - 1.95996) < 1e-3 && Math.abs(invNorm(0.5)) < 1e-9 && Math.abs(invNorm(0.01) + 2.3263) < 1e-3);
const K = 44000, sig = 60e-6, T = 270, want = 30; // Chainlink $30 sobre el strike
const pUp = require('../src/fair-value').normCdf(want / (sig * K * Math.sqrt(T - 40)));
assert.ok(Math.abs(clGap({ strike: K }, { p: pUp, sig: sig * 1e6, sl: T }) - want) < 0.5);
const rowG = (sl, ya, yb, na, p) => ({ sl, p, sig: 60, ya, yb, nb: 1 - ya, na });
const mG = { start: 9, winner: 'UP', period: 300000, strike: K, rows: [rowG(270, 0.7, 0.69, 0.31, pUp), rowG(269, 0.71, 0.7, 0.3, pUp)] };
assert.strictEqual(openFavTrades([mG], { fromSl: 270, minGap: 25 }).length, 1);
assert.strictEqual(openFavTrades([mG], { fromSl: 270, minGap: 40 }).length, 0);
console.log('backtest-openfav variantes ok');
