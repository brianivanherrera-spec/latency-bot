/**
 * Polymarket CLOB WebSocket — precios YES/NO en tiempo real
 *
 * Endpoint: wss://ws-subscriptions-clob.polymarket.com/ws/market
 * Subscribe: { assets_ids, type: "market", custom_feature_enabled: true }
 * Heartbeat: texto "PING" cada 10s → "PONG"
 *
 * Fix 2026-08-05b (post-deploy):
 *   - NO declarar "resuelto" solo porque mid >= 0.99 (en 5m es normal cerca del cierre)
 *   - Solo market_resolved event (o last_trade 0/1 con debounce)
 *   - No enviar unsubscribe inválido → elimina "INVALID OPERATION"
 *   - Reconnect con backoff, nunca se rinde
 *   - Parser book / price_change / best_bid_ask
 */

const WebSocket = require('ws');
const fs   = require('fs');
const { parseSize: _parseSize, bidDepth, depthImbalance } = require('./book-utils');
const path = require('path');
const { Logger } = require('./logger');
const loopMonitor = require('./loop-monitor');

const logger = new Logger('POLY-WS');
const WS_URL = 'wss://ws-subscriptions-clob.polymarket.com/ws/market';
const PING_MS = 10_000;
const RECONNECT_MIN = 1_000;
const RECONNECT_MAX = 30_000;
const TRADE_MAP_FILE = path.join(process.env.DATA_DIR || '/data', 'last-trades.json');
// Reconexión por atraso (bitácora 14/10 ~23:40 ARG): si en LAG_SECS segundos seguidos el dato más fresco de
// cada segundo llegó con ≥ LAG_MS de retraso y la segunda conexión (ws-probe) confirma que está al día, se
// reconecta esta (una conexión nueva arranca al día). Como mucho LAG_MAX_PER_HOUR por hora. WS_LAG_RECONNECT=off la apaga
const envNum = (v, d) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
const LAG_RECONNECT = process.env.WS_LAG_RECONNECT !== 'off';
const LAG_MS = envNum(process.env.WS_LAG_RECONNECT_MS, 1000);
const LAG_SECS = envNum(process.env.WS_LAG_RECONNECT_SECS, 3);
const LAG_MIN_MSGS = 3;          // mensajes con timestamp en el segundo para que cuente
const LAG_MAX_PER_HOUR = 6;
const PEER_FRESH_MS = 300;       // la segunda está al día si su dato más fresco del último segundo llegó con menos de esto
// Principal muda (bitácora 16/10 ~04:30 ARG): sin ningún mensaje de los tokens en SILENT_MS mientras la segunda recibió
// datos hace menos de PEER_LIVE_MS → reconectar (mismo interruptor y mismo tope por hora que la reconexión por atraso).
// El 16/10 a las 00:28 ARG la principal quedó 15 s muda con la segunda al día: el ask de UP siguió en $0.61 mientras el
// real estaba en $0.86-0.88, y A y B decidieron con ese precio. 0 lo apaga (queda el watchdog de 15 s)
const SILENT_MS = envNum(process.env.WS_SILENT_RECONNECT_MS, 2000);
const PEER_LIVE_MS = 500;
// Top viejo (bitácora 16/10 ~09:30 ARG): la segunda ve 3 s seguidos otro top de Sí o No con un dato del servidor al menos
// STALE_TOP_MS más nuevo que el de la principal → reconectar (mismo interruptor y mismo tope por hora que atraso y muda).
// El 16/10 de 08:55:00 a 08:57:31 ARG la principal llegó atrasada después del cambio de mercado (p99 1,8-2,4 s) pero con
// algunos mensajes al día, así que la reconexión por atraso tardó 2,5 min; el aviso "Sí distinto hace 3 s" salió a las
// 08:55:05 (dato de la principal 1,78 s más viejo) y a las 08:57:29 mostraba Sí $0.43/$0.44 contra $0.59/$0.60. 0 lo apaga
const STALE_TOP_MS = envNum(process.env.WS_STALE_TOP_RECONNECT_MS, 1000);

// Cargar trade map persistido (sobrevive reinicios)
function loadTradeMap() {
  try {
    if (fs.existsSync(TRADE_MAP_FILE)) {
      const data = JSON.parse(fs.readFileSync(TRADE_MAP_FILE, 'utf8'));
      const now = Date.now();
      const map = new Map();
      // Solo cargar trades de los últimos 5 minutos — más viejos no son útiles
      for (const [tokenId, trade] of Object.entries(data)) {
        if (now - trade.timestamp < 5 * 60 * 1000) {
          map.set(tokenId, trade);
        }
      }
      logger.debug(`[TRADE-MAP] Cargado desde disco: ${map.size} trades recientes`);
      return map;
    }
  } catch (e) {
    logger.warn(`[TRADE-MAP] Error al cargar: ${e.message}`);
  }
  return new Map();
}

// Guardar trade map en disco — throttled a 1 escritura cada 2s.
// Antes escribía sincrónicamente en CADA last_trade_price, bloqueando el
// event loop y contribuyendo a desconexiones 1013 "slow consumer".
// Además: se podan los trades de más de 5 min (el Map crecía con cada token de cada
// mercado) y se escribe con fs.promises (antes writeFileSync cada 2 s en el hot path).
const TRADE_MAP_MAX_AGE_MS = 5 * 60 * 1000;
let _lastTradeMapSave = 0;
let _tradeMapWriting = false;
function saveTradeMap(map) {
  const now = Date.now();
  if (now - _lastTradeMapSave < 2000 || _tradeMapWriting) return;
  _lastTradeMapSave = now;
  for (const [k, v] of map) if (!v?.timestamp || now - v.timestamp > TRADE_MAP_MAX_AGE_MS) map.delete(k);
  const obj = {};
  for (const [k, v] of map) obj[k] = v;
  _tradeMapWriting = true;
  fs.promises.writeFile(TRADE_MAP_FILE, JSON.stringify(obj))
    .catch(e => logger.warn(`[TRADE-MAP] Error al guardar: ${e.message}`)) // no crítico
    .finally(() => { _tradeMapWriting = false; });
}

class PolymarketWS {
  constructor() {
    this.ws = null;
    this._connected = false;
    this._intentionalClose = false;
    this._reconnectDelay = RECONNECT_MIN;
    this._reconnectTimer = null;
    this._pingInterval = null;
    this._connecting = false;

    this._yesTokenId = null;
    this._noTokenId = null;
    this._subscribedTokens = new Set();
    this._lastPriceByToken = new Map();   // precio combinado (para emitPair)
    this._marketPriceByToken = new Map(); // precio SOLO del canal market/best_bid_ask
    this._bestAskByToken = new Map();     // best_ask en tiempo real por tokenId — sin REST

    // LocalOrderBook: top of book por tokenId, actualizado en cada tick del WS
    // Estructura: tokenId -> { bestBid, bestAsk, bestBidSize, bestAskSize, updatedAt }
    this._topOfBook = new Map();
    this._lastBootstrapAttempt = new Map(); // rate-limit: no re-bootstrap si < 2s
    this._lastTradeByToken = loadTradeMap(); // último trade ejecutado por token — persiste reinicios

    // ─── Book depth state ─────────────────────────────────────────────────
    // Guardamos bid/ask depth por token para análisis de order flow.
    // Se actualiza con cada evento 'book' (snapshot) del WS.
    // Estructura: { bid: totalTokens, ask: totalTokens, bids: [{price,size}], asks: [{price,size}] }
    this._bookByToken = new Map();
    // Libro completo por token y lado: tokenId -> { bids: Map<precio,tamaño>, asks: Map }.
    // Se arma con el snapshot 'book' y se actualiza con los deltas de 'price_change'
    // (tamaño 0 borra el nivel). Antes los deltas se ignoraban y el top se armaba con
    // el primer nivel del array.
    this._levels = new Map();
    // Secuencia del feed (NEX, 14/12/2026, docs.polymarket.com/nex/market-feed-sequencing): cursor (epoch, seq) por
    // token. Un salto de seq o un epoch nuevo = se perdió una actualización → se descartan los deltas del token y se
    // pide su libro de nuevo (unsubscribe + subscribe en el mismo socket; si el libro no llega en 3 s, reconexión).
    // WS_SEQ=off lo apaga (los deltas se aplican como antes).
    this._seqOn = process.env.WS_SEQ !== 'off';
    this._cursor = new Map();       // tokenId -> { epoch, seq }
    this._resyncing = new Map();    // tokenId -> hora del pedido
    this._seqStats = { gaps: 0, epochs: 0, dups: 0, unseq: 0, resyncs: 0, resyncFail: 0, stale: 0, since: Date.now() };
    this._seqLogged = 0;
    // Watchdog de datos (antes solo se miraba el PONG): handshake sin 'book' en 5 s o
    // 15 s sin datos de los tokens actuales con el mercado abierto → reconectar
    this._lastDataAt = 0;
    this._handshakeAt = 0;
    this._gotBookSinceHandshake = false;
    this._marketEndTs = null;
    this._lastWatchdogReconnect = 0;
    this._dataWatchdog = null;
    this._crossedLogged = 0;

    // ─── Book Imbalance Movement Tracking ──────────────────────────────────
    // Track previous imbalance to calculate MOVEMENT (not absolute value)
    // Movement = current imbalance - previous imbalance
    // E.g., 0.70 -> 0.90 = +0.20 movement toward UP
    this._lastImbalance = null;
    this._lastImbalanceUpdate = 0;
    // Muestras del imbalance cada 1s (últimos 2 min) para medir cuánto se movió
    // el book en una ventana fija. Solo registro — no lo usa ningún filtro.
    this._imbSamples = [];
    this._imbSampler = null;

    this._priceCallback = null;
    this._resolvedCallback = null;
    this._lastResolvedAt = 0; // debounce
    this._lastPongAt = 0;
    this._msgCount = 0;
    // Tokens con los que se hizo el handshake inicial en el socket ACTUAL.
    // Polymarket solo acepta {type:'market'} como PRIMER mensaje de la conexión;
    // para cambiar de mercado sobre un socket abierto hay que reconectar.
    this._socketTokensKey = null;
    this._invalidOpLogged = 0;
    // Reconexión por atraso: retraso mínimo de cada segundo (balde en curso y el último cerrado)
    this._lagReconnect = { enabled: LAG_RECONNECT, ms: LAG_MS, secs: LAG_SECS, maxPerHour: LAG_MAX_PER_HOUR };
    this._lagCur = null; this._lagDone = null; this._lagRun = 0; this._lagLastMin = null; this._lagEvalSec = null;
    this._lagReconnects = []; this._lagPausedLogged = false;
  }

