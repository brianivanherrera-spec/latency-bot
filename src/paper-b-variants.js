/**
 * Observadores O1 y O3 (pedido del usuario del 14/12): cuentas de paper aparte, con la misma ejecución que B
 * (src/paper-b.js: límite fair, fill a +400 ms, libro REST a +200 ms, ganador de Gamma) y otra regla de entrada.
 * No cambian nada de B: tienen su propio estado, sus propios intentos y su propia línea de log ([PAPER-O1], [PAPER-O3]).
 * Nunca mandan órdenes. PAPER_B_VARIANTS=off los apaga (PAPER_BR=off solo a BR).
 *
 * Fijados el 14/12 ANTES de ver resultados (docs/ops/OBSERVADORES-O1-O3.md); fuera de muestra desde el deploy:
 *   O1  B temprano: la regla B tal cual (precio justo anclado, ventaja ≥ 8 pts neta, ask $0.30-$0.70) pero entre
 *       300 y 121 s restantes, la parte del mercado donde B no mira. ¿La ventaja de B existe también antes?
 *   O3  momentum temprano: entre 270 y 121 s restantes, si BTC ya está a ≥ 1 desvío del strike a favor de un lado
 *       (p del modelo para ese lado ≥ 0.8413) y ese lado todavía cuesta $0.30-$0.70 con ventaja ≥ 8 pts neta contra
 *       el modelo (no contra el precio anclado), compra ese lado. ¿Sirve ir hacia donde ya se movió BTC desde temprano?
 * Para adoptar uno (como los filtros): ≥ 30 llenadas, P&L con el libro REST a +200 ms, z ≥ 2 y que sume por encima
 * de B (no que lo reemplace). Revisión a fin de enero, antes del vivo.
 */
'use strict';
const path = require('path');
const { PaperB } = require('./paper-b');

const VARIANTS = [
  { id: 'O1', tag: 'PAPER-O1', overrides: { tMax: 300, tMin: 121 } },
  { id: 'O3', tag: 'PAPER-O3', overrides: { tMax: 270, tMin: 121, fair: 'model', minModelP: 0.8413 } },
  // BR (pedido del usuario del 17/12, después del pase a NEX): la regla B tal cual, pero decide y llena con el libro REST
  // (el WS de NEX llega 0.3-2 s tarde en los movimientos rápidos). ¿Con el libro real todavía aparecen ventajas de 8 pts?
  { id: 'BR', tag: 'PAPER-BR', overrides: { restOnly: true }, bookSource: 'rest' },
];

function createVariants({ polyWs, env = process.env, fetchFn = globalThis.fetch } = {}) {
  const dir = env.DATA_DIR || '/data';
  return VARIANTS.filter(v => v.bookSource !== 'rest' || env.PAPER_BR !== 'off').map(v => Object.assign(new PaperB({
    polyWs, env, fetchFn, tag: v.tag, name: v.id, overrides: v.overrides,
    stateFile: path.join(dir, `paper-${v.id.toLowerCase()}.json`),
    attFile: path.join(dir, `paper-${v.id.toLowerCase()}-attempts.jsonl`),
    summaryMin: 60, reportNoEntry: v.bookSource === 'rest', // BR: una línea por mercado sin entrada (mejor ventaja con el libro REST)
  }), { bookSource: v.bookSource || 'ws' }));
}

module.exports = { VARIANTS, createVariants };
