'use strict';
// Observador S15 (señal de dirección a 15 min): decide con las velas de Binance al abrir, compra con el libro REST y liquida con el resultado oficial
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { PaperSenal15 } = require('../src/paper-senal15');

const T = Date.UTC(2026, 11, 23, 15, 0, 0), S = T / 1000;
// modelo de juguete: BTC sube con 60 %, ETH baja con 59 %, el resto 50 %
const lg = p => Math.log(p / (1 - p));
const model = { base: 0, monedas: ['btc', 'eth', 'sol', 'xrp', 'doge'], arboles: [[[23, 0.5, 1, 2], [lg(0.6)], [23, 1.5, 3, 4], [lg(0.41)], [0]]] };
const ev = (c, prices = null) => [{ slug: c, markets: [{ outcomes: '["Up","Down"]', clobTokenIds: JSON.stringify([`${c}U`, `${c}D`]), outcomePrices: prices || '["0.5","0.5"]', feeSchedule: { rate: c === 'btc' ? 0.05 : 0.01 } }] }];
const lv = (bid, ask, size = 500) => ({ bids: [{ price: String(bid), size: '500' }], asks: [{ price: String(ask), size: String(size) }] });

function setup({ books, results = {}, klineDelay = 0, dir = fs.mkdtempSync(path.join(os.tmpdir(), 's15-')), start = T - 70000 }) {
  let clock = start; const lines = [], reqs = [];
  const logger = { info: m => lines.push(m), warn: m => lines.push('WARN ' + m) };
  const fetchFn = async url => {
    reqs.push(url); const u = new URL(url); let body;
    if (u.pathname.endsWith('/klines')) {
      const from = Number(u.searchParams.get('startTime')), lim = Number(u.searchParams.get('limit')), out = [];
      const last = clock - klineDelay;
      for (let t = from; t <= last && out.length < lim; t += 60000) { const k = t / 60000, c = 100 + Math.sin(k / 7) + Math.sin(k); out.push([t, '0', '0', '0', String(c), '0', t + 59999, '5000', 1, '0', String(2500 + 1000 * Math.sin(k / 3)), '0']); }
      body = out;
    } else if (u.pathname === '/events') { const c = u.searchParams.get('slug').split('-')[0]; body = ev(c, results[c]); }
    else body = typeof books === 'function' ? books(u.searchParams.get('token_id'), clock) : books[u.searchParams.get('token_id')];
    return { ok: !!body, status: body ? 200 : 404, json: async () => body };
  };
  const s = new PaperSenal15({ logger, fetchFn, model, env: { DATA_DIR: dir }, now: () => clock, sleep: async ms => { clock += ms; } });
  return { s, lines, reqs, dir, set: t => { clock = t; }, clock: () => clock, results };
}
const near = (a, b, m) => assert.ok(Math.abs(a - b) < 0.006, `${m}: ${a} ≠ ${b}`);
const all = (o = {}) => Object.fromEntries(['btc', 'eth', 'sol', 'xrp', 'doge'].flatMap(c => [[`${c}U`, lv(0.49, 0.51)], [`${c}D`, lv(0.48, 0.5)]]).map(([k, v]) => [k, o[k] || v]));

