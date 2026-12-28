# Bot diario de varias monedas: prueba histórica

Pedido del usuario del 28/12/2026 ("Probar varias monedas"). **Regla y criterio escritos el 28/12/2026 antes de bajar los datos y de ver
ningún resultado.** Es solo una prueba: no hay bot, no hay plata real.

## Regla (fijada antes)

- **Datos:** velas diarias de Binance spot contra USDT, 2020 a noviembre de 2026, **incluidas las monedas que después salieron de Binance**
  (si no, la prueba solo ve a las que sobrevivieron). Afuera: monedas estables, fiat, oro, tokens apalancados y versiones envueltas de otra moneda,
  y cualquiera con volatilidad diaria menor a 1 % en 60 días.
- **Grupo de cada día:** las 20 con más volumen (mediana de los 30 días previos) entre las que tienen 60 días de historia o más. Solo con datos
  hasta ese día.
- **Fuerza:** cuánto subió cada una en los últimos 21 días.
- **Compra:** hasta 5 lugares de 20 % cada uno, para las más fuertes que además hayan subido (> 0). Si no hay 5, el resto queda en dólares.
- **Venta:** cuando la moneda sale de las 10 más fuertes, cuando su fuerza pasa a ≤ 0, o cuando sale de las 30 con más volumen.
- **Cuándo:** una decisión por día con el cierre de las 00:00 UTC; se opera a la apertura siguiente.
- **Costo:** 0,15 % por compra y 0,15 % por venta (comisión 0,10 % + 0,05 % de diferencia de precio). Sin apalancamiento y sin ventas en corto.

**Aclaración agregada al revisar los datos, todavía sin ver resultados:** también quedan afuera las acciones tokenizadas que Binance listó desde
junio de 2026 (terminan en B: NVDAB, TSLAB, SNDKB…), porque no son monedas.

## Períodos

2020-2023 · 2024 a junio de 2025 · julio de 2025 a noviembre de 2026 (el final).

## Criterio (tiene que cumplir todo)

1. Gana neto en total y también en el período final.
2. Rinde más por unidad de riesgo (Sharpe) que tener BTC y que tener las 20 en partes iguales, en total y en el período final.
3. Lo que agrega sobre esas dos referencias (alfa diario) tiene t ≥ 2 en total y es positivo en el período final.
4. Su mayor caída es menor que la de BTC.
5. Con el doble de costo, y operando con un día de atraso, el alfa total sigue positivo.

Si falla uno, no se construye. Las variantes (7, 14, 28 y 60 días; 3 y 10 lugares; sin exigir que hayan subido) se informan solo para ver si el
resultado depende de un número suelto: **no se usan para elegir otra regla**.

## Resultado (28/12/2026): NO PASA, no se construye

584 monedas en total (327 elegibles por día en la mediana), 2.525 días, 0,83 operaciones por día, 81 % del tiempo invertido.

| | 2020-2023 | 2024 a jun 2025 | jul 2025 a nov 2026 | Total | Mayor caída |
|---|---|---|---|---|---|
| **Regla** | +40 %/año | −38 %/año | −42 %/año | **−2 %/año** (Sharpe 0,40) | 97 % |
| Tener BTC | +56 %/año | +86 %/año | −34 %/año | +36 %/año (Sharpe 0,82) | 77 % |
| Las 20 en partes iguales | +33 %/año | −13 %/año | −45 %/año | +1 %/año (Sharpe 0,45) | 92 % |

US$ 1.000 de enero de 2020 terminan en US$ 865 con la regla y en US$ 8.341 teniendo BTC. Desde julio de 2025: US$ 463 contra US$ 560.

| Criterio | ¿Cumple? |
|---|---|
| 1. Gana en total y en el final | No (−2 % y −42 % por año) |
| 2. Mejor Sharpe que las dos referencias | No (en total es peor que las dos; en el final es mejor, pero negativo) |
| 3. Alfa con t ≥ 2 en total y positivo en el final | No (t 0,6; final −11 %/año, t −0,3) |
| 4. Menor caída que BTC | No (97 % contra 77 %) |
| 5. Alfa total positivo con doble costo y con un día de atraso | Sí (+3 % y +9 % por año, los dos cerca de cero) |

- **Variantes (informativas):** en total 4 de 7 ganan (+4, +10, +14 y +15 % por año), todas menos que tener BTC (+36 %) y con caídas de 88 % o más.
  En el período final pierden las 7 (entre −15 y −63 % por año). No se elige ninguna.
- **Control con otro programa** (5 más fuertes, rebalanceo diario): +10 %/año neto en total, −55 % y −29 % en los dos últimos períodos. Mismo sentido.
- **Lectura:** elegir las más fuertes agregó algo hasta 2023 (en total, 5 al azar dan −11 %/año sin costos). Desde 2024 ninguna versión gana.

Código: `docs/bot-monedas/codigo/`.
