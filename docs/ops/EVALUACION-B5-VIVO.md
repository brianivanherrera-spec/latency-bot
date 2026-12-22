# Evaluación de B5 (regla B, BTC 5 min) para dinero real — 30/11/2026

Datos al 30/11 08:20 ARG. Todo en paper hasta hoy; nada pasa a real sin el OK explícito del usuario.

> **Criterio vigente desde el 22/12/2026 (decisión del usuario): sección 10.** Lo que sigue (secciones 1 a 3) se midió antes
> del motor nuevo de Polymarket (NEX, 14/12) y ya no alcanza para pasar a real.

## 1. Veredicto

**B5 cumple los criterios para pasar a real con tamaño mínimo**, siempre que antes se haga el deploy del vivo con las protecciones de la sección 5.
Es la única regla con ventaja fuera de muestra sostenida y con ejecución realista (REST +200 ms) medida en vivo.

## 2. Evidencia

| Medida | Valor |
|---|---|
| Cuenta B en vivo (paper, fill WS +400 ms), desde 08/10 | **+$311.04**, 496-351 (58.6 %) |
| Misma cuenta con el libro REST a +200 ms (lo más parecido a una orden real), desde 09/10 | **+$373.40**, 531-367 (59.1 %) |
| Backtest fuera de muestra (desde 21/10), "B como está" | n=513, EV +7.3¢ por acción, **z 3.39** (corrida del 30/11) |
| Corridas seguidas del backtest con z ≥ 2 | 17 (z 2.79 a 3.39 desde el 25/11) |
| Operaciones por día | ~17 intentos, ~15 llenadas |
| Ganancia media por día | ~$6 (paper) / ~$7 (REST +200 ms) |
| Peor caída histórica (B sola) | **−$46** (16-19/10); última semana −$24 |
| Racha perdedora más larga vista en noviembre | 5 seguidas (~−$22) |

Comisiones: el bot descuenta 0.072·p·(1−p) por acción; Gamma publica para BTC 5/15 min rate 0.05. El paper es **conservador**
(~$0.04 por operación). Desde el 20/11 no hay reintegro de comisiones para cuentas chicas: ya está asumido.

## 3. Qué esperar con $60 de base

- Tamaño ~$5 por operación (8 % de la cuenta). Expectativa realista en real: **$100-150 por mes** (el paper da ~$180-220;
  se descuenta peor ejecución, órdenes que no llenan y competencia).
- Caídas normales de $15-25 en un día malo; la peor vista (−$46) se comería el 77 % de la cuenta.
  Por eso los límites de pérdida son obligatorios (sección 5).

## 4. Riesgos

1. **Ejecución real ≠ paper.** La orden real tarda más que 200 ms y puede no llenar o llenar peor. Se mide en las primeras 10-30 operaciones.
2. **Cortes del WS de Polymarket** (27/11: 18 min sin datos, B decidió con un precio viejo). En real eso es una orden mala.
3. **El camino a real no existe todavía para B**: solo la cuenta A tiene órdenes reales, atadas a DRY_RUN (que también pondría A en real).
4. **Cobro de ganancias**: verificar que las acciones ganadoras se cobren (redeem) y vuelvan al saldo sin intervención manual.
5. **Acceso desde Argentina**: lo resuelve el usuario; el bot no hace nada para esquivar el geobloqueo.
6. Muestra: ~900 operaciones y un mes y medio; puede cambiar el régimen (comisiones, competencia).

## 5. Lo que tiene que tener el código antes de prender (un solo deploy, apagado por defecto)

- [ ] Cuenta real de B separada (`LIVE_B=on` para prender), independiente de DRY_RUN; A sigue en paper.
- [ ] Interruptor de apagado inmediato (variable) y apagado automático ante error de orden.
- [ ] Tamaño fijo ~$5 (tope duro), una orden por mercado, límite = el mismo de paper (precio justo − 2 pts, tope $0.72).
- [ ] **Límites de pérdida** (los decide el usuario; sugerido): cortar el día en −$15, pausar si la cuenta baja de $30.
- [ ] No mandar orden si el WS está atrasado o reconectando; confirmar el precio con el libro REST antes.
- [ ] Comisión leída de Gamma por mercado (feeSchedule) en vez de 0.072 fijo.
- [ ] CLOB V2: SDK y órdenes firmadas V2; desde el 14/12 GET /orders y open-orders sin filtro asset_id/token_id; GET /data/orders con asset_id exige también market (si no, 400); associate_trades deprecado, no usarlo para seguir llenados (changelog de Polymarket). El bot en paper no usa ninguno.
- [ ] Reconciliar con el saldo real de la wallet al arrancar y cada hora; cobro de ganadoras verificado.
- [ ] Registro por operación: ventaja, precio justo, spread, ask de 3 s antes, ask a +200 ms, precio real pagado, resultado, configuración.
- [ ] Respaldo del estado (ya está) y sacar el conteo book_override/book_phantom del [LOOP] (CPU).
- [ ] B paper sigue corriendo al lado para comparar cada operación.

