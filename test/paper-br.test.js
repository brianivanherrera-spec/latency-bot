/**
 * Observador BR (17/12): la regla B con el libro REST. src/paper-b.js (restOnly: fill con el REST aunque el WS esté
 * bien, sin marcar WS sin datos) y src/shadow.js (le pasa el top REST pedido cada 250 ms en la ventana).
 * Uso: node test/paper-br.test.js
 */
'use strict';
process.env.LOG_FILE = 'off';
process.env.BR_POLL_MS = '100';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-br-'));
process.env.DATA_DIR = dir;
const { PaperB } = require('../src/paper-b');
const { createVariants } = require('../src/paper-b-variants');
const { Shadow } = require('../src/shadow');

let ok = 0;
const check = (c, msg) => { assert.ok(c, msg); ok++; };
const env = { PAPER_B_DELAY_MS: '20', PAPER_CHECK_MS: '10', TAKER_FEE_RATE: '0.072', PAPER_B_LIMIT: 'fair' };

// WS "al día" pero con otro precio (0.60): BR no lo usa para nada
const ws = { Y: 0.60, N: 0.41 };
const polyWs = {
  getBestAskForToken: t => ws[t] ?? null,
  getAskSizeUpTo: () => 100,
  getAskVwapUpTo: (t, lim, size) => ({ vwap: ws[t], filled: size }),
  msSinceWatchdog: () => 1000, // el watchdog reconectó hace 1 s: a B lo marcaría WS sin datos, a BR no
};
const rest = { Y: 0.45, N: 0.56 };
let calls = 0;
const fakeFetch = async (url) => {
  const u = new URL(url);
  if (u.pathname === '/book') {
    calls++;
    const a = rest[u.searchParams.get('token_id')];
    return { ok: true, json: async () => ({ timestamp: String(Date.now()), bids: [{ price: String(+(a - 0.01).toFixed(2)), size: '100' }], asks: [{ price: String(a), size: '100' }] }) };
  }
  return { ok: true, json: async () => ({ closed: true, outcomePrices: '["1", "0"]' }) };
};

(async () => {
  // 1) Variantes: BR existe, con libro REST; PAPER_BR=off la saca
  const vs = createVariants({ polyWs, env: { ...env, DATA_DIR: dir }, fetchFn: fakeFetch });
  const br = vs.find(v => v.name === 'BR');
  check(br && br.bookSource === 'rest' && br.tag === 'PAPER-BR' && br.cfg.restOnly === true, 'BR creada con libro REST');
  check(vs.filter(v => v.bookSource === 'ws').length === 4, 'O1, O3, B25 y MP siguen con el WS');
  check(br.describe().startsWith('con el libro REST'), br.describe());
  check(!createVariants({ polyWs, env: { ...env, DATA_DIR: dir, PAPER_BR: 'off' } }).some(v => v.name === 'BR'), 'PAPER_BR=off la apaga');

  // 2) restOnly: decide con el ask que le pasan (REST 0.45) y llena con el REST aunque el WS diga 0.60
  const pb = new PaperB({ polyWs, stateFile: path.join(dir, 'br.json'), env, fetchFn: fakeFetch, overrides: { restOnly: true } });
  const m = { gammaId: 'g1', yesTokenId: 'Y', noTokenId: 'N', endTs: Date.now() + 100_000, question: 'mercado g1' };
  pb.onSample(m, { T: 150, yesBid: 0.44, yesAsk: 0.45, noAsk: 0.56, p: 0.50, src: 1 });
  pb.onSample(m, { T: 100, yesBid: 0.44, yesAsk: 0.45, noAsk: 0.56, p: 0.65, src: 1 });
  await pb.markets.get('g1').done;
  const pos = pb.state.open[0];
  check(pb.state.attempts === 1 && pb.state.filled === 1, 'entra y llena');
  check(pos.restMode === true && pos.wsStale === false && pos.paid === 0.46 && pos.ask400 === 0.45, `fill con el REST (${pos.paid}), sin marca de WS sin datos`);
  check(pb.state.wsStale.n === 0, 'no queda afuera de las cuentas REST');

  // 3) Shadow: en la ventana de BR pide el REST y le pasa ese top (no el del WS)
  const now0 = Date.now();
  const book = new Map([['Y', { bestBid: 0.59, bestAsk: 0.60, updatedAt: now0 }], ['N', { bestBid: 0.40, bestAsk: 0.41, updatedAt: now0 }]]);
  const poly = { _connected: true, _yesTokenId: 'Y', _topOfBook: book, getDepthImbalance: () => null };
  const fv = { lastPrice: 60050, lastTs: Date.now(), priceAt: () => null, sigma: () => 3e-5 };
  const sh = new Shadow({ fairValue: fv, polyWs: poly });
  sh.fetchFn = fakeFetch;
  sh.setFairFn(() => ({ p: 0.6, strike: 60000, src: 1, sigma: 3e-5 }));
  const seen = [];
  const fake = { bookSource: 'rest', cfg: { tMax: 120, tMin: 30 }, onSample: (mm, s) => seen.push(s), onResolved() {} };
  sh.addPaperVariant(fake);
  sh.startMarket({ marketId: 'm', gammaId: 'g2', question: 'q', endTs: Date.now() + 100_000, yesTokenId: 'Y', noTokenId: 'N' });
  sh.cur.startTs = Date.now() - 200_000; sh.cur.endTs = Date.now() + 100_000; // T ≈ 100 s: dentro de la ventana
  const c0 = calls;
  sh._sample(); // arranca el pedido REST; todavía sin respuesta → muestra sin libro
  check(seen[0].yesAsk == null, 'sin respuesta REST todavía: sin libro');
  await new Promise(r => setTimeout(r, 250));
  sh._sample();
  const s = seen.at(-1);
  check(calls - c0 >= 4, `pidió el REST varias veces (${calls - c0})`);
  check(s.yesAsk === 0.45 && s.noAsk === 0.56 && s.yesBid === 0.44, `muestra con el top REST (${s.yesAsk}/${s.noAsk})`);
  // fuera de la ventana: deja de pedir
  sh.cur.endTs = Date.now() + 20_000; // T ≈ 20 s
  sh._sample();
  check(!sh._brTimer, 'fuera de la ventana deja de pedir');
  check(seen.at(-1).yesAsk == null, 'fuera de la ventana: sin libro');
  sh._brPollStop();
  console.log(`paper-br: ${ok} ok`);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
