# Configuración de B5 que está ganando (guardada el 08/12/2026, pedido del usuario)

Es la regla de la cuenta B en paper (mercados "Bitcoin Up or Down" de 5 min de Polymarket) tal como corre desde el
deploy del 02/12 15:10 UTC. El código es el del commit `d097e16` (último cambio en `src/` y `scripts/`; los commits
posteriores son solo docs). Línea de arranque del bot (08/12 19:39 UTC, configuración efectiva con las variables de Railway):

> [PAPER-B] ✅ Cuenta B activa — regla anclada: ventaja ≥ 8 pts neta de comisión, ask $0.30-$0.70, 120-30 s restantes,
> $5 por operación (límite = precio justo − comisión − 2 pts, tope $0.72), fill a +400 ms (registro a +200 ms);
> precio viejo del WS (REST al decidir más de 2¢ arriba): solo se mide

| Parámetro | Valor | Dónde |
|---|---|---|
| Señal | precio justo **anclado** (mid de Polymarket + lo que se movió el modelo de Chainlink desde el último cambio del mid) | `src/shadow.js`, `src/paper-b.js` |
| Ventaja mínima | 8 pts, neta de comisión | `PAPER_B_EDGE` (0.08) |
| Rango del ask | $0.30 a $0.70 | `PAPER_B_MIN_ASK` / `PAPER_B_MAX_ASK` |
| Momento | de 120 a 30 s antes del cierre, un intento por mercado | `PAPER_B_TMAX` / `PAPER_B_TMIN` |
| Tamaño | ~$5 por operación | `PAPER_B_STAKE` |
| Límite de la orden | precio justo − comisión − 2 pts, tope $0.72 | `PAPER_B_LIMIT=fair`, `PAPER_B_LIMIT_MARGIN` (0.02) |
| Llenado en paper | libro a +400 ms (además se mide con el libro REST a +200 ms) | `PAPER_B_DELAY_MS`, `PAPER_CHECK_MS` |
| Comisión usada | 0.072·p·(1−p) por acción (conservador) | `TAKER_FEE_RATE` |
| Resolución | ganador oficial de Gamma | `src/paper-b.js` |
| Filtros | **ninguno**. F1-F4 solo se miden en "B con filtros" (`src/paper-b-filters.js`), no cambian a B | `PAPER_B_FILTERS` |

**Comisión real (Gamma, 08/12):** `feeType="crypto_btc_5m_15m_fees"`, `feeSchedule={"rate":0.05,"takerOnly":true,"rebateRate":0.2}`.
Desde el 20/11 Polymarket cobra 0.05·p·(1−p) en los Up/Down de BTC de 5 y 15 min; el bot sigue descontando 0.072 (antes
0.07). No se cambia para no tocar la regla que viene ganando: el paper queda un poco conservador (~$0.05 menos por
operación). Para el vivo, la comisión se lee del mercado.

**Desde el 08/12 solo corre B** (pedido del usuario): `SERIES_SHADOW_ETH=off` (sin sombras ni cuenta B15 de ETH) y
`PAPER_B15=off` (sin cuenta B15 BTC; la sombra de BTC 15 min sigue para el backtest). CAL sigue apagada. A no tiene
interruptor propio: sigue en paper pero sale de los informes. **Vivo: febrero 2027.**

Para volver a esta configuración: desplegar `d097e16` (o cualquier commit posterior que no toque `src/`) con estas variables.

**14/12/2026 — deploy de observadores (la regla de B NO cambia):** se agregan O1 y O3 (`docs/ops/OBSERVADORES-O1-O3.md`),
el registro de horas con el WS de Polymarket sin datos y el resumen del mes de los filtros. La decisión, el llenado y el
P&L de B son los mismos; lo único nuevo en B es que un intento con el WS sin datos queda marcado y no suma en las cuentas
con el libro REST (REST y REST +200 ms) ni en B con filtros. Con `PAPER_B_VARIANTS=off` no corren O1/O3.