  onPrice(cb) { this._priceCallback = cb; }
  onResolved(cb) { this._resolvedCallback = cb; }
  // Segunda conexión de medición (src/ws-probe.js): recibe los tokens de cada subscribe, la hora de
  // llegada de cada evento y los cortes de esta conexión. Nunca cambia nada de esta conexión.
  setMirror(m) { this._mirror = m || null; }
  _toMirror(fn) { if (this._mirror) { try { fn(this._mirror); } catch (_) {} } }
  isConnected() { return this._connected; }

  // Devuelve el estado actual del book para un par YES/NO
  // Usado por signal-logger para grabar profundidad al momento de cada señal
  // Debug: ver estado interno del book
  debugBookState() {
    const keys = [...this._bookByToken.keys()];
    logger.info(`[BOOK-DEBUG] _bookByToken tiene ${keys.length} tokens: ${keys.map(k=>k.slice(0,8)).join(', ')}`);
    logger.info(`[BOOK-DEBUG] _yesTokenId=${this._yesTokenId?.slice(0,8)} _noTokenId=${this._noTokenId?.slice(0,8)}`);
    keys.forEach(k => {
      const b = this._bookByToken.get(k);
      logger.info(`[BOOK-DEBUG] token ${k.slice(0,8)}: bid=${b?.bid} ask=${b?.ask} updatedAt=${b?.updatedAt ? new Date(b.updatedAt).toISOString() : 'n/a'}`);
    });
  }

  // Actualiza el top of book con valores explícitos. Un lado sin precio válido queda en
  // null (antes conservaba el precio viejo con updatedAt fresco) y el tamaño solo se
  // hereda si el precio no cambió (antes arrastraba el tamaño del nivel viejo). Un top
  // cruzado (bid >= ask) se descarta.
  _setTopOfBook(tokenId, { bestBid, bestAsk, bestBidSize, bestAskSize }) {
    if (!tokenId) return false;
    const prev = this._topOfBook.get(tokenId) || {};
    const valid = (x) => x != null && !isNaN(x) && x > 0 && x <= 1;
    const ask = valid(bestAsk) ? bestAsk : null;
    const bid = valid(bestBid) ? bestBid : null;
    if (ask == null && bid == null) return false;
    if (ask != null && bid != null && bid >= ask) { this._logCrossed(tokenId, bid, ask); return false; }
    const lv = this._levels.get(tokenId);
    const sizeFor = (px, given, prevPx, prevSize, map) => {
      if (px == null) return null;
      if (given != null && !isNaN(given)) return given;
      if (map?.has(px)) return map.get(px);
      return px === prevPx ? (prevSize ?? null) : null;
    };
    this._topOfBook.set(tokenId, {
      bestBid: bid, bestAsk: ask,
      bestBidSize: sizeFor(bid, bestBidSize, prev.bestBid, prev.bestBidSize, lv?.bids),
      bestAskSize: sizeFor(ask, bestAskSize, prev.bestAsk, prev.bestAskSize, lv?.asks),
      updatedAt: Date.now(),
      topTs: this._msgTs ?? null, // hora del servidor del mensaje que lo fijó
    });
    if (ask != null) this._bestAskByToken.set(tokenId, ask);
    else this._bestAskByToken.delete(tokenId);
    return true;
  }

  _logCrossed(tokenId, bid, ask) {
    if (this._crossedLogged >= 20) return;
    this._crossedLogged++;
    logger.warn(`[POLY-WS] Libro cruzado descartado ${tokenId?.slice(0, 8)}: bid=${bid} >= ask=${ask}`);
  }

  // Top y profundidad desde el libro por niveles. override = best_bid/best_ask que manda
  // el server en price_change (si el libro local no coincide, manda el del server).
  _publishBook(tokenId, override = null) {
    const lv = this._levels.get(tokenId);
    if (!lv) return null;
    let bestBid = null, bestAsk = null;
    for (const p of lv.bids.keys()) if (bestBid == null || p > bestBid) bestBid = p;
    for (const p of lv.asks.keys()) if (bestAsk == null || p < bestAsk) bestAsk = p;
    if (override) {
      // Por minuto en [LOOP] (solo registro): book_override = veces que el top del server no coincidía con el
      // libro local; book_phantom = niveles locales mejores que el top del server (la profundidad del fill de
      // paper arranca en el top y no los cuenta, pero quedan en el libro local hasta el próximo snapshot)
      const ob = parseFloat(override.best_bid), oa = parseFloat(override.best_ask);
      if (ob > 0 && ob <= 1 && ob !== bestBid) {
        this._bookMismatch = (this._bookMismatch || 0) + 1;
        loopMonitor.count('book_override');
        let ph = 0; for (const p of lv.bids.keys()) if (p > ob) ph++;
        if (ph) loopMonitor.count('book_phantom', ph);
        bestBid = ob;
      }
      if (oa > 0 && oa <= 1 && oa !== bestAsk) {
        this._bookMismatch = (this._bookMismatch || 0) + 1;
        loopMonitor.count('book_override');
        let ph = 0; for (const p of lv.asks.keys()) if (p < oa) ph++;
        if (ph) loopMonitor.count('book_phantom', ph);
        bestAsk = oa;
      }
    }
    const ok = this._setTopOfBook(tokenId, {
      bestBid, bestAsk,
      bestBidSize: bestBid != null ? lv.bids.get(bestBid) ?? null : null,
      bestAskSize: bestAsk != null ? lv.asks.get(bestAsk) ?? null : null,
    });
    if (!ok) return null;
    const mid = (bestBid != null && bestAsk != null) ? (bestBid + bestAsk) / 2 : (bestAsk ?? bestBid);
    if (mid != null) this._lastPriceByToken.set(tokenId, mid);
    const sorted = (map, side) => [...map.entries()]
      .sort((a, b) => side === 'bid' ? b[0] - a[0] : a[0] - b[0])
      .map(([price, size]) => ({ price: String(price), size: String(size) }));
    const sum = (map) => { let t = 0; for (const v of map.values()) t += v; return t; };
    const prevBook = this._bookByToken.get(tokenId) || {};
    this._bookByToken.set(tokenId, {
      ...prevBook,
      bid: parseFloat(sum(lv.bids).toFixed(2)),
      ask: parseFloat(sum(lv.asks).toFixed(2)),
      bids: sorted(lv.bids, 'bid').slice(0, 5), // mejores 5, del mejor al peor
      asks: sorted(lv.asks, 'ask').slice(0, 5),
      bestBid, bestAsk,
      updatedAt: Date.now(),
    });
    return mid;
  }

  _markData(tokenId) {
    if (tokenId && this._subscribedTokens.has(tokenId)) this._lastDataAt = Date.now();
  }

