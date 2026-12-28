/**
 * Observadores O1 y O3 (pedido del usuario del 14/12): cuentas de paper aparte, con la misma ejecución que B
 * (src/paper-b.js: límite fair, fill a +400 ms, libro REST a +200 ms, ganador de Gamma) y otra regla de entrada.
 * No cambian nada de B: tienen su propio estado, sus propios intentos y su propia línea de log ([PAPER-O1], [PAPER-O3]).
 * Nunca mandan órdenes. PAPER_B_VARIANTS=off los apaga (PAPER_BR=off y PAPER_B25=off, de a uno). MP está apagado por
 * defecto desde el 28/12: PAPER_MP=on lo prende.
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
  // B25 (pedido del usuario del 22/12): hipótesis (vi) del backtest, registrada el 21/10: la regla B tal cual pero solo con
  // ventaja ≥ 25 pts neta. Fuera de muestra desde el 21/10 el backtest dio n=42 +24,7¢/acc z 3,3; acá se mide con la
  // ejecución de B (fill a +400 ms, libro REST a +200 ms). Se adopta con ≥ 30 llenadas, z ≥ 2 con el REST +200 ms y OK
  // del usuario. PAPER_B25=off lo apaga.
  { id: 'B25', tag: 'PAPER-B25', overrides: { edge: 0.25 } },
  // MP (pedido del usuario del 22/12): modelo puro. Compra contra la p del modelo tal cual, sin anclarla al precio de
  // Polymarket, con la ventana, el rango de ask, la ventaja (8 pts neta) y la ejecución de B, y mirando solo a los 120, 90, 60 y
  // 30 s, como las fotos con que se eligió: desde NEX n=80 +8,8¢ z 1,64 y 19 posteriores +14,6¢ z 1,26 (precio del WS, sin
  // llenado real). Hipótesis (ix) del backtest. Se juzga con el libro REST a +200 ms.
  // APAGADO por defecto desde el 28/12 (pedido del usuario): no pasó su control a las 100 operaciones (REST +200 ms −$59,99,
  // 42-58, −5,9¢/acc, z −1,23). PAPER_MP=on lo vuelve a prender con su mismo saldo.
  { id: 'MP', tag: 'PAPER-MP', overrides: { fair: 'model', snapS: 30 } },
];
// Variable de cada observador (además de PAPER_B_VARIANTS=off, que los apaga todos): "off" lo apaga; los de OFF_BY_DEFAULT
// solo se prenden con "on"
const SWITCH = { BR: 'PAPER_BR', B25: 'PAPER_B25', MP: 'PAPER_MP' };
const OFF_BY_DEFAULT = new Set(['MP']);
const enabled = (id, env) => !SWITCH[id] || (OFF_BY_DEFAULT.has(id) ? env[SWITCH[id]] === 'on' : env[SWITCH[id]] !== 'off');

function createVariants({ polyWs, env = process.env, fetchFn = globalThis.fetch } = {}) {
  const dir = env.DATA_DIR || '/data';
  return VARIANTS.filter(v => enabled(v.id, env)).map(v => Object.assign(new PaperB({
    polyWs, env, fetchFn, tag: v.tag, name: v.id, overrides: v.overrides,
    stateFile: path.join(dir, `paper-${v.id.toLowerCase()}.json`),
    attFile: path.join(dir, `paper-${v.id.toLowerCase()}-attempts.jsonl`),
    summaryMin: 60, reportNoEntry: v.bookSource === 'rest', // BR: una línea por mercado sin entrada (mejor ventaja con el libro REST)
  }), { bookSource: v.bookSource || 'ws' }));
}

module.exports = { VARIANTS, createVariants };