**15/12/2026 — ejecución (pedido del usuario; la regla de entrada de B NO cambia: ventaja, asks, ventana, tamaño, límite):**
1. *Guarda REST activa por defecto* (`PAPER_B_REST_GUARD`, antes solo medía): si el libro REST al decidir tiene el ask más
   de 2¢ arriba del WS, B no entra (precio viejo del WS); se anota aparte cómo habría salido. `PAPER_B_REST_GUARD=off`
   vuelve a solo medir.
2. *Respaldo REST con el WS sin datos* (`SHADOW_REST_FALLBACK`, `PAPER_B_REST_FALLBACK`, ambos activos por defecto): si el
   watchdog del WS de Polymarket reconectó hace menos de 60 s, las muestras salen de `GET /book` del CLOB (1 por segundo,
   solo los dos tokens del mercado en curso) y el fill de B sale del libro REST a +400 ms en vez del WS congelado. Esos
   intentos quedan con `restMode` y cuentan normal (ya no van a "WS sin datos"). `=off` vuelve a como estaba el 14/12.
3. *Registro*: el resumen de cada mercado (`[SHADOW-JSON]`, shadow-markets) suma `chainlink_close` (strike TWAP 60 s de
   Chainlink del mercado siguiente = priceToBeat siguiente, el que define el ganador) y `chainlink_winner`; `btc_close`
   sigue siendo Binance y ahora lo dice `btc_close_source`.
Aplica igual a O1 y O3 (misma clase).

**15/12/2026 (tarde) — secuencia del feed (pedido del usuario; no toca la regla):** desde el cambio NEX del 14/12 los
mensajes `book` y `price_changes[]` del canal /ws/market traen `epoch` y `seq`
(docs.polymarket.com/nex/market-feed-sequencing). `src/polymarket-ws.js` lleva un cursor por token: un salto de `seq`,
un `epoch` nuevo o un delta sin secuencia con el cursor secuenciado = se perdió una actualización → descarta el libro
local de ese token (mientras tanto usa el top que manda el server), pide el libro de nuevo con `unsubscribe` +
`subscribe` en el mismo socket y, si no llega en 3 s, reconecta. Libro con el mismo epoch y seq menor = viejo, se
ignora. Resumen por hora en `[SEQ] desde ...`. `WS_SEQ=off` lo apaga. No se pudo probar contra el sandbox de NEX
(pide alta de IP); se verifica en producción con las líneas `[SEQ]`.

**21/12/2026 — WS: flujo de trades, profundidad y segunda conexión en prueba (pedido del usuario; solo medición, no
toca ninguna decisión):**
- SHADOW-JSON suma `flow` (`flow_cols`: t, n, yes_buy_usd, yes_sell_usd, no_buy_usd, no_sell_usd): por tramo de 30 s,
  cuántos trades y cuántos dólares compró/vendió el que toma en Sí y en No (mensajes `last_trade_price` del WS
  principal, `side` desde el que toma). Cada foto de 30 s de `path` suma `book_imb` y `book_imb5` (profundidad del
  bid de Sí contra la del No, la misma que ya se muestreaba por segundo). Para que el backtest pruebe si el flujo
  o la profundidad predicen el ganador más allá del precio.
- La segunda conexión (ws-probe) va por defecto a **/beta/ws/market con `level: 3`** (`WS_PROBE_URL`,
  `WS_PROBE_LEVEL`, `WS_PROBE_LEVEL=off`). En prueba no le avisa nada a la principal (`freshness`, `onStaleTop` y
  `staleVs` no opinan: la principal no se reconecta por atraso mirando a la segunda mientras dure la prueba). Si tres
  conexiones seguidas no reciben datos o el server responde INVALID, vuelve sola a /ws/market sin level. En las dos
  conexiones, la primera vez que aparece cada forma de mensaje: `[WS-DUAL] formato WS1|WS2: tipo campos [...] |
  ejemplo ...` (hasta 40 por conexión). El `[WS-DUAL]` de cada minuto compara retraso y orden de llegada como antes.