  // Helper: encontrar el mejor precio de un array de niveles (puede venir desordenado)
  _bestFromLevels(levels, side) {
    if (!Array.isArray(levels) || !levels.length) return { price: null, size: null };
    const parseSize = (l) => parseFloat(l?.size ?? l?.amount ?? 0) || 0;
    let best = null, bestSize = null;
    for (const l of levels) {
      const p = parseFloat(l?.price);
      if (isNaN(p) || p <= 0 || p > 1) continue;
      if (best == null || (side === 'ask' && p < best) || (side === 'bid' && p > best)) {
        best = p; bestSize = parseSize(l);
      }
    }
    return { price: best, size: bestSize };
  }

  // Síncrono, 0 I/O — solo Map.get con fallback a _bookByToken
  // maxAge 3s: tolera huecos cortos sin usar datos viejos
  getBestAskForToken(tokenId, maxAgeMs = 3000) {
    if (!tokenId) return null;
    const row = this._topOfBook.get(tokenId);
    if (!row || row.bestAsk == null) return null;
    // Bootstrap tiene TTL más largo (8s) — WS no actualiza continuamente todos los tokens
    const ttl = row.fromBootstrap ? 8000 : maxAgeMs;
    if (Date.now() - row.updatedAt > ttl) return null;
    return row.bestAsk;
  }

  // Síncrono — tamaño disponible en el best ask
  getBestAskSize(tokenId, maxAgeMs = 3000) {
    const row = this._topOfBook.get(tokenId);
    if (!row || Date.now() - row.updatedAt > maxAgeMs) return null;
    return row.bestAskSize;
  }
  // Bootstrap del topOfBook desde REST — llamar UNA VEZ al suscribir el mercado
  async bootstrapTopOfBook(tokenId, clobClient) {
    if (!tokenId || !clobClient) return;
    // Rate-limit: no re-bootstrap si pasaron menos de 2s desde el último intento
    const lastAttempt = this._lastBootstrapAttempt.get(tokenId) || 0;
    if (Date.now() - lastAttempt < 2000) return;
    this._lastBootstrapAttempt.set(tokenId, Date.now());
    // Si ya tiene datos frescos del WS (no bootstrap), no hacer nada
    const existing = this._topOfBook.get(tokenId);
    if (existing && !existing.fromBootstrap && Date.now() - existing.updatedAt < 3000) return;
    try {
      const book = await clobClient.getOrderBook(tokenId);
      const asks = book?.asks || [];
      const bids = book?.bids || [];
      if (!asks.length && !bids.length) return;

      // Usar _bestFromLevels para encontrar el mejor ask real (no el primero del array)
      const { price: bestAsk } = this._bestFromLevels(asks, 'ask');
      const { price: bestBid } = this._bestFromLevels(bids, 'bid');

      if (bestAsk && bestAsk > 0) {
        // Si bid y ask disponibles, verificar que el ask sea razonable
        // Ask ≥ 0.95 cuando el bid está en 0.30-0.70 = orden residual, descartar
        if (bestBid && bestBid > 0.10 && bestBid < 0.90 && bestAsk >= 0.95) {
          logger.warn(`[POLY-WS] 🌱 Bootstrap token ${tokenId?.slice(0,12)}: ask=$${bestAsk.toFixed(2)} descartado (bid=$${bestBid.toFixed(2)}, spread absurdo)`);
          return;
        }
        this._topOfBook.set(tokenId, {
          bestBid: bestBid || null,
          bestAsk,
          bestBidSize: null,
          bestAskSize: null,
          updatedAt: Date.now(),
          fromBootstrap: true,
        });
        logger.info(`[POLY-WS] 🌱 Bootstrap token ${tokenId?.slice(0,12)}: ask=$${bestAsk.toFixed(2)} bid=$${bestBid?.toFixed(2) ?? '-'} (TTL=8s)`);
      }
    } catch (e) {
      logger.debug(`[POLY-WS] Bootstrap falló para ${tokenId?.slice(0,12)}: ${e.message}`);
    }
  }

  // Síncrono, 0 I/O — tamaño disponible en el best ask
  getBestAskSize(tokenId, maxAgeMs = 3000) {
    const row = this._topOfBook.get(tokenId);
    if (!row || Date.now() - row.updatedAt > maxAgeMs) return null;
    return row.bestAskSize;
  }

  // Síncrono — acciones en venta a precio <= limitPx (lo que una orden de compra con ese
  // límite podría tomar). Usa el libro por niveles; sin libro fresco, el tamaño del best ask
  // si está dentro del límite. null = sin dato.
  getAskSizeUpTo(tokenId, limitPx, maxAgeMs = 3000) {
    const row = this._topOfBook.get(tokenId);
    if (!row || Date.now() - row.updatedAt > maxAgeMs || row.bestAsk == null) return null;
    if (row.bestAsk > limitPx + 1e-9) return 0;
    const lv = this._levels.get(tokenId);
    if (!lv || !lv.asks.size) return row.bestAskSize ?? null;
    let total = 0;
    for (const [p, z] of lv.asks) if (p >= row.bestAsk - 1e-9 && p <= limitPx + 1e-9) total += z;
    return total;
  }

  // Precio promedio que pagaría una compra de `size` acciones con límite `limitPx`: en el
  // CLOB una orden límite cruza contra los asks publicados a su precio, no al límite.
  // Devuelve { vwap, filled } (filled = acciones que alcanzan hasta el límite) o null sin libro.
  getAskVwapUpTo(tokenId, limitPx, size, maxAgeMs = 3000) {
    const row = this._topOfBook.get(tokenId);
    if (!row || Date.now() - row.updatedAt > maxAgeMs || row.bestAsk == null) return null;
    if (row.bestAsk > limitPx + 1e-9) return { vwap: null, filled: 0 };
    const lv = this._levels.get(tokenId);
    const levels = lv && lv.asks.size
      ? [...lv.asks].filter(([p]) => p >= row.bestAsk - 1e-9 && p <= limitPx + 1e-9).sort((a, b) => a[0] - b[0])
      : [[row.bestAsk, row.bestAskSize ?? size]];
    let filled = 0, cost = 0;
    for (const [p, z] of levels) {
      const take = Math.min(z, size - filled);
      if (take <= 0) break;
      filled += take; cost += take * p;
    }
    return { vwap: filled > 0 ? cost / filled : null, filled };
  }

  // Profundidad real del libro — calcula VWAP y disponibilidad hasta N ticks
  // Usa los primeros 5 niveles del book snapshot para estimar el fill price real
  // Retorna: { bestAsk, availableAt1Tick, availableAt2Ticks, vwap, expectedSlippage }
  getDepthInfo(tokenId, sizeNeeded = 5) {
    const book = this._bookByToken.get(tokenId);
    if (!book?.asks?.length) return null;

    const asks = book.asks; // ya ordenados por _bestFromLevels al guardar
    let totalSize = 0;
    let totalCost = 0;
    let availableAt1Tick = 0;
    let availableAt2Ticks = 0;
    const bestAsk = this._topOfBook.get(tokenId)?.bestAsk;
    if (!bestAsk) return null;

    for (const level of asks) {
      const px = parseFloat(level.price);
      const sz = parseFloat(level.size || level.amount || 0);
      if (isNaN(px) || isNaN(sz) || px <= 0) continue;

      const ticksAboveBest = Math.round((px - bestAsk) / 0.01);
      if (ticksAboveBest <= 1) availableAt1Tick += sz;
      if (ticksAboveBest <= 2) availableAt2Ticks += sz;

      const fill = Math.min(sz, Math.max(0, sizeNeeded - totalSize));
      totalCost += fill * px;
      totalSize += fill;
      if (totalSize >= sizeNeeded) break;
    }

    const vwap = totalSize > 0 ? totalCost / totalSize : bestAsk;
    const expectedSlippage = vwap - bestAsk;

    return {
      bestAsk,
      availableAt1Tick: parseFloat(availableAt1Tick.toFixed(2)),
      availableAt2Ticks: parseFloat(availableAt2Ticks.toFixed(2)),
      vwap: parseFloat(vwap.toFixed(4)),
      expectedSlippage: parseFloat(expectedSlippage.toFixed(4)),
      fillable: totalSize >= sizeNeeded,
    };
  }

  // Retorna el último precio REAL de transacción para un tokenId
  // Usa _marketPriceByToken (canal market/best_bid_ask) que NO se sobreescribe
  // con el mid del book — así los snapshots t1/t2/t5 son precios reales
  getPriceForToken(tokenId) {
    if (!tokenId) return null;
    return this._marketPriceByToken.get(tokenId) ?? null;
  }

