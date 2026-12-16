/**
 * Shadow: guarda el precio de Chainlink junto al de Binance (path.cl y px5) para graficar (16/12).
 * Uso: node test/shadow-cl.test.js
 */
'use strict';
process.env.LOG_FILE = 'off';
process.env.DATA_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'shadow-cl-'));
const assert = require('assert');
const { Shadow } = require('../src/shadow');

const now0 = Date.now();
const book = new Map([['Y', { bestBid: 0.49, bestAsk: 0.51, updatedAt: now0 }], ['N', { bestBid: 0.49, bestAsk: 0.51, updatedAt: now0 }]]);
const poly = { _connected: true, _yesTokenId: 'Y', _topOfBook: book, getDepthImbalance: () => null };
const fv = { lastPrice: 60050, lastTs: Date.now(), priceAt: () => null, sigma: () => 3e-5 };
let cl = 60000.123;
const sh = new Shadow({ fairValue: fv, polyWs: poly });
sh.setFairFn(() => ({ p: 0.5, strike: 60000, src: 'chainlink_twap', sigma: 3e-5 }));
sh.setClFn(() => cl);
sh.startMarket({ marketId: 'm', gammaId: 'g', question: 'q', endTs: now0 + 200000, yesTokenId: 'Y', noTokenId: 'N' });
sh._sample();
const m = sh.cur;
const p0 = Object.values(m.path)[0];
assert.strictEqual(p0.btc, 60050);
assert.strictEqual(p0.cl, 60000.12, 'path guarda Chainlink redondeado');
const k = Object.keys(m.px5)[0];
assert.deepStrictEqual(m.px5[k].slice(1), [60050, 60000.12], 'px5 = [t, binance, chainlink]');

// Sin Chainlink (null o error) no rompe: cl queda null
const sh2 = new Shadow({ fairValue: fv, polyWs: poly });
sh2.setFairFn(() => ({ p: 0.5, strike: 60000, src: 'chainlink_twap', sigma: 3e-5 }));
sh2.setClFn(() => { throw new Error('sin dato'); });
sh2.startMarket({ marketId: 'm2', gammaId: 'g2', question: 'q', endTs: now0 + 200000, yesTokenId: 'Y', noTokenId: 'N' });
sh2._sample();
assert.strictEqual(Object.values(sh2.cur.path)[0].cl, null);
assert.strictEqual(Object.values(sh2.cur.px5)[0][2], null);
sh.stop?.(); sh2.stop?.();
console.log('shadow-cl: ok');
