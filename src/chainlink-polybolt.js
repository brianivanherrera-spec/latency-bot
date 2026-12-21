/**
 * PolyBolt — WebSocket de precios de referencia de Polymarket (reemplazo de RTDS, que
 * Polymarket marcó como legado el 15/09/2026). wss://ws-live-v2.polymarket.com/ws
 *
 * Protocolo tomado del SDK oficial (@polymarket/client 0.12.0 + @polymarket/bindings
 * 0.12.0: websockets/realtime/socket.ts, subscriptions/polybolt.ts, heartbeat.ts), porque
 * el asyncapi no es accesible desde el entorno donde se escribió:
 *   - auth (credenciales CLOB):  {"op":"auth","auth":{"apiKey","secret","passphrase"},"rid"}
 *       → {"op":"authed","rid"}
 *   - subscribe: {"op":"subscribe","subscriptions":[{"channel","filter"}],"rid"}
 *       canales: price.crypto {symbol} y price.crypto.twap {symbol, window_seconds: 60}
 *       → {"op":"subscribed","channel","rid"} por canal, o {"op":"error","code","channel"}
 *   - mensajes: {"v":1,"channel","seq","ts","snapshot"?,"dropped"?,"payload"}
 *       update: payload {symbol, timestamp (ms), value, full_accuracy_value, window_seconds?}
 *       snapshot: payload {symbol, data:[{timestamp, value, full_accuracy_value}], window_seconds?}
 *   - heartbeat: {"op":"ping"} cada 30 s; sin mensajes 90 s = conexión muerta
 *   - entre frames de control, al menos 110 ms; cierre 4003 → esperar hasta 10 s
 * Símbolos en minúscula terminados en usd: "btcusd". No hay TWAP de 30 s.
 * extraSymbols (p. ej. ["ethusd"], sombra de ETH): se suscriben en un frame aparte y van a un historial y un callback
 * propios (onExtra); no entran al historial de BTC ni al "sin datos" que reconecta por silencio de BTC.
 *
 * Solo se usa con CHAINLINK_SOURCE=polybolt|both|dual (default rtds: este archivo no corre).
 *
 * Desde el 21/12/2026 ~17:02 UTC Polymarket exige la clave de Chainlink Data Streams para los precios de Chainlink
 * (doc de PolyBolt, "Send Your Chainlink API Key"): va como `chainlink_api_key` en el frame `auth` y cada filtro nombra
 * `"provider": "chainlink"`. La clave sale de CHAINLINK_API_KEY (el "Username" de las credenciales de Data Streams en
 * app.chain.link) y nunca se escribe en el log. Sin la variable, se conecta como antes y el server responde
 * chainlink_key_required (se avisa una vez qué falta).
 *
 * Respaldo Pyth (pedido del usuario del 21/12, mientras la cuenta de Chainlink no tenga el stream BTC/USD,
 * error chainlink_not_entitled): si el server rechaza el spot de Chainlink, en la misma conexión se pide price.crypto
 * con provider PRICE_FALLBACK_PROVIDER (pyth por defecto; off lo apaga). Es una APROXIMACIÓN: Polymarket resuelve con
 * Chainlink. No hay TWAP de Pyth por PolyBolt: el bot arma el suyo con el spot. Cada cambio de fuente deja una línea
 * "[PRECIO-FUENTE]" (para separar después lo operado con Pyth) y, mientras se usa Pyth, cada 30 min se reconecta para
 * volver a probar Chainlink primero.
 */
'use strict';
const WebSocket = require('ws');
const { Logger } = require('./logger');
const logger = new Logger('POLYBOLT');