  // Retorna el último trade ejecutado para el par YES/NO
  // Incluye precio, tamaño y timestamp — indica convicción real del mercado
  // (distinto al book que solo muestra órdenes pendientes)
  getLastTradeSnapshot() {
    const yesId = this._yesTokenId;
    const noId  = this._noTokenId;
    if (!yesId && !noId) return null;

    let yesTrade = yesId ? this._lastTradeByToken.get(yesId) : null;
    let noTrade  = noId  ? this._lastTradeByToken.get(noId)  : null;

    // Fallback: si el mercado acaba de cambiar y todavía no llegaron trades
    // con los nuevos tokenIds, usar los trades más recientes del Map
    // (son del mercado anterior, expirarán en 30s pero son señal de actividad reciente)
    if (!yesTrade && !noTrade && this._lastTradeByToken.size > 0) {
      const now = Date.now();
      let latestEntry = null;
      for (const [, trade] of this._lastTradeByToken) {
        if (!latestEntry || trade.timestamp > latestEntry.timestamp) {
          latestEntry = trade;
        }
      }
      // Solo usar si tiene menos de 5 minutos de antigüedad (ventana amplia para el fallback entre mercados)
      if (latestEntry && (now - latestEntry.timestamp) < 5 * 60 * 1000) {
        logger.debug(`[POLY-WS] [TRADE SNAP] usando trade de mercado anterior (age=${now - latestEntry.timestamp}ms)`);
        // Calcular imbalance con todos los trades del Map (mercado anterior)
        let prevYesSize = 0, prevNoSize = 0;
        for (const [, trade] of this._lastTradeByToken) {
          if (now - trade.timestamp < 5 * 60 * 1000) {
            // No sabemos cuál es YES/NO del mercado actual — acumulamos todo
            if (trade.trade_side === 'BUY') prevYesSize += trade.size;
            else prevNoSize += trade.size;
          }
        }
        const prevTotal = prevYesSize + prevNoSize;
        const prevImbalance = prevTotal > 0 ? parseFloat(((prevYesSize - prevNoSize) / prevTotal).toFixed(3)) : null;
        return {
          latest_token:      'PREV',
          latest_trade_side: latestEntry.trade_side || null,
          latest_price:      parseFloat(latestEntry.price.toFixed(4)),
          latest_size:       parseFloat(latestEntry.size.toFixed(2)),
          latest_age_ms:     now - latestEntry.timestamp,
          yes_trade_size:    parseFloat(prevYesSize.toFixed(2)),
          no_trade_size:     parseFloat(prevNoSize.toFixed(2)),
          trade_imbalance:   prevImbalance,
        };
      }
      logger.debug(`[POLY-WS] [TRADE SNAP] null — map vacío (yesId=${yesId?.slice(0,8)} noId=${noId?.slice(0,8)} mapSize=${this._lastTradeByToken.size})`);
      return null;
    }

    if (!yesTrade && !noTrade) {
      logger.debug(`[POLY-WS] [TRADE SNAP] null — sin trades (yesId=${yesId?.slice(0,8)} noId=${noId?.slice(0,8)})`);
      return null;
    }

    // El trade más reciente entre YES y NO
    const isYesLatest = !noTrade || (yesTrade && yesTrade.timestamp >= noTrade.timestamp);
    const latestTrade = isYesLatest ? yesTrade : noTrade;
    const latestToken = isYesLatest ? 'YES' : 'NO';

    // El trade más grande en la ventana de 30s (para imbalance)
    const yesSize = yesTrade?.size || 0;
    const noSize  = noTrade?.size  || 0;
    const totalSize = yesSize + noSize;
    // Positivo = más volumen en YES, negativo = más volumen en NO
    const sideImbalance = totalSize > 0 ? (yesSize - noSize) / totalSize : 0;

    return {
      latest_token:      latestToken,                                    // YES o NO (qué token se tradeó)
      latest_trade_side: latestTrade.trade_side || null,                 // BUY o SELL (agressor del WS)
      latest_price:      parseFloat(latestTrade.price.toFixed(4)),
      latest_size:       parseFloat(latestTrade.size.toFixed(2)),
      latest_age_ms:     Date.now() - latestTrade.timestamp,
      yes_trade_size:    parseFloat(yesSize.toFixed(2)),
      no_trade_size:     parseFloat(noSize.toFixed(2)),
      // Positivo = más tokens YES ejecutados, negativo = más NO ejecutados
      trade_imbalance:   parseFloat(sideImbalance.toFixed(3)),
    };
  }

  // Imbalance instantáneo desde best_bid_ask — latencia <100ms vs snapshot 2-5s
  // Usa el precio del mejor bid de YES/NO como proxy del sentimiento del mercado
  // YES_bid alto = más compradores de YES = mercado yendo UP
  // Menos preciso que la profundidad pero MUCHO más rápido
  getInstantImbalance() {
    const imb = this._computeImbalance();
    if (imb == null) return null;

    // Track imbalance for movement calculation (now already declared at line 361)
    const now = Date.now();
    const timeSinceLastUpdate = now - this._lastImbalanceUpdate;
    // Only update if >1 second has passed (avoid noise from rapid updates)
    if (timeSinceLastUpdate > 1000) {
      this._lastImbalance = imb;
      this._lastImbalanceUpdate = now;
    }

    return imb;
  }

  // Cálculo puro del imbalance (sin tocar _lastImbalance)
  _computeImbalance() {
    const now = Date.now();
    const yesBook = this._topOfBook.get(this._yesTokenId);
    const noBook  = this._topOfBook.get(this._noTokenId);

    // Validar TTL: datos con más de 5 segundos son stale, retornar null para trigger fallback HTTP
    const STALE_MS = 5000;
    if (yesBook && (now - yesBook.updatedAt) > STALE_MS) {
      return null; // Force fallback to HTTP
    }
    if (noBook && (now - noBook.updatedAt) > STALE_MS) {
      return null; // Force fallback to HTTP
    }

    if (!yesBook?.bestBid && !noBook?.bestBid) return null;

    const yesBid = yesBook?.bestBid ?? null;
    const noBid  = noBook?.bestBid  ?? null;

    // Use binary market property: YES + NO = 1
    // If YES_bid = 0.70, then NO_bid ≈ 0.30 (not 0.50)
    let calcYesBid = yesBid;
    let calcNoBid = noBid;

    if (yesBid != null && noBid == null) {
      calcNoBid = 1 - yesBid; // Binary market constraint
    } else if (noBid != null && yesBid == null) {
      calcYesBid = 1 - noBid; // Binary market constraint
    } else if (yesBid == null || noBid == null) {
      return null; // Need at least one valid bid
    }

    // Imbalance = (YES_bid - NO_bid) / (YES_bid + NO_bid)
    const total = calcYesBid + calcNoBid;
    if (total <= 0) return null;
    return parseFloat(((calcYesBid - calcNoBid) / total).toFixed(3));
  }

  // Desbalance de PROFUNDIDAD del libro (el filtro original del 10/08, commit 4af8d6c2): acciones ofrecidas
  // para comprar YES contra las ofrecidas para comprar NO. imb = todo el libro; imb5 = solo los niveles a
  // ≤ 5¢ del mejor bid de cada lado. +1 = toda la compra en YES. null si falta el libro de un token o tiene
  // más de maxAgeMs (sin muestras viejas del mercado anterior). Solo registro: no decide nada.
  getDepthImbalance(maxAgeMs = 5000) {
    const now = Date.now();
    const side = tok => {
      const lv = this._levels?.get(tok), meta = this._bookByToken.get(tok);
      if (!lv || !meta || now - (meta.updatedAt || 0) > maxAgeMs) return null;
      return bidDepth([...lv.bids]);
    };
    const y = side(this._yesTokenId), n = side(this._noTokenId);
    return depthImbalance(y, n);
  }

  // Muestrea el imbalance cada segundo; las muestras llevan el par de tokens
  // para no comparar contra el mercado anterior.
  startImbalanceSampler(everyMs = 1000) {
    if (this._imbSampler) return;
    this._imbSampler = setInterval(() => {
      const imb = this._computeImbalance();
      if (imb == null) return;
      const now = Date.now();
      this._imbSamples.push({ ts: now, imb, key: `${this._yesTokenId}|${this._noTokenId}` });
      while (this._imbSamples.length && now - this._imbSamples[0].ts > 120000) this._imbSamples.shift();
    }, everyMs);
    this._imbSampler.unref?.();
  }

  // Cambio del imbalance en los últimos windowMs (positivo = hacia UP).
  // null si no hay muestra de ese momento para el mercado actual.
  getImbalanceChange(windowMs) {
    const current = this._computeImbalance();
    if (current == null) return null;
    const key = `${this._yesTokenId}|${this._noTokenId}`;
    const target = Date.now() - windowMs;
    let ref = null;
    for (const s of this._imbSamples) {
      if (s.ts > target) break;
      if (s.key === key) ref = s;
    }
    if (!ref || target - ref.ts > 5000) return null;
    return parseFloat((current - ref.imb).toFixed(3));
  }