(async () => {
  { // compra solo las señales con confianza ≥ 56 %, del lado que indica el modelo, por $5
    const h = setup({ books: all() });
    await h.s.round(T);
    const p = h.s.pending.get(T);
    assert.deepStrictEqual(p.map(x => [x.c, x.side]), [['btc', 'UP'], ['eth', 'DOWN']]);
    assert.strictEqual(p[0].price, 0.51); assert.strictEqual(p[0].size, Math.floor(5 / 0.53 * 100) / 100);
    assert.ok(h.clock() >= T + 3000 && h.clock() < T + 10000, 'decide a los ~3 s');
    assert.strictEqual(h.lines.filter(l => l.includes('[S15-RONDA]')).length, 1);
    // no repite la ronda
    await h.s.round(T); assert.strictEqual(h.s.pending.get(T).length, 2);
    // antes del cierre no liquida; después, con el resultado oficial y la comisión de cada mercado
    await h.s.settle(); assert.strictEqual(h.s.state.acc.ALL.n, 0);
    h.set(T + 900000 + 60000); await h.s.settle(); assert.strictEqual(h.s.state.acc.ALL.n, 0, 'sin resolver todavía');
    h.results.btc = h.results.eth = '["0.995","0.005"]'; await h.s.settle(); assert.strictEqual(h.s.state.acc.ALL.n, 0, 'casi resuelto no es resuelto');
    h.results.btc = '["1","0"]'; h.results.eth = '["1","0"]';
    await h.s.settle();
    const A = h.s.state.acc;
    assert.deepStrictEqual([A.ALL.w, A.ALL.l, A.btc.w, A.eth.l, A.C58.n], [1, 1, 1, 1, 2]);
    near(A.btc.pnl, 9.43 * (1 - 0.51 - 0.05 * 0.51 * 0.49), 'P&L BTC'); near(A.eth.pnl, 9.61 * (0 - 0.5 - 0.01 * 0.25), 'P&L ETH');
    assert.strictEqual(h.s.pending.size, 0);
    assert.ok(h.lines.some(l => /WIN UP BTC/.test(l)) && h.lines.some(l => /LOSS DOWN ETH/.test(l)));
  }
  { // espera hasta 60 s a que el precio entre en $0,35-0,65, y si no entra no compra
    const h = setup({ books: (tok, t) => tok === 'btcU' ? lv(0.7, t < T + 20000 ? 0.72 : 0.64) : tok === 'ethD' ? lv(0.7, 0.72) : lv(0.49, 0.51) });
    await h.s.round(T);
    assert.deepStrictEqual(h.s.pending.get(T).map(x => [x.c, x.price]), [['btc', 0.64]]);
    assert.strictEqual(h.s.state.noFill, 1); assert.ok(h.clock() <= T + 62000);
  }
  { // si a los +200 ms no alcanza la cantidad, no cuenta como llenada
    const h = setup({ books: all({ btcU: lv(0.5, 0.51, 3) }) });
    await h.s.round(T);
    assert.deepStrictEqual(h.s.pending.get(T).map(x => x.c), ['eth']);
  }
  { // sin la última vela no hay señal: saltea la ronda y avisa
    const h = setup({ books: all(), klineDelay: 180000 });
    await h.s.round(T);
    assert.strictEqual(h.s.pending.size, 0); assert.ok(h.lines.some(l => /WARN .*vela/.test(l)));
  }
  { // un reinicio conserva las compras abiertas y el balance
    const h = setup({ books: all() }); await h.s.round(T);
    const g = setup({ books: all(), dir: h.dir, start: T + 1000000, results: { btc: '["0","1"]', eth: '["0","1"]' } });
    assert.strictEqual(g.s.pending.get(T).length, 2);
    await g.s.settle(); assert.deepStrictEqual([g.s.state.acc.ALL.w, g.s.state.acc.ALL.l], [1, 1]);
    // la segunda ronda solo pide las velas que faltan
    const n = h.reqs.filter(u => u.includes('klines')).length; h.set(T + 830000); await h.s.round(T + 900000);
    assert.ok(h.reqs.filter(u => u.includes('klines')).length - n <= 15, 'velas de más');
    // z agrupada por ronda: dos operaciones de la misma ronda con el mismo resultado valen por una
    const A = { n: 0, w: 0, l: 0, pnl: 0, s: 0, s2: 0, sn: 0, n2: 0 };
    for (const r of [[0.5, 0.5], [-0.5, -0.5], [0.5, 0.5]]) h.s.addRound(A, r);
    const m = 1 / 6, se = Math.sqrt(2 * (1 - 2 * m) ** 2 + (-1 - 2 * m) ** 2) / 6;
    assert.ok(Math.abs(h.s.z(A) - m / se) < 1e-9, 'z ' + h.s.z(A));
  }
  console.log('paper-senal15 OK');
})().catch(e => { console.error(e); process.exit(1); });
