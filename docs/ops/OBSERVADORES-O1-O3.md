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

## MK — maker (desde el 21/12, pedido del usuario)

Después del pase a NEX (14/12) poner y cancelar órdenes tarda milisegundos (p99 6,8 ms y 3,9 ms) y al que toma lo hacen
esperar 100 ms: los market makers sacan sus órdenes antes de que alguien les tome un precio viejo, que era la ventaja de
B. MK prueba el otro lado (`src/paper-maker.js`): dejar una oferta de compra quieta abajo del precio justo y esperar que
alguien nos venda. Solo paper, no toca ninguna cuenta; `PAPER_MK=off` lo apaga. Estado en `/data/paper-mk.json`;
líneas `[PAPER-MK]` (llenada, WIN/LOSS, Balance cada hora).

- **MK**: entre 120 y 30 s restantes (la ventana de B), oferta en los dos lados a precio justo − 5 pts.
- **MKa**: entre 270 y 30 s restantes, igual.

Precio justo = el modelo del bot (Chainlink, con el promedio de cierre), solo con fuente Chainlink. Cada segundo la oferta
se repone a floor(justo − 5 pts) al centavo, entre $0,05 y $0,95, y como máximo ask − 1¢ (nunca toma). Una llenada por
lado y mercado, $5, sin comisión (el maker no paga). **Llenado conservador:** solo si un trade del WS atraviesa la
oferta mientras está puesta (en el token propio, el que toma vende por debajo de la oferta; o en el otro, compra por
arriba de 1 − oferta). Un trade justo al precio no cuenta, porque podíamos estar atrás en la fila; se anota como "tocó".
Si se llenan los dos lados del mismo mercado (par), cobra $1 seguro. Resultado: el ganador oficial, como B.
La oferta se repone una vez por segundo, más lento que un maker real, así que si BTC salta en el medio la oferta vieja
puede quedar y llenarse en contra: eso es selección adversa real y cuenta.

**Criterio:** ≥ 30 llenadas, z ≥ 2 y OK del usuario. Se juzga desde el 21/12.

Análisis del mismo día (promedio de cierre): el modelo del bot ya usa el promedio de 60 s del cierre (con la parte ya
transcurrida). Contra el ask, a 30 s del cierre no hay ventaja (EV −2,6 a +4,8¢ según el umbral, sin significación y con
signo distinto en cada mitad de la muestra), y a 60 s con ≥ 8 pts la primera mitad da +11¢ y la segunda −2,4¢. No se
registra ninguna regla nueva.

## B25 — hipótesis (vi) en paper (22/12, pedido del usuario)

La regla B tal cual (precio justo anclado, ask $0.30-$0.70, 120-30 s restantes, $5, fill a +400 ms, libro REST a +200 ms), pero
solo con **ventaja ≥ 25 pts neta de comisión** (`overrides: { edge: 0.25 }` en `src/paper-b-variants.js`). Viene de la
hipótesis (vi) del backtest, registrada el 21/10: fuera de muestra desde el 21/10 dio n=42, +24,7¢/acc, z 3,3 (backtest del
22/12 03:32 ARG). Cuenta propia (`paper-b25.json`, línea `[PAPER-B25]`), no toca a B. `PAPER_B25=off` la apaga.

**Vara para adoptarla:** ≥ 30 llenadas acá, z ≥ 2 con el libro REST +200 ms y OK del usuario. Ojo: con ventaja ≥ 25 pts
dispara poco (en el backtest ~1 cada 200 mercados), así que juntar 30 puede llevar semanas.

**Corrección (22/12, revisión de la teoría): la evidencia de (vi) es más débil que lo que dice arriba.** El backtest solo lee los
últimos 30 días (`BACKTEST_DAYS`), así que "desde el 21/10" es en realidad desde ~22/11. El 10/11 la misma hipótesis daba n=87,
z 0,20; esos casos flojos salieron de la ventana y quedó el tramo bueno previo a NEX. Sumando los dos tramos, z ≈ 2,0 (a mano, y
falta el 10/11-22/11). Después de NEX, en vivo, las entradas de B con ≥ 25 pts que llenaron fueron 2 y perdieron las 2
(19/12 13:24 y 20/12 04:08 ARG, −$6,64); otras 3 las frenó la guarda REST. A ~2 por semana, 30 llenadas son ~15 semanas.