const URL_PB = process.env.POLYBOLT_URL || 'wss://ws-live-v2.polymarket.com/ws';
const SYMBOL = 'btcusd';
const PROVIDER = 'chainlink';
const FALLBACK = process.env.PRICE_FALLBACK_PROVIDER === 'off' ? null : (process.env.PRICE_FALLBACK_PROVIDER || 'pyth');
const RETRY_CHAINLINK_MS = 30 * 60000;
const HISTORY_MS = 15 * 60 * 1000;
const PING_MS = 30_000;
const STALE_MS = 90_000;
// Autenticado y sin datos de BTC en este tiempo → reconectar. 10 s desde el 14/10 (bitácora ~23:40 ARG; antes
// CHAINLINK_STALE_MS, 30 s, que siguen usando RTDS y SPOT): cuando se apague RTDS, PolyBolt queda solo y un
// silencio de 30 s serían 30 s sin Chainlink. POLYBOLT_STALE_MS lo cambia
const envMs = (v, d) => (v != null && v !== '' && Number(v) > 0 ? Number(v) : d);
const DATA_STALE_MS = envMs(process.env.POLYBOLT_STALE_MS, 10_000);
const CHECK_MS = 1000;

class PolyBoltClient {
  // getCreds: async () => ({ key, secret, passphrase }) | null
  constructor({ getCreds, extraSymbols = [], chainlinkKey = process.env.CHAINLINK_API_KEY, fallback }) {
    this.getCreds = getCreds;
    this.chainlinkKey = chainlinkKey && String(chainlinkKey).trim() ? String(chainlinkKey).trim() : null;
    this.fallback = fallback === undefined ? FALLBACK : fallback;
    this.spotProvider = PROVIDER; // el que se pidió en esta conexión
    this.spotSource = null;       // de quién llegó el último spot (payload.source o el pedido)
    this.extraSymbols = [...new Set(extraSymbols.map(x => String(x).toLowerCase()))].filter(x => x && x !== SYMBOL);
    this.extraHist = Object.fromEntries(this.extraSymbols.map(x => [x, { spot: [], twap: [] }]));
    this._onExtra = null;
    this.ws = null;
    this._rid = 0;
    this._reconnectDelay = 1000;
    this._attempt = 0;
    this._timer = null;
    this._lastMsgAt = 0;
    this._lastDataAt = 0;
    this._closed = false;
    this.hist = { spot: [], twap: [] }; // [{ ts (fuente, ms), value, received }]
    this._onSpot = null;
    this._onTwap = null;
    this.diag = { authed: false, subscribed: [], errors: 0, reconnects: 0, spot: 0, twap: 0, dropped: 0, last_error: null,
      extra: Object.fromEntries(this.extraSymbols.map(x => [x, { spot: 0, twap: 0 }])) };
  }

  onSpot(cb) { this._onSpot = cb; }
  onTwap(cb) { this._onTwap = cb; }
  onExtra(cb) { this._onExtra = cb; } // cb(symbol, 'spot' | 'twap', { ts, value, received, snapshot })

