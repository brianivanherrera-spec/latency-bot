'use strict';
// OF y OFc (22/12) y OFd (23/12) apagadas por defecto (PAPER_OF_OFF) y observador B25 = regla B con ventaja ≥ 25 pts
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { PaperOpenFav } = require('../src/paper-open-fav');
const { createVariants } = require('../src/paper-b-variants');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofb25-'));
const lines = []; const logger = { info: m => lines.push(m), warn: m => lines.push('WARN ' + m) };
const book = (bid, ask) => ({ bids: [{ price: String(bid), size: '100' }], asks: [{ price: String(ask), size: '100' }], timestamp: String(Date.now()) });
const books = { Y: book(0.64, 0.65), N: book(0.35, 0.36) };
const fetchFn = async url => { const b = books[url.split('token_id=')[1]]; return { ok: true, status: 200, json: async () => b }; };

const keep = setInterval(() => {}, 1000);
(async () => {
  const of = new PaperOpenFav({ logger, fetchFn, env: { DATA_DIR: dir, TAKER_FEE_RATE: '0.072' } });
  const mkt = { startTime: Date.now(), yesTokenId: 'Y', noTokenId: 'N', question: 'm1' };
  await of.onSnap(mkt, 3, { spot_cl: 100020, strike: 100000 });
  assert.strictEqual(of.state.acc.OF.tries, 0, 'OF apagada no entra');
  assert.strictEqual(of.state.acc.OFc.tries, 0, 'OFc apagada no entra');
  await of.onSnap(mkt, 30, { spot_cl: 100090, strike: 100000 });
  assert.strictEqual(of.state.acc.OFb.fills, 1, 'OFb sigue');
  assert.strictEqual(of.state.acc.OFd.tries, 0, 'OFd apagada no entra');
  assert.ok(/OFd \(a los 30 s con Chainlink ≥ \$80 a favor, APAGADA/.test(of.summary()), of.summary());
  assert.ok(/OF \(a los 3 s, APAGADA/.test(of.summary()), of.summary());

  const polyWs = { on() {}, getBook() { return null; } };
  const vs = createVariants({ polyWs, env: { DATA_DIR: dir }, fetchFn });
  const b25 = vs.find(v => v.name === 'B25');
  assert.ok(b25 && b25.tag === 'PAPER-B25', 'existe B25');
  assert.strictEqual(b25.cfg.edge, 0.25);
  assert.ok(/ventaja ≥ 25 pts/.test(b25.describe()), b25.describe());
  assert.ok(!createVariants({ polyWs, env: { DATA_DIR: dir, PAPER_B25: 'off' }, fetchFn }).some(v => v.name === 'B25'), 'PAPER_B25=off lo apaga');
  console.log('of-off-b25 ok');
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => clearInterval(keep));