## MP — modelo puro (22/12, pedido del usuario)

B parte del precio de Polymarket y le suma lo que se movió el modelo. MP **no se ancla**: compra cuando la probabilidad del modelo
tal cual supera al ask en **≥ 8 pts netos de comisión** (`overrides: { fair: 'model', snapS: 30 }`). Mira solo **a los 120, 90, 60
y 30 s** antes del cierre (una muestra por marca, hasta 2 s después), porque así se eligió la regla. Lo demás es igual a B: ask
$0.30-$0.70, $5, un intento por mercado, límite justo, guarda REST, fill a +400 ms y cuenta con el libro REST a +200 ms. Cuenta
propia (`paper-mp.json`, línea `[PAPER-MP]`), no toca a B.

**APAGADA el 28/12 (pedido del usuario).** Llegó a las 100 operaciones el 27/12 10:06 ARG y no pasó su control: REST +200 ms −$59,99,
42-58, −5,9¢/acc, z −1,23 (pedía EV > 0 y z ≥ 2). Desde el 28/12 está apagada por defecto en el código; `PAPER_MP=on` la vuelve a
prender con su mismo saldo.

**De dónde sale:** fotos cada 30 s de los mercados desde NEX, con precios del WS (no llenados reales) y sin libros congelados. Con los
que se eligió (14/12 al 21/12 10:05 ARG): n=80, +8,8¢/acc, z 1,64. Posteriores (21/12 10:10 al 22/12 16:20 ARG): n=19, +14,6¢, z 1,26.
Todo junto pagando 3¢ más: +6,9¢, z 1,42. Es un indicio, no una prueba.

**Corrección (22/12 17:04 ARG, primer backtest con la regla): el indicio casi desaparece con llenado realista.** Con el ask de 1 s
después y el límite justo, desde NEX: 97 disparos, 78 llenados, −0,5¢/acc, z −0,09; antes de NEX (control): n=212, −0,5¢, z −0,16;
fuera de muestra: n=14, +7,9¢, z 0,61. Mirando en cada segundo: n=459, −0,9¢, z −0,41. Las fotos contaban como compradas ~20
operaciones que no se podían llenar, casi todas ganadoras (el precio se escapaba en ese segundo). El observador queda prendido para
medirlo con el libro REST a +200 ms, pero la expectativa es baja.

**Vara para adoptarla:** ≥ 100 operaciones en su cuenta REST +200 ms (~11 por día), EV > 0 con z ≥ 2 y OK del usuario. Antes de las
100 no se decide nada. El backtest la sigue como hipótesis (ix), fuera de muestra desde el 21/12 13:10 UTC, con "cada segundo" y B
como comparación.

## OF y OFc apagadas (22/12, pedido del usuario)

OF (−$132,65, 358-228) y OFc (−$145,76, 234-151) no entran más (balances finales; EV al decidirlo −3,3¢ z −1,6 y −5,5¢ z −2,2); su balance queda
congelado en la línea `[PAPER-OF] Balance` con "APAGADA". OFb y OFd siguen. `PAPER_OF_OFF` (por defecto `OF,OFc`) elige
cuáles apagar; vacío las prende todas.

## OFd: control a las 30 llenadas (23/12, 11:49 ARG)

**No pasa.** 30 llenadas de 38 intentos, 23-7, −$11,03, −5,5¢ por acción, z −0,73 (pedía ganancia y z ≥ 2). Gana el 77 % de las veces,
pero paga en promedio más que eso. Decisión del usuario del 23/12: apagarla. Apagada en el deploy e1946c4 (23/12, 17:20 ARG); lo que hizo entre
el control y ese deploy no cuenta. `PAPER_OF_OFF` por defecto: `OF,OFc,OFd`. Queda prendida solo OFb.
