/**
 * Horas con el WS de mercado de Polymarket sin datos (bitácora 14/12): mientras el WS conecta pero no manda
 * datos de los tokens, el libro queda congelado y las cuentas que se llenan con el libro REST (y el backtest,
 * que lee los ticks grabados) operan contra precios que nadie actualiza. Este módulo guarda esos intervalos
 * en DATA_DIR/ws-stale.jsonl (uno por reconexión del watchdog, ±WS_STALE_PAD_MS) y responde si un momento
 * cae dentro de alguno. Los intervalos conocidos de antes de este archivo van en KNOWN (el incidente del 14/12).
 * Solo registro: no cambia ninguna decisión de B.
 */
'use strict';
const fs = require('fs');
const path = require('path');

// Incidente del 14/12/2026: el WS conectaba sin mandar datos (WATCHDOG cada 16 s) y siguió con cortes 1013
const KNOWN = [{ from: Date.parse('2026-12-14T05:50:00Z'), to: Date.parse('2026-12-14T08:20:00Z'), why: 'incidente 14/12' }];
const PAD_MS = 20000;

const fileOf = (dataDir = process.env.DATA_DIR || '/data') => path.join(dataDir, 'ws-stale.jsonl');

// Une intervalos que se tocan (ordenados por inicio)
function merge(list) {
  const s = list.filter(x => Number.isFinite(x.from) && Number.isFinite(x.to) && x.to >= x.from).sort((a, b) => a.from - b.from);
  const out = [];
  for (const x of s) {
    const last = out[out.length - 1];
    if (last && x.from <= last.to) last.to = Math.max(last.to, x.to);
    else out.push({ from: x.from, to: x.to });
  }
  return out;
}

// Intervalos guardados + los conocidos, unidos
function load(file = fileOf()) {
  const list = KNOWN.map(x => ({ from: x.from, to: x.to }));
  let txt = '';
  try { txt = fs.readFileSync(file, 'utf8'); } catch (_) { /* sin archivo: solo los conocidos */ }
  for (const line of txt.split('\n')) {
    if (!line) continue;
    try { const a = JSON.parse(line); list.push({ from: a.from, to: a.to }); } catch (_) { /* línea rota */ }
  }
  return merge(list);
}

const inAny = (intervals, t) => Number.isFinite(t) && intervals.some(x => t >= x.from && t <= x.to);
const overlaps = (intervals, from, to) => intervals.some(x => from <= x.to && to >= x.from);

class WsStaleLog {
  constructor({ file = fileOf(), padMs = PAD_MS } = {}) { this.file = file; this.padMs = padMs; }
  // Una reconexión del watchdog del WS de Polymarket: el libro estuvo quieto alrededor de ese momento
  record(now = Date.now(), reason = '') {
    try { fs.appendFileSync(this.file, JSON.stringify({ from: now - this.padMs, to: now + this.padMs, reason: String(reason).slice(0, 80) }) + '\n'); }
    catch (_) { /* solo registro */ }
  }
}

module.exports = { KNOWN, PAD_MS, fileOf, merge, load, inAny, overlaps, WsStaleLog };
