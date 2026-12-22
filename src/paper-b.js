/**
 * Paper B — segunda cuenta de paper con la regla "anclada", en paralelo a la del bot. No cambia
 * nada de lo que hace el bot: solo simula sus propias entradas y lleva su propio balance, para
 * comparar las dos reglas con la misma ejecución. Elegida por el backtest ([BACKTEST-ANCLA] del
 * 08/10: test n=45 +9.9¢/acc z 1.6, la única familia con resultado fuera de muestra positivo).
 *
 * Regla (la misma que scripts/backtest.js evalúa con kind 'anchored'):
 *   - precio justo anclado: pAdj = mid de YES + (p del modelo − p del modelo cuando el mid tomó
 *     su valor actual). El ancla se reinicia si falta el libro de YES o el modelo con TWAP de
 *     Chainlink (como las filas vacías del backtest).
 *   - entre PAPER_B_TMIN y PAPER_B_TMAX segundos restantes (30-120), ask del lado entre
 *     PAPER_B_MIN_ASK y PAPER_B_MAX_ASK (0.30-0.70) y pAdj del lado − ask − comisión ≥ PAPER_B_EDGE (0.08)
 *   - un intento por mercado: el primero que cumple, UP antes que DOWN
 * Ejecución como el paper del bot: límite = ask + ORDER_LIMIT_BUFFER (tope PAPER_B_MAX_ASK + 0.02),
 * tamaño floor(PAPER_B_STAKE / límite); se mira el libro a +PAPER_CHECK_MS (200, solo registro: lo
 * que tardaría una orden real) y a +PAPER_B_DELAY_MS (400): llena si el ask sigue ≤ límite y
 * alcanza el tamaño, y paga max(ask al decidir + tick, promedio del libro hasta el límite).
 * Comisión taker TAKER_FEE_RATE·p·(1−p) por acción. Se resuelve con el ganador oficial (Gamma).
 * Estado en DATA_DIR/paper-b.json: sobrevive reinicios (se guarda desde el arranque).
 * En cada mercado sin entrada deja una línea con la mejor ventaja que vio en la ventana (para ver
 * que la cuenta está viva y qué tan cerca quedó). En cada intento pide además el libro por la API
 * REST al decidir y al momento del fill (PAPER_REST_CHECK, solo registro: el fill sigue siendo el del WS);
 * el balance suma la cuenta "con el libro REST": las llenadas al precio del REST, sin las que según el REST
 * no llenaban y con las que solo llenaba el REST. También pide el libro REST a +PAPER_CHECK_MS (200 ms: lo que
 * tardaría una orden real en llegar) y lleva aparte la cuenta "con el REST a +200 ms" con el mismo criterio
 * (solo registro: no cambia el fill ni el P&L de B). Límite de la orden: PAPER_B_LIMIT=buffer (ask + buffer)
 * o fair (hasta donde queda PAPER_B_LIMIT_MARGIN de ventaja contra el precio justo anclado).
 * Precio viejo del WS: si el libro REST pedido al decidir ya tiene el ask más de PAPER_B_REST_GUARD_TOL (2¢)
 * arriba del WS, el disparo salió de un libro atrasado. Por defecto solo se mide (entra igual y se cuenta
 * aparte: el backtest no muestra que esas entradas pierdan); con PAPER_B_REST_GUARD=on no se manda la orden
 * y se anota cómo habría salido (en vivo el chequeo sumaría lo que tarda el REST, ~40 ms).
 * Cada intento anota además el ask del lado comprado 3 muestras (3 s) antes, como el backtest con R[i − 3]
 * (hipótesis (ii) del 12/10: entrar solo con el ask subiendo ≥ 2¢; solo registro).
 * Con la segunda conexión al WS (probe, src/ws-probe.js; solo medición) la línea REST suma el ask de la
 * segunda al decidir y a +PAPER_B_DELAY_MS, comparado con el WS principal y el REST de ese momento.
 * Cada intento con el libro REST queda en DATA_DIR/paper-b-attempts.jsonl (inicio del mercado, lado, segundos, ask, ask del
 * REST a +PAPER_CHECK_MS): el backtest de 5 min llena con ese ask en vez del de 1 s después (como con B15; bitácora 16/11).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { Logger } = require('./logger');
const { marketLabel } = require('./market-label');
const { fetchRestBook, restSizeUpTo, restVwapUpTo } = require('./book-check');
const { watchCatchup } = require('./ws-catchup');
const { snapMark } = require('./snap-mark');
const logger = new Logger('PAPER-B');

const GAMMA = 'https://gamma-api.polymarket.com';
const num = (v, d) => { const n = parseFloat(v); return Number.isFinite(n) ? n : d; };
const round2 = v => Math.round(v * 100) / 100;
const usd = v => `${v >= 0 ? '+' : '−'}$${Math.abs(v).toFixed(2)}`;
const px = v => (v == null ? 'n/a' : `$${v.toFixed(2)}`);
// Ask del lado comprado 3 s antes del intento: "$0.42 (+3¢: subiendo)", "(−5¢: bajando)" o "(+1¢: estable)"
const trendTxt = pos => {
  if (pos.ask3 == null) return 'sin dato';
  const c = Math.round(pos.trend * 100);
  return `${px(pos.ask3)} (${c > 0 ? '+' : c < 0 ? '−' : ''}${Math.abs(c)}¢: ${c >= 2 ? 'subiendo' : c <= -2 ? 'bajando' : 'estable'})`;
};

class PaperB {
  // tag/name/overrides/attFile/summaryMin/reportNoEntry: para los observadores O1 y O3 (misma clase, otra regla y otros
  // archivos; ver src/paper-b-variants.js). B se crea sin ellos y queda igual que siempre.
  constructor({ polyWs, probe = null, stateFile, attFile = null, env = process.env, fetchFn = globalThis.fetch,
    tag = 'PAPER-B', name = 'B', overrides = {}, summaryMin = 5, reportNoEntry = true } = {}) {
    this.tag = tag;
    this.name = name;
    this.log = tag === 'PAPER-B' ? logger : new Logger(tag);
    this.summaryMin = summaryMin;
    this.reportNoEntry = reportNoEntry;
    this.poly = polyWs;
    this.probe = probe; // segunda conexión al WS: solo registro, no cambia la decisión ni el fill
    this.stateFile = stateFile || path.join(env.DATA_DIR || '/data', 'paper-b.json');
    this.attFile = attFile || path.join(path.dirname(this.stateFile), 'paper-b-attempts.jsonl');
    this.fetch = fetchFn;
    const c = this.cfg = {
      edge: num(env.PAPER_B_EDGE, 0.08), lo: num(env.PAPER_B_MIN_ASK, 0.30), hi: num(env.PAPER_B_MAX_ASK, 0.70),
      tMax: num(env.PAPER_B_TMAX, 120), tMin: num(env.PAPER_B_TMIN, 30), stake: num(env.PAPER_B_STAKE, 5),
      delayMs: Math.max(0, num(env.PAPER_B_DELAY_MS, 400)), buffer: num(env.ORDER_LIMIT_BUFFER, 0.02),
      feeRate: num(env.TAKER_FEE_RATE, 0.072),
      // Límite de la orden: 'buffer' = ask + ORDER_LIMIT_BUFFER; 'fair' = paga hasta donde todavía queda
      // PAPER_B_LIMIT_MARGIN de ventaja contra el precio justo anclado (neta de comisión). Tope en los dos: max + 2¢
      limitMode: env.PAPER_B_LIMIT === 'fair' ? 'fair' : 'buffer', margin: num(env.PAPER_B_LIMIT_MARGIN, 0.02),
      // Precio viejo del WS (REST al decidir con el ask más de restGuardTol arriba del WS): no entra. Activa por
      // defecto desde el 15/12 (pedido del usuario); PAPER_B_REST_GUARD=off vuelve a solo medir
      restGuard: env.PAPER_B_REST_GUARD !== 'off', restGuardTol: num(env.PAPER_B_REST_GUARD_TOL, 0.02),
      // Alcance del WS al ask del REST cuando hay precio viejo (solo registro, 17/12); 0 lo apaga
      catchupMs: num(env.PAPER_B_CATCHUP_MS, 5000),
      // Con el WS sin datos (wsStale), el fill sale del libro REST a +delayMs (y el registro de +checkMs del REST a
      // +checkMs) en vez del WS congelado, y el intento cuenta normal (15/12). PAPER_B_REST_FALLBACK=off: como antes
      restFallback: env.PAPER_B_REST_FALLBACK !== 'off',
      // Segunda conexión al decidir (bitácora 16/10 ~04:30 ARG): otro ask (≥ STALE_GUARD_TOL) con un dato al menos
      // STALE_GUARD_MS más nuevo que el de la principal = principal congelada. on = no entra; por defecto solo se mide
      ws2Guard: env.STALE_GUARD === 'on', ws2Tol: num(env.STALE_GUARD_TOL, 0.02), ws2Ms: num(env.STALE_GUARD_MS, 1000),
      // Precio justo: 'anchored' (la regla B) o 'model' (p del modelo tal cual; observador O3) y p mínima del modelo
      // para el lado comprado (O3: 0.8413 = BTC ya a ≥ 1 desvío del strike a favor). B: anchored y 0.
      fair: 'anchored', minModelP: 0,
      // Libro REST (observador BR, 17/12): decide con el libro REST que le pasa el shadow (src/shadow.js) y llena con el REST a
      // +checkMs/+delayMs, sin el WS. B: false.
      restOnly: false,
      // Fotos (observador MP, 22/12): con snapS > 0 decide solo en las marcas de cada snapS segundos restantes (120, 90, 60 y
      // 30 con 30), como el análisis que eligió la regla; 0 = en cada segundo. B: 0.
      snapS: 0,
      // WS sin datos (bitácora 14/12): una reconexión del watchdog del WS de Polymarket hace menos de wsWatchdogMs.
      // Solo registro: el intento queda marcado y no cuenta en las cuentas con el libro REST ni en B con filtros
      // (B decide y llena con el WS igual que siempre). No se usa la edad del top: en mercados quietos es normal
      wsWatchdogMs: num(env.PAPER_B_WS_WATCHDOG_MS, 60000),
    };
    Object.assign(c, overrides);
    c.checkMs = Math.min(c.delayMs, Math.max(0, num(env.PAPER_CHECK_MS, 200)));
    c.cap = round2(c.hi + 0.02);
    this.restCheck = env.PAPER_REST_CHECK !== 'false';
    this.state = this._load();
    if (!fs.existsSync(this.stateFile)) this._save(); // que "desde" no se reinicie con cada arranque
    this.markets = new Map(); // gammaId → { anchor, tried, inWin, withData, best }
    this._last = null;        // mercado en curso (para reportarlo cuando empieza el siguiente)
    this._timers = [];
    this.onAttempt = null; // observador opcional (src/paper-b-filters.js): solo mira, no cambia nada de B
  }

  fee(p) { return this.cfg.feeRate * p * (1 - p); }

  describe() {
    const c = this.cfg;
    const lim = c.limitMode === 'fair' ? `límite = precio justo − comisión − ${Math.round(c.margin * 100)} pts` : `límite = ask + ${Math.round(c.buffer * 100)}¢`;
    const tol = Math.round(c.restGuardTol * 100);
    const guard = !this.restCheck ? '' : c.restGuard ? `; no entra si el REST al decidir está más de ${tol}¢ arriba del WS` : `; precio viejo del WS (REST al decidir más de ${tol}¢ arriba): solo se mide`;
    const g2 = !this.probe ? '' : `; segunda conexión distinta al decidir (≥ ${Math.round(c.ws2Tol * 100)}¢ y dato ≥ ${c.ws2Ms} ms más nuevo): ${c.ws2Guard ? 'no entra' : 'solo se mide'}`;
    const src = c.restOnly ? 'con el libro REST (pedido cada 250 ms en la ventana) en vez del WS, ' : '';
    const rule = c.fair === 'model' ? `precio justo = modelo${c.minModelP > 0 ? ` con p del lado ≥ ${c.minModelP}` : ''}` : 'regla anclada';
    const snap = c.snapS > 0 ? ` (mira solo a los ${Array.from({ length: Math.floor(c.tMax / c.snapS) - Math.ceil(c.tMin / c.snapS) + 1 }, (_, i) => (Math.floor(c.tMax / c.snapS) - i) * c.snapS).join(', ')} s)` : '';
    return `${src}${rule}: ventaja ≥ ${Math.round(c.edge * 100)} pts neta de comisión, ask $${c.lo.toFixed(2)}-$${c.hi.toFixed(2)}, ${c.tMax}-${c.tMin} s restantes${snap}, $${c.stake} por operación (${lim}, tope $${c.cap.toFixed(2)}), fill a +${c.delayMs} ms (registro a +${c.checkMs} ms)${guard}${g2}`;
  }

  // Resolución de respaldo (reinicios, o si el shadow no resolvió) y resumen cada 5 min
  start() {
    const a = setInterval(() => this._resolveStale().catch(e => this.log.warn(`[${this.tag}] resolución: ${e.message}`)), 60000);
    const b = setInterval(() => this.log.info(this.summary()), this.summaryMin * 60000);
    for (const t of [a, b]) { if (t.unref) t.unref(); this._timers.push(t); }
  }

  stop() { for (const t of this._timers) clearInterval(t); this._timers = []; }

  // Una muestra por segundo del shadow: s = { T (s restantes), yesBid, yesAsk, noAsk, p, src }
  onSample(m, s) {
    let st = this.markets.get(m.gammaId);
    if (!st) {
      this._reportLast();
      st = { anchor: null, tried: false, market: marketLabel(m.question), inWin: 0, withData: 0, best: null, asks: [] };
      this.markets.set(m.gammaId, st);
      this._last = st;
      if (this.markets.size > 20) this.markets.delete(this.markets.keys().next().value);
    }
    // Asks de las 3 muestras anteriores (null sin modelo Chainlink, como las filas vacías del backtest)
    const prev3 = st.asks.length >= 3 ? st.asks[st.asks.length - 3] : null;
    st.asks.push(s.p != null && s.src === 1 ? { UP: s.yesAsk ?? null, DOWN: s.noAsk ?? null } : null);
    if (st.asks.length > 3) st.asks.shift();
    const Tw = this.cfg.snapS > 0 ? Math.round(s.T) : s.T;
    const inWin = Tw <= this.cfg.tMax && Tw >= this.cfg.tMin;
    if (inWin) st.inWin++;
    if (s.yesBid == null || s.yesAsk == null || s.p == null || s.src !== 1) { st.anchor = null; return; }
    const mid = (s.yesBid + s.yesAsk) / 2;
    if (!st.anchor || Math.abs(mid - st.anchor.mid) > 1e-9) st.anchor = { mid, p: s.p };
    if (st.tried || !inWin) return;
    if (this.cfg.snapS > 0) {
      const g = snapMark(s.T, this.cfg.snapS);
      if (g == null || st.mark === g) return;
      st.mark = g;
    }
    st.withData++;
    const pAdj = Math.min(0.999, Math.max(0.001, mid + (s.p - st.anchor.p)));
    for (const side of ['UP', 'DOWN']) {
      const ask = side === 'UP' ? s.yesAsk : s.noAsk;
      if (ask == null || ask < this.cfg.lo || ask > this.cfg.hi) continue;
      const pm = side === 'UP' ? s.p : 1 - s.p;
      if (pm < this.cfg.minModelP) continue;
      const pa = this.cfg.fair === 'model' ? pm : side === 'UP' ? pAdj : 1 - pAdj;
      const edge = pa - ask - this.fee(ask);
      if (!st.best || edge > st.best.edge) st.best = { edge, side, ask, T: Math.round(s.T) };
      if (edge < this.cfg.edge) continue;
      st.tried = true;
      st.done = this._execute(m, side, ask, pa, edge, s.T, prev3 ? prev3[side] : null).catch(e => this.log.warn(`[${this.tag}] ejecución: ${e.message}`));
      return;
    }
  }

  // Línea del mercado anterior si no entró: segundos de la ventana con datos y mejor ventaja vista
  _reportLast() {
    const st = this._last;
    if (!this.reportNoEntry || !st || st.tried || !st.inWin) return;
    const b = st.best, c = this.cfg;
    this.log.info(`[${this.tag}] sin entrada en ${st.market} | ${st.withData} de ${st.inWin} s de la ventana con libro y modelo Chainlink | ${b ? `mejor ventaja ${(b.edge * 100).toFixed(1)} pts (${b.side}, ask ${px(b.ask)}, ${b.T} s restantes; pide ${Math.round(c.edge * 100)})` : `ningún ask en $${c.lo.toFixed(2)}-$${c.hi.toFixed(2)}`}`);
  }

  async _execute(m, side, ask, pa, edge, T, ask3 = null) {
    const c = this.cfg, tick = 0.01;
    const tokenId = side === 'UP' ? m.yesTokenId : m.noTokenId;
    const minPx = round2(ask + tick);
    // Límite 'fair': el precio más alto con el que todavía quedan `margin` pts de ventaja contra el precio
    // justo anclado, neto de comisión (redondeado hacia abajo al centavo)
    const fairLimit = () => { const l0 = pa - c.margin; return Math.floor((l0 - this.fee(Math.min(0.99, Math.max(0.01, l0)))) * 100 + 1e-9) / 100; };
    const limit = Math.max(minPx, Math.min(c.cap, c.limitMode === 'fair' ? fairLimit() : round2(ask + c.buffer)));
    const size = Math.floor(c.stake / limit);
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const book = () => ({ ask: this.poly?.getBestAskForToken?.(tokenId) ?? null, size: this.poly?.getAskSizeUpTo?.(tokenId, limit) ?? null });
    const fills = b => b.ask != null && b.ask <= limit + 1e-9 && (b.size == null || b.size >= size);
    const restOn = this.restCheck && typeof this.fetch === 'function';
    const restBook = () => fetchRestBook(this.fetch, tokenId).catch(() => null);
    const t0 = Date.now();
    const r0 = restOn ? restBook().then(b => ({ b, ms: Date.now() - t0 })) : null;
    const lag0 = this.poly?._lastLagMs ?? null;
    // WS sin datos al decidir (el watchdog reconectó hace poco): el intento no cuenta en las cuentas REST
    let wsStale = false;
    try { const sw = this.poly?.msSinceWatchdog?.() ?? null; wsStale = sw != null && sw < c.wsWatchdogMs; } catch (_) { wsStale = false; }
    const ws2 = () => { try { return this.probe ? this.probe.snap(tokenId) : null; } catch (_) { return null; } };
    const w0 = ws2();
    let sg = null;
    try { sg = this.probe?.staleVs ? this.probe.staleVs(tokenId, ask, this.poly?.getTopAge?.(tokenId) ?? null, c.ws2Tol, c.ws2Ms) : null; } catch (_) { sg = null; }
    await wait(c.checkMs);
    const b200 = book();
    const r2 = restOn ? restBook() : null;
    await wait(c.delayMs - c.checkMs);
    const b400 = book();
    const w400 = ws2();
    const r1 = restOn ? restBook() : null;
    // WS sin datos con respaldo REST: el libro del WS está congelado, así que el fill y el ask de +checkMs/+delayMs
    // salen del REST (el mismo criterio que la cuenta "con REST"); el intento cuenta normal, ya no queda afuera
    if (c.restOnly) wsStale = false; // BR no usa el WS: un corte del WS no lo afecta
    const restMode = restOn && ((wsStale && c.restFallback) || c.restOnly);
    let rb = null;
    if (restMode) {
      const [x1, x2] = await Promise.all([r1, r2]);
      rb = x1;
      b200.ask = x2?.ask ?? null; b200.size = x2 ? restSizeUpTo(x2, limit) : null;
      b400.ask = x1?.ask ?? null; b400.size = x1 ? restSizeUpTo(x1, limit) : null;
      wsStale = false;
    }
    const filled = size > 0 && fills(b400) && (!restMode || (b400.size != null && b400.size >= size));
    let paid = null;
    if (filled) {
      const v = restMode ? restVwapUpTo(rb, limit, size) : this.poly?.getAskVwapUpTo?.(tokenId, limit, size);
      paid = v?.vwap != null && (restMode || v.filled >= size) ? Math.min(limit, Math.max(minPx, +v.vwap.toFixed(4))) : limit;
    }
    // Ventaja contra el precio pagado (la del intento es contra el ask al decidir: el 15/10 22:13 ARG decidió con
    // 19,6 pts a $0.42 y pagó $0.49, ~12 pts)
    const edgePaid = paid != null ? +(pa - paid - this.fee(paid)).toFixed(4) : null;
    // Libro REST al decidir (ya llegó: tarda ~40 ms): si tenía el ask más de restGuardTol arriba del WS,
    // el disparo salió de un precio viejo del WS
    const d0 = r0 ? await r0 : null;
    const restAsk0 = d0?.b?.ask ?? null;
    const phantom = restAsk0 != null && restAsk0 > ask + c.restGuardTol + 1e-9;
    const S = this.state;
    const pos = {
      id: `PB_${Date.now()}`, gammaId: m.gammaId, market: marketLabel(m.question), endTs: m.endTs,
      side, t: Date.now(), secsLeft: Math.round(T), ask, pa: +pa.toFixed(4), edge: +edge.toFixed(4),
      limit, size, ask200: b200.ask, ask400: b400.ask, fill200: fills(b200), filled, paid, edgePaid,
      restAsk0, restMs0: d0?.ms ?? null, phantom, ask3, trend: ask3 != null ? round2(ask - ask3) : null,
      ws2Stale: !!sg, ws2Ask: sg?.ask ?? null, ws2Age: sg?.age ?? null, mainAge: sg?.mainAge ?? null, wsStale,
      ...(restMode ? { restMode: true } : {}),
    };
    if (restMode) S.restMode = (S.restMode || 0) + 1;
    if (wsStale) S.wsStale.n++;
    const sgTxt = sg ? `la segunda conexión mostraba ${px(sg.ask)} con un dato de hace ${Math.round(sg.age)} ms y la principal ${px(ask)} de hace ${Math.round(sg.mainAge)} ms` : '';
    if (sg) { S.ws2g.n++; if (filled) S.ws2g.filled++; }
    if (sg && c.ws2Guard) {
      // No se manda la orden; si con el WS llenaba, se guarda para ver cómo habría salido (no cuenta en el P&L)
      if (filled) S.ws2gOpen.push(pos);
      this._save();
      this.log.info(`[${this.tag}] ${side} ${pos.market} | ${pos.secsLeft} s restantes | ask ${px(ask)} vs precio justo ${this.cfg.fair === 'model' ? 'del modelo' : 'anclado'} ${(pa * 100).toFixed(1)}% (ventaja ${(edge * 100).toFixed(1)} pts) | NO ENTRA: ${sgTxt} | orden ${size} a $${limit} ${filled ? `habría llenado a $${paid}` : 'no habría llenado'}`);
      return pos;
    }
    if (phantom) { S.phantom.n++; if (filled) S.phantom.filled++; }
    // Alcance (17/12, solo registro): cuánto tarda el WS en mostrar el ask que ya tenía el REST al decidir
    if (phantom && c.catchupMs > 0) {
      watchCatchup({ getTop: () => ({ ask: this.poly?.getBestAskForToken?.(tokenId) ?? null }), target: { ask: restAsk0 }, fromTs: t0,
        timeoutMs: c.catchupMs, done: ({ ms, firstChangeMs, last }) => this.log.info(`[${this.tag}] alcance ${side} ${pos.market}: ${ms != null ? `el WS llegó al ask del REST ${px(restAsk0)} en ${ms} ms` : `el WS no llegó al ask del REST ${px(restAsk0)} en ${Math.round(c.catchupMs / 1000)} s (WS ahora ${px(last?.ask)})`}${firstChangeMs != null ? `; primer cambio del WS a los ${firstChangeMs} ms` : '; el WS no cambió'} (desde la decisión; WS al decidir ${px(ask)})`) });
    }
    if (phantom && c.restGuard) {
      // No se manda la orden; si con el WS llenaba, se guarda para ver cómo habría salido (no cuenta en el P&L)
      if (filled) S.phantomOpen.push(pos);
      this._save();
      this.log.info(`[${this.tag}] ${side} ${pos.market} | ${pos.secsLeft} s restantes | ask ${px(ask)} vs precio justo ${this.cfg.fair === 'model' ? 'del modelo' : 'anclado'} ${(pa * 100).toFixed(1)}% (ventaja ${(edge * 100).toFixed(1)} pts) | NO ENTRA: precio viejo del WS (el REST al decidir ya estaba en ${px(restAsk0)}, respuesta en ${d0.ms} ms; retraso del WS ${lag0 ?? 'n/a'} ms): con el libro real no queda ventaja | ask a +${c.checkMs}ms ${px(b200.ask)} → +${c.delayMs}ms ${px(b400.ask)}; orden ${size} a $${limit} ${filled ? `habría llenado a $${paid}` : 'no habría llenado'}`);
      return pos;
    }
    S.attempts++;
    if (pos.fill200) S.fill200++;
    if (filled) { S.filled++; S.open.push(pos); } else { S.noFill++; if (pos.fill200) S.only200.push(pos); }
    if (S.only200.length > 200) S.only200.shift();
    this._save();
    this.log.info(`[${this.tag}] ${side} ${pos.market} | ${pos.secsLeft} s restantes | ask ${px(ask)} vs precio justo ${this.cfg.fair === 'model' ? 'del modelo' : 'anclado'} ${(pa * 100).toFixed(1)}% (ventaja ${(edge * 100).toFixed(1)} pts) | ask hace 3 s ${trendTxt(pos)} | ask a +${c.checkMs}ms ${px(b200.ask)} → +${c.delayMs}ms ${px(b400.ask)} | orden ${size} a $${limit} | ${filled ? `lleno a $${paid} (ventaja al precio pagado ${(edgePaid * 100).toFixed(1)} pts)` : 'no'}${restMode && !c.restOnly ? ' | WS SIN DATOS: libro y fill del REST' : ''}${sg ? ` | SEGUNDA CONEXIÓN DISTINTA al decidir: ${sgTxt}; entró igual (se cuenta aparte)` : ''}`);
    if (restOn) {
      const [b, b2] = await Promise.all([r1, r2]);
      const sz = restSizeUpTo(b, limit);
      pos.restAsk400 = b?.ask ?? null;
      pos.restFill = b ? size > 0 && b.ask != null && b.ask <= limit + 1e-9 && sz >= size : null;
      if (pos.restFill) {
        // Precio con el libro REST (mismo criterio que el WS: al menos ask al decidir + 1 tick, sin pasar el límite)
        const v = restVwapUpTo(b, limit, size);
        pos.restPaid = v.vwap != null ? Math.min(limit, Math.max(minPx, +v.vwap.toFixed(4))) : limit;
        // El WS no llenó pero el REST sí: la cuenta "con el libro REST" tiene esta posición
        if (!filled && !wsStale) S.restOpen.push(pos);
      }
      // Libro REST a +checkMs (lo que encontraría una orden que llega en ~200 ms): misma cuenta, aparte
      const sz2 = restSizeUpTo(b2, limit);
      pos.restAsk200 = b2?.ask ?? null;
      pos.restFill200 = b2 ? size > 0 && b2.ask != null && b2.ask <= limit + 1e-9 && sz2 >= size : null;
      if (pos.restFill200) {
        const v = restVwapUpTo(b2, limit, size);
        pos.restPaid200 = v.vwap != null ? Math.min(limit, Math.max(minPx, +v.vwap.toFixed(4))) : limit;
        if (!filled && !wsStale) S.rest200Open.push(pos);
      }
      this._save();
      // Registro del intento para el backtest de 5 min (usa el ask del REST a +checkMs en vez del de 1 s después)
      try {
        fs.appendFileSync(this.attFile, JSON.stringify({ start: m.endTs - 300000, side, sl: pos.secsLeft, ask, ask200: pos.restAsk200,
          limit, filled, restFill200: pos.restFill200, paid200: pos.restPaid200 ?? null, t: pos.t, ...(wsStale ? { wsStale: true } : {}) }) + '\n');
      } catch (e) { this.log.warn(`[${this.tag}] no se pudo registrar el intento: ${e.message}`); }
      let two = '';
      try { if (this.probe) two = ` | WS2 (medición): al decidir ${this.probe.vs(w0, ask, pos.restAsk0)}; a +${c.delayMs}ms ${this.probe.vs(w400, b400.ask, pos.restAsk400)}`; } catch (_) {}
      this.log.info(`[${this.tag}] REST: al decidir ask ${px(pos.restAsk0)} (WS ${px(ask)}${pos.restMs0 != null ? `; respuesta en ${pos.restMs0} ms` : ''}) | a +${c.delayMs}ms ${px(pos.restAsk400)} (WS ${px(b400.ask)}), ${sz ?? 'n/a'} acciones hasta $${limit} → con REST ${pos.restFill == null ? 'sin dato' : pos.restFill ? `llenaba a $${pos.restPaid}` : 'no llenaba'} (paper: ${filled ? 'lleno' : 'no'}) | retraso del WS al decidir ${lag0 ?? 'n/a'} ms${phantom ? ' | PRECIO VIEJO del WS al decidir: entró igual (se cuenta aparte)' : ''} | REST a +${c.checkMs}ms: ${px(pos.restAsk200)} (WS ${px(b200.ask)}), ${sz2 ?? 'n/a'} acciones hasta $${limit} → ${pos.restFill200 == null ? 'sin dato' : pos.restFill200 ? `llenaba a $${pos.restPaid200}` : 'no llenaba'}${two}`);
    }
    try { this.onAttempt?.(pos, m); } catch (_) { /* el observador nunca frena a B */ }
    return pos;
  }

  // Ganador oficial del mercado (lo llama el shadow al resolverlo). Solo resultados de Gamma.
  onResolved(gammaId, winner, source) {
    if ((winner !== 'UP' && winner !== 'DOWN') || !String(source || '').startsWith('gamma')) return;
    for (const p of this.state.open.filter(x => x.gammaId === gammaId)) this._close(p, winner, source);
    for (const p of this.state.restOpen.filter(x => x.gammaId === gammaId)) this._closeRestOnly(p, winner);
    for (const p of this.state.rest200Open.filter(x => x.gammaId === gammaId)) this._closeRest200Only(p, winner);
    for (const p of this.state.phantomOpen.filter(x => x.gammaId === gammaId)) this._closePhantom(p, winner);
    for (const p of this.state.ws2gOpen.filter(x => x.gammaId === gammaId)) this._closeWs2g(p, winner);
    const o2 = this.state.only200.filter(x => x.gammaId === gammaId && x.winner == null);
    for (const p of o2) p.winner = winner;
    if (o2.length) this._save(); // si en ese mercado no había otra posición, nadie más guarda y se perdía al reiniciar
  }

  // Resultado de una posición al precio del libro REST (cuenta "con el libro REST")
  _restResult(p, winner, onlyRest) {
    const R = this.state.rest, rp = p.restPaid ?? p.paid, win = p.side === winner;
    const pnl = (win ? p.size * (1 - rp) : -p.size * rp) - this.fee(rp) * p.size;
    R.n++; if (win) R.w++; if (onlyRest) R.only++;
    R.pnl = +(R.pnl + pnl).toFixed(4);
    return pnl;
  }

  // Posición que solo llenaba con el libro REST (el WS no llenó): cuenta solo en el P&L con REST
  _closeRestOnly(p, winner) {
    const S = this.state;
    if (!S.restOpen.some(x => x.id === p.id)) return;
    S.restOpen = S.restOpen.filter(x => x.id !== p.id);
    const pnl = this._restResult(p, winner, true);
    this._save();
    this.log.info(`[${this.tag}] solo con el libro REST: ${p.side === winner ? 'WIN' : 'LOSS'} ${p.side} ${p.market} @ $${p.restPaid} ×${p.size} → ${usd(pnl)} (el WS no llenó) | P&L con REST ${usd(S.rest.pnl)}`);
  }

  // Resultado al precio del libro REST a +checkMs (cuenta "con el REST a +200 ms"; sin dato del REST: al del WS)
  _rest200Result(p, winner, onlyRest) {
    const R = this.state.rest200, rp = p.restPaid200 ?? p.paid, win = p.side === winner;
    const pnl = (win ? p.size * (1 - rp) : -p.size * rp) - this.fee(rp) * p.size;
    R.n++; if (win) R.w++; if (onlyRest) R.only++;
    R.pnl = +(R.pnl + pnl).toFixed(4);
    return pnl;
  }

  // Posición que el WS no llenó y el REST a +checkMs sí: cuenta solo en el P&L con el REST a +200 ms
  _closeRest200Only(p, winner) {
    const S = this.state;
    if (!S.rest200Open.some(x => x.id === p.id)) return;
    S.rest200Open = S.rest200Open.filter(x => x.id !== p.id);
    const pnl = this._rest200Result(p, winner, true);
    this._save();
    this.log.info(`[${this.tag}] solo con el REST a +${this.cfg.checkMs}ms: ${p.side === winner ? 'WIN' : 'LOSS'} ${p.side} ${p.market} @ $${p.restPaid200} ×${p.size} → ${usd(pnl)} (el WS no llenó) | P&L con REST a +${this.cfg.checkMs}ms ${usd(S.rest200.pnl)}`);
  }

  // Resultado de un disparo marcado (precio viejo del WS o segunda conexión distinta), al precio del paper con el WS (cuenta aparte)
  _asideResult(X, p, winner) {
    const win = p.side === winner;
    const pnl = (win ? p.size * (1 - p.paid) : -p.size * p.paid) - this.fee(p.paid) * p.size;
    if (win) X.w++; else X.l++;
    X.pnl = +(X.pnl + pnl).toFixed(4);
    return pnl;
  }
  _phantomResult(p, winner) { return this._asideResult(this.state.phantom, p, winner); }

  // Disparo descartado por la segunda conexión (STALE_GUARD=on) que con el WS llenaba: cómo habría salido (no cuenta)
  _closeWs2g(p, winner) {
    const S = this.state;
    if (!S.ws2gOpen.some(x => x.id === p.id)) return;
    S.ws2gOpen = S.ws2gOpen.filter(x => x.id !== p.id);
    const pnl = this._asideResult(S.ws2g, p, winner);
    this._save();
    this.log.info(`[${this.tag}] sin entrada por la segunda conexión: habría sido ${p.side === winner ? 'WIN' : 'LOSS'} ${p.side} ${p.market} @ $${p.paid} ×${p.size} → ${usd(pnl)} (no cuenta) | descartadas que llenaban: ${S.ws2g.w}-${S.ws2g.l} ${usd(S.ws2g.pnl)}`);
  }

  // Disparo descartado por precio viejo del WS que con el WS llenaba: cómo habría salido (no cuenta en el P&L)
  _closePhantom(p, winner) {
    const S = this.state;
    if (!S.phantomOpen.some(x => x.id === p.id)) return;
    S.phantomOpen = S.phantomOpen.filter(x => x.id !== p.id);
    const pnl = this._phantomResult(p, winner);
    this._save();
    this.log.info(`[${this.tag}] sin entrada por precio viejo del WS: habría sido ${p.side === winner ? 'WIN' : 'LOSS'} ${p.side} ${p.market} @ $${p.paid} ×${p.size} → ${usd(pnl)} (no cuenta) | descartadas que llenaban: ${S.phantom.w}-${S.phantom.l} ${usd(S.phantom.pnl)}`);
  }

  _close(p, winner, source) {
    const S = this.state;
    if (!S.open.some(x => x.id === p.id)) return;
    const win = p.side === winner;
    const fee = this.fee(p.paid) * p.size;
    const pnl = (win ? p.size * (1 - p.paid) : -p.size * p.paid) - fee;
    S.open = S.open.filter(x => x.id !== p.id);
    if (win) S.w++; else S.l++;
    S.pnl = +(S.pnl + pnl).toFixed(4);
    S.fees = +(S.fees + fee).toFixed(4);
    // Llenadas que según el libro REST a +delay no llenaban: se cuentan aparte; el resto entra en el P&L
    // "con el libro REST" al precio del REST (sin dato del REST: al del WS)
    // Con el WS sin datos al decidir (p.wsStale) no cuenta en ninguna de las dos cuentas REST (bitácora 14/12)
    if (p.wsStale) { const r = S.wsStale; if (win) r.w++; else r.l++; r.pnl = +(r.pnl + pnl).toFixed(4); }
    else if (p.restFill === false) { const r = S.restNo; r.n++; if (win) r.w++; r.pnl = +(r.pnl + pnl).toFixed(4); }
    else this._restResult(p, winner, false);
    // Lo mismo con el REST a +checkMs (las posiciones de antes de esta cuenta no tienen el dato: no cuentan)
    if (p.wsStale) { /* fuera de las cuentas REST */ }
    else if (p.restFill200 === false) S.rest200.no++;
    else if (p.restFill200 !== undefined) this._rest200Result(p, winner, false);
    if (p.phantom) this._phantomResult(p, winner);
    if (p.ws2Stale) this._asideResult(S.ws2g, p, winner);
    S.recent.push({ ...p, winner, win, pnl: +pnl.toFixed(4), source, closedAt: Date.now() });
    if (S.recent.length > 50) S.recent.shift();
    this._save();
    this.log.info(`[${this.tag}] ${win ? 'WIN' : 'LOSS'} ${p.side} ${p.market} @ $${p.paid} ×${p.size} → ${usd(pnl)} (comisión $${fee.toFixed(2)}) | P&L ${this.name} ${usd(S.pnl)} (${S.w}-${S.l})${p.restFill === false ? ' | con el libro REST no llenaba: no cuenta en el P&L con REST' : ''}`);
  }

  // Posiciones abiertas cuyo mercado cerró hace > 5 min y el shadow no resolvió (p. ej. hubo un
  // reinicio): se consulta Gamma, como hace el shadow
  async _resolveStale(now = Date.now()) {
    const stale = [...this.state.open, ...this.state.restOpen, ...this.state.rest200Open, ...this.state.phantomOpen, ...this.state.ws2gOpen].filter(x => now - x.endTs > 5 * 60000);
    for (const gammaId of new Set(stale.map(x => x.gammaId))) {
      try {
        const res = await this.fetch(`${GAMMA}/markets/${gammaId}`, { signal: AbortSignal.timeout(5000) });
        if (!res.ok) continue;
        const d = await res.json();
        const prices = typeof d.outcomePrices === 'string' ? JSON.parse(d.outcomePrices) : d.outcomePrices;
        const up = parseFloat(prices?.[0]), dn = parseFloat(prices?.[1]);
        if (d.closed === true && up >= 0.99) this.onResolved(gammaId, 'UP', 'gamma');
        else if (d.closed === true && dn >= 0.99) this.onResolved(gammaId, 'DOWN', 'gamma');
      } catch (_) { /* se reintenta en el próximo minuto */ }
    }
  }

  summary() {
    const S = this.state, n = S.w + S.l;
    const o2 = S.only200.filter(x => x.winner), o2w = o2.filter(x => x.winner === x.side).length;
    const R = S.rest, X = S.phantom, R2 = S.rest200, c = this.cfg;
    const G = S.ws2g;
    const ph = ` | precio viejo del WS al decidir (REST > WS + ${Math.round(c.restGuardTol * 100)}¢): ${X.n}, llenaban ${X.filled}${X.w + X.l ? ` (${X.w}-${X.l} ${usd(X.pnl)})` : ''}, ${c.restGuard ? 'sin entrada' : 'entran igual'}` +
      ` | WS sin datos al decidir: ${S.wsStale.n}${S.wsStale.w + S.wsStale.l ? ` (llenadas ${S.wsStale.w}-${S.wsStale.l} ${usd(S.wsStale.pnl)})` : ''}, fuera de las cuentas REST${S.restMode ? `; con respaldo REST (fill con el libro REST, cuentan normal): ${S.restMode}` : ''}` +
      ` | segunda conexión distinta al decidir (≥ ${Math.round(c.ws2Tol * 100)}¢ y dato ≥ ${c.ws2Ms} ms más nuevo): ${G.n}, llenaban ${G.filled}${G.w + G.l ? ` (${G.w}-${G.l} ${usd(G.pnl)})` : ''}, ${c.ws2Guard ? 'sin entrada' : 'entran igual'}`;
    return `[${this.tag}] Balance ${this.name}: ${usd(S.pnl)} | W:${S.w} L:${S.l}${n ? ` (${(S.w / n * 100).toFixed(1)}%)` : ''} | intentos ${S.attempts}, llenadas ${S.filled}, sin fill ${S.noFill}, abiertas ${S.open.length} | a +${this.cfg.checkMs}ms llenaban ${S.fill200} (solo a ${this.cfg.checkMs} ms: ${S.only200.length}${o2.length ? `, ganaban ${o2w}/${o2.length}` : ''}) | con el libro REST: ${usd(R.pnl)} (${R.w}-${R.n - R.w}); ${S.restNo.n} llenadas que con REST no llenaban, ${R.only} que solo llenaba el REST | límite ${this.cfg.limitMode}${ph} | con el REST a +${c.checkMs}ms: ${usd(R2.pnl)} (${R2.w}-${R2.n - R2.w}); ${R2.no} llenadas que con el REST a +${c.checkMs}ms no llenaban, ${R2.only} que solo llenaba ese REST (desde ${new Date(R2.since).toISOString().slice(0, 16)} UTC) | desde ${new Date(S.startedAt).toISOString().slice(0, 16)} UTC`;
  }

  _load() {
    const fresh = { v: 1, startedAt: Date.now(), attempts: 0, filled: 0, noFill: 0, fill200: 0, w: 0, l: 0, pnl: 0, fees: 0, open: [], recent: [], only200: [],
      restNo: { n: 0, w: 0, pnl: 0 }, rest: { n: 0, w: 0, pnl: 0, only: 0 }, restOpen: [],
      rest200: { n: 0, w: 0, pnl: 0, only: 0, no: 0, since: Date.now() }, rest200Open: [],
      phantom: { n: 0, filled: 0, w: 0, l: 0, pnl: 0 }, phantomOpen: [],
      ws2g: { n: 0, filled: 0, w: 0, l: 0, pnl: 0, since: Date.now() }, ws2gOpen: [],
      wsStale: { n: 0, w: 0, l: 0, pnl: 0, since: Date.now() } };
    try {
      if (fs.existsSync(this.stateFile)) {
        const saved = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
        const s = { ...fresh, ...saved };
        // Estado anterior al contador "con el libro REST": se arma con las cerradas guardadas
        if (!saved.restNo) {
          const g = (s.recent || []).filter(x => x.restFill === false);
          s.restNo = { n: g.length, w: g.filter(x => x.win).length, pnl: +g.reduce((a, x) => a + (x.pnl || 0), 0).toFixed(4) };
        }
        // Estado anterior a la cuenta "con el libro REST" a precio REST: las cerradas que el REST llenaba, a su precio
        if (!saved.rest) {
          const g = (s.recent || []).filter(x => x.restFill !== false);
          s.rest = { n: g.length, w: g.filter(x => x.win).length, pnl: +g.reduce((a, x) => a + (x.pnl || 0), 0).toFixed(4), only: 0 };
        }
        return s;
      }
    } catch (e) { this.log.warn(`[${this.tag}] estado ilegible (${e.message}) — empieza de cero`); }
    return fresh;
  }

  _save() {
    try {
      const tmp = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state));
      fs.renameSync(tmp, this.stateFile);
    } catch (e) { this.log.warn(`[${this.tag}] no se pudo guardar el estado: ${e.message}`); }
  }
}

module.exports = { PaperB, trendTxt };