  // Get book imbalance MOVEMENT (change since last update)
  // Returns: movement value (positive = movement toward UP, negative = DOWN)
  // Or null if not enough history
  // Cambio en los últimos BOOK_FILTER_MOVEMENT_WINDOW_MS (default 30s), de las
  // muestras de startImbalanceSampler. Antes comparaba contra la llamada
  // anterior, pero getInstantImbalance() pisaba esa referencia antes de restar
  // y con llamadas separadas por más de 1s el resultado era siempre 0.
  getInstantImbalanceMovement() {
    const windowMs = parseInt(process.env.BOOK_FILTER_MOVEMENT_WINDOW_MS || '30000');
    return this.getImbalanceChange(windowMs);
  }

  async connect() {
    return new Promise((resolve, reject) => {
      this._intentionalClose = false;
      this._connectOnce({ resolve, reject, isInitial: true });
    });
  }

  _connectOnce({ resolve, reject, isInitial } = {}) {
    if (this._intentionalClose) return;
    if (this._connecting) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      if (resolve) resolve();
      return;
    }

    this._connecting = true;
    this._clearPing();
    this._teardownSocket();
    this._socketTokensKey = null; // socket nuevo → sin handshake todavía

    logger.info(`Conectando a ${WS_URL}...`);
    let settled = false;
    let ws;
    try {
      // maxPayload: limitar tamaño de mensajes para evitar slow consumer
      // perMessageDeflate: compresión para reducir el volumen de datos
      ws = new WebSocket(WS_URL, {
        maxPayload: 10 * 1024 * 1024, // 10MB max
        perMessageDeflate: true,
      });
    } catch (err) {
      this._connecting = false;
      logger.error(`No se pudo crear WS: ${err.message}`);
      if (isInitial && reject) reject(err);
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.on('open', () => {
      this._connecting = false;
      this._connected = true;
      this._reconnectDelay = RECONNECT_MIN;
      this._lastPongAt = Date.now();
      logger.info('✅ Polymarket WS conectado');
      // Una vez por proceso: si el servidor aceptó permessage-deflate, la descompresión corre
      // en el threadpool de libuv (hipótesis de los cortes 1013, ver bitácora 08/10)
      if (!this._extLogged) {
        this._extLogged = true;
        logger.info(`[POLY-WS] extensiones del socket: ${ws.extensions || 'ninguna'}`);
      }

      if (this._yesTokenId && this._noTokenId) {
        this._sendSubscribe([this._yesTokenId, this._noTokenId]);
      } else if (this._subscribedTokens.size > 0) {
        this._sendSubscribe([...this._subscribedTokens]);
      }
      this._startPing();
      this._startDataWatchdog();
      if (!settled && resolve) { settled = true; resolve(); }
    });

    ws.on('message', (data) => {
      const raw = data.toString();
      if (raw === 'PONG' || raw === 'pong') {
        this._lastPongAt = Date.now();
        return;
      }
      // Polymarket a veces responde texto plano a ops inválidas
      if (raw === 'INVALID OPERATION' || raw.startsWith('INVALID')) {
        // Antes era silencioso y escondía que la re-suscripción de mercado fallaba.
        // Loguear (con límite) para que cualquier rechazo del server sea visible.
        if (this._invalidOpLogged < 5) {
          this._invalidOpLogged++;
          logger.warn(`[POLY-WS] Server respondió "${raw.slice(0, 60)}" — mensaje rechazado, reconectando`);
        }
        // El socket queda sin suscripción válida: reconectar con handshake nuevo
        this._watchdogReconnect('INVALID OPERATION');
        return;
      }
      // setImmediate cede el event loop — evita slow consumer (code=1013)
      loopMonitor.count('poly_msgs');
      loopMonitor.count('poly_kb', raw.length / 1024);
      const at = Date.now(); // llegada (para comparar con la segunda conexión de medición)
      setImmediate(() => {
        let events = null;
        try {
          loopMonitor.time('poly_msg', () => {
            const parsed = JSON.parse(raw);
            events = Array.isArray(parsed) ? parsed : [parsed];
            this._msgArrivedAt = at; // el retraso para reconectar se mide a la llegada, como en la segunda
            try { for (const msg of events) this._handleMessage(msg); } finally { this._msgArrivedAt = null; }
          });
        } catch (e) {
          if (raw && raw.length < 120) {
            logger.warn(`Parse error: ${e.message} | raw: ${raw.slice(0, 80)}`);
          }
        }
        if (events && this._mirror) loopMonitor.time('ws2', () => this._toMirror(m => m.mainEvents(events, at)));
      });
    });

    ws.on('error', (err) => {
      this._connected = false;
      logger.error(`WS error: ${err.message}`);
      if (!settled && isInitial && reject) {
        settled = true;
        reject(err);
      }
    });

    ws.on('close', (code, reason) => {
      this._connecting = false;
      const was = this._connected;
      this._connected = false;
      this._clearPing();
      if (was) logger.warn(`Desconectado (code=${code}${reason ? ` ${reason}` : ''})`);
      // Estado del event loop en el minuto del corte — para saber qué lo trabó
      if (code === 1013) loopMonitor.log(`corte 1013 | ${loopMonitor.snapshot().text}`);
      if (was) this._toMirror(m => m.mainClose(code));
      if (!settled && isInitial && reject) {
        settled = true;
        reject(new Error(`WS closed before open (code=${code})`));
      }
      if (!this._intentionalClose) this._scheduleReconnect();
    });
  }

