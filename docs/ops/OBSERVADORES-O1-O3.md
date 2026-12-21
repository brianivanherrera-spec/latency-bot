# Observadores O1 y O3 (pedido del usuario del 14/12/2026)

Fijados el **14/12/2026, antes de ver ningún resultado**. Todo lo que registren desde el deploy es fuera de muestra.
No cambian nada de B: B sigue con su regla, su ventana (120-30 s) y su configuración guardada (`CONFIG-B5.md`).

## Qué son

Dos cuentas de paper aparte (`src/paper-b-variants.js`), con la **misma ejecución que B**: límite fair, fill a +400 ms,
libro REST al decidir y a +200 ms, comisión 0.072·p·(1−p) y ganador oficial de Gamma. Cada una tiene su propio estado
(`/data/paper-o1.json`, `/data/paper-o3.json`), sus propios intentos (`paper-o1-attempts.jsonl`, `paper-o3-attempts.jsonl`)
y su propia línea de log (`[PAPER-O1]`, `[PAPER-O3]`). Nunca mandan órdenes. `PAPER_B_VARIANTS=off` los apaga.

| | Ventana (s restantes) | Precio justo | Condición de entrada |
|---|---|---|---|
| **O1 – B temprano** | 300-121 | anclado (como B) | ventaja ≥ 8 pts neta de comisión, ask $0.30-$0.70 (la regla B tal cual) |
| **O3 – Momentum temprano** | 270-121 | p del modelo | p del modelo para el lado ≥ 0.8413 (BTC a ≥ 1 desvío del strike a favor), ask $0.30-$0.70 y ventaja ≥ 8 pts neta contra el modelo |

Las dos: un intento por mercado, el primero que cumple (UP antes que DOWN), ~$5 por operación.

## Preguntas que responden

- **O1:** ¿la ventaja de B existe también antes de los 120 s? (El backtest de calibración dice que con más de 120 s el
  modelo no le agrega nada al precio: "w=0". O1 lo mide en paper con la ejecución real.)
- **O3:** ¿sirve ir hacia donde ya se movió BTC desde temprano, cuando el precio del lado que va ganando todavía no lo refleja?

## Cómo se decide

Como los filtros: se adopta solo con **≥ 30 operaciones llenadas, P&L con el libro REST a +200 ms, z ≥ 2 y que sume
por encima de B** (que agregue operaciones que ganan, no que reemplace a B). Revisión a **fin de enero de 2027**, antes
del vivo de febrero. Hasta entonces solo se informan.

## También en este deploy (pendientes del 14/12)

- **WS sin datos** (`src/ws-stale.js`): cada reconexión del watchdog del WS de Polymarket queda en `/data/ws-stale.jsonl`
  (±20 s); más el incidente conocido del 14/12 05:50-08:20 UTC. Un intento de B (o de O1/O3) decidido con el WS sin
  datos (el watchdog del WS reconectó hace < 60 s) queda marcado `wsStale`: **B entra y cuenta igual**, pero no
  suma en las cuentas con el libro REST ni en B con filtros. El backtest saca los mercados que se cruzan con esos
  intervalos (`[BACKTEST-WS]`) y no usa el REST de los intentos marcados.
- **Resumen del mes de B con filtros** (`[B-FILTROS] MES AAAA-MM ...`): al arrancar y cada día a las 00:xx ARG, desde
  `/data/paper-b-ops.jsonl`, con la z exacta de que lo que saca cada filtro pierde y si cumple el criterio del usuario
  (≥ 30 sacadas, P&L negativo, z ≥ 2), sin las operaciones con el WS sin datos.

## BR — B con el libro REST (agregado el 17/12, pedido del usuario)

Después del pase de Polymarket a NEX (14/12) el WS de mercado llega 0,3-2 s tarde en los movimientos rápidos
(medido el 17/12: el WS siempre alcanza al REST, p50 0,27 s, máx 2,7 s; las dos conexiones a la vez). B decide
con el WS, así que sus señales recientes son casi todas atraso y la guarda REST las frena; el atraso también puede
esconder ventajas reales.

- Regla: la de B tal cual (ancla, ventaja ≥ 8 pts neta, ask $0.30-$0.70, 120-30 s, límite justo, $5), pero el
  libro sale del REST: en la ventana (y 3 s antes) el shadow pide `/book` de los dos tokens cada `BR_POLL_MS`
  (250 ms) y le pasa a BR el top si es de hace ≤ `BR_MAX_AGE_MS` (600 ms). El fill también sale del REST
  (+200/+400 ms). No usa el WS ni lo afecta un corte del WS.
- Archivos: `/data/paper-br.json`, `/data/paper-br-attempts.jsonl`; log `[PAPER-BR]`. `PAPER_BR=off` lo apaga.
- Pregunta: ¿con el libro real todavía aparecen ventajas de 8 pts después de NEX, y ganan?
- Para adoptarlo (reemplazar el libro de B por el REST): ≥ 30 llenadas, z ≥ 2 y OK del usuario. Revisión cuando
  llegue a 30 llenadas o a fin de enero, lo que pase primero.

## OF — favorito al abrir (desde el 18/12, pedido del usuario)

Hipótesis (viii) del backtest llevada a paper con el libro REST real (`src/paper-open-fav.js`), para ver si las compras
de los primeros segundos se llenan de verdad (el backtest supone el ask de 1 s después). No toca ninguna cuenta.

- **OF**: a los 3 s de abrir, si el mid del Sí en el libro REST está a ≥ 5¢ de 0,50, compra el lado favorito.
- **OFb**: a los 30 s, solo si Chainlink va ≥ $40 a favor del favorito.
- **OFc**: a los 3 s, solo si Chainlink ya va ≥ $10 a favor del favorito.
- **OFd** (agregada el 21/12, pedido del usuario): a los 30 s, solo si Chainlink va ≥ $80 a favor del favorito. Su
  balance cuenta desde ese día (el Balance muestra su fecha). Precio tope $0,95 (el límite de siempre).

Ejecución: $5, límite = ask REST al decidir + 2¢, fill si el libro REST a +200 ms alcanza hasta el límite (precio
promedio de los niveles), comisión TAKER_FEE_RATE·p·(1−p). Resultado por TWAP de Chainlink (RTDS). Estado en
`/data/paper-of.json`; líneas `[PAPER-OF]` (entrada, WIN/LOSS, Balance cada hora). `PAPER_OF=off` lo apaga.

Evidencia al registrarlas (todas elegidas mirando los mismos datos, 16/12-18/12): OF n=372 72 % +7,4¢ z 3,2; OFb n=128
91 % +11¢ z 4,5; OFc n=314 74 % +8,8¢ z 3,6. En el backtest las tres pierden antes del 14/12 (control) y ganan después.
Evidencia de OFd al registrarla (umbral elegido mirando estos datos, así que **no cuenta**; se juzga solo desde el
21/12): 2.000 mercados 14/12-21/12, a los 30 s con Chainlink ≥ $80 a favor n=65, gana 91-100 % pagando 82-83¢,
+7 a +17¢ por acción en cada mitad de la muestra; OFb en vivo con el libro REST, separando las de ≥ $80: 22-1 +$10,78
(n=23), y las de $40-80 −$14,43 (n≈94). Ojo: OFb también se veía muy bien al registrarla (91 %, +11¢, z 4,5) y en
vivo quedó en ~0; con precios de 82-88¢ una pérdida borra ~9 ganadas, así que hace falta muestra.

**Criterio:** ≥ 30 llenadas, z ≥ 2 con el REST y OK del usuario. Revisión con el resto de los observadores.
