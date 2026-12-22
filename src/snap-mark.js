'use strict';
// Fotos cada S segundos (observador MP y la hipótesis (ix) del backtest): marca (120, 90, 60, 30…) a la que corresponde una
// muestra con T s restantes, o null si llegó más de 2 s después de la marca. Se usa una muestra por marca: la primera que llega.
// En un archivo aparte para que el backtest no cargue el logger ni el monitor del bot (src/paper-b.js).
const snapMark = (T, S) => { const r = Math.round(T), g = Math.ceil(r / S) * S; return g - r <= 2 ? g : null; };

module.exports = { snapMark };
