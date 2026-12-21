'use strict';
// Observador MK (maker): oferta a justo − 5 pts, llena solo si un trade la atraviesa, liquida con el ganador oficial
process.env.LOG_FILE = 'off';
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { PaperMaker } = require('../src/paper-maker');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-'));
const lines = []; const logger = { info: m => lines.push(m), warn: m => lines.push('WARN ' + m) };
const mk = new PaperMaker({ logger, env: { DATA_DIR: dir } });
const A = mk.state.acc;
const m = { gammaId: 'G1', yesTokenId: 'Y', noTokenId: 'N', endTs: Date.now() + 60000, question: 'm1' };

// 150 s restantes: solo MKa ofrece. Justo UP 60 % → oferta Sí $0.55; No 40 % → $0.35
mk.onSample(m, { T: 150, p: 0.60, src: 1, yesAsk: 0.62, noAsk: 0.40 });
let qa = mk.quotes.get('G1:MKa'), q = mk.quotes.get('G1:MK');
assert.ok(qa && !q, 'solo MKa fuera de la ventana de B');
assert.strictEqual(qa.UP, 0.55); assert.strictEqual(qa.DOWN, 0.35);
// sin fuente Chainlink: no ofrece
mk.onSample(m, { T: 100, p: 0.60, src: 0, yesAsk: 0.62, noAsk: 0.40 });
assert.ok(!mk.quotes.get('G1:MKa') && !mk.quotes.get('G1:MK'));
// 100 s: justo 70 %, ask Sí $0.66 → la oferta no puede llegar al ask: $0.65
mk.onSample(m, { T: 100, p: 0.70, src: 1, yesAsk: 0.66, noAsk: 0.36 });
q = mk.quotes.get('G1:MK');
assert.strictEqual(q.UP, 0.65); assert.strictEqual(q.DOWN, 0.25);
// trade justo al precio: no cuenta
mk.onTrade(m, { tokenId: 'Y', price: 0.65, size: 10, side: 'SELL' });
assert.strictEqual(A.MK.fills, 0); assert.ok(A.MK.touch >= 1);
// compra en el propio token: no llena una oferta de compra
mk.onTrade(m, { tokenId: 'Y', price: 0.60, size: 10, side: 'BUY' });
assert.strictEqual(A.MK.fills, 0);
// venta por debajo: llena Sí a $0.65 (MK y MKa)
mk.onTrade(m, { tokenId: 'Y', price: 0.64, size: 10, side: 'SELL' });
assert.strictEqual(A.MK.fills, 1); assert.strictEqual(A.MKa.fills, 1);
// otra igual no vuelve a llenar ese lado
mk.onTrade(m, { tokenId: 'Y', price: 0.60, size: 10, side: 'SELL' });
assert.strictEqual(A.MK.fills, 1);
// cruce: alguien compra Sí a $0.80 → del lado No es 0.20 < oferta No $0.25: llena No → par
mk.onTrade(m, { tokenId: 'Y', price: 0.80, size: 10, side: 'BUY' });
assert.strictEqual(A.MK.fills, 2); assert.strictEqual(A.MK.pairs, 1);
// sin Chainlink un segundo y vuelve: no puede volver a llenar los lados ya llenados
mk.onSample(m, { T: 90, p: 0.70, src: 0, yesAsk: 0.66, noAsk: 0.36 });
mk.onSample(m, { T: 89, p: 0.70, src: 1, yesAsk: 0.66, noAsk: 0.36 });
mk.onTrade(m, { tokenId: 'Y', price: 0.50, size: 10, side: 'SELL' });
mk.onTrade(m, { tokenId: 'N', price: 0.10, size: 10, side: 'SELL' });
assert.strictEqual(A.MK.fills, 2, 'una llenada por lado y mercado aunque se corte el modelo');
// persistencia de lo pendiente
const again = new PaperMaker({ logger, env: { DATA_DIR: dir } });
assert.strictEqual(again.pending.get('G1').fills.length, 4);
// resultado UP: Sí $0.65 gana 0.35/acción, No $0.25 pierde 0.25/acción; par = +$1 − 0.90 por acción (tamaños distintos)
mk.onResolved('G1', 'UP');
assert.strictEqual(A.MK.w, 1); assert.strictEqual(A.MK.l, 1);
const sYes = Math.floor(5 / 0.65 * 100) / 100, sNo = Math.floor(5 / 0.25 * 100) / 100;
assert.ok(Math.abs(A.MK.pnl - Math.round((sYes * 0.35 - sNo * 0.25) * 100) / 100) < 0.011, 'pnl ' + A.MK.pnl);
assert.ok(lines.some(l => l.includes('[PAPER-MK] WIN MK UP')) && lines.some(l => l.includes('[PAPER-MK] LOSS MK DOWN')));
assert.ok(mk.summary().includes('MKa') && mk.summary().includes('pares 1'));
assert.strictEqual(new PaperMaker({ logger, env: { DATA_DIR: dir } }).pending.size, 0);
console.log('paper-maker ok');
