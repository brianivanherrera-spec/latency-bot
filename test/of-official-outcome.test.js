'use strict';
// Sin TWAP de Chainlink, OF cierra con el resultado oficial de Polymarket (outcomePrices de Gamma)
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { outcomeOf } = require('../src/price-to-beat');
const { PaperOpenFav } = require('../src/paper-open-fav');

const ev = (op, outs = '["Up","Down"]') => ({ markets: [{ outcomePrices: op, outcomes: outs }] });
assert.strictEqual(outcomeOf(ev('["1","0"]')), 'UP');
assert.strictEqual(outcomeOf(ev('["0","1"]')), 'DOWN');
assert.strictEqual(outcomeOf(ev('["0.52","0.48"]')), null);          // sin resolver
assert.strictEqual(outcomeOf(ev('["1","0"]', '["Down","Up"]')), 'DOWN'); // orden invertido
assert.strictEqual(outcomeOf(null), null);
assert.strictEqual(outcomeOf({ markets: [{}] }), null);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofo-'));
const lines = []; const logger = { info: m => lines.push(m), warn: m => lines.push('WARN ' + m) };
const book = (bid, ask) => ({ bids: [{ price: String(bid), size: '100' }], asks: [{ price: String(ask), size: '100' }], timestamp: String(Date.now()) });
const books = { Y: book(0.64, 0.65), N: book(0.35, 0.36) };
const fetchFn = async url => { const b = books[url.split('token_id=')[1]]; return { ok: true, status: 200, json: async () => b }; };

const keep = setInterval(() => {}, 1000);
(async () => {
  const of = new PaperOpenFav({ logger, fetchFn, env: { DATA_DIR: dir, TAKER_FEE_RATE: '0.072', PAPER_OF_OFF: '' } });
  const mkt = { startTime: Date.now(), yesTokenId: 'Y', noTokenId: 'N', question: 'm1' };
  await of.onSnap(mkt, 3, { spot_cl: 100020, strike: 100000 });
  assert.ok(of.hasPending(mkt));
  assert.ok(!of.hasPending({ startTime: 1 }));
  of.settle(mkt, 'UP', 'oficial');
  assert.ok(!of.hasPending(mkt));
  assert.strictEqual(of.state.acc.OF.w, 1);
  assert.ok(lines.some(l => /WIN OF .*resultado oficial de Polymarket/.test(l)), lines.join('\n'));
  // sin resultado sigue descontando la llenada
  const m2 = { startTime: Date.now() + 300000, yesTokenId: 'Y', noTokenId: 'N', question: 'm2' };
  await of.onSnap(m2, 3, { spot_cl: 100020, strike: 100000 });
  const f0 = of.state.acc.OF.fills;
  of.settle(m2, null);
  assert.strictEqual(of.state.acc.OF.fills, f0 - 1);
  console.log('of-official-outcome ok');
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => clearInterval(keep));
