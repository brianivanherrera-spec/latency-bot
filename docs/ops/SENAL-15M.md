# Señal de dirección a 15 minutos (medida el 23/12/2026)

**Qué es:** un modelo (árboles, 24 datos de los futuros de Binance: retornos de 1 min a 24 h, compras menos ventas, volumen, volatilidad, hora, movimiento de BTC)
estima si BTC, ETH, SOL, XRP y DOGE suben o bajan en los próximos 15 minutos. Con confianza ≥ 56 % compra ese lado en el mercado "Up or Down" de 15 min
de Polymarket apenas abre. No depende de la velocidad.

**Regla, fijada antes de bajar los datos de prueba:** modelo entrenado solo hasta el 31/8/2026; confianza ≥ 56 %; primera operación ajena de ese lado entre
los 3 y los 60 s de la apertura; precio $0,35-0,65; neto de comisión.

| Prueba (1/9 al 13/12, 48.706 mercados) | n | Neto por acción | z |
|---|---|---|---|
| **Regla (confianza ≥ 56 %)** | 8.256 | **+2,46¢** (entre +0,8 y +4,1) | **2,88** |
| Confianza ≥ 54 % | 16.202 | +1,37¢ | 2,22 |
| Confianza ≥ 58 % | 3.181 | +3,27¢ | 2,55 |
| Lado contrario | 7.413 | −2,01¢ | −2,28 |
| Lado al azar | 7.839 | −0,47¢ | −0,86 |
| Llenando en la 2ª / 3ª operación | 7.567 / 6.879 | +2,15¢ / +2,00¢ | 2,46 / 2,23 |
| Entrando a los 60-120 s | 5.571 | +2,17¢ | 2,26 |

- Positiva en las 5 monedas (BTC +1,73, ETH +2,37, SOL +1,93, XRP +4,81, DOGE +1,81) y en los 4 meses (+1,76, +1,45, +4,63, +1,77).
- Lo que el modelo agrega sobre el precio de apertura: coeficiente +0,31, z 3,47 (n = 44.626).
- A $5 por operación: 79 operaciones por día, +$19 por día (entre $6 y $32), 35 % de los días en rojo, 3 de 15 semanas en rojo, peor día −$181, mayor caída $370.

**Lo que falta saber**
1. **Desde NEX (14/12 al 22/12):** n = 705, +1,11¢, z 0,40. No alcanza para decir si sigue. En esa semana el precio ya incluía cerca de 20 % de la señal (antes, nada).
2. **Llenado real:** la prueba usa operaciones ajenas, no el libro. Falta medir el ask y la profundidad para $5.
3. Los errores se agrupan (las 5 monedas se mueven juntas): para z 2 con +2,46¢ hacen falta ~4.000 operaciones, unos 50 días.

**Descartado el mismo día:** flujo de Binance en BTC 5 min; mercados diarios contra opciones; 367 señales de futuros BTC 2020-2026 (2 pasaron la búsqueda, 0 la prueba);
stops y objetivos; la regla de B (precio de Binance contra el de Polymarket) en 15 min de las 5 monedas.

Código: `docs/ops/senal15m/` (f15 datos, p2 modelo, dl2 operaciones de Polymarket, h1 prueba fijada, h2 controles). Todo con datos públicos.

## Observador en paper S15 (pedido del usuario del 23/12)

- **Fuente:** velas de 1 minuto de Binance **spot** (el bot ya la consulta). Repetida la misma prueba con spot: n = 7.552, +2,39¢ (z 2,70), así que no cambia nada.
- **Modelo:** mismos parámetros, entrenado con spot hasta el 22/12/2026 (`src/models/senal15m.json`, 200 árboles). Todo lo que haga en vivo es posterior.
- **Regla:** confianza ≥ 56 %, $5, ask REST entre $0,35 y $0,65, entre los 3 y los 60 s; límite ask + 2¢; llena con el REST a +200 ms si alcanza la cantidad; una compra por mercado.
- **Resultado:** el oficial de Polymarket, con la comisión de cada mercado.
- **Se juzga a las 4.000 operaciones (~50 días):** ganancia por acción > 0, z ≥ 2 con error agrupado por ronda, y OK del usuario. Antes no se decide nada.
- **Líneas:** `[PAPER-S15]` (compras, WIN/LOSS, balance cada hora) y `[S15-RONDA]` (probabilidad y precios de las 5 monedas en cada ronda). `PAPER_S15=off` lo apaga.
- Código: `src/paper-senal15.js`, `src/senal15-model.js`. No toca ninguna cuenta.
