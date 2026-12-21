/**
 * Segunda conexión en prueba (21/12): /beta/ws/market con level 3, sin avisarle nada a la principal,
 * formatos anotados y vuelta sola a /ws/market si no llegan datos. Y el flujo de trades del shadow.
 * Uso: node test/ws-probe-beta.test.js
 */
'use strict';
process.env.LOG_FILE = 'off';
const assert = require('assert');
const { EventEmitter } = require('events');
const { WsProbe } = require('../src/ws-probe');
const { Shadow } = require('../src/shadow');

const sockets = [];
class FakeWS extends EventEmitter {
  constructor(url) { super(); this.url = url; this.sent = []; sockets.push(this); }
  send(x) { this.sent.push(x); }
  close() {}
  terminate() { this.emit('close', 1006, ''); }
  open() { this.emit('open'); }
  msg(o) { this.emit('message', Buffer.from(JSON.stringify(o))); }
}
const flush = () => new Promise(r => setImmediate(r));
let clock = 1_800_000_000_000; const now = () => clock;
const main = { _connected: true, _yesTokenId: 'Y', _noTokenId: 'N', _marketEndTs: clock + 300000, _topOfBook: new Map(), setMirror(m) { this._mirror = m; } };

(async () => {
  const lines = [];
  const p = new WsProbe({ WebSocketImpl: FakeWS, now });
  p._schedule = () => {}; // sin reconexiones automáticas en el test
  p._log = lines;
  assert.ok(p.experimental, 'por defecto en prueba');
  assert.ok(p.url.endsWith('/beta/ws/market') && p.level === 3);
  assert.ok(p.describe().includes('/beta/ws/market con level 3') && p.describe().includes('no le avisa nada'));
  p.attach(main);
  p._connect();
  const s = sockets.at(-1);
  assert.ok(s.url.endsWith('/beta/ws/market'));
  s.open();
  const sub = JSON.parse(s.sent[0]);
  assert.strictEqual(sub.level, 3); assert.strictEqual(sub.custom_feature_enabled, true);
  // en prueba no opina sobre la principal
  assert.strictEqual(p.freshness(), null);
  assert.strictEqual(p.staleVs('Y', 0.5, 5000), null);
  // formatos: uno por forma nueva
  const seen = p._formats[1];
  s.msg({ event_type: 'book', asset_id: 'Y', timestamp: String(clock), bids: [{ price: '0.4', size: '1' }], asks: [{ price: '0.6', size: '1', order_id: 'x' }] });
  s.msg({ event_type: 'book', asset_id: 'Y', timestamp: String(clock), bids: [{ price: '0.41', size: '2' }], asks: [{ price: '0.6', size: '1', order_id: 'z' }] });
  s.msg({ event_type: 'algo_nuevo', foo: 1 });
  await flush();
  assert.strictEqual(seen.size, 2, 'book (una forma) + tipo nuevo');
  // vuelta sola: 3 conexiones seguidas sin datos
  const q = new WsProbe({ WebSocketImpl: FakeWS, now });
  q._schedule = () => {};
  q.attach(main);
  for (let i = 0; i < 3; i++) { q._connect(); const w = sockets.at(-1); w.open(); clock += 1000; w.emit('close', 1006, ''); }
  assert.ok(!q.experimental && q.url.endsWith('/ws/market') && q.level == null, 'volvió a /ws/market sin level');
  // con datos no vuelve
  const r = new WsProbe({ WebSocketImpl: FakeWS, now });
  r._schedule = () => {};
  r.attach(main);
  for (let i = 0; i < 3; i++) { r._connect(); const w = sockets.at(-1); w.open(); clock += 1000; w.msg({ event_type: 'best_bid_ask', asset_id: 'Y', best_bid: '0.4', best_ask: '0.6', timestamp: String(clock) }); await flush(); clock += 1000; w.emit('close', 1006, ''); }
  assert.ok(r.experimental, 'con datos sigue en prueba');
  // clásica (como la principal): opina como siempre
  const c = new WsProbe({ url: 'wss://ws-subscriptions-clob.polymarket.com/ws/market', level: null, WebSocketImpl: FakeWS, now });
  assert.ok(!c.experimental);
  for (const x of [p, q, r, c]) x.stop();

  // ─── Shadow: flujo de trades por tramo de 30 s ───────────────────────────────────────────────
  const sh = new Shadow({ fairValue: { lastPrice: null, lastTs: 0 }, polyWs: null });
  const end = Date.now() + 200000, start = end - 300000;
  sh.startMarket({ marketId: 'M', gammaId: 'G', question: 'q', endTs: end, yesTokenId: 'Y', noTokenId: 'N' });
  sh.recordTrade({ tokenId: 'Y', price: 0.6, size: 10, side: 'BUY', ts: start + 5000 });
  sh.recordTrade({ tokenId: 'N', price: 0.4, size: 5, side: 'SELL', ts: start + 29000 });
  sh.recordTrade({ tokenId: 'Y', price: 0.7, size: 1, side: 'SELL', ts: start + 31000 });
  sh.recordTrade({ tokenId: 'X', price: 0.7, size: 1, side: 'BUY', ts: start + 31000 }); // otro mercado: no
  sh.recordTrade({ tokenId: 'Y', price: 0.7, size: 1, side: 'BUY', ts: start - 1 });     // antes de abrir: no
  sh.recordTrade({ tokenId: 'N', price: 0.9, size: 2, side: 'BUY', ts: end });           // último segundo → tramo 270
  const f = sh.cur.flow;
  assert.deepStrictEqual(f[0], [0, 2, 6, 0, 0, 2]);
  assert.deepStrictEqual(f[30], [30, 1, 0, 0.7, 0, 0]);
  assert.deepStrictEqual(f[270], [270, 1, 0, 0, 1.8, 0]);
  assert.strictEqual(Object.keys(f).length, 3);
  console.log('ws-probe-beta ok');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
