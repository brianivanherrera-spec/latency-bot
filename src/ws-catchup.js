/**
 * Alcance del WS al REST (solo registro, pedido del usuario del 17/12): cuando el libro del WS de Polymarket
 * difiere del REST, mide cuánto tarda el WS en mostrar el precio que ya tenía el REST. Distingue un WS que
 * llega tarde (lo alcanza en X ms) de uno que muestra un precio que no existe (no lo alcanza en `timeoutMs`).
 * El precio del REST queda fijo al de la foto: si el mercado sigue moviéndose, el WS puede no llegar a ese
 * precio aunque esté al día; por eso también se anota cuándo cambió el WS por primera vez.
 * No cambia ninguna decisión.
 */
'use strict';

// getTop() → { bid, ask } del WS; target = { bid?, ask? } del REST (solo se comparan los lados que trae)
// fromTs = hora desde la que se cuenta (la de la decisión o la foto del REST). done({ ms, firstChangeMs, last })
// con ms = null si no llegó en timeoutMs.
function watchCatchup({ getTop, target, fromTs = Date.now(), timeoutMs = 5000, stepMs = 50, tol = 0.0105, done, now = () => Date.now() }) {
  const keys = ['bid', 'ask'].filter(k => target?.[k] != null);
  if (!keys.length || typeof getTop !== 'function') return null;
  const read = () => { try { return getTop() || {}; } catch (_) { return {}; } };
  const start = read();
  const same = (a, b) => a != null && b != null && Math.abs(a - b) <= tol;
  let firstChangeMs = null, finished = false, timer = null;
  const finish = (ms, last) => {
    if (finished) return;
    finished = true;
    if (timer) clearInterval(timer);
    try { done?.({ ms, firstChangeMs, last }); } catch (_) { /* solo registro */ }
  };
  const tick = () => {
    const w = read(), t = now() - fromTs;
    if (firstChangeMs == null && (w.bid !== start.bid || w.ask !== start.ask)) firstChangeMs = t;
    if (keys.every(k => same(w[k], target[k]))) return finish(t, w);
    if (t >= timeoutMs) return finish(null, w);
  };
  tick();
  if (!finished) { timer = setInterval(tick, stepMs); if (timer.unref) timer.unref(); }
  return { cancel: () => finish(null, read()) };
}

// Resumen de una lista de tiempos de alcance (ms; null = no llegó)
function catchupSummary(list) {
  const ok = list.filter(x => x != null).sort((a, b) => a - b);
  const miss = list.length - ok.length;
  const q = p => (ok.length ? ok[Math.min(ok.length - 1, Math.floor(p * ok.length))] : null);
  return { n: list.length, ok: ok.length, miss, p50: q(0.5), p90: q(0.9), max: ok.length ? ok[ok.length - 1] : null };
}

module.exports = { watchCatchup, catchupSummary };
