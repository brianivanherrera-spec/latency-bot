# Forecaster en pausa (desde 2026-11-30)

Decision de Brian el 2026-11-30: pausar el experimento y no hacer la prueba de diciembre con dinero real.

## Numeros al cierre (paper, 2026-11-30 11:35 UTC)
- A: P&L total -$651,93 (realizado -$478,29), 98 posiciones abiertas.
- B: +$3,37 (realizado -$19,01), 16 abiertas, 40 compras.
- C: -$25,51 (realizado -$26,29), 20 abiertas.
- Brier pronostico 0,190 vs mercado 0,135 (n=238, IC95 de la diferencia [0,032; 0,079]): no cumple el criterio para dinero real.

## Estado
- Tareas programadas desactivadas (no borradas): investigacion 12:30, capa 2 14:17, tarde 19:47, noche 22:30, mediodia lunes 15:47, post-mortem jueves 20:43.
- Ultimo pronostico: forecasts/2026-11-30.json (research-v4). Preseleccion de diciembre sin precios: diciembre/preseleccion.json (no se ejecuta).
- Tests: 22/22 en verde y node --check OK al 2026-11-30.
- Servicio de Railway: se pausa quitando el deployment activo desde el dashboard (Remove); servicio, variables y volumen quedan intactos.

## Para retomar
1. Redeploy del servicio forecaster en Railway.
2. Reactivar las tareas programadas (mismos IDs).
3. Considerar research-v5 (regla para mercados de 'tocar' un precio, ver postmortem/2026-11-26.json).