  async connect() {
    if (this._closed) return;
    let creds = null;
    try { creds = await this.getCreds(); } catch (e) { this.diag.last_error = `creds: ${e.message}`; }
    if (!creds?.key || !creds?.secret || !creds?.passphrase) {
      logger.error('[POLYBOLT] Sin credenciales CLOB (POLYBOLT_API_KEY/SECRET/PASSPHRASE o POLY_API_*, o derivadas de POLY_PRIVATE_KEY) — no se conecta');
      this.diag.last_error = 'sin credenciales';
      setTimeout(() => this.connect(), 5 * 60000).unref?.();
      return;
    }
    let ws;
    try { ws = new WebSocket(URL_PB); } catch (e) { return this._scheduleReconnect(0, e.message); }
    this.ws = ws;
    ws.on('open', () => {
      this._lastMsgAt = Date.now();
      const auth = { op: 'auth', auth: { apiKey: creds.key, secret: creds.secret, passphrase: creds.passphrase } };
      if (this.chainlinkKey) auth.chainlink_api_key = this.chainlinkKey;
      this._send(auth);
      if (this._timer) clearInterval(this._timer);
      this._timer = setInterval(() => {
        if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
        const now = Date.now();
        // Con el respaldo, cada 30 min se reconecta para volver a probar Chainlink primero
        if (this.spotSource && this.spotSource !== PROVIDER && this._fallbackAt && now - this._fallbackAt > RETRY_CHAINLINK_MS) {
          this._fallbackAt = now;
          logger.info('[POLYBOLT] Reintento de Chainlink (30 min con el respaldo): reconectando');
          ws._selfClose = true;
          try { ws.terminate(); } catch (_) {}
          return;
        }
        const why = this._staleReason(now);
        if (why) {
          logger.warn(`[POLYBOLT] Sin datos (${why}) — reconectando`);
          ws._selfClose = true; // corte nuestro: no cuenta para el resguardo de los símbolos extra
          try { ws.terminate(); } catch (_) {}
          return;
        }
        if (now - (this._lastPing || 0) >= PING_MS) { this._lastPing = now; this._send({ op: 'ping' }, false); }
      }, CHECK_MS);
      this._timer.unref?.();
    });
    ws.on('message', (data) => {
      if (this.ws !== ws) return;
      this._lastMsgAt = Date.now();
      let msg;
      try { msg = JSON.parse(data.toString()); } catch (_) { return; }
      this._handle(msg);
    });
    ws.on('close', (code, reason) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.diag.authed = false;
      this.diag.subscribed = [];
      this._extraGuard(code, !!ws._selfClose);
      if (this._closed) return;
      this._scheduleReconnect(code, String(reason || ''));
    });
    ws.on('error', (e) => { this.diag.last_error = e.message; });
  }

  // Sin ningún mensaje en STALE_MS, o autenticado y sin datos de BTC en DATA_STALE_MS (contando desde el
  // último dato o desde la autenticación, lo más nuevo: al reconectar el snapshot tarda unos cientos de ms) → motivo
  _staleReason(now, dataStaleMs = DATA_STALE_MS) {
    if (now - this._lastMsgAt >= STALE_MS) return `msg hace ${now - this._lastMsgAt} ms`;
    if (!this.diag.authed) return null;
    const since = Math.max(this._lastDataAt || 0, this._authedAt || 0);
    if (now - since > dataStaleMs) return `msg hace ${now - this._lastMsgAt} ms, último dato de BTC hace ${now - since} ms`;
    return null;
  }

  _scheduleReconnect(code, why) {
    this.diag.reconnects++;
    this._attempt++;
    // Igual que el SDK: 4003 → hasta 10 s; resto backoff exponencial con jitter, tope 30 s
    const delay = Math.random() * (code === 4003 ? 10_000 : Math.min(1000 * 2 ** this._attempt, 30_000));
    logger.warn(`[POLYBOLT] Desconectado (${code}${why ? ` ${why}` : ''}) — reconexión en ${Math.round(delay)} ms`);
    setTimeout(() => this.connect(), delay).unref?.();
  }

  // Frames de control con al menos 110 ms entre sí (límite del server)
  _send(frame, withRid = true) {
    const f = withRid ? { ...frame, rid: String(++this._rid) } : frame;
    const wait = Math.max(0, 110 - (Date.now() - (this._lastSent || 0)));
    this._lastSent = Date.now() + wait;
    setTimeout(() => { try { this.ws?.send(JSON.stringify(f)); } catch (_) {} }, wait);
    return f.rid ?? null;
  }

  _handle(msg) {
    // Acks: { op: authed | subscribed | unsubscribed | pong | error, rid?, channel?, code? }
    if (typeof msg.op === 'string' && msg.v === undefined) {
      if (msg.op === 'authed') {
        this.diag.authed = true;
        this._authedAt = Date.now();
        this._attempt = 0;
        logger.info('[POLYBOLT] ✅ Autenticado — suscribiendo price.crypto y price.crypto.twap (btcusd)');
        this.spotProvider = PROVIDER;
        this._send({ op: 'subscribe', subscriptions: [
          { channel: 'price.crypto', filter: { symbol: SYMBOL, provider: PROVIDER } },
          { channel: 'price.crypto.twap', filter: { symbol: SYMBOL, window_seconds: 60, provider: PROVIDER } },
        ] });
        // Otros símbolos en un frame aparte: si el server rechaza uno, la suscripción de BTC ya salió sola
        if (this.extraSymbols.length) {
          logger.info(`[POLYBOLT] Suscribiendo también ${this.extraSymbols.join(', ')} (solo registro, historial aparte)`);
          this._extraSentAt = Date.now();
          this._extraRid = this._send({ op: 'subscribe', subscriptions: this.extraSymbols.flatMap(x => [
            { channel: 'price.crypto', filter: { symbol: x, provider: PROVIDER } },
            { channel: 'price.crypto.twap', filter: { symbol: x, window_seconds: 60, provider: PROVIDER } },
          ]) });
        }
      } else if (msg.op === 'subscribed') {
        const extra = this._extraRid != null && String(msg.rid) === this._extraRid;
        if (!extra) this.diag.subscribed.push(msg.channel);
        logger.info(`[POLYBOLT] Suscripto a ${msg.channel}${extra ? ` (${this.extraSymbols.join(', ')})` : ''}`);
      } else if (msg.op === 'error') {
        // El ack de error puede no traer rid: con símbolos extra se aclara que puede ser de ellos (BTC salió en otro frame)
        const extra = this._extraRid != null && String(msg.rid) === this._extraRid;
        const err = `${msg.code}${msg.channel ? ` (${msg.channel})` : ''}`;
        // Sin Chainlink para el spot de BTC: en la misma conexión, el respaldo (la conexión sigue abierta con estos errores)
        if (!extra && this.fallback && this.spotProvider === PROVIDER && msg.channel === 'price.crypto'
          && (msg.code === 'chainlink_not_entitled' || msg.code === 'chainlink_key_required')) {
          this.spotProvider = this.fallback;
          if (!this._fallbackAt) this._fallbackAt = Date.now();
          this._send({ op: 'subscribe', subscriptions: [{ channel: 'price.crypto', filter: { symbol: SYMBOL, provider: this.fallback } }] });
          if (!this._fallbackLogged) {
            this._fallbackLogged = true;
            logger.warn(`[POLYBOLT] Sin Chainlink (${msg.code}): pido el spot de BTC a ${this.fallback} (aproximación: Polymarket resuelve con Chainlink)`);
          }
        }
        if (msg.code === 'chainlink_key_required' && !this._keyHint) {
          this._keyHint = true;
          logger.warn(`[POLYBOLT] ${this.chainlinkKey ? 'el server rechazó la clave de Chainlink (CHAINLINK_API_KEY): revisar que sea el Username de Data Streams' : 'falta CHAINLINK_API_KEY (Username de las credenciales de Data Streams en app.chain.link): sin ella no hay precios de Chainlink'}`);
        }
        if (extra) {
          logger.warn(`[POLYBOLT] El server rechazó la suscripción de ${this.extraSymbols.join(', ')}: ${err} — BTC sigue igual`);
        } else {
          this.diag.errors++;
          this.diag.last_error = err;
          logger.error(`[POLYBOLT] Error del server: ${err}${this.extraSymbols.length && msg.rid == null ? ` (puede ser de ${this.extraSymbols.join(', ')}: mirá si BTC sigue llegando)` : ''}`);
        }
      }
      return;
    }
    if (msg.v !== 1 || !msg.payload) return;
    const kind = msg.channel === 'price.crypto' ? 'spot' : msg.channel === 'price.crypto.twap' ? 'twap' : null;
    if (!kind) return;
    const p = msg.payload;
    const sym = p.symbol ? String(p.symbol).toLowerCase() : SYMBOL;
    if (sym !== SYMBOL) {
      if (this.extraHist[sym]) this._handleExtra(sym, kind, p, !!msg.snapshot);
      return;
    }
    if (msg.dropped > 0) this.diag.dropped += msg.dropped;
    if (kind === 'spot') {
      const src = String(p.source || this.spotProvider || PROVIDER).toLowerCase();
      if (src !== this.spotSource) {
        logger.warn(`[POLYBOLT] [PRECIO-FUENTE] spot de BTC ${this.spotSource ? `pasa de ${this.spotSource} a ${src}` : `de ${src}`}${src === PROVIDER ? '' : ' (aproximación: la resolución es Chainlink; lo operado desde ahora se separa por esta hora)'}`);
        if (src === PROVIDER) this._fallbackAt = null; else if (!this._fallbackAt) this._fallbackAt = Date.now();
        this.spotSource = src;
        this.diag.spot_source = src;
      }
    }
    const points = Array.isArray(p.data) ? p.data : [p];
    for (const pt of points) {
      // value es número/decimal; full_accuracy_value es el decimal completo como string
      let value = parseFloat(pt.value);
      if (!(value > 1000 && value < 10_000_000)) value = parseFloat(pt.full_accuracy_value);
      const ts = Number(pt.timestamp);
      if (!(value > 1000 && value < 10_000_000) || !Number.isFinite(ts)) continue;
      this._push(kind, ts > 1e12 ? ts : ts * 1000, value, !!msg.snapshot);
    }
  }

  _push(kind, ts, value, snapshot) {
    const h = this.hist[kind];
    const received = Date.now();
    this._lastDataAt = received;
    if (h.length && ts <= h[h.length - 1].ts) {
      if (h.some(x => x.ts === ts)) return; // duplicado
      const i = h.findIndex(x => x.ts > ts);
      h.splice(i === -1 ? h.length : i, 0, { ts, value, received });
    } else {
      h.push({ ts, value, received });
    }
    this.diag[kind]++;
    const cb = kind === 'spot' ? this._onSpot : this._onTwap;
    if (cb) { try { cb({ ts, value, received, snapshot }); } catch (_) {} }
    while (h.length && h[0].ts < received - HISTORY_MS) h.shift();
  }

  // Si el server corta dos veces a menos de 15 s de suscribir los símbolos extra, se dejan de pedir (protege a BTC).
  // Los cortes nuestros por "Sin datos" no cuentan: el 15/10 a las 22:25 ARG (01:25 UTC) el server dejó de mandar BTC ~40 s,
  // las dos reconexiones por silencio cayeron a menos de 15 s de suscribir ETH y apagaron la sombra de ETH
  // (y el silencio de BTC volvió a las 22:31 ya sin ETH: no lo causaba ETH)
  _extraGuard(code, selfClose = false) {
    if (selfClose) return;
    if (!this.extraSymbols.length || !this._extraSentAt || Date.now() - this._extraSentAt > 15000) return;
    this._extraCloses = (this._extraCloses || 0) + 1;
    if (this._extraCloses >= 2) {
      logger.warn(`[POLYBOLT] Cortes (${code}) a poco de suscribir ${this.extraSymbols.join(', ')}: se dejan de pedir; BTC sigue igual`);
      this.extraSymbols = [];
    }
  }

  // Puntos de otros símbolos: historial propio; no tocan _lastDataAt (el "sin datos" mira solo BTC) ni diag.spot/twap
  _handleExtra(sym, kind, p, snapshot) {
    const points = Array.isArray(p.data) ? p.data : [p];
    for (const pt of points) {
      let value = parseFloat(pt.value);
      if (!(value > 0 && value < 10_000_000)) value = parseFloat(pt.full_accuracy_value);
      const ts0 = Number(pt.timestamp);
      if (!(value > 0 && value < 10_000_000) || !Number.isFinite(ts0)) continue;
      const ts = ts0 > 1e12 ? ts0 : ts0 * 1000, received = Date.now(), h = this.extraHist[sym][kind];
      if (h.length && ts <= h[h.length - 1].ts) {
        if (h.some(x => x.ts === ts)) continue; // duplicado
        const i = h.findIndex(x => x.ts > ts);
        h.splice(i === -1 ? h.length : i, 0, { ts, value, received });
      } else {
        h.push({ ts, value, received });
      }
      this.diag.extra[sym][kind]++;
      while (h.length && h[0].ts < received - HISTORY_MS) h.shift();
      if (this._onExtra) { try { this._onExtra(sym, kind, { ts, value, received, snapshot }); } catch (_) {} }
    }
  }

  // Valor con timestamp de fuente <= tsMs (máx. maxGapMs antes)
  valueAt(kind, tsMs, maxGapMs = 5000) {
    const h = this.hist[kind];
    for (let i = h.length - 1; i >= 0; i--) {
      if (h[i].ts <= tsMs) return tsMs - h[i].ts <= maxGapMs ? h[i].value : null;
    }
    return null;
  }

  lastReceivedAt() { return this._lastDataAt || null; }

  close() {
    this._closed = true;
    if (this._timer) clearInterval(this._timer);
    try { this.ws?.close(); } catch (_) {}
  }
}

module.exports = { PolyBoltClient };
