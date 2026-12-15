/**
 * Secuencia del feed del WS de Polymarket (NEX 14/12/2026: epoch y seq en book y price_changes[]),
 * src/polymarket-ws.js _onBook / _seqAccept / _seqResync. Uso: node test/ws-seq.test.js
 */
'use strict';
process.env.LOG_FILE = 'off';
const assert = require('assert');
const { PolymarketWS } = require('../src/polymarket-ws');

let ok = 0;
const check = (c, m) => { assert.ok(c, m); ok++; };
const E1 = 'epoch-1', E2 = 'epoch-2';
const T = 'tok';

const ws = new PolymarketWS();
const sent = [];
let reconnects = 0;
ws.ws = { readyState: 1, send: m => sent.push(JSON.parse(m)) };
ws._forceReconnect = () => { reconnects++; };
const book = (extra = {}) => ws._onBook({ asset_id: T, bids: [{ price: '0.49', size: '100' }], asks: [{ price: '0.51', size: '10' }, { price: '0.52', size: '20' }], ...extra });
const pc = (price, size, extra = {}) => ws._onPriceChange({ price_changes: [{ asset_id: T, price, size, side: 'SELL', best_bid: '0.49', best_ask: extra.best_ask || '0.51', ...extra }] });

// 1) Snapshot sin secuencia (caché del subscribe) → cursor ("", 0); el primer delta secuenciado se adopta
book();
check(ws._cursor.get(T).epoch === '' && ws._cursor.get(T).seq === 0, 'snapshot sin secuencia');
pc('0.53', '5', { epoch: E1, seq: 40 });
check(ws._cursor.get(T).epoch === E1 && ws._cursor.get(T).seq === 40, 'adopta el primer cursor');
check(ws.getAskSizeUpTo(T, 0.53) === 35, 'aplica el delta');

// 2) seq + 1 se aplica; repetido se descarta
pc('0.51', '0', { epoch: E1, seq: 41 });
check(ws._cursor.get(T).seq === 41 && ws.getAskSizeUpTo(T, 0.52) === 20, 'seq siguiente: aplica (tamaño 0 borra)');
pc('0.52', '999', { epoch: E1, seq: 41 });
check(ws.getAskSizeUpTo(T, 0.52) === 20 && ws._seqStats.dups === 1, 'duplicado: no aplica');

// 3) Salto de seq → resync: unsubscribe + subscribe del token, sin libro local hasta el book nuevo
pc('0.52', '1', { epoch: E1, seq: 44, best_ask: '0.52' });
check(ws._seqStats.gaps === 1 && ws._resyncing.has(T), 'salto detectado');
check(sent.length === 2 && sent[0].operation === 'unsubscribe' && sent[1].operation === 'subscribe' && sent[1].assets_ids[0] === T, 'pide el libro de nuevo');
check(!ws._levels.has(T), 'descarta los niveles');
check(ws._topOfBook.get(T).bestAsk === 0.52, 'el top del server se sigue usando');
pc('0.55', '7', { epoch: E1, seq: 45 });
check(!ws._levels.has(T), 'en resync no aplica deltas');

// 4) Llega el book (sin secuencia) → fin del resync, libro nuevo
book();
check(!ws._resyncing.has(T) && ws._levels.has(T) && ws.getAskSizeUpTo(T, 0.52) === 30, 'libro nuevo');

// 5) Epoch nuevo → resync
pc('0.53', '5', { epoch: E1, seq: 50 });
pc('0.53', '6', { epoch: E2, seq: 1 });
check(ws._seqStats.epochs === 1 && ws._resyncing.has(T), 'epoch nuevo = resync');
book({ epoch: E2, seq: 3 });
check(ws._cursor.get(T).epoch === E2 && ws._cursor.get(T).seq === 3 && !ws._resyncing.has(T), 'book secuenciado fija el cursor');

// 6) Book viejo (mismo epoch, seq menor) se ignora
ws._levels.get(T).asks.set(0.60, 1);
book({ epoch: E2, seq: 2 });
check(ws._levels.get(T).asks.has(0.60) && ws._seqStats.stale === 1, 'book viejo ignorado');

// 7) Delta sin secuencia con el cursor secuenciado → resync
pc('0.53', '1');
check(ws._seqStats.unseq === 1 && ws._resyncing.has(T), 'delta sin secuencia = resync');

// 8) Si el libro no llega en 3 s, reconecta
const S = ws._seqStats.resyncs;
(async () => {
  await new Promise(r => setTimeout(r, 3200));
  check(reconnects >= 1 && ws._seqStats.resyncFail >= 1, 'sin libro en 3 s: reconecta');
  check(ws.seqSummary().includes(`pedidos de libro ${S}`), ws.seqSummary());

  // 9) WS_SEQ=off: como antes (aplica todo)
  process.env.WS_SEQ = 'off';
  const w2 = new PolymarketWS();
  w2._onBook({ asset_id: T, bids: [], asks: [{ price: '0.51', size: '10' }] });
  w2._onPriceChange({ price_changes: [{ asset_id: T, price: '0.52', size: '5', side: 'SELL', best_bid: '0.49', best_ask: '0.51', epoch: E1, seq: 99 }] });
  check(w2.getAskSizeUpTo(T, 0.52) === 15 && !w2._resyncing.size, 'WS_SEQ=off aplica sin mirar la secuencia');

  // 10) Reconexión (handshake nuevo) limpia cursores
  ws._cursor.set(T, { epoch: E1, seq: 5 });
  ws.ws = { readyState: 1, send: () => {} };
  ws._sendSubscribe([T, 'tok2']);
  check(ws._cursor.size === 0 && ws._resyncing.size === 0, 'handshake nuevo limpia cursores');

  console.log(`ws-seq: ${ok} ok`);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
