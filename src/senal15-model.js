/**
 * Señal de dirección a 15 minutos (docs/ops/SENAL-15M.md): los 24 datos de entrada, desde velas de 1 minuto de Binance spot,
 * y la probabilidad de que el precio suba en los próximos 15 minutos según el modelo entrenado (src/models/senal15m.json).
 * Mismas cuentas que docs/ops/senal15m/exp.py; la paridad se prueba en test/senal15-model.test.js.
 *
 * Velas: { c, q, b } = cierres, volumen en USDT y volumen de compras agresivas en USDT, un valor por minuto y sin huecos;
 * la última es la del minuto que termina justo cuando abre el mercado.
 */
'use strict';

const MIN_BARS = 10081; // 7 días + 1 minuto
const HALFLIFE = 720;
const RET = [1, 2, 3, 5, 10, 15, 30, 60, 240, 1440];
const BTC_IDX = [0, 3, 5, 7]; // retornos de BTC a 1, 5, 15 y 60 min

const sumLast = (a, n) => { let s = 0; for (let i = a.length - n; i < a.length; i++) s += a[i]; return s; };

function own({ c, q, b }) {
  const n = c.length, lc = c.map(Math.log), a = 1 - Math.exp(-Math.LN2 / HALFLIFE);
  // volatilidad por minuto: media exponencial de los retornos al cuadrado (pesos normalizados)
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) { const r = i ? lc[i] - lc[i - 1] : 0; num = num * (1 - a) + r * r; den = den * (1 - a) + 1; }
  const v = Math.sqrt(num / den);
  let r30 = 0; for (let i = n - 30; i < n; i++) r30 += (lc[i] - lc[i - 1]) ** 2;
  return [
    ...RET.map(L => (lc[n - 1] - lc[n - 1 - L]) / (v * Math.sqrt(L))),
    ...[1, 5, 15, 60].map(L => 2 * sumLast(b, L) / Math.max(sumLast(q, L), 1) - 1),
    sumLast(q, 5) / 5 / Math.max(sumLast(q, 1440) / 1440, 1),
    sumLast(q, 60) / 60 / Math.max(sumLast(q, 10080) / 10080, 1),
    v * 1e4,
    Math.sqrt(r30 / 30) / v,
  ];
}

// Datos de entrada de una moneda (idx en model.monedas) para el mercado que abre a la hora UTC dada; null si faltan velas
function features(bars, btc, hourUtc, idx) {
  if (bars.c.length < MIN_BARS || btc.c.length < MIN_BARS) return null;
  const x = own(bars), y = bars === btc ? x : own(btc);
  const all = [...x, ...BTC_IDX.map(j => y[j]), hourUtc, idx].map(Math.fround);
  return all.every(Number.isFinite) ? all : null;
}

// Probabilidad de que suba. Cada árbol es una lista de nodos: [dato, corte, izquierda, derecha] u hoja [valor]
function predict(model, x) {
  let s = model.base;
  for (const t of model.arboles) {
    let n = t[0];
    while (n.length > 1) n = t[x[n[0]] <= n[1] ? n[2] : n[3]];
    s += n[0];
  }
  return 1 / (1 + Math.exp(-s));
}

module.exports = { features, predict, MIN_BARS };
