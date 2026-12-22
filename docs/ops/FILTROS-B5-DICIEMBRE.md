# Filtros de B5: qué se prueba en diciembre (escrito el 01/12/2026, antes de ver los datos de diciembre)

Datos: `datos/b5-operaciones-20nov-01dic.json`, 277 intentos de B del 20/11 al 01/12 (los logs de Railway duran ~7 días,
lo anterior se perdió). 217 con resultado y llenado con el libro REST a +200 ms: **+$158.30, 63 % ganadas**.
Cada operación guarda: hora, lado, segundos restantes, ask, precio justo, ventaja, ask 3 s antes (tendencia), límite,
precio pagado (WS y REST +200 ms), retraso del WS y resultado. **No guarda** spread, resultado del mercado anterior ni
distancia de BTC al strike (los cortes de esos salen del backtest CORTES2).

## Lo que muestran 12 días (REST +200 ms)

| Corte | Grupo débil | Resto | ¿Se mantiene en la 2.ª mitad (27/11-01/12)? |
|---|---|---|---|
| Segundos restantes | 60-90 s: n=83, +$14.81, 53 % (z 0.38) | <60 s y 90-120 s: +$143, 69 % | Sí: 60-90 s −$4.2 (n=35) |
| Ask subiendo ≥ 2¢ en los 3 s antes | n=83, +$26.26, 59 % (z 0.73) | estable/bajando: +$132, 66 % | Sí: −$7.6 (n=33) |
| Ventaja 8-10 pts | n=60, +$31.35 (z 0.94) | | Positivo en las dos mitades: subir el umbral a 10 **pierde plata**, se descarta |
| DOWN | n=115, +$60.81 (z 1.41) | UP +$97.49 | No: en la 2.ª mitad DOWN fue mejor; "más ventaja en DOWN" **se descarta** |
| Ask > $0.55 | **fuerte**: n=85, 80 % ganadas, z 3.21 (backtest z 3.22) | | Sí |

Ningún grupo pierde plata en total: sacar uno solo sirve si en datos nuevos da negativo.

## Candidatos fijados para diciembre (fuera de muestra)

1. **No entrar entre 90 y 60 s restantes** (o pedir más ventaja ahí).
2. **No entrar si el ask subió ≥ 2¢ en los 3 s antes** (perseguir un precio que ya se mueve en contra).

3. **No entrar con BTC quieto**: si en los últimos 30 min (6 mercados) BTC se movió en promedio menos de ~$41 por mercado
   (de strike a strike). Del 26/11 al 01/12 (108 operaciones cruzadas con el strike): volatilidad baja −$6.03 (53 %),
   media +$22.37 (58 %), alta +$40.27 (69 %). Sale de los [STRIKE] de cada mercado, sin tocar código.

### Strike contra precio (01/12, 1630 mercados del 25/11 al 01/12)

- El strike es siempre el TWAP de Chainlink (0 de 1630 con otra fuente) y reconstruye el ganador de las 108 operaciones (108 de 108).
- Las operaciones se definen por poco: la mitad de las pérdidas (20 de 43) y 24 de 65 ganadas terminaron a menos de $10
  de BTC del strike; 40 de 43 pérdidas a menos de $25. Es un juego cerca del strike: el ruido pesa.
- La diferencia Binance − strike al abrir (base ~$55-70) no se relaciona con el resultado.
- El precio justo del modelo está calibrado donde importa: dice 0.69 y gana 0.67; dice 0.81 y gana 0.80 (12 días, 217 ops).
  En 0.45-0.60 sobreestima (dice 0.54, gana 0.49) pero igual gana porque paga 0.41: no es filtro.

4. **No entrar con BTC pegado al strike** (fijado el 02/12 11:30 ARG, después de las primeras 16 operaciones de B con
   filtros): z del modelo < 0.25 (~menos de $6-8 de distancia a favor). En esas 16: z < 0.25 3-3, z ≥ 0.25 10-0. Las
   3 pérdidas seguidas del 02/12 09:43-10:11 ARG estaban a z 0.02, −0.04 y 0.13. Se evalúa solo con las operaciones
   **posteriores** a este registro (la z ya queda anotada en cada operación; no hace falta código).
   **Actualizado el 02/12 ~12:00 ARG (pedido del usuario):** F4 pasa a tener su propia cuenta en B con filtros y se mide
   con el precio real de Chainlink (el que usa Polymarket) al decidir: saca la entrada si BTC está a menos de $6 a favor
   del lado comprado (PAPER_B_FILTER_NEAR); sin dato de Chainlink usa z < 0.25. Cada intento anota además el movimiento
   de BTC en los últimos 10 s (a favor/en contra), solo como dato para buscar el "movimiento anticipado".
   Respaldo previo en los datos (todo dentro de muestra, solo indicio): las 16 primeras operaciones (z < 0.25: 3-3;
   z ≥ 0.25: 10-0); en 12 días, con el modelo cerca de 50 % (precio justo 0.45-0.60, BTC cerca del strike) B ganó 49 %
   de 70 contra 67-80 % en el resto, aunque igual dejó +$28 porque compra barato ahí.

**Cambio del 22/12 (decisión del usuario):** cuentan solo las operaciones desde el 15/12 13:10 ARG (después de NEX) y se decide en el
control de las 100 operaciones, no a fin de diciembre. Ver EVALUACION-B5-VIVO.md, sección 10.

Criterio (se decide al final de diciembre, solo con operaciones del 02/12 en adelante, REST +200 ms):
el grupo que se saca tiene ≥ 30 operaciones, P&L negativo, y la diferencia contra el resto da z ≥ 2.
Además el backtest CORTES2 (60-90 s) no tiene que contradecirlo. Si se cumple, se prueba primero en paper
(cuenta B paralela con el filtro) antes de tocar el vivo. No se cambian tamaños ni límites.

## "B con filtros" en el bot (deploy del 01/12, pedido del usuario)

`src/paper-b-filters.js` observa cada intento de B **sin cambiar a B** (B decide, opera y cuenta igual; un test
verifica que el estado de B es idéntico con y sin el observador). Por cada intento anota spread, distancia al strike
(z del modelo y ~dólares), volatilidad de 30 min, mercado anterior a favor/en contra, tendencia del ask y qué filtros
lo sacarían (línea [B-FILTROS]). Al resolverse lleva, con el libro REST a +200 ms, "B sin las que saca" y "las que
saca" para F1 (90-60 s), F2 (ask subiendo ≥ 2¢), F3 (BTC quieto, < $41) y F123 (los tres). Resumen cada hora en
[B-FILTROS]; estado en /data/paper-b-filters.json; cada operación con todos los datos en /data/paper-b-ops.jsonl.
PAPER_B_FILTERS=off lo apaga. Los datos de diciembre de esta cuenta son la prueba fuera de muestra.

## Cómo se juntan los datos

En cada chequeo semanal se bajan los intentos de B ([PAPER-B]) de la semana y se agregan a `datos/` antes de que
Railway los borre. Para el vivo de enero, el registro por operación suma spread, mercado anterior y distancia al strike.