## 6. Plan de arranque

1. Deploy con todo apagado; verificar arranque y que B paper siga igual.
2. Prender con $60. **Primeras 10 operaciones: revisión una por una** contra paper (precio pedido, precio pagado, fill, resultado, comisión real).
3. Seguir 30 días (decisión del usuario del 24/11) antes de sumar B15 BTC, y después el forecaster.

## 7. Criterios para frenar (vuelve a paper)

- Se toca el límite de pérdida del día dos días seguidos, o la cuenta baja de $30.
- En las primeras 30 operaciones, el precio real pagado es en promedio > 2¢ peor que el de paper, o llenan < 70 % de las que llena paper.
- Cualquier error de orden, saldo que no cuadra con la wallet o ganancia que no se cobra.
- El backtest fuera de muestra de B baja de z 2 dos corridas seguidas (desde el 22/12, solo con mercados posteriores a NEX: línea [BACKTEST-NEX]).

## 8. Decisiones pendientes del usuario

1. OK para escribir el código del vivo (sección 5), apagado por defecto.
2. Límites de pérdida exactos (sugerido −$15 por día, pausa debajo de $30).
3. Fecha de prendido y que la wallet esté fondeada con $60. **(01/12: el usuario indica primeros días de enero 2027.)** **(08/12: el usuario la pasa a febrero 2027: más datos en paper primero. Desde el 08/12 solo corre B en paper; ver CONFIG-B5.md.)**

## 9. Subir el tamaño (02/12, consulta del usuario)

- Con la cuenta en ~$120: **~$10 por operación en el mismo bot, una sola orden** (no un segundo bot ni dos órdenes de $5:
  compiten por el mismo libro y salen igual o peor). Orden límite tipo "llena lo que pueda y cancela el resto" (FAK).
- Liquidez medida con el libro REST a +200 ms en 138 intentos (26/11-01/12): con el ask dentro del límite (124), llenaban
  completas 122 a $5, **122 a $10** y 117 a $20; mediana ~1.160 acciones hasta el límite (una orden de $10 pide ~16-20).
- Límites de pérdida escalados con el tamaño (sugerido −$30 por día, pausa debajo de $60). Decisión del usuario.

## 10. Criterio con el motor nuevo (22/12, decisión del usuario: "usar solo datos nuevos")

El 14/12 los mercados cripto pasaron a NEX y los market makers corrigen los precios en milisegundos. B, los filtros y el pase
a real se deciden **solo con datos posteriores**; lo anterior queda como historia y no cuenta.

- **Desde cuándo:** 15/12 13:10 ARG (deploy de la guarda REST, la regla de B tal como corre hoy).
- **Cuenta:** B con el libro REST a +200 ms. Punto de partida: +$703,71 con 1.202 operaciones. EV por acción neto de 0,072·p·(1−p).
- **Control: a las 100 operaciones** (cuando la cuenta REST +200 ms llegue a 1.302; al ritmo actual, ~02/01/2027).

| Resultado a las 100 | Decisión |
|---|---|
| EV por acción ≤ 0 | No se pasa a real en febrero |
| EV > 0 y z ≥ 2 | Sigue el plan (sección 6), siempre con el OK explícito del usuario |
| EV > 0 y z < 2 | Sigue en paper; febrero se posterga |

- **Hasta el control no se decide nada** con números parciales: se informa la cuenta y listo.
- **Qué puede ver una muestra de 100:** el error es de ~5¢ por acción, así que solo confirma una ventaja de ~10¢ o más. Una de ~5¢
  pide ~400 operaciones.
- **Filtros F1-F4:** misma fecha de partida y la vara de siempre (≥ 30 sacadas, lo sacado pierde, z ≥ 2). Su decisión pasa de fin
  de diciembre a este control.
- **Datos:** `datos/b5-operaciones-desde-15dic.json` (los logs de Railway duran 7 días).

**Al 22/12 16:00 ARG: 39 de 100.** 18-21, −$11,16, EV −5,9¢ (error 8,0¢), z −0,73. Ningún filtro cumple: F1 saca 7-11 −$10,39,
F2 9-7 +$4,89, F3 9-10 +$4,14, F4 14-17 −$2,86, F123 17-17 +$3,05.
