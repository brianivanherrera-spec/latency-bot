/**
 * B con filtros (src/paper-b-filters.js): observa a B sin cambiarlo.
 * Uso: node test/paper-b-filters.test.js
 */
'use strict';
process.env.LOG_FILE = 'off';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PaperB } = require('../src/paper-b');
const { PaperBFilters, probit } = require('../src/paper-b-filters');

const env = { PAPER_B_DELAY_MS: '20', PAPER_CHECK_MS: '10', ORDER_LIMIT_BUFFER: '0.02', TAKER_FEE_RATE: '0.072', PAPER_B_REST_GUARD: 'off', PAPER_B_REST_FALLBACK: 'off' };
const book = { Y: 0.45, N: 0.56 };
const polyWs = {
  getBestAskForToken: t => book[t] ?? null,
  getAskSizeUpTo: (t, lim) => (book[t] != null && book[t] <= lim + 1e-9 ? 100 : 0),
  getAskVwapUpTo: (t, lim, size) => (book[t] != null && book[t] <= lim + 1e-9 ? { vwap: book[t], filled: size } : { vwap: null, filled: 0 }),
};
const fakeFetch = async (url) => {
  const u = new URL(url);
  if (u.pathname === '/book') {
    const a = book[u.searchParams.get('token_id')];
    return { ok: true, json: async () => ({ timestamp: String(Date.now() - 20), bids: [], asks: a == null ? [] : [{ price: String(a), size: '100' }] }) };
  }
  return { ok: true, json: async () => ({ closed: true, outcomePrices: '["1", "0"]' }) };
};
const sample = (T, p) => ({ T, yesBid: 0.44, yesAsk: 0.45, noAsk: 0.56, p, src: 1, sigma: 0.0001 });

// Corre B con las mismas muestras, con o sin observador, y devuelve su estado (sin marcas de tiempo)
async function runB(withFilters, dir) {
  const pb = new PaperB({ polyWs, stateFile: path.join(dir, 'paper-b.json'), env, fetchFn: fakeFetch });
  let bf = null;
  const start = 1_800_000_000_000;
  const m = { gammaId: 'g9', yesTokenId: 'Y', noTokenId: 'N', startTs: start, endTs: start + 300000, question: 'mercado g9', strike: 60000, strikeSource: 'chainlink_twap_60s' };
  if (withFilters) {
    // Chainlink: BTC a $4 arriba del strike (pegado), venía de $60010 hace 10 s (+$ -6 para UP: en contra)
    bf = new PaperBFilters({ stateFile: path.join(dir, 'paper-b-filters.json'), env: {}, fetchFn: fakeFetch,
      spotFn: () => ({ now: 60004, last: { ts: 0, value: 60003 }, ago10: 60010 }) });
    pb.onAttempt = (pos, mm) => bf.onAttempt(pos, mm);
    // 6 mercados anteriores, BTC quieto: |Δ| de $20 por mercado; el anterior bajó (60020 → 60000 del actual)
    const ks = [60120, 60100, 60080, 60060, 60040, 60020];
    for (let j = 6; j >= 1; j--) bf.onSample({ gammaId: `old${j}`, startTs: start - j * 300000, strike: ks[6 - j], strikeSource: 'chainlink_twap_60s' }, sample(200, 0.5));
  }
  const feed = s => { pb.onSample(m, s); if (bf) bf.onSample(m, s); };
  feed(sample(150, 0.50));
  feed(sample(75, 0.65));     // entra UP a 75 s (dentro de 90-60 s)
  await pb.markets.get('g9').done;
  pb.onResolved('g9', 'UP', 'gamma');
  if (bf) bf.onResolved('g9', 'UP', 'gamma');
  const s = JSON.parse(JSON.stringify(pb.state));
  const strip = o => { if (o && typeof o === 'object') for (const k of Object.keys(o)) { if (['t', 'id', 'startedAt', 'since', 'closedAt', 'restMs0'].includes(k)) delete o[k]; else strip(o[k]); } return o; };
  return { b: strip(s), bf };
}

(async () => {
  assert.ok(Math.abs(probit(0.975) - 1.96) < 0.01, 'probit');
  assert.ok(Math.abs(probit(0.5)) < 1e-9);

  const d1 = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-a-')), d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-b-'));
  const plain = await runB(false, d1);
  const withF = await runB(true, d2);
  assert.deepStrictEqual(withF.b, plain.b, 'B da exactamente lo mismo con y sin el observador');
  assert.strictEqual(plain.b.w, 1, 'B ganó la operación');

  const bf = withF.bf;
  assert.strictEqual(bf.state.base.n, 1, 'cuenta base con REST +200 ms');
  const op = JSON.parse(fs.readFileSync(path.join(d2, 'paper-b-ops.jsonl'), 'utf8').trim());
  assert.strictEqual(op.sl, 75);
  assert.strictEqual(op.vol30, 20, 'BTC quieto: $20 por mercado');
  assert.strictEqual(op.prev, 'en contra', 'el anterior bajó y B compró UP');
  assert.strictEqual(op.spread, 0.01);
  assert.ok(op.z > 0 && op.distUsd > 0, 'distancia al strike a favor');
  assert.deepStrictEqual([op.btc, op.K, op.distCl, op.mov10], [60004, 60000, 4, -6], 'Chainlink al decidir, a favor de UP');
  assert.deepStrictEqual(op.skips, ['F1', 'F3', 'F123', 'F4'], '75 s, BTC quieto y pegado al strike; ask estable');
  assert.strictEqual(bf.state.f.F4.out.n, 1);
  // Sin Chainlink (o si falla) F4 usa la z y la operación se registra igual
  const noCl = new PaperBFilters({ stateFile: path.join(d2, 'x.json'), env: {}, spotFn: () => { throw new Error('sin clSpot'); } });
  const f2 = noCl.features({ gammaId: 'zz', side: 'DOWN', secsLeft: 100, trend: 0 }, { strike: 60000 });
  assert.deepStrictEqual([f2.btc, f2.distCl, f2.mov10], [null, null, null]);
  assert.strictEqual(bf.state.f.F1.out.n, 1);
  assert.strictEqual(bf.state.f.F2.kept.n, 1);
  assert.ok(bf.state.f.F1.out.pnl > 0 && bf.state.f.F1.out.pnl === bf.state.base.pnl);

  // Un observador que falla no frena a B
  const d3 = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-c-'));
  const pb = new PaperB({ polyWs, stateFile: path.join(d3, 'paper-b.json'), env, fetchFn: fakeFetch });
  pb.onAttempt = () => { throw new Error('boom'); };
  const m = { gammaId: 'gx', yesTokenId: 'Y', noTokenId: 'N', endTs: Date.now() + 100000, question: 'mercado gx' };
  pb.onSample(m, sample(150, 0.5)); pb.onSample(m, sample(100, 0.65));
  const pos = await pb.markets.get('gx').done;
  assert.ok(pos && pb.state.attempts === 1, 'B siguió aunque el observador falló');

  // Estado persistente: se recarga
  const again = new PaperBFilters({ stateFile: path.join(d2, 'paper-b-filters.json'), env: {} });
  assert.strictEqual(again.state.base.n, 1);
  console.log('paper-b-filters: OK');
})().catch(e => { console.error(e); process.exit(1); });