  _scheduleReconnect() {
    if (this._intentionalClose) return;
    if (this._reconnectTimer) return;
    const delay = this._reconnectDelay;
    logger.warn(`Reconectando en ${delay}ms...`);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._reconnectDelay = Math.min(this._reconnectDelay * 2, RECONNECT_MAX);
      this._connectOnce({ isInitial: false });
    }, delay);
  }

  _startDataWatchdog() {
    if (this._dataWatchdog) return;
    if (this._seqOn && !this._seqTimer) {
      this._seqTimer = setInterval(() => logger.info(this.seqSummary(true)), 60 * 60 * 1000);
      if (this._seqTimer.unref) this._seqTimer.unref();
    }
    this._dataWatchdog = setInterval(() => {
      if (!this._connected || !this._socketTokensKey || this._intentionalClose) return;
      const now = Date.now();
      if (this._marketEndTs && now >= this._marketEndTs) return; // mercado cerrado
      if (!this._gotBookSinceHandshake && now - this._handshakeAt > 5000) {
        this._watchdogReconnect(`sin 'book' ${Math.round((now - this._handshakeAt) / 1000)} s después del handshake`);
      } else if (now - this._lastDataAt > 15000) {
        this._watchdogReconnect(`sin datos de los tokens hace ${Math.round((now - this._lastDataAt) / 1000)} s`);
      } else {
        try { if (!this._silentCheck(now)) this._lagCheck(now); } catch (_) {} // una falla de estos controles nunca corta el watchdog
      }
    }, 1000);
    this._dataWatchdog.unref?.();
  }

  // Retraso de entrega por segundo: guarda el mínimo (el dato más fresco) y cuántos mensajes llegaron
  _noteLag(at, lag) {
    if (!Number.isFinite(lag)) return;
    const sec = Math.floor(at / 1000);
    const c = this._lagCur;
    if (!c || c.sec !== sec) {
      if (c) this._lagDone = c;
      this._lagCur = { sec, min: lag, n: 1 };
    } else {
      if (lag < c.min) c.min = lag;
      c.n++;
    }
  }

  // Una vez por segundo (watchdog): ¿el último segundo cerrado vino atrasado? Con LAG_SECS seguidos y la
  // segunda al día, reconecta. Un segundo sin mensajes o con pocos corta la racha (no se sabe el retraso)
  _lagCheck(now) {
    const L = this._lagReconnect;
    if (!L.enabled) return;
    const prev = Math.floor(now / 1000) - 1;
    let b = null;
    if (this._lagCur && this._lagCur.sec === prev) b = this._lagCur;
    else if (this._lagDone && this._lagDone.sec === prev) b = this._lagDone;
    if (this._lagEvalSec === prev) return; // ese segundo ya se evaluó
    this._lagEvalSec = prev;
    if (!b || b.n < LAG_MIN_MSGS || b.min < L.ms) { this._lagRun = 0; return; }
    this._lagRun++; this._lagLastMin = b.min;
    if (this._lagRun < L.secs) return;
    const peer = this._mirror && typeof this._mirror.freshness === 'function' ? this._mirror.freshness() : null;
    if (!peer || !peer.live || peer.lastDataAgo == null || peer.lastDataAgo >= 2000 || peer.minLag == null || peer.minLag >= PEER_FRESH_MS) return;
    if (!this._lagBudget(now)) return;
    const run = this._lagRun;
    this._lagRun = 0;
    if (this._watchdogReconnect(`atrasada: ${run} s seguidos con el dato más fresco de cada segundo llegando con ≥ ${L.ms} ms (último ${Math.round(b.min)} ms) y la segunda al día (${Math.round(peer.minLag)} ms)`)) {
      this._lagReconnects.push(now);
    }
  }

  // Principal muda con la segunda recibiendo datos (ver SILENT_MS): reconecta y devuelve true
  _silentCheck(now) {
    const L = this._lagReconnect;
    if (!L.enabled || !SILENT_MS || !this._gotBookSinceHandshake) return false;
    const quiet = now - this._lastDataAt;
    if (quiet < SILENT_MS) return false;
    const peer = this._mirror && typeof this._mirror.freshness === 'function' ? this._mirror.freshness() : null;
    if (!peer || !peer.live || peer.lastDataAgo == null || peer.lastDataAgo >= PEER_LIVE_MS) return false;
    if (!this._lagBudget(now)) return false;
    if (this._watchdogReconnect(`muda: ${quiet} ms sin datos de los tokens y la segunda recibió datos hace ${Math.round(peer.lastDataAgo)} ms`)) {
      this._lagReconnects.push(now);
      return true;
    }
    return false;
  }

  // Aviso de la segunda (ws-probe, _compareTops): top distinto 3 s o más con el dato de esta más viejo (ver STALE_TOP_MS).
  // info = { side, main, peer, mainAge, peerAge, gap (ms entre los timestamps del servidor) }. Reconecta y devuelve true
  onStaleTop(info, now = Date.now()) {
    const L = this._lagReconnect;
    if (!L.enabled || !STALE_TOP_MS || !this._gotBookSinceHandshake || !info || !(info.gap >= STALE_TOP_MS)) return false;
    if (!this._lagBudget(now)) return false;
    if (this._watchdogReconnect(`top viejo: ${info.side} ${info.main} con un dato del servidor de hace ${Math.round(info.mainAge)} ms y la segunda ${info.peer} de hace ${Math.round(info.peerAge)} ms, 3 s seguidos`)) {
      this._lagReconnects.push(now);
      return true;
    }
    return false;
  }

  // Tope por hora de las reconexiones por atraso, principal muda o top viejo (devuelve si queda lugar)
  _lagBudget(now) {
    const L = this._lagReconnect;
    while (this._lagReconnects.length && now - this._lagReconnects[0] > 3600000) this._lagReconnects.shift();
    if (this._lagReconnects.length >= L.maxPerHour) {
      if (!this._lagPausedLogged) {
        this._lagPausedLogged = true;
        logger.warn(`[POLY-WS] [WATCHDOG] reconexión por atraso en pausa: ya hubo ${this._lagReconnects.length} en la última hora`);
      }
      return false;
    }
    this._lagPausedLogged = false;
    return true;
  }

  // ms desde la última reconexión del watchdog (null si nunca hubo): el WS estuvo sin datos hace poco
  msSinceWatchdog(now = Date.now()) { return this._lastWatchdogReconnect ? now - this._lastWatchdogReconnect : null; }

  // Edad del top de un token en la principal (ms desde el último mensaje que lo fijó; null sin top)
  getTopAge(tokenId) {
    const r = this._topOfBook.get(tokenId);
    return r ? Date.now() - r.updatedAt : null;
  }

  // Reconexión por watchdog, como mucho una cada 10 s (devuelve si reconectó)
  _watchdogReconnect(reason) {
    const now = Date.now();
    if (now - this._lastWatchdogReconnect < 10000) return false;
    this._lastWatchdogReconnect = now;
    logger.warn(`[POLY-WS] [WATCHDOG] ${reason} — reconectando`);
    try { this.onWatchdog?.(now, reason); } catch (_) { /* observador (src/ws-stale.js): nunca frena al WS */ }
    this._handshakeAt = now; this._lastDataAt = now; this._gotBookSinceHandshake = false;
    this._lagRun = 0; this._lagCur = null; this._lagDone = null;
    this._forceReconnect();
    return true;
  }

  _startPing() {
    this._clearPing();
    this._pingInterval = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      try { this.ws.send('PING'); } catch (_) {}
      if (this._lastPongAt && Date.now() - this._lastPongAt > PING_MS * 3) {
        logger.warn('Sin PONG en 30s — forzando reconexión');
        try { this.ws.terminate(); } catch (_) {}
      }
    }, PING_MS);
  }

  _clearPing() {
    if (this._pingInterval) {
      clearInterval(this._pingInterval);
      this._pingInterval = null;
    }
  }

  _teardownSocket() {
    if (!this.ws) return;
    try {
      this.ws.removeAllListeners();
      if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
        this.ws.close();
      }
    } catch (_) {}
    this.ws = null;
  }

  // endTs (opcional): cierre del mercado, para que el watchdog no reconecte cuando el
  // mercado ya cerró y el server deja de mandar datos
  subscribe(yesTokenId, noTokenId, endTs = null) {
    const same = this._yesTokenId === yesTokenId && this._noTokenId === noTokenId;
    if (endTs) this._marketEndTs = endTs;
    this._yesTokenId = yesTokenId || null;
    this._noTokenId = noTokenId || null;
    this._subscribedTokens.clear();
    [yesTokenId, noTokenId].filter(Boolean).forEach(t => this._subscribedTokens.add(t));
    // Solo limpiar precios y book cuando cambia el mercado (nuevos tokenIds)
    // No limpiar en reconexiones al mismo mercado — el book sigue siendo válido
    if (!same) {
      this._lastPriceByToken.clear();
      this._marketPriceByToken.clear();
      this._bookByToken.clear();
      this._levels.clear();
      this._topOfBook.clear();
      this._bestAskByToken.clear();
      // NO limpiar _lastTradeByToken — los trades del mercado anterior
      // expiran solos (ventana de 30s). Limpiarlos aquí deja en null las
      // primeras señales del mercado nuevo, que son las más valiosas.
    }

    if (yesTokenId && noTokenId) this._toMirror(m => m.mainSubscribe(yesTokenId, noTokenId, endTs));

    if (this._connected && yesTokenId && noTokenId) {
      const newKey = `${yesTokenId}|${noTokenId}`;
      if (this._socketTokensKey === newKey) return; // ya suscripto en este socket
      if (this._socketTokensKey === null) {
        // Socket sin handshake todavía — el primer mensaje {type:'market'} es válido
        this._sendSubscribe([yesTokenId, noTokenId]);
        logger.info(`Suscrito a 2 tokens`);
      } else {
        // Socket ya tiene handshake con el mercado anterior. Re-enviar {type:'market'}
        // es rechazado por Polymarket → el bot quedaba ciego ~100s hasta que el server
        // cerraba con "1000 all subscribed assets resolved". Reconectar con handshake nuevo.
        logger.info(`Mercado nuevo — reconectando WS para suscribir tokens nuevos`);
        this._forceReconnect();
      }
    }
  }

  _forceReconnect() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._clearPing();
    this._teardownSocket();   // remueve listeners → no dispara el handler de 'close'
    this._connected = false;
    this._connecting = false;
    this._reconnectDelay = RECONNECT_MIN;
    this._connectOnce({ isInitial: false }); // en 'open' manda handshake con _yesTokenId/_noTokenId
  }

  /**
   * Solo limpia estado local de tokens. NO limpia el book — puede haber
   * una reconexión inminente al mismo mercado y los datos siguen siendo válidos.
   */
  unsubscribeAll() {
    this._yesTokenId = null;
    this._noTokenId = null;
    this._subscribedTokens.clear();
    this._lastPriceByToken.clear();
    this._marketPriceByToken.clear();
    this._bookByToken.clear();
    this._levels.clear();
    this._topOfBook.clear();
    this._bestAskByToken.clear();
    this._lastBootstrapAttempt.clear();
    this._marketEndTs = null;
    // NO limpiar _lastTradeByToken — igual que en subscribe(),
    // los trades expiran solos en 30s. Limpiarlos acá deja en null
    // las señales del mercado siguiente.
  }

  _sendSubscribe(tokenIds) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (!tokenIds?.length) return;
    try {
      // Handshake del canal "market" — debe ser el PRIMER mensaje del socket.
      // Entrega book (snapshot con bids/asks), price_change, last_trade_price
      // y, con custom_feature_enabled, best_bid_ask y market_resolved.
      // (Se eliminó el segundo mensaje {type:'book'}: no es un canal válido
      //  y el server lo rechazaba; los eventos 'book' ya llegan por este canal.)
      this.ws.send(JSON.stringify({
        assets_ids: tokenIds,
        type: 'market',
        custom_feature_enabled: true,
      }));
      this._socketTokensKey = tokenIds.join('|');
      this._cursor.clear(); this._resyncing.clear(); // reconexión: libros y cursores nuevos
      this._handshakeAt = Date.now();
      this._lastDataAt = this._handshakeAt;
      this._gotBookSinceHandshake = false;
    } catch (e) {
      logger.error(`Error subscribe: ${e.message}`);
    }
  }

  _emitResolved(winner) {
    const now = Date.now();
    // Debounce 15s — evita storm de YES/NO alternados
    if (now - this._lastResolvedAt < 15000) return;
    this._lastResolvedAt = now;
    logger.info(`Mercado resuelto via WS: ${winner}`);
    if (this._resolvedCallback) this._resolvedCallback(winner);
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    const type = msg.event_type || msg.type || '';
    if (!type || type === 'heartbeat' || type === 'subscribed') return;
    this._msgCount += 1;
    // Retraso de entrega: hora local − timestamp del servidor (ms), en los eventos que lo traen
    const ts = Number(msg.timestamp);
    if (ts > 1e12) {
      const now = Date.now();
      this._lastLagMs = now - ts; this._lastLagAt = now;
      loopMonitor.observeWsLag(now - ts);
      // Para reconectar por atraso: a la llegada (sin la espera del event loop, que no se arregla reconectando);
      // el snapshot book no cuenta, puede traer la hora del último cambio del libro
      if (type !== 'book') { const arr = this._msgArrivedAt || now; this._noteLag(arr, arr - ts); }
    }
    this._msgTs = ts > 1e12 ? ts : null; // hora del servidor del mensaje en curso (topTs del top que fije)

    if (type === 'book') {
      this._onBook(msg);
      return;
    }
    if (type === 'price_change') {
      this._onPriceChange(msg);
      return;
    }
    if (type === 'best_bid_ask') {
      this._onBestBidAsk(msg);
      return;
    }
    if (type === 'last_trade_price') {
      // RAW LOG — diagnóstico temporal para ver qué campos manda Polymarket
      // Remover cuando se confirmen los campos correctos
      if (this._rawTradeLogCount === undefined) this._rawTradeLogCount = 0;
      if (this._rawTradeLogCount < 10) {
        logger.debug(`[POLY-WS] [RAW last_trade_price] ${JSON.stringify(msg)}`);
        this._rawTradeLogCount++;
      }

      const price = parseFloat(msg.price);
      const size  = parseFloat(msg.size || msg.amount || 0);
      const tokenId = msg.asset_id;
      this._markData(tokenId);
      // Cada trade al registro del mercado (shadow: flujo de compras/ventas del que toma, 21/12); solo medición
      if (typeof this.onTrade === 'function' && tokenId && price > 0 && size > 0) {
        try { this.onTrade({ tokenId, price, size, side: msg.side || null, ts: Number(msg.timestamp) > 1e12 ? Number(msg.timestamp) : Date.now() }); } catch (_) {}
      }

      if (!isNaN(price) && price > 0 && tokenId) {
        // Actualizar precio con el último trade ejecutado
        this._lastPriceByToken.set(tokenId, price);
        this._marketPriceByToken.set(tokenId, price);

        // Guardar el último trade grande para análisis de order flow
        // Un trade ejecutado de tamaño significativo indica convicción real
        // (distinto al book que solo muestra intención)
        if (!isNaN(size) && size > 0) {
          const existing = this._lastTradeByToken.get(tokenId);
          const now = Date.now();
          const isYes = tokenId === this._yesTokenId;
          const isNo  = tokenId === this._noTokenId;

          // Siempre guardar el trade más reciente.
          // También actualizar el peak size si este trade es más grande dentro de los últimos 30s.
          const peakSize = (existing && existing.timestamp >= now - 30000)
            ? Math.max(existing.peak_size || existing.size, size)
            : size;

          this._lastTradeByToken.set(tokenId, {
            price,
            size,
            peak_size:  peakSize,
            trade_side: msg.side || null,
            timestamp:  now,
          });
          saveTradeMap(this._lastTradeByToken);

          if (isYes || isNo) {
            logger.debug(`[POLY-WS] [TRADE SAVED] ${isYes ? 'YES' : 'NO'} side=${msg.side} price=${price} size=${size} peak=${peakSize}`);
          }
        } else {
          // size llegó como 0 o NaN — loggear para detectar si hay eventos sin size
          if (this._rawTradeLogCount <= 10) {
            logger.info(`[POLY-WS] [TRADE NO-SIZE] asset=${tokenId?.slice(0,8)} price=${msg.price} size_raw=${msg.size}`);
          }
        }

        this._emitPair();
      }
      return;
    }
    if (type === 'market_resolved') {
      // Única fuente confiable de resolución por WS
      let winner = null;
      if (msg.winning_asset_id) {
        if (msg.winning_asset_id === this._yesTokenId) winner = 'YES';
        else if (msg.winning_asset_id === this._noTokenId) winner = 'NO';
      }
      if (!winner && msg.outcome) {
        const o = String(msg.outcome).toUpperCase();
        if (o.includes('YES') || o === 'UP') winner = 'YES';
        if (o.includes('NO') || o === 'DOWN') winner = 'NO';
      }
      if (winner) this._emitResolved(winner);
      return;
    }
  }

  _onBook(msg) {
    const tokenId = msg.asset_id;
    if (!tokenId) return;
    if (this._seqOn) {
      const cur = this._cursor.get(tokenId);
      if (msg.epoch) {
        const seq = Number(msg.seq);
        // Mismo epoch y seq más bajo: es un libro viejo, se ignora
        if (cur && cur.epoch === msg.epoch && Number.isFinite(seq) && seq < cur.seq) { this._seqStats.stale++; return; }
        this._cursor.set(tokenId, { epoch: String(msg.epoch), seq: Number.isFinite(seq) ? seq : 0 });
      } else {
        this._cursor.set(tokenId, { epoch: '', seq: 0 }); // snapshot sin secuencia (caché del subscribe)
      }
      this._resyncing.delete(tokenId);
    }
    // Snapshot: reemplaza el libro de este token
    const lv = { bids: new Map(), asks: new Map() };
    for (const l of msg.bids || []) { const p = parseFloat(l?.price), z = _parseSize(l); if (p > 0 && p <= 1 && z > 0) lv.bids.set(p, z); }
    for (const l of msg.asks || []) { const p = parseFloat(l?.price), z = _parseSize(l); if (p > 0 && p <= 1 && z > 0) lv.asks.set(p, z); }
    const hadDepth = this._bookByToken.has(tokenId);
    this._levels.set(tokenId, lv);
    this._markData(tokenId);
    if (this._subscribedTokens.has(tokenId)) this._gotBookSinceHandshake = true;
    this._publishBook(tokenId);

    // Loguear solo la primera vez que recibimos depth real para este token
    const b = this._bookByToken.get(tokenId);
    if (!hadDepth && b && (b.bid > 0 || b.ask > 0)) {
      const isYes = tokenId === this._yesTokenId;
      logger.info(`[POLY-WS] 📊 Book depth ${isYes ? 'YES' : 'NO'}: bid=${b.bid.toFixed(0)} ask=${b.ask.toFixed(0)} tokens`);
    }

    this._emitPair();
  }

  // true = aplicar el delta. Reglas de docs.polymarket.com/nex/market-feed-sequencing
  _seqAccept(tokenId, ch) {
    if (this._resyncing.has(tokenId)) return false;
    const cur = this._cursor.get(tokenId);
    if (!cur) return true; // libro previo a esta versión del cliente: como antes
    const S = this._seqStats;
    if (!ch.epoch) {
      if (cur.epoch === '') return true;
      S.unseq++; this._seqResync(tokenId, 'delta sin secuencia con el cursor secuenciado'); return false;
    }
    const seq = Number(ch.seq);
    if (!Number.isFinite(seq)) return true;
    if (cur.epoch === '') { this._cursor.set(tokenId, { epoch: String(ch.epoch), seq }); return true; }
    if (cur.epoch !== String(ch.epoch)) { S.epochs++; this._seqResync(tokenId, `epoch nuevo (${String(ch.epoch).slice(0, 8)})`); return false; }
    if (seq <= cur.seq) { S.dups++; return false; }
    if (seq === cur.seq + 1) { cur.seq = seq; return true; }
    S.gaps++; this._seqResync(tokenId, `salto de seq ${cur.seq} → ${seq}`); return false;
  }

  _seqResync(tokenId, why) {
    const S = this._seqStats, now = Date.now();
    this._resyncing.set(tokenId, now);
    this._levels.delete(tokenId); // el libro local ya no es confiable; hasta el book nuevo, top del server
    S.resyncs++;
    if (this._seqLogged < 20) { this._seqLogged++; logger.warn(`[SEQ] ${tokenId === this._yesTokenId ? 'Sí' : tokenId === this._noTokenId ? 'No' : 'token'}: ${why} — pido el libro de nuevo`); }
    try {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ assets_ids: [tokenId], operation: 'unsubscribe' }));
        this.ws.send(JSON.stringify({ assets_ids: [tokenId], operation: 'subscribe', custom_feature_enabled: true }));
      }
    } catch (_) { /* el timeout de abajo reconecta */ }
    const t = setTimeout(() => {
      if (this._resyncing.get(tokenId) !== now) return; // ya llegó el libro (o hubo otro pedido)
      S.resyncFail++;
      if (this._seqLogged < 20) { this._seqLogged++; logger.warn(`[SEQ] el libro no llegó en 3 s — reconectando`); }
      this._forceReconnect();
    }, 3000);
    if (t.unref) t.unref();
  }

  // Resumen de la secuencia (para el log y el informe por hora); reset=true arranca otro período
  seqSummary(reset = false) {
    const S = this._seqStats;
    const txt = `[SEQ] desde ${new Date(S.since).toISOString().slice(11, 16)} UTC: saltos ${S.gaps}, epoch nuevo ${S.epochs}, duplicados ${S.dups}, sin secuencia ${S.unseq}, libros viejos ${S.stale}, pedidos de libro ${S.resyncs} (sin respuesta ${S.resyncFail})`;
    if (reset) { this._seqStats = { gaps: 0, epochs: 0, dups: 0, unseq: 0, resyncs: 0, resyncFail: 0, stale: 0, since: Date.now() }; this._seqLogged = 0; }
    return txt;
  }

  _onPriceChange(msg) {
    const changes = msg.price_changes;
    if (!Array.isArray(changes)) return;
    const touched = new Map(); // tokenId -> último cambio (trae best_bid/best_ask del server)
    for (const ch of changes) {
      const tokenId = ch.asset_id;
      if (!tokenId) continue;
      this._markData(tokenId);
      let lv = this._levels.get(tokenId);
      const p = parseFloat(ch.price), z = parseFloat(ch.size);
      const side = String(ch.side || '').toUpperCase();
      // Secuencia: si el delta no se puede aplicar (salto, epoch nuevo, en resync) no toca los niveles; el top del
      // server (best_bid/best_ask del mismo delta) se usa igual, como cuando no hay libro
      if (lv && this._seqOn && !this._seqAccept(tokenId, ch)) lv = null;
      if (lv && p > 0 && p <= 1 && !isNaN(z) && (side === 'BUY' || side === 'SELL')) {
        const map = side === 'BUY' ? lv.bids : lv.asks;
        if (z > 0) map.set(p, z); else map.delete(p); // tamaño 0 borra el nivel
        touched.set(tokenId, ch);
        continue;
      }
      // Sin snapshot todavía: usar el top que manda el server
      const bid = parseFloat(ch.best_bid), ask = parseFloat(ch.best_ask);
      let mid = null;
      if (!isNaN(bid) && !isNaN(ask) && bid > 0 && ask > 0) {
        if (this._setTopOfBook(tokenId, { bestBid: bid, bestAsk: ask })) mid = (bid + ask) / 2;
      } else if (p > 0) mid = p;
      if (mid != null) {
        this._lastPriceByToken.set(tokenId, mid);
        this._marketPriceByToken.set(tokenId, mid);
      }
    }
    for (const [tokenId, ch] of touched) {
      const mid = this._publishBook(tokenId, ch);
      // Precio de mercado (snapshots t1/t2/t5)
      if (mid != null) this._marketPriceByToken.set(tokenId, mid);
    }
    this._emitPair();
  }

  _onBestBidAsk(msg) {
    const tokenId = msg.asset_id;
    if (!tokenId) return;
    this._markData(tokenId);
    const bid = parseFloat(msg.best_bid);
    const ask = parseFloat(msg.best_ask);
    if (isNaN(bid) || isNaN(ask)) return;
    if (bid <= 0 && ask >= 0.99) {
      const price = ask >= 0.99 ? 0.999 : ask;
      this._lastPriceByToken.set(tokenId, price);
      this._marketPriceByToken.set(tokenId, price);
      this._emitPair();
      return;
    }
    if (bid <= 0 || ask <= 0 || ask > 1) return;
    if (bid >= ask) { this._logCrossed(tokenId, bid, ask); return; }
    const mid = (bid + ask) / 2;
    this._lastPriceByToken.set(tokenId, mid);
    this._setTopOfBook(tokenId, {
      bestBid: bid, bestAsk: ask,
      bestBidSize: msg.bid_size ? parseFloat(msg.bid_size) : null,
      bestAskSize: msg.ask_size ? parseFloat(msg.ask_size) : null,
    });
    // Precio real de transacción — actualizar _marketPriceByToken
    this._marketPriceByToken.set(tokenId, mid);

    // Actualizar el book con los mejores bid/ask — no tenemos profundidad completa
    // pero sí el nivel top, que es suficiente para el imbalance básico.
    // Preservar la profundidad del snapshot si ya la tenemos.
    const existing = this._bookByToken.get(tokenId) || {};
    this._bookByToken.set(tokenId, {
      ...existing,
      bestBid: bid,
      bestAsk: ask,
      updatedAt: Date.now(),
    });

    this._emitPair();
  }

  /**
   * Emite YES/NO al callback de precio.
   * IMPORTANTE: precios extremos (>=0.99) se pasan como precio normal
   * para que el bot los vea, pero NO disparan onResolved.
   * La resolución real viene solo de event market_resolved (o del poll Gamma).
   */
  // Coalesce: una ráfaga de mensajes WS produce una sola emisión en la siguiente
  // vuelta del event loop, en vez de correr el callback (logs, grabación) por cada uno.
  _emitPair() {
    if (this._emitPending) return;
    this._emitPending = true;
    setImmediate(() => { this._emitPending = false; this._emitPairNow(); });
  }

  _emitPairNow() {
    if (!this._priceCallback) return;
    const yesId = this._yesTokenId;
    const noId = this._noTokenId;
    if (!yesId || !noId) return;

    let yes = this._lastPriceByToken.get(yesId);
    let no = this._lastPriceByToken.get(noId);
    if (yes != null && no == null) no = 1 - yes;
    if (no != null && yes == null) yes = 1 - no;
    if (yes == null || no == null) return;

    yes = parseFloat(Number(yes).toFixed(3));
    no = parseFloat(Number(no).toFixed(3));

    // Validar coherencia: YES + NO deben sumar ~1
    // Si no suman, hay un precio stale de un mercado anterior mezclado — descartar
    const sum = yes + no;
    if (sum < 0.88 || sum > 1.12) {
      // Intentar recalcular: si tenemos ambos precios individuales, uno puede ser stale
      // Usar el más reciente (el que acaba de llegar) y calcular el complemento
      return;
    }

    // Extremos incluidos: si se cortaban, la señal quedaba sin precio del WS y a
    // los 5s pasaba a usar el de Gamma (minutos de atraso, ~$0.50), generando
    // edges falsos en mercados que ya estaban en $0.97+.
    if (yes > 0 && yes < 1) {
      loopMonitor.time('poly_cb', () => this._priceCallback(yes, no));
    }
  }

  close() {
    this._intentionalClose = true;
    if (this._dataWatchdog) { clearInterval(this._dataWatchdog); this._dataWatchdog = null; }
    if (this._seqTimer) { clearInterval(this._seqTimer); this._seqTimer = null; }
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._clearPing();
    this._teardownSocket();
    this._connected = false;
  }
  // PHASE 2: Obtener estado completo del book para logging RAW
  getBookSnapshot() {
    const yes = this._topOfBook.get(this._yesTokenId) || {};
    const no = this._topOfBook.get(this._noTokenId) || {};
    return {
      yes_bid: yes.bestBid || null,
      yes_ask: yes.bestAsk || null,
      yes_bid_size: yes.bestBidSize || null,
      yes_ask_size: yes.bestAskSize || null,
      no_bid: no.bestBid || null,
      no_ask: no.bestAsk || null,
      no_bid_size: no.bestBidSize || null,
      no_ask_size: no.bestAskSize || null,
      yes_spread: yes.bestAsk && yes.bestBid ? yes.bestAsk - yes.bestBid : null,
      no_spread: no.bestAsk && no.bestBid ? no.bestAsk - no.bestBid : null,
    };
  }

  // PHASE 2: Obtener precios actuales
  getCurrentPrices() {
    const yes = this._marketPriceByToken.get(this._yesTokenId);
    const no = this._marketPriceByToken.get(this._noTokenId);
    return { yes, no };
  }
}

module.exports = { PolymarketWS };
