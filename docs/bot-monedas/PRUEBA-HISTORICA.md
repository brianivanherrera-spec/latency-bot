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

## Resultado

Pendiente.
