'use strict';
// PolyBolt con la clave de Chainlink (21/12): chainlink_api_key en el auth, provider en cada filtro, sin clave en el log
process.env.LOG_FILE = 'off';
const assert = require('assert');
const { EventEmitter } = require('events');
const Module = require('module');
const sent = []; const sockets = [];
class FakeWS extends EventEmitter { constructor() { super(); this.readyState = 1; sockets.push(this); } send(x) { sent.push(JSON.parse(x)); } terminate() {} close() {} }
FakeWS.OPEN = 1;
const orig = Module._load;
Module._load = function (req, ...rest) { return req === 'ws' ? FakeWS : orig.call(this, req, ...rest); };
const logs = []; const ow = process.stdout.write.bind(process.stdout);
process.stdout.write = (c, ...r) => { logs.push(String(c)); return true; };
const { PolyBoltClient } = require('../src/chainlink-polybolt');
const wait = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const c = new PolyBoltClient({ getCreds: async () => ({ key: 'k', secret: 's', passphrase: 'p' }), chainlinkKey: 'CLAVE-FALSA-123' });
  await c.connect();
  sockets[0].emit('open');
  await wait(150);
  assert.strictEqual(sent[0].op, 'auth'); assert.strictEqual(sent[0].chainlink_api_key, 'CLAVE-FALSA-123');
  sockets[0].emit('message', Buffer.from(JSON.stringify({ op: 'authed', rid: '1' })));
  await wait(150);
  const sub = sent.find(f => f.op === 'subscribe');
  assert.ok(sub && sub.subscriptions.every(s => s.filter.provider === 'chainlink'), 'provider en cada filtro');
  sockets[0].emit('message', Buffer.from(JSON.stringify({ op: 'error', code: 'chainlink_not_entitled', channel: 'price.crypto' })));
  await wait(150);
  const fb = sent.filter(f => f.op === 'subscribe').at(-1);
  assert.deepStrictEqual(fb.subscriptions, [{ channel: 'price.crypto', filter: { symbol: 'btcusd', provider: 'pyth' } }], 'respaldo pyth');
  let got = null; c.onSpot(pt => { got = pt; });
  sockets[0].emit('message', Buffer.from(JSON.stringify({ v: 1, channel: 'price.crypto', seq: 1, ts: Date.now(), payload: { symbol: 'btcusd', timestamp: Date.now(), value: 45000.5, source: 'pyth' } })));
  await wait(10);
  assert.ok(got && got.value === 45000.5 && c.spotSource === 'pyth');
  sockets[0].emit('message', Buffer.from(JSON.stringify({ op: 'error', code: 'chainlink_key_required', channel: 'price.crypto' })));
  await wait(20);
  // sin clave: el auth no la lleva
  const d = new PolyBoltClient({ getCreds: async () => ({ key: 'k', secret: 's', passphrase: 'p' }), chainlinkKey: '' });
  await d.connect(); sockets[1].emit('open'); await wait(150);
  assert.ok(!('chainlink_api_key' in sent.filter(f => f.op === 'auth')[1]));
  process.stdout.write = ow;
  assert.ok(!logs.join('').includes('CLAVE-FALSA-123'), 'la clave no aparece en el log');
  assert.ok(logs.join('').includes('rechazó la clave')); assert.ok(logs.join('').includes('[PRECIO-FUENTE]') && logs.join('').includes('a pyth'));
  c._closed = d._closed = true; clearInterval(c._timer); clearInterval(d._timer);
  console.log('chainlink-polybolt-key ok'); process.exit(0);
})().catch(e => { process.stdout.write = ow; console.error(e); process.exit(1); });
