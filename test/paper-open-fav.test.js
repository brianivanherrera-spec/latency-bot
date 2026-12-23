'use strict';
// Observador OF (favorito al abrir): decide con el REST, llena a +200 ms y liquida al cierre
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { PaperOpenFav } = require('../src/paper-open-fav');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'of-'));
const lines = []; const logger = { info: m => lines.push(m), warn: m => lines.push('WARN ' + m) };
let books = {};
const fetchFn = async url => { const tok = url.split('token_id=')[1]; const b = books[tok];
  return { ok: !!b, status: b ? 200 : 500, json: async () => b }; };
const book = (bid, ask, size = 100) => ({ bids: [{ price: String(bid), size: '100' }], asks: [{ price: String(ask), size: String(size) }], timestamp: String(Date.now()) });

const keep = setInterval(() => {}, 1000);
(async () => {
  const of = new PaperOpenFav({ logger, fetchFn, env: { DATA_DIR: dir, TAKER_FEE_RATE: '0.072', PAPER_OF_OFF: '' } });
  const mkt = { startTime: 1000, yesTokenId: 'Y', noTokenId: 'N', question: 'm1' };
  // UP favorito (mid 0.645), Chainlink +$20 a favor
  books = { Y: book(0.64, 0.65), N: book(0.35, 0.36) };
  await of.onSnap(mkt, 3, { spot_cl: 100020, strike: 100000 });
  const A = of.state.acc;
  assert.strictEqual(A.OF.fills, 1); assert.strictEqual(A.OFc.fills, 1); assert.strictEqual(A.OFb.tries, 0);
  // a los 30 s: solo +$20 a favor → OFb no entra
  await of.onSnap(mkt, 30, { spot_cl: 100020, strike: 100000 });
  assert.strictEqual(A.OFb.tries, 0);
  // repetir la misma foto no duplica
  await of.onSnap(mkt, 3, { spot_cl: 100020, strike: 100000 });
  assert.strictEqual(A.OF.tries, 1);
  of.settle(mkt, 'UP');
  assert.strictEqual(A.OF.w, 1);
  // 7,46 acciones (=$5 al límite $0.67) llenadas a $0.65: 7,46 × (0,35 − 0,072·0,65·0,35)
  assert.ok(Math.abs(A.OF.pnl - 2.49) < 0.01, 'pnl ' + A.OF.pnl);
  // OFd pide ≥ $80 a favor a los 30 s
  assert.strictEqual(A.OFd.tries, 0);
  const m6 = { startTime: Date.now(), yesTokenId: 'Y', noTokenId: 'N', question: 'm6' };
  await of.onSnap(m6, 30, { spot_cl: 100085, strike: 100000 });
  assert.strictEqual(A.OFd.fills, 1); assert.strictEqual(A.OFb.fills, 1);
  of.settle(m6, 'UP'); assert.strictEqual(A.OFd.w, 1); assert.strictEqual(A.OF.w, 1);
  // mercado parejo: no opera
  const m2 = { startTime: 2000, yesTokenId: 'Y', noTokenId: 'N', question: 'm2' };
  books = { Y: book(0.50, 0.52), N: book(0.48, 0.50) };
  await of.onSnap(m2, 3, { spot_cl: 1, strike: 1 });
  assert.strictEqual(A.OF.tries, 1);
  // DOWN favorito, sin libro suficiente a +200 ms → sin fill
  const m3 = { startTime: 3000, yesTokenId: 'Y', noTokenId: 'N', question: 'm3' };
  books = { Y: book(0.30, 0.31), N: book(0.69, 0.70, 1) };
  await of.onSnap(m3, 3, { spot_cl: 99950, strike: 100000 });
  assert.strictEqual(A.OF.noFill, 1);
  // persistencia
  const again = new PaperOpenFav({ logger, fetchFn, env: { DATA_DIR: dir, PAPER_OF_OFF: '' } });
  assert.strictEqual(again.state.acc.OF.w, 1);
  // llenadas abiertas: sobreviven a un reinicio y se liquidan al cierre
  const m4 = { startTime: Date.now(), yesTokenId: 'Y', noTokenId: 'N', question: 'm4' };
  books = { Y: book(0.64, 0.65), N: book(0.35, 0.36) };
  await of.onSnap(m4, 3, { spot_cl: 100020, strike: 100000 });
  const r1 = new PaperOpenFav({ logger, fetchFn, env: { DATA_DIR: dir, PAPER_OF_OFF: '' } });
  assert.strictEqual(r1.pending.get(m4.startTime)?.length, 2, 'OF y OFc abiertas tras reiniciar');
  const w0 = r1.state.acc.OF.w;
  await r1.onSnap(m4, 3, { spot_cl: 100020, strike: 100000 }); // no reintenta lo ya llenado
  assert.strictEqual(r1.state.acc.OF.tries, of.state.acc.OF.tries);
  r1.settle(m4, 'DOWN');
  assert.strictEqual(r1.state.acc.OF.l, of.state.acc.OF.l + 1); assert.strictEqual(r1.state.acc.OF.w, w0);
  assert.strictEqual(new PaperOpenFav({ logger, fetchFn, env: { DATA_DIR: dir, PAPER_OF_OFF: '' } }).pending.size, 0);
  // abierta vieja sin cierre (bot apagado al cerrar): se descarta y no cuenta
  const m5 = { startTime: Date.now() - 31 * 60000, yesTokenId: 'Y', noTokenId: 'N', question: 'm5' };
  await r1.onSnap(m5, 3, { spot_cl: 100020, strike: 100000 });
  const f0 = r1.state.acc.OF.fills;
  const r2 = new PaperOpenFav({ logger, fetchFn, env: { DATA_DIR: dir, PAPER_OF_OFF: '' } });
  assert.strictEqual(r2.pending.size, 0); assert.strictEqual(r2.state.acc.OF.fills, f0 - 1);
  assert.ok(lines.some(l => l.includes('sin cierre visto')));
  assert.ok(lines.some(l => l.includes('[PAPER-OF] WIN OF UP')));
  assert.ok(of.summary().includes('OFb')); assert.ok(of.summary().includes('OFd'));
  // archivo viejo sin OFd: OFd arranca en cero con su propia fecha, las demás conservan lo suyo
  const f2 = path.join(dir, 'viejo.json');
  fs.writeFileSync(f2, JSON.stringify({ since: '2026-12-18T15:30:00Z', acc: { OF: { w: 3, l: 1, pnl: 2 }, OFb: {}, OFc: {} } }));
  const old = new PaperOpenFav({ logger, fetchFn, env: { PAPER_OF_OFF: 'OF,OFc' }, file: f2 });
  assert.strictEqual(old.state.acc.OF.w, 3); assert.strictEqual(old.state.acc.OFd.w, 0);
  assert.ok(old.state.acc.OFd.since && !old.state.acc.OF.since);
  assert.ok(/OFd \(a los 30 s con Chainlink ≥ \$80 a favor, desde \d{4}-/.test(old.summary()));
  console.log('paper-open-fav ok'); clearInterval(keep);
})().catch(e => { console.error(e); process.exit(1); });
