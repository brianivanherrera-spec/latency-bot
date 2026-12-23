/**
 * LATENCY BOT - VERSIÓN FINAL
 * ✅ SignalEngine + PnLTracker + Cooldown + Live orders + Diagnóstico
 */
// BUILD: 9d84463 — GTC retry desde bestAsk real

const { BinanceWS } = require('./binance');
const { PolymarketWS } = require('./polymarket-ws');
const { ChainlinkRTDS } = require('./chainlink-rtds');
const { ChainlinkSpot } = require('./chainlink-spot');
const { PriceToBeat } = require('./price-to-beat');
const { FairValue, twapFairUp, probUp } = require('./fair-value');
const { Shadow, MARKETS_FILE: SHADOW_MARKETS_FILE, TICKS_FILE: SHADOW_TICKS_FILE } = require('./shadow');
const { MarketRecorder } = require('./market-recorder');
const marketResearch = require('./market-research');
const RESEARCH_MODE = process.env.RESEARCH_MODE === 'true';
const { SignalEngine } = require('./signal');
const { PolymarketClient } = require('./polymarket');
const { PnLTracker } = require('./tracker');
const { Logger } = require('./logger');
const loopMonitor = require('./loop-monitor');
const { fetchRestBook, restSizeUpTo } = require('./book-check');
const { PaperOpenFav } = require('./paper-open-fav');
const { PaperSenal15 } = require('./paper-senal15');
const { marketLabel } = require('./market-label');
const config = require('./config');
const { randomUUID } = require('crypto');
const crypto = require('crypto');

// DYNAMIC_SIZING: escala automática de order size según balance actual.
// Variable de entorno: DYNAMIC_SIZE_SCALE="30:3,50:5,100:7,200:10,500:20,1000:50"
// Formato: "balanceMinimo:orderSize" separados por coma, en orden creciente.
// Si no está seteada o el balance no supera ningún tramo, usa ORDER_SIZE_USDC fijo.
function getDynamicOrderSize(balance, fallbackSize) {
  const scaleStr = process.env.DYNAMIC_SIZE_SCALE;
  if (!scaleStr || balance === null || balance === undefined) return fallbackSize;

  try {
    const tramos = scaleStr.split(',').map(pair => {
      const [bal, size] = pair.split(':').map(Number);
      return { bal, size };
    }).sort((a, b) => a.bal - b.bal);

    let selected = fallbackSize;
    for (const tramo of tramos) {
      if (balance >= tramo.bal) selected = tramo.size;
    }
    return selected;
  } catch (e) {
    return fallbackSize;
  }
}
// Normal estándar acumulada (Abramowitz-Stegun 7.1.26, error < 1.5e-7)
function normCdf(x) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

const { alertTradeSignal, alertBotStart, alertOperational } = require('./alerts');
const signalLogger = require('./signal-logger');
const phase2Logger = require('./phase2-logger');

const logger = new Logger('MAIN');
const http = require('http');
const fs = require('fs');
const path = require('path');

// ─── Servidor HTTP para descargar signals.jsonl desde el browser ──────────
const PORT = process.env.PORT || 3000;
// Sin valor por defecto: si falta DOWNLOAD_SECRET el dashboard y las descargas quedan cerrados
const SECRET = process.env.DOWNLOAD_SECRET || '';
if (!SECRET) logger.warn('[HTTP] DOWNLOAD_SECRET no configurado — dashboard y descargas cerrados (solo /health)');
let shadowRef = null; // modo sombra (se crea en main)

// ─── Dashboard HTML ────────────────────────────────────────────────────────────
function getDashboardHTML(key) {
  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Latency Bot</title>
<style>
  :root {
    --bg:      #0a0c0f;
    --surface: #111318;
    --border:  #1e222a;
    --muted:   #3a3f4b;
    --text:    #c8cdd8;
    --dim:     #6b7280;
    --green:   #22c55e;
    --red:     #ef4444;
    --yellow:  #f59e0b;
    --blue:    #3b82f6;
    --mono:    'JetBrains Mono', 'Fira Code', 'Cascadia Code', monospace;
    --sans:    system-ui, -apple-system, sans-serif;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: var(--bg); color: var(--text); font-family: var(--sans); min-height: 100vh; }

  header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 14px 24px; border-bottom: 1px solid var(--border);
    background: var(--surface);
  }
  .logo { font-family: var(--mono); font-size: 13px; letter-spacing: 0.08em; color: var(--dim); }
  .logo span { color: var(--green); }
  .badge {
    font-family: var(--mono); font-size: 11px; padding: 3px 10px;
    border-radius: 3px; letter-spacing: 0.05em;
  }
  .badge.live   { background: rgba(239,68,68,.15);  color: var(--red);    border: 1px solid rgba(239,68,68,.3); }
  .badge.paper  { background: rgba(59,130,246,.15); color: var(--blue);   border: 1px solid rgba(59,130,246,.3); }
  .badge.ok     { background: rgba(34,197,94,.1);   color: var(--green);  border: 1px solid rgba(34,197,94,.25); }
  #last-update  { font-size: 11px; color: var(--dim); font-family: var(--mono); }

  main { padding: 20px 24px; display: grid; gap: 16px; max-width: 1200px; margin: 0 auto; }

  /* Fila de stats grandes */
  .kpi-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; }
  .kpi {
    background: var(--surface); border: 1px solid var(--border);
    border-radius: 6px; padding: 16px 18px;
  }
  .kpi-label { font-size: 10px; text-transform: uppercase; letter-spacing: 0.1em; color: var(--dim); margin-bottom: 8px; }
  .kpi-value { font-family: var(--mono); font-size: 26px; font-weight: 600; line-height: 1; }
  .kpi-sub   { font-family: var(--mono); font-size: 11px; color: var(--dim); margin-top: 4px; }
  .pos { color: var(--green); } .neg { color: var(--red); } .neu { color: var(--text); }

  /* Fila secundaria */
  .two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
  @media (max-width: 680px) { .two-col { grid-template-columns: 1fr; } }

  .card {
    background: var(--surface); border: 1px solid var(--border);
    border-radius: 6px; overflow: hidden;
  }
  .card-title {
    font-size: 10px; text-transform: uppercase; letter-spacing: 0.1em;
    color: var(--dim); padding: 12px 16px; border-bottom: 1px solid var(--border);
  }

  /* Tabla de trades */
  table { width: 100%; border-collapse: collapse; }
  th { font-size: 10px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--dim);
       padding: 8px 12px; text-align: left; font-weight: 500; }
  td { font-family: var(--mono); font-size: 12px; padding: 7px 12px;
       border-top: 1px solid var(--border); }
  tr:hover td { background: rgba(255,255,255,.02); }
  .win  { color: var(--green); } .loss { color: var(--red); }
  .dir-up { color: #60a5fa; } .dir-dn { color: #c084fc; }

  /* Live status */
  .status-grid { padding: 14px 16px; display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .status-row { display: flex; justify-content: space-between; align-items: center; }
  .status-label { font-size: 11px; color: var(--dim); }
  .status-val   { font-family: var(--mono); font-size: 12px; }

  /* Mini bar WR */
  .wr-bar-wrap { padding: 14px 16px; }
  .wr-bar-label { display: flex; justify-content: space-between; font-size: 11px; color: var(--dim); margin-bottom: 6px; }
  .wr-bar { height: 6px; background: var(--border); border-radius: 3px; overflow: hidden; }
  .wr-bar-fill { height: 100%; border-radius: 3px; transition: width .4s ease; }

  /* Balance sparkline placeholder */
  .spark { padding: 14px 16px; }
  #spark-canvas { width: 100%; height: 60px; display: block; }

  /* Posición abierta */
  .open-pos { padding: 14px 16px; }
  .open-pos-none { font-size: 12px; color: var(--dim); font-family: var(--mono); }

  .dot { width: 7px; height: 7px; border-radius: 50%; display: inline-block; margin-right: 6px; }
  .dot.green { background: var(--green); box-shadow: 0 0 6px var(--green); }
  .dot.red   { background: var(--red);   box-shadow: 0 0 6px var(--red); }
  .dot.dim   { background: var(--muted); }

  .pill {
    display: inline-block; font-size: 10px; font-family: var(--mono);
    padding: 2px 8px; border-radius: 3px; letter-spacing: 0.04em;
  }
  .pill.win  { background: rgba(34,197,94,.12);  color: var(--green); }
  .pill.loss { background: rgba(239,68,68,.12);  color: var(--red); }

  footer { padding: 14px 24px; text-align: center; font-size: 11px; color: var(--muted); border-top: 1px solid var(--border); }
  #refresh-bar { height: 2px; background: var(--green); width: 100%; transform-origin: left; transition: transform 30s linear; }
</style>
</head>
<body>
<div id="refresh-bar"></div>
<header>
  <div class="logo">⚡ <span>latency</span>-bot</div>
  <div style="display:flex;gap:10px;align-items:center">
    <span id="mode-badge" class="badge">—</span>
    <span class="badge ok" id="ws-badge">WS</span>
    <span id="last-update">cargando...</span>
  </div>
</header>

<main>
  <div class="kpi-row" id="kpi-row">
    <div class="kpi"><div class="kpi-label">Balance</div><div class="kpi-value neu" id="k-balance">—</div><div class="kpi-sub" id="k-mode">—</div></div>
    <div class="kpi"><div class="kpi-label">PnL hoy</div><div class="kpi-value" id="k-pnl">—</div><div class="kpi-sub" id="k-pnl-sub">—</div></div>
    <div class="kpi"><div class="kpi-label">Win Rate</div><div class="kpi-value" id="k-wr">—</div><div class="kpi-sub" id="k-wr-sub">—</div></div>
    <div class="kpi"><div class="kpi-label">Fill Rate</div><div class="kpi-value" id="k-fill">—</div><div class="kpi-sub" id="k-fill-sub">—</div></div>
    <div class="kpi"><div class="kpi-label">BTC</div><div class="kpi-value neu" id="k-btc">—</div><div class="kpi-sub" id="k-poly">—</div></div>
  </div>

  <div class="two-col">
    <!-- Posición abierta + estado -->
    <div class="card">
      <div class="card-title">Estado en vivo</div>
      <div class="status-grid" id="live-status">
        <div class="status-row"><span class="status-label">Señales</span><span class="status-val" id="s-signals">—</span></div>
        <div class="status-row"><span class="status-label">Uptime</span><span class="status-val" id="s-uptime">—</span></div>
        <div class="status-row"><span class="status-label">Poly YES</span><span class="status-val" id="s-polyes">—</span></div>
        <div class="status-row"><span class="status-label">Slots activos</span><span class="status-val" id="s-slots">—</span></div>
      </div>
      <div style="padding: 0 16px 14px">
        <div class="card-title" style="padding:0;border:0;margin-bottom:10px">Posición abierta</div>
        <div class="open-pos-none" id="open-pos-text">Sin posición abierta</div>
      </div>
    </div>

    <!-- Win Rate visual -->
    <div class="card">
      <div class="card-title">Rendimiento hoy</div>
      <div class="wr-bar-wrap" id="wr-bars">
        <div class="wr-bar-label"><span>UP</span><span id="wr-up-pct">—</span></div>
        <div class="wr-bar"><div class="wr-bar-fill pos" id="wr-up-bar" style="width:0%"></div></div>
        <div style="height:10px"></div>
        <div class="wr-bar-label"><span>DOWN</span><span id="wr-dn-pct">—</span></div>
        <div class="wr-bar"><div class="wr-bar-fill" id="wr-dn-bar" style="width:0%;background:var(--blue)"></div></div>
      </div>
      <div style="padding: 0 16px 14px; display:grid; grid-template-columns:1fr 1fr 1fr; gap:8px; text-align:center;">
        <div><div class="kpi-label">Z 0-2</div><div class="kpi-value" style="font-size:16px" id="z-low">—</div></div>
        <div><div class="kpi-label">Z 2-3</div><div class="kpi-value" style="font-size:16px" id="z-mid">—</div></div>
        <div><div class="kpi-label">Z 3+</div><div class="kpi-value" style="font-size:16px" id="z-hi">—</div></div>
      </div>
    </div>
  </div>

  <!-- Últimos trades -->
  <div class="card">
    <div class="card-title">Últimos trades</div>
    <div style="overflow-x:auto">
      <table>
        <thead><tr>
          <th>Hora</th><th>Dir</th><th>Z</th><th>Score</th><th>Precio</th><th>PnL</th><th>Resultado</th>
        </tr></thead>
        <tbody id="trades-body">
          <tr><td colspan="7" style="color:var(--dim);text-align:center;padding:20px">Cargando...</td></tr>
        </tbody>
      </table>
    </div>
  </div>
</main>

<footer>Actualiza cada 30s · <a href="/?key=${key}&refresh=1" style="color:var(--dim)">forzar</a></footer>

<script>
const KEY = '${key}';
let balanceHistory = [];

function fmt(n, dec=2) { return n == null ? '—' : Number(n).toFixed(dec); }
function fmtUSD(n) {
  if (n == null) return '—';
  const s = Math.abs(n).toFixed(2);
  return (n >= 0 ? '+$' : '-$') + s;
}
function fmtUptime(s) {
  if (!s) return '—';
  const h = Math.floor(s/3600), m = Math.floor((s%3600)/60);
  return h + 'h ' + m + 'm';
}
function fmtTime(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleTimeString('es-AR', {hour:'2-digit',minute:'2-digit',second:'2-digit'});
}

async function loadHealth() {
  try {
    const r = await fetch('/health');
    const d = await r.json();
    document.getElementById('k-btc').textContent = d.btcPrice ? '$' + Number(d.btcPrice).toLocaleString('en',{maximumFractionDigits:0}) : '—';
    document.getElementById('s-polyes').textContent = d.polyYes ? d.polyYes.toFixed(3) : '—';
    document.getElementById('s-signals').textContent = d.signals ?? '—';
    document.getElementById('s-uptime').textContent = fmtUptime(d.uptime);
    document.getElementById('s-slots').textContent = d.openPositions ?? '—';
    const modeBadge = document.getElementById('mode-badge');
    modeBadge.textContent = d.mode === 'live' ? '🔴 LIVE' : '✓ PAPER';
    modeBadge.className = 'badge ' + (d.mode === 'live' ? 'live' : 'paper');
    document.getElementById('k-mode').textContent = d.mode === 'live' ? 'capital real' : 'paper trading';
  } catch(e) {}
}

async function loadStats() {
  try {
    const r = await fetch('/stats?key=' + KEY + '&days=1');
    const d = await r.json();
    if (d.error) return;

    // KPIs
    const pnlEl = document.getElementById('k-pnl');
    pnlEl.textContent = fmtUSD(d.pnl);
    pnlEl.className = 'kpi-value ' + (d.pnl > 0 ? 'pos' : d.pnl < 0 ? 'neg' : 'neu');
    document.getElementById('k-pnl-sub').textContent = (d.trades ?? 0) + ' trades hoy';

    const wrEl = document.getElementById('k-wr');
    wrEl.textContent = d.wr != null ? d.wr + '%' : '—';
    wrEl.className = 'kpi-value ' + (d.wr >= 55 ? 'pos' : d.wr >= 45 ? 'neu' : 'neg');
    document.getElementById('k-wr-sub').textContent = (d.wins??0) + 'W / ' + (d.losses??0) + 'L';

    const fillEl = document.getElementById('k-fill');
    fillEl.textContent = d.fill_rate != null ? d.fill_rate + '%' : '—';
    fillEl.className = 'kpi-value ' + (d.fill_rate >= 65 ? 'pos' : d.fill_rate >= 50 ? 'neu' : 'neg');
    document.getElementById('k-fill-sub').textContent = (d.nofills??0) + ' NO_FILLs';

    // Poly
    document.getElementById('k-poly').textContent = 'Poly YES: ' + (document.getElementById('s-polyes').textContent);

    // Barras WR por dirección
    const up = d.by_direction?.UP;
    const dn = d.by_direction?.DOWN;
    if (up) {
      document.getElementById('wr-up-pct').textContent = up.wr + '% (' + up.n + ' trades)';
      document.getElementById('wr-up-bar').style.width = up.wr + '%';
    }
    if (dn) {
      document.getElementById('wr-dn-pct').textContent = dn.wr + '% (' + dn.n + ' trades)';
      document.getElementById('wr-dn-bar').style.width = dn.wr + '%';
      document.getElementById('wr-dn-bar').style.background = dn.wr >= 55 ? 'var(--green)' : dn.wr >= 45 ? 'var(--yellow)' : 'var(--red)';
    }

    // Z-score buckets
    const zBuckets = d.by_zscore || {};
    const z0 = zBuckets['z_0_2']; const z1 = zBuckets['z_2_3']; const z2 = zBuckets['z_3_4'] || zBuckets['z_3_99'] || zBuckets['z_4_99'];
    document.getElementById('z-low').textContent = z0 ? z0.wr + '%' : '—';
    document.getElementById('z-low').className = 'kpi-value ' + (!z0 ? 'neu' : z0.wr >= 55 ? 'pos' : z0.wr >= 45 ? 'neu' : 'neg');
    document.getElementById('z-mid').textContent = z1 ? z1.wr + '%' : '—';
    document.getElementById('z-mid').className = 'kpi-value ' + (!z1 ? 'neu' : z1.wr >= 55 ? 'pos' : z1.wr >= 45 ? 'neu' : 'neg');
    document.getElementById('z-hi').textContent = z2 ? z2.wr + '%' : '—';
    document.getElementById('z-hi').className = 'kpi-value ' + (!z2 ? 'neu' : z2.wr >= 55 ? 'pos' : z2.wr >= 45 ? 'neu' : 'neg');

  } catch(e) {}
}

async function loadTrades() {
  try {
    const r = await fetch('/signals?key=' + KEY);
    const text = await r.text();
    const lines = text.trim().split('\\n').filter(Boolean);
    const all = lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const today = new Date(); today.setHours(0,0,0,0);
    const recent = all
      .filter(t => t.result === 'WIN' || t.result === 'LOSS')
      .filter(t => new Date(t.timestamp) >= today)
      .slice(-15).reverse();

    const tbody = document.getElementById('trades-body');
    if (!recent.length) {
      tbody.innerHTML = '<tr><td colspan="7" style="color:var(--dim);text-align:center;padding:20px">Sin trades hoy</td></tr>';
      return;
    }

    tbody.innerHTML = recent.map(t => {
      const pnlSign = t.pnl >= 0 ? 'pos' : 'neg';
      const dirClass = t.direction === 'UP' ? 'dir-up' : 'dir-dn';
      const dirArrow = t.direction === 'UP' ? '▲ UP' : '▼ DN';
      const hora = fmtTime(t.timestamp);
      const precio = t.filled_price ? '$' + Number(t.filled_price).toFixed(3) : '—';
      return \`<tr>
        <td>\${hora}</td>
        <td class="\${dirClass}">\${dirArrow}</td>
        <td>\${t.zscore != null ? Number(t.zscore).toFixed(1) : '—'}</td>
        <td>\${t.signalScore ?? '—'}</td>
        <td>\${precio}</td>
        <td class="\${pnlSign}">\${fmtUSD(t.pnl)}</td>
        <td><span class="pill \${t.result === 'WIN' ? 'win' : 'loss'}">\${t.result}</span></td>
      </tr>\`;
    }).join('');

    // Balance actual estimado
    const totalPnl = all.filter(t => (t.result==='WIN'||t.result==='LOSS') && new Date(t.timestamp)>=today)
      .reduce((s,t) => s+(t.pnl||0), 0);
    document.getElementById('k-balance').textContent = '~$' + (30 + totalPnl).toFixed(2);

    // Posición abierta
    const open = all.filter(t => !t.result || t.result === null).slice(-1)[0];
    const posEl = document.getElementById('open-pos-text');
    if (open) {
      posEl.innerHTML = \`<span class="dot green"></span><span style="color:var(--text)">\${open.direction} @ \${open.filled_price ? '$'+Number(open.filled_price).toFixed(3) : '?'}</span><span style="color:var(--dim);margin-left:8px">\${open.market?.split(' - ')[1] || ''}</span>\`;
    } else {
      posEl.innerHTML = '<span class="dot dim"></span><span style="color:var(--dim)">Sin posición abierta</span>';
    }

  } catch(e) {}
}

async function refresh() {
  document.getElementById('last-update').textContent = 'actualizando...';
  await Promise.all([loadHealth(), loadStats(), loadTrades()]);
  document.getElementById('last-update').textContent = 'actualizado ' + fmtTime(new Date().toISOString());
  // Reiniciar barra de progreso
  const bar = document.getElementById('refresh-bar');
  bar.style.transition = 'none';
  bar.style.transform = 'scaleX(1)';
  setTimeout(() => {
    bar.style.transition = 'transform 30s linear';
    bar.style.transform = 'scaleX(0)';
  }, 50);
}

refresh();
setInterval(refresh, 30000);
</script>
</body>
</html>`;
}

// Comparación en tiempo constante (se comparan los hash para igualar largos)
const _secretHash = crypto.createHash('sha256').update(SECRET).digest();
function isAuthorized(req, url) {
  const auth = req.headers.authorization || '';
  const given = auth.startsWith('Bearer ') ? auth.slice(7).trim() : url.searchParams.get('key');
  if (!SECRET || !given) return false;
  return crypto.timingSafeEqual(crypto.createHash('sha256').update(given).digest(), _secretHash);
}

// Cuenta líneas leyendo por stream (antes readFileSync de archivos de cientos de MB)
function countLines(filePath) {
  return new Promise((resolve, reject) => {
    let n = 0;
    fs.createReadStream(filePath)
      .on('data', (buf) => { for (let i = 0; i < buf.length; i++) if (buf[i] === 10) n++; })
      .on('end', () => resolve(n))
      .on('error', reject);
  });
}

const httpServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  
  if (url.pathname === '/health') {
    // Antigüedad del último dato de cada feed (ms). 503 si alguno pasa de HEALTH_MAX_AGE_MS
    // (10 s): el proceso puede estar vivo con un feed muerto.
    const feeds = healthProbe ? healthProbe() : null;
    const maxAge = parseInt(process.env.HEALTH_MAX_AGE_MS || '10000');
    const stale = feeds ? Object.entries(feeds).filter(([, v]) => v == null || v > maxAge).map(([k]) => k) : ['arrancando'];
    // 21/12: Chainlink cayó por falta de suscripción y este 503 hacía fallar cada deploy (Railway apaga el bot). El
    // chequeo de Railway exige solo los feeds de HEALTH_REQUIRED (por defecto binance y polymarket); Chainlink se informa
    // en stale_feeds y avisa por [FEED], pero no tumba el proceso: sin Chainlink B y los observadores ya no entran solos.
    const required = (process.env.HEALTH_REQUIRED || 'binance,polymarket').split(',').map(x => x.trim()).filter(Boolean);
    const blocking = feeds ? stale.filter(k => required.includes(k)) : stale;
    res.writeHead(blocking.length ? 503 : 200, { 'Content-Type': 'application/json' });
    const sigStats = (typeof signal !== 'undefined' && signal?.getStats) ? signal.getStats() : {};
    const trackerStats = (typeof tracker !== 'undefined' && tracker?.getStats) ? tracker.getStats() : {};
    res.end(JSON.stringify({
      status: blocking.length ? 'down' : stale.length ? 'degraded' : 'ok',
      stale_feeds: stale,
      feed_age_ms: feeds,
      mode: process.env.DRY_RUN === 'true' ? 'paper' : 'live',
      orderType: process.env.ORDER_TYPE || 'GTC',
      btcTrendFilter: parseInt(process.env.BTC_TREND_FILTER || '0'),
      uptime: process.uptime(),
      btcPrice: sigStats.lastPrice || null,
      polyYes: sigStats.polyYes || null,
      wins: trackerStats.wins || 0,
      losses: trackerStats.losses || 0,
      totalPnL: trackerStats.totalPnL || 0,
      openPositions: trackerStats.openPositions || 0,
      signals: sigStats.signals || 0,
    }));
    return;
  }

  // Todo lo que no es /health pide la clave (antes /phase2-status y /phase2-download
  // respondían sin clave): ?key=<clave> o header "Authorization: Bearer <clave>"
  if (!isAuthorized(req, url)) { res.writeHead(401); res.end('Unauthorized'); return; }

  if (url.pathname === '/open-snaps') {
    const file = path.join(process.env.DATA_DIR || '/data', 'open-snaps.jsonl');
    if (!fs.existsSync(file)) { res.writeHead(404); res.end('No open-snaps file yet'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Disposition': 'attachment; filename=open-snaps.jsonl' });
    fs.createReadStream(file).pipe(res);
    return;
  }

  if (url.pathname === '/signals') {
    const file = path.join(process.env.DATA_DIR || '/data', 'signals.jsonl');
    if (!fs.existsSync(file)) {
      res.writeHead(404); res.end('No signals file yet'); return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Disposition': 'attachment; filename=signals.jsonl',
    });
    fs.createReadStream(file).pipe(res);
    return;
  }

  if (url.pathname === '/research') {
    const file = process.env.RESEARCH_FILE || path.join(process.env.DATA_DIR || '/data', 'market-research.jsonl');
    if (!fs.existsSync(file)) {
      res.writeHead(404); res.end('No research file yet — activar RESEARCH_MODE=true'); return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Disposition': 'attachment; filename=market-research.jsonl',
    });
    fs.createReadStream(file).pipe(res);
    return;
  }

  // PHASE 1: Endpoint para descargar fills.jsonl con T3-T7 latency data
  if (url.pathname === '/fills') {
    const file = path.join(process.env.DATA_DIR || '/data', 'fills.jsonl');
    if (!fs.existsSync(file)) {
      res.writeHead(404); res.end('No fills file yet'); return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Disposition': 'attachment; filename=fills.jsonl',
    });
    fs.createReadStream(file).pipe(res);
    return;
  }

  // ─── Modo sombra: descargas y reporte ───────────────────────────────────
  if ((url.pathname === '/shadow-markets' || url.pathname === '/shadow-ticks')) {
    const file = url.pathname === '/shadow-markets' ? SHADOW_MARKETS_FILE : SHADOW_TICKS_FILE;
    if (!fs.existsSync(file)) { res.writeHead(404); res.end('Todavía no hay datos del modo sombra'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename=${path.basename(file)}` });
    fs.createReadStream(file).pipe(res);
    return;
  }
  if (url.pathname === '/shadow-report') {
    // Corre el reporte en un proceso aparte para no frenar el bot
    const { execFile } = require('child_process');
    const script = path.join(__dirname, '..', 'scripts', 'shadow-report.js');
    const args = [script, SHADOW_MARKETS_FILE, SHADOW_TICKS_FILE];
    if (url.searchParams.get('since')) args.push(`--since=${url.searchParams.get('since')}`);
    execFile(process.execPath, args, { timeout: 60000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      res.writeHead(err ? 500 : 200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(err ? `Error: ${err.message}\n${stderr}` : stdout);
    });
    return;
  }
  if (url.pathname === '/shadow-status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(shadowRef ? shadowRef.getStats() : { enabled: false }));
    return;
  }

  if (url.pathname === '/stats') {
    // Resumen liviano sin bajar el log completo: /stats?key=X&days=1
    const days = parseInt(url.searchParams.get('days') || '1');
    const summary = signalLogger.getDailySummary(days);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(summary, null, 2));
    return;
  }

  if (url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(getDashboardHTML(SECRET));
    return;
  }

  // PHASE 2: Endpoint para diagnósticos
  if (url.pathname === '/phase2-status') {
    try {
      const DATA_DIR = process.env.DATA_DIR || '/data';
      const files = {
        binanceRaw: path.join(DATA_DIR, 'binance-raw.jsonl'),
        polymarketRaw: path.join(DATA_DIR, 'polymarket-raw.jsonl'),
        botEvents: path.join(DATA_DIR, 'bot-events.jsonl'),
      };

      const status = {};
      for (const [name, filePath] of Object.entries(files)) {
        if (fs.existsSync(filePath)) {
          const stats = fs.statSync(filePath);
          const lines = await countLines(filePath);
          status[name] = {
            exists: true,
            size: (stats.size / 1024).toFixed(2) + ' KB',
            lines: lines,
            path: filePath
          };
        } else {
          status[name] = { exists: false, lines: 0, path: filePath };
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        timestamp: new Date().toISOString(),
        dataDir: DATA_DIR,
        status: status
      }, null, 2));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // PHASE 2: Endpoint para descargar JSONL
  if (url.pathname === '/phase2-download') {
    try {
      const fileName = url.searchParams.get('file');
      if (!fileName) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing file parameter. Use: ?file=binance-raw or ?file=polymarket-raw or ?file=bot-events' }));
        return;
      }

      const DATA_DIR = process.env.DATA_DIR || '/data';
      const allowedFiles = {
        'binance-raw': path.join(DATA_DIR, 'binance-raw.jsonl'),
        'polymarket-raw': path.join(DATA_DIR, 'polymarket-raw.jsonl'),
        'bot-events': path.join(DATA_DIR, 'bot-events.jsonl'),
      };

      const filePath = allowedFiles[fileName];
      if (!filePath) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid file. Allowed: binance-raw, polymarket-raw, bot-events' }));
        return;
      }

      if (!fs.existsSync(filePath)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'File not found: ' + filePath }));
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson',
        'Content-Disposition': `attachment; filename="${fileName}.jsonl"`,
      });
      fs.createReadStream(filePath).pipe(res);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  res.writeHead(401); res.end('Unauthorized');
});

httpServer.listen(PORT, () => {
  logger.info(`🌐 HTTP server en puerto ${PORT} — endpoints: /signals?key=X | /fills?key=X | /stats?key=X`);
});

// Respaldo del estado (balances, posiciones e intentos) antes de que nadie lo lea: DATA_DIR/backup/<fecha>/
try {
  const bk = require('./state-backup').backupState();
  if (bk.skipped) logger.info(`[BACKUP] sin respaldo (${bk.skipped})`);
  else logger.info(`[BACKUP] ${bk.copied.length} archivo(s), ${(bk.bytes / 1024).toFixed(0)} KB → ${bk.dest}${bk.skippedBig.length ? ` | grandes salteados: ${bk.skippedBig.join(', ')}` : ''}${bk.removed.length ? ` | borrados ${bk.removed.length} respaldos viejos` : ''}`);
} catch (e) { logger.warn(`[BACKUP] falló: ${e.message} (el bot sigue)`); }
const tracker = new PnLTracker();
const activePositions = new Map();
let shuttingDown = false;       // SIGTERM: no abrir posiciones nuevas
let healthProbe = null;         // () => { binance, chainlink, polymarket } antigüedad en ms (lo define main)
const shutdownHooks = [];       // tareas de apagado (cancelar órdenes en real)
require('./retention').start(); // borra grabaciones/crudos viejos del volumen cada hora

// Backtest de reglas de entrada sobre shadow-ticks.jsonl (solo análisis: escribe
// /data/backtest-report.json y una línea [BACKTEST]). Proceso aparte para no frenar el bot.
function runBacktest() {
  const { execFile } = require('child_process');
  execFile(process.execPath, [path.join(__dirname, '..', 'scripts', 'backtest.js')],
    { timeout: 10 * 60000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      if (err) logger.warn(`[BACKTEST] falló: ${err.message} ${String(stderr || '').slice(0, 300)}`);
      else for (const line of stdout.trim().split('\n')) if (line.trim()) logger.info(line);
      // Después, el mismo backtest sobre las otras sombras, una tras otra: BTC 15 min [BACKTEST-15M…], ETH 15 min
      // [BACKTEST-ETH15M…], BTC horario [BACKTEST-1H…] y ETH 5 min [BACKTEST-ETH5M…] (BACKTEST_15M=off apaga todas)
      // (los horarios no cobran comisión: su backtest corre con TAKER_FEE_RATE=0)
      if (process.env.BACKTEST_15M !== 'off') runBacktest15m([['btc15m', '15M'], ['eth15m', 'ETH15M'], ['btc1h', '1H', { TAKER_FEE_RATE: '0' }], ['eth5m', 'ETH5M']]);
    });
}
function runBacktest15m(series) {
  if (!series.length) return;
  const [[id, tag, env], ...rest] = series;
  const { execFile } = require('child_process');
  const dir = process.env.DATA_DIR || '/data';
  const inFile = path.join(dir, `shadow-ticks-${id}.jsonl`);
  // recién rotado (retention.js) el actual todavía no existe: alcanza con un pedazo <base>.<fecha>.jsonl
  let has = fs.existsSync(inFile);
  if (!has) try { has = fs.readdirSync(dir).some(n => n.startsWith(`shadow-ticks-${id}.`)); } catch (_) {}
  if (!has) return runBacktest15m(rest);
  execFile(process.execPath, [path.join(__dirname, '..', 'scripts', 'backtest.js'), inFile, path.join(dir, `backtest-report-${id}.json`)],
    { timeout: 10 * 60000, maxBuffer: 1 << 20, env: { ...process.env, ...env } }, (err, stdout, stderr) => {
      if (err) logger.warn(`[BACKTEST-${tag}] falló: ${err.message} ${String(stderr || '').slice(0, 300)}`);
      else for (const line of stdout.trim().split('\n')) if (line.trim()) logger.info(line.replace(/^\[BACKTEST/, `[BACKTEST-${tag}`));
      runBacktest15m(rest);
    });
}
if (process.env.BACKTEST_ENABLED !== 'false') {
  setTimeout(runBacktest, 2 * 60000).unref();
  setInterval(runBacktest, 12 * 3600000).unref();
}

// Chequeo previo a real, SOLO LECTURA (scripts/preflight-real.js): credenciales, saldo,
// órdenes abiertas, geobloqueo y latencia al CLOB; no envía órdenes ni mueve fondos.
// Líneas [PREFLIGHT] al arrancar (+3 min) y cada 24 h. PREFLIGHT_REAL=false lo apaga.
function runPreflight() {
  const { execFile } = require('child_process');
  execFile(process.execPath, [path.join(__dirname, '..', 'scripts', 'preflight-real.js')],
    { timeout: 3 * 60000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      for (const line of String(stdout || '').split('\n')) if (line.startsWith('[PREFLIGHT]')) logger.info(line);
      if (err) logger.warn(`[PREFLIGHT] falló: ${err.message} ${String(stderr || '').slice(0, 300)}`);
    });
}
if (process.env.PREFLIGHT_REAL !== 'false') {
  setTimeout(runPreflight, 3 * 60000).unref();
  setInterval(runPreflight, 24 * 3600000).unref();
}

// Informe de ejecución real vs paper ([EJECUCION], solo lectura de /data): 5 min después de
// arrancar y cada 6 h. EXEC_REPORT=false lo apaga.
// Reconciliación con los trades de Polymarket ([RECONCILIA], solo lectura del CLOB): solo en
// real, cada hora; las diferencias van a Discord. RECONCILE_LIVE=false la apaga.
function runReportScript(script, tag, onWarn) {
  const { execFile } = require('child_process');
  execFile(process.execPath, [path.join(__dirname, '..', 'scripts', script)],
    { timeout: 3 * 60000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      const warns = [];
      for (const line of String(stdout || '').split('\n')) {
        if (!line.startsWith(tag)) continue;
        if (line.includes('⚠️')) { logger.warn(line); warns.push(line); } else logger.info(line);
      }
      if (warns.length && onWarn) onWarn(warns);
      if (err) logger.warn(`${tag} falló: ${err.message} ${String(stderr || '').slice(0, 300)}`);
    });
}
if (process.env.EXEC_REPORT !== 'false') {
  const run = () => runReportScript('exec-report.js', '[EJECUCION]');
  setTimeout(run, 5 * 60000).unref();
  setInterval(run, 6 * 3600000).unref();
}
if (!config.DRY_RUN && process.env.RECONCILE_LIVE !== 'false') {
  const run = () => runReportScript('reconcile-live.js', '[RECONCILIA]',
    warns => alertOperational('Reconciliación con Polymarket', warns.slice(0, 5).join('\n')));
  setTimeout(run, 6 * 60000).unref();
  setInterval(run, 3600000).unref();
}

let lastTradeTime = 0;
const COOLDOWN = config.COOLDOWN_SECONDS * 1000; // configurable via Railway

async function main() {
  logger.info('═'.repeat(70));
  logger.info('🎯 LATENCY BOT - Versión Final');
  const buildCommit = process.env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 7) || process.env.GIT_COMMIT?.slice(0, 7) || 'local';
  logger.info(`📦 BUILD: ${buildCommit}`);
  try {
    const { execSync } = require('child_process');
    const gitCommit = execSync('git rev-parse --short HEAD 2>/dev/null || echo "unknown"').toString().trim();
    const gitMsg = execSync('git log -1 --pretty=format:"%s" 2>/dev/null || echo ""').toString().trim().slice(0, 60);
    logger.info(`🔖 GIT: ${gitCommit} — ${gitMsg}`);
  } catch (e) { /* sin git disponible */ }
  logger.info('═'.repeat(70));
  logger.info(`Modo: ${config.DRY_RUN ? 'PAPER TRADING ✓' : 'LIVE 🔴'}`);
  logger.info(`Cooldown: ${COOLDOWN/1000}s | Min edge: ${config.MIN_EDGE_PCT}%`);
  logger.info('');

  // ──────────────────────────────────────────────────────────────────
  // CRITICAL ENV VARS LOGGING — FASE 2 DEBUG
  // ──────────────────────────────────────────────────────────────────
  logger.info('📊 CRITICAL CONFIGURATION (checking which filter blocks trades):');
  logger.info(`├─ DRY_RUN: ${config.DRY_RUN}`);
  logger.info(`├─ TRADING_HOURS_ENABLED: ${config.TRADING_HOURS_ENABLED}`);
  logger.info(`├─ TRADING_HOURS_BLOCKED_UTC: [${config.TRADING_HOURS_BLOCKED_UTC.join(', ')}]`);
  logger.info(`├─ ZSCORE_THRESHOLD: ${config.ZSCORE_THRESHOLD}`);
  logger.info(`├─ MOVE_PCT_THRESHOLD: ${config.MOVE_PCT_THRESHOLD}%`);
  logger.info(`├─ MIN_VELOCITY: ${config.MIN_VELOCITY}%/s`);
  logger.info(`├─ MIN_EDGE_PCT: ${config.MIN_EDGE_PCT}%`);
  logger.info(`├─ MAX_REALISTIC_EDGE: ${config.MAX_REALISTIC_EDGE}%`);
  logger.info(`├─ IMBALANCE_MAX: ${config.IMBALANCE_MAX}`);
  logger.info(`├─ MIN_SIGNAL_SCORE: ${config.MIN_SIGNAL_SCORE}`);
  logger.info(`├─ MAX_SIGNAL_SCORE: ${config.MAX_SIGNAL_SCORE}`);
  logger.info(`├─ MIN_TICKS_REQUIRED: ${config.MIN_TICKS_REQUIRED}`);
  logger.info(`├─ SIGNAL_WINDOW: ${config.SIGNAL_WINDOW}`);
  logger.info(`├─ MIN_SECONDS_REMAINING: ${config.MIN_SECONDS_REMAINING}s`);
  logger.info(`├─ MAX_SECONDS_REMAINING: ${config.MAX_SECONDS_REMAINING}s`);
  logger.info(`├─ BTC_TREND_FILTER: ${config.BTC_TREND_FILTER} USD/hour`);
  logger.info(`├─ LATE_ENTRY_MODE: ${config.LATE_ENTRY_MODE}`);
  logger.info(`├─ DUAL_ENTRY_MODE: ${config.DUAL_ENTRY_MODE}`);
  logger.info(`├─ MARKET_RETRY: ${config.MARKET_RETRY}`);
  logger.info(`├─ ORDER_TYPE: ${config.ORDER_TYPE}`);
  logger.info(`├─ PRICE_TOLERANCE: ${config.PRICE_TOLERANCE}`);
  logger.info(`├─ PAPER_FILL_RATE: ${config.PAPER_FILL_RATE * 100}%`);
  logger.info(`├─ FAIR_VOL_MULT: ${process.env.FAIR_VOL_MULT || '1.4'}`);
  logger.info(`└─ ORDER_SIZE_USDC: ${config.ORDER_SIZE_USDC} USDC`);
  logger.info('');

  // Log additional environment variables not in config.js
  logger.info('📋 ADDITIONAL ENV VARS:');
  const relevantEnvVars = [
    'MAX_POLY_MOVE',
    'POLY_EXTREME_THRESHOLD',
    'POLY_SENSITIVITY',
    'BTC_TREND_WINDOW_HOURS_LONG',
    'BTC_TREND_FILTER_10M',
    'MAX_PRICE_AGE_MS',
    'DYNAMIC_SIZE_SCALE',
    'RESEARCH_MODE',
    // Cómo se mandan las órdenes reales (solo aplican con DRY_RUN=false)
    'DUAL_FILL_ORDER',
    'USE_FAK',
    'FAK_MAX_ATTEMPTS',
    'FAK_RETRY_MS',
    'MARKET_RETRY_ATTEMPTS',
    'FILL_RETRY',
    'ORDER_SPLIT',
    'MAX_ACTIVE_POSITIONS',
    'MAX_ENTRIES_PER_MARKET',
    'MAX_DAILY_LOSS_USDC',
    'TRADING_PAUSED'
  ];
  for (const varName of relevantEnvVars) {
    const val = process.env[varName];
    logger.info(`├─ ${varName}: ${val || '(not set)'}`);
  }
  logger.info('└─ END OF CONFIG DUMP');
  logger.info('');

  alertBotStart({ dryRun: config.DRY_RUN });

  // Historial de precio BTC con timestamp para filtro de tendencia exacto
  const btcPriceHistory = []; // [{price, ts}] — ventana de 1 hora (filtro rápido)
  const BTC_TREND_WINDOW_MS = 60 * 60 * 1000; // 1 hora en ms

  // Segundo historial para el filtro de ventana larga — detecta derivas lentas
  // y sostenidas que el filtro de 1 hora no puede ver (ej: BTC +$1800 en 38hs
  // a ~$60/hora, nunca supera $500/hora pero acumula una tendencia real).
  // Controlado por BTC_TREND_FILTER_LONG y BTC_TREND_WINDOW_HOURS_LONG.
  const btcPriceHistoryLong = []; // [{price, ts}]
  const BTC_TREND_WINDOW_HOURS_LONG = parseFloat(process.env.BTC_TREND_WINDOW_HOURS_LONG || '4');
  const BTC_TREND_WINDOW_MS_LONG = BTC_TREND_WINDOW_HOURS_LONG * 60 * 60 * 1000;

  // Tercer historial: ventana de 10 minutos para detectar movimientos bruscos
  // rápidos. Complementa al de 1h (sacudidas) y al de 4h (derivas lentas).
  // Controlado por BTC_TREND_FILTER_10M (umbral en $, default 0 = desactivado).
  const btcPriceHistory10m = []; // [{price, ts}]
  const BTC_TREND_WINDOW_10M_MS = 10 * 60 * 1000; // 10 minutos

  // Ventana deslizante de isBuyerMaker — últimos 20 ticks de Coinbase
  // Ratio > 0.7 = compradores agresivos (momentum UP), < 0.3 = vendedores (momentum DOWN)
  const btcBuyerMakerWindow = []; // [true/false] — true = tick iniciado por comprador
  const BTC_BUYER_MAKER_WINDOW = 20; // últimos N ticks

  const signal = new SignalEngine();
  const poly = new PolymarketClient();
  const ws = new BinanceWS();        // Binance primary (bookTicker ~10-15ms)
  const wsCoinbase = new BinanceWS({ source: 'coinbase' }); // referencia BTC-USD (no entra a la señal)
  const polyWs = new PolymarketWS();
  poly.setPolyWs(polyWs);
  polyWs.startImbalanceSampler(); // para registrar el movimiento del book en cada entrada

  healthProbe = () => { try {
    const now = Date.now();
    const age = (t) => (t ? now - t : null);
    const clLast = clSpot.getLast?.();
    const rtds = clRTDS.diag || {};
    const clAt = Math.max(clLast?.received || 0, rtds.last_received_60s || 0) || null;
    return {
      binance: age(ws.getLastPrice().timestamp),
      chainlink: age(clAt),
      polymarket: age(polyWs._lastDataAt || null),
    };
  } catch (_) { return null; } }; // null = todavía arrancando

  // Alerta de feed caído: un feed sin datos más de FEED_ALERT_SEC (60 s) avisa por Discord
  // una vez, y de nuevo cuando se recupera
  const FEED_ALERT_MS = parseInt(process.env.FEED_ALERT_SEC || '60') * 1000;
  const feedDown = new Set();
  setInterval(() => {
    const f = healthProbe && healthProbe();
    if (!f) return;
    for (const [name, ageMs] of Object.entries(f)) {
      const down = ageMs == null || ageMs > FEED_ALERT_MS;
      if (down && !feedDown.has(name) && process.uptime() > 120) {
        feedDown.add(name);
        logger.error(`[FEED] ${name} sin datos hace ${ageMs == null ? '—' : Math.round(ageMs / 1000) + ' s'}`);
        alertOperational(`Feed caído: ${name}`, `sin datos hace ${ageMs == null ? 'siempre' : Math.round(ageMs / 1000) + ' s'}`);
      } else if (!down && feedDown.has(name)) {
        feedDown.delete(name);
        logger.info(`[FEED] ${name} recuperado`);
        alertOperational(`Feed recuperado: ${name}`, '');
      }
    }
  }, 15000).unref();

  // ─── Arranque: posiciones restauradas y reconciliación ────────────────────
  // Las posiciones restauradas ocupan su slot hasta el cierre del mercado (antes
  // activePositions arrancaba vacío y se podía volver a entrar en el mismo mercado) y
  // cuentan como acciones ya en poder para el cálculo de fills por saldo.
  for (const p of tracker.getOpenPositions()) {
    const id = p.posId || p.id;
    const endMs = new Date(p.endDate).getTime();
    if (endMs > Date.now()) {
      activePositions.set(id, { exposure: p.usdcIn || p.entryPrice * p.size,
        openTime: new Date(p.openedAt).getTime() || Date.now(),
        marketId: p.marketId || p.gammaId, entryType: p.entryType || 'early' });
      setTimeout(() => activePositions.delete(id), endMs - Date.now());
    }
    poly.noteHeldShares(p.tokenId, p.size);
  }
  if (activePositions.size) logger.info(`[ARRANQUE] ${activePositions.size} posición(es) restaurada(s) ocupan slot hasta el cierre de su mercado`);
  if (!config.DRY_RUN) {
    // Órdenes que quedaron vivas de la corrida anterior (p. ej. una GTD de respaldo): cancelar
    const c = await poly.cancelAllOrders();
    if (c.ok) logger.info(`[ARRANQUE] cancelAll: ${c.canceled ?? 0} orden(es) abierta(s) cancelada(s)`);
    else { logger.error(`[ARRANQUE] cancelAll falló: ${c.error}`); alertOperational('cancelAll al arrancar falló', c.error); }
    // Reconciliar posiciones restauradas contra el saldo real del token
    for (const p of tracker.getOpenPositions()) {
      if (!p.tokenId) continue;
      const bal = await poly.getTokenBalance(p.tokenId);
      if (bal == null) { logger.warn(`[RECONCILIAR] ${p.id}: no se pudo leer el saldo del token`); continue; }
      if (bal + 0.01 < p.size) {
        const msg = `${p.id}: el tracker tiene ${p.size} acciones y la wallet ${bal}`;
        logger.warn(`[RECONCILIAR] ⚠️ ${msg}${new Date(p.endDate).getTime() > Date.now() ? ' — se ajusta al saldo' : ' (mercado cerrado: pudo haberse cobrado)'}`);
        if (new Date(p.endDate).getTime() > Date.now() && bal > 0) p.size = parseFloat(bal.toFixed(4));
        alertOperational('Posición no coincide con la wallet', msg);
      } else logger.info(`[RECONCILIAR] ${p.id}: ${p.size} acciones OK (saldo ${bal})`);
    }
  }
  // Apagado ordenado: en real, cancelar las órdenes abiertas
  shutdownHooks.push(async () => {
    if (config.DRY_RUN) return;
    const c = await poly.cancelAllOrders();
    logger.warn(`[SHUTDOWN] cancelAll: ${c.ok ? `${c.canceled ?? 0} cancelada(s)` : `falló (${c.error})`}`);
  });

  // ─── Instrumentación observacional (NO afecta trading) ────────────────────
  const clRTDS    = new ChainlinkRTDS();   // TWAP 30s + 60s de Chainlink
  // Modo sombra: modelo de valor justo que solo observa y registra (SHADOW_MODE=false lo apaga)
  const fairValue = new FairValue();
  // Solo los ticks de Binance BTC/USDT (sin Coinbase): modelo de los mercados horarios, que resuelven con la vela de Binance
  const bnFv = new FairValue();
  const shadow = process.env.SHADOW_MODE === 'false' ? null : new Shadow({ fairValue, polyWs, rtds: clRTDS });
  if (shadow) {
    shadowRef = shadow; shadow.setSignalFn(() => signal.snapshot()); shadow.start();
    // Flujo de trades por mercado (21/12, solo registro en SHADOW-JSON flow)
    polyWs.onTrade = (tr) => shadow.recordTrade(tr);
    // Observador MK, maker (21/12, solo paper; src/paper-maker.js). PAPER_MK=off lo apaga
    if (process.env.PAPER_MK !== 'off') {
      try {
        const { PaperMaker } = require('./paper-maker');
        const mk = new PaperMaker({ logger, label: m => marketLabel(m?.question) });
        shadow.setMaker(mk);
        logger.info(`[PAPER-MK] ✅ ${mk.describe()}`);
        logger.info(mk.summary());
        const h = setInterval(() => logger.info(mk.summary()), 60 * 60000); h.unref?.();
      } catch (e) { logger.warn(`[PAPER-MK] no arrancó: ${e.message}`); }
    }
    // Mercados cerrados que esperaban a Gamma al reiniciar: se retoman, y se guardan al apagar
    shadow.restorePending();
    shutdownHooks.push(async () => { const n = shadow.savePending(); if (n) logger.info(`[SHUTDOWN] shadow: ${n} mercado(s) esperando a Gamma guardados`); });
  }
  // Segunda conexión al WS de Polymarket, solo de medición (src/ws-probe.js): sigue los tokens de la
  // principal y no entra a ninguna decisión; [WS-DUAL] cada minuto, y su ask al decidir en
  // [PAPER-REST] (A) y [PAPER-B] REST. WS_PROBE=off la apaga.
  let wsProbe = null;
  if (process.env.WS_PROBE !== 'off') {
    const { WsProbe } = require('./ws-probe');
    wsProbe = new WsProbe().attach(polyWs).start();
    shutdownHooks.push(async () => wsProbe.stop());
    logger.info(`[WS-DUAL] ✅ ${wsProbe.describe()}`);
  }
  // Paper B: segunda cuenta de paper con la regla anclada, en paralelo (no toca las decisiones
  // del bot). PAPER_B_ENABLED=false la apaga. Necesita el shadow (muestras y ganador oficial).
  if (shadow && process.env.PAPER_B_ENABLED !== 'false') {
    const { PaperB } = require('./paper-b');
    const paperB = new PaperB({ polyWs, probe: wsProbe });
    shadow.setPaperB(paperB);
    paperB.start();
    logger.info(`[PAPER-B] ✅ Cuenta B activa — ${paperB.describe()}`);
    logger.info(paperB.summary());
    if (process.env.PAPER_B_FILTERS !== 'off') {
      try {
        const { PaperBFilters } = require('./paper-b-filters');
        // BTC de Chainlink al decidir (clSpot y chainlinkNowcast se definen más abajo; solo se usan cuando B intenta)
        const bFilters = new PaperBFilters({ spotFn: () => ({ now: chainlinkNowcast(), last: clSpot.getLast(), ago10: clSpot.getPriceAt(Date.now() - 10000) }) });
        shadow.setBFilters(bFilters);
        paperB.onAttempt = (pos, m) => bFilters.onAttempt(pos, m);
        bFilters.start();
        logger.info(`[B-FILTROS] ✅ ${bFilters.describe()}`);
        logger.info(bFilters.summary());
      } catch (e) { logger.warn(`[B-FILTROS] no arrancó (B sigue igual): ${e.message}`); }
    }
    // Observadores O1 (B temprano) y O3 (momentum temprano): cuentas aparte, no tocan a B (src/paper-b-variants.js)
    if (process.env.PAPER_B_VARIANTS !== 'off') {
      try {
        const { createVariants } = require('./paper-b-variants');
        for (const pv of createVariants({ polyWs })) {
          shadow.addPaperVariant(pv);
          pv.start();
          pv.log.info(`[${pv.tag}] ✅ Observador ${pv.name} activo (no toca a B) — ${pv.describe()}`);
          pv.log.info(pv.summary());
        }
      } catch (e) { logger.warn(`[PAPER-O] observadores no arrancaron (B sigue igual): ${e.message}`); }
    }
  }
  // Horas con el WS de Polymarket sin datos (src/ws-stale.js): cada reconexión del watchdog queda en
  // DATA_DIR/ws-stale.jsonl para que el backtest y el resumen del mes de los filtros las dejen afuera
  try {
    const { WsStaleLog } = require('./ws-stale');
    const wsStaleLog = new WsStaleLog();
    polyWs.onWatchdog = (now, reason) => wsStaleLog.record(now, reason);
  } catch (e) { logger.warn(`[WS-STALE] no arrancó: ${e.message}`); }
  // Paper CAL: cuenta de paper de la señal de calibración de BTC 5 min (bitácora 16/11). PAPER_CAL_ENABLED=false la apaga.
  if (shadow && process.env.PAPER_CAL_ENABLED !== 'false') {
    const { PaperCal } = require('./paper-cal');
    const paperCal = new PaperCal();
    shadow.setPaperCal(paperCal);
    paperCal.start();
    logger.info(`[PAPER-CAL] ✅ Cuenta CAL activa — ${paperCal.describe()}`);
    logger.info(paperCal.summary());
  }
  // Chequeo del libro: el mejor bid/ask del WS contra la API REST de Polymarket cada 30 s (solo
  // registro; con la segunda conexión, también la de ella). BOOK_CHECK_MS=0 lo apaga.
  if (process.env.BOOK_CHECK_MS !== '0') {
    const { BookCheck } = require('./book-check');
    new BookCheck({ polyWs, probe: wsProbe }).start();
    logger.info(`[BOOK-CHECK] ✅ Comparando el libro del WS con la API REST de Polymarket cada ${Math.round(parseInt(process.env.BOOK_CHECK_MS || '30000') / 1000)} s`);
  }
  const mRecorder = new MarketRecorder();  // timeline completo por mercado
  clRTDS.onUpdate((event) => mRecorder.recordChainlink(event));
  // Precio spot Chainlink BTC/USD — la fuente con la que resuelve Polymarket
  const clSpot = new ChainlinkSpot();

  // ─── Fuente de Chainlink: CHAINLINK_SOURCE = rtds (default) | polybolt | both | dual ──
  // RTDS (ws-live-data) quedó como legado el 15/09/2026 y Polymarket retira sus temas de
  // precio ~23/10; el reemplazo es PolyBolt (ws-live-v2, pide credenciales CLOB). rtds: como
  // siempre. both: RTDS sigue siendo la fuente y PolyBolt corre al lado solo para comparar
  // ([POLYBOLT-CMP] y PolyBolt en [PTB-CHECK]). polybolt: PolyBolt alimenta clSpot/clRTDS
  // (sin TWAP de 30 s). dual: las dos alimentan los mismos historiales (spot y TWAP 60 s);
  // entra el primero que llega y el repetido se descarta, así que si una se apaga el bot
  // sigue con la otra sin reiniciar ([CHAINLINK-DUAL] cada minuto).
  const CHAINLINK_SOURCE = (process.env.CHAINLINK_SOURCE || 'rtds').toLowerCase();
  let polybolt = null;
  // Chainlink ETH/USD por la misma conexión de PolyBolt, solo para las sombras de ETH 5 y 15 min (SERIES_SHADOW_ETH=off apaga las dos)
  let ethPrice = null;
  if (['polybolt', 'both', 'dual'].includes(CHAINLINK_SOURCE)) {
    const { PolyBoltClient } = require('./chainlink-polybolt');
    const ethShadow = process.env.SERIES_SHADOW_ETH !== 'off';
    polybolt = new PolyBoltClient({ getCreds: () => poly.getApiCreds(), extraSymbols: ethShadow ? ['ethusd'] : [] });
    if (ethShadow) {
      const { AuxPrice } = require('./aux-price');
      ethPrice = new AuxPrice({ symbol: 'ethusd' });
      polybolt.onExtra((sym, kind, pt) => { if (sym === 'ethusd') ethPrice.onPoint(kind, pt); });
    }
    if (CHAINLINK_SOURCE === 'polybolt' || CHAINLINK_SOURCE === 'dual') {
      // Mismo formato que RTDS para que el resto del bot no cambie
      polybolt.onSpot(pt => clSpot._handle({ src: 'polybolt', topic: 'crypto_prices_chainlink',
        payload: { symbol: 'btc/usd', timestamp: pt.ts, value: pt.value } }));
      polybolt.onTwap(pt => clRTDS._handle({ src: 'polybolt', topic: 'crypto_prices_twap_sixty',
        payload: { symbol: 'btc/usd', timestamp: pt.ts, value: pt.value, full_accuracy_value: String(pt.value) } }, pt.received));
    }
    polybolt.connect();
    const desc = {
      both: ' (RTDS manda, PolyBolt solo compara)',
      polybolt: ' (PolyBolt alimenta spot y TWAP 60 s; sin TWAP 30 s)',
      dual: ' (RTDS y PolyBolt alimentan spot y TWAP 60 s; entra el primero que llega; si una se apaga sigue la otra)',
    };
    logger.info(`[CHAINLINK] Fuente: ${CHAINLINK_SOURCE}${desc[CHAINLINK_SOURCE]}`);
  }
  if (CHAINLINK_SOURCE !== 'polybolt') { clRTDS.connect(); clSpot.connect(); }

  // Modo dual: cada minuto, de qué fuente entró cada punto y cuándo llegó el último de cada
  // una; aviso (una vez) cuando una deja de traer TWAP > 2 min y cuando vuelve
  if (CHAINLINK_SOURCE === 'dual') {
    const t0 = Date.now(), down = {};
    const NAME = { rtds: 'RTDS', polybolt: 'PolyBolt' };
    setInterval(() => {
      const now = Date.now();
      const fmt = (st) => ['rtds', 'polybolt'].map(k => {
        const x = st[k];
        return x ? `${NAME[k]} primero ${x.first}, repetidos ${x.dup}, último hace ${Math.round((now - x.last) / 1000)}s` : `${NAME[k]} sin datos`;
      }).join(' | ');
      logger.info(`[CHAINLINK-DUAL] TWAP60: ${fmt(clRTDS.bySrc)} || spot: ${fmt(clSpot.bySrc)} | PolyBolt ${polybolt.diag.authed ? 'autenticado' : `sin auth (${polybolt.diag.last_error || '—'})`}`);
      if (now - t0 > 120000) {
        for (const k of ['rtds', 'polybolt']) {
          const x = clRTDS.bySrc[k];
          const silent = !x || now - x.last > 120000;
          if (silent && !down[k]) { down[k] = true; logger.warn(`[CHAINLINK-DUAL] ⚠️ ${NAME[k]} sin TWAP hace más de 2 min — el bot sigue con la otra fuente`); }
          else if (!silent && down[k]) { down[k] = false; logger.info(`[CHAINLINK-DUAL] ${NAME[k]} volvió a traer TWAP`); }
        }
      }
      for (const st of [clRTDS.bySrc, clSpot.bySrc]) for (const x of Object.values(st)) { x.first = 0; x.dup = 0; }
    }, 60000).unref();
  }

  // Modo both: diferencia por segundo entre RTDS y PolyBolt (spot y TWAP 60 s), resumen
  // cada minuto con detalle de los segundos que difieren más de $0.01
  if (CHAINLINK_SOURCE === 'both') {
    setInterval(() => {
      const now = Date.now(), from = now - 65000, to = now - 5000;
      const cmp = (pbHist, rtHist) => {
        const rt = new Map(rtHist.filter(x => x.ts > from && x.ts <= to).map(x => [x.ts, x.value]));
        const pb = pbHist.filter(x => x.ts > from && x.ts <= to);
        let n = 0, sumAbs = 0, maxAbs = 0, onlyPb = 0; const big = [];
        for (const x of pb) {
          if (!rt.has(x.ts)) { onlyPb++; continue; }
          const d = x.value - rt.get(x.ts); n++; sumAbs += Math.abs(d); maxAbs = Math.max(maxAbs, Math.abs(d));
          if (Math.abs(d) > 0.01 && big.length < 5) big.push(`${new Date(x.ts).toISOString().slice(11, 19)} Δ${d >= 0 ? '+' : ''}${d.toFixed(2)}`);
          rt.delete(x.ts);
        }
        return `n=${n} Δmedia=$${n ? (sumAbs / n).toFixed(3) : 'n/a'} Δmáx=$${maxAbs.toFixed(2)} solo PolyBolt=${onlyPb} solo RTDS=${rt.size}${big.length ? ` | ${big.join(', ')}` : ''}`;
      };
      logger.info(`[POLYBOLT-CMP] spot: ${cmp(polybolt.hist.spot, clSpot._history)} || TWAP60: ${cmp(polybolt.hist.twap, clRTDS._hist[60])} | PolyBolt ${polybolt.diag.authed ? 'autenticado' : `sin auth (${polybolt.diag.last_error || '—'})`}`);
    }, 60000).unref();
  }
  const priceToBeat = new PriceToBeat();
  // Diagnóstico al arrancar: ¿Polymarket resuelve contra openPrice (Chainlink) o contra priceToBeat?
  const ptbBackfillHours = parseFloat(process.env.PTB_BACKFILL_HOURS || '24');
  if (ptbBackfillHours > 0) {
    setTimeout(() => priceToBeat.backfill(ptbBackfillHours)
      .catch(e => logger.warn(`[PTB-BACKFILL] error: ${e.message}`)), 30000);
  }
  let lastEarlySkipLog = 0; // throttle del log [SKIP] muy pronto
  // "Price to Beat" según Chainlink: precio en el inicio de la ventana (lazy, se cachea)
  const chainlinkStrike = (market) => {
    if (!market?.startTime) return null;
    if (market.strike_chainlink != null) return market.strike_chainlink;
    const px = clSpot.getPriceAt(market.startTime, 10000);
    // Fijarlo solo cuando ya llegó el precio del instante de apertura (llega ~1.5 s tarde);
    // antes, usar el último disponible como provisorio.
    if (px != null && (clSpot.getLast()?.ts ?? 0) >= market.startTime) market.strike_chainlink = px;
    return px;
  };
  // Los mercados resuelven con el TWAP de 60 s de Chainlink (reglas del mercado y
  // cryptoMarketConfig twapLookbackSeconds=60): UP si el TWAP al cierre >= precio de inicio.
  // Strike TWAP = promedio de Chainlink en el minuto previo a la apertura (se fija cuando llegó
  // el punto de la apertura).
  const TWAP_WINDOW_MS = 60000;
  // TWAP 60 s publicado por Chainlink (RTDS) en la apertura: exacto, o interpolado si el feed
  // tuvo un hueco justo ahí (03/10: 3 de ~60 aperturas caían a Binance por gaps de 7-8 s).
  const rtdsStrike = (market) => {
    const rt = clRTDS.getTwapAt(60, market.startTime, 1000);
    if (rt != null && clRTDS.hasTwapAfter(60, market.startTime)) return { value: rt, origin: 'rtds' };
    if (rt == null && process.env.STRIKE_TWAP_INTERP !== 'false') {
      const ip = clRTDS.getTwapInterp?.(60, market.startTime);
      if (ip != null) return { value: ip, origin: 'rtds_interp' };
    }
    return null;
  };
  const twapStrike = (market) => {
    if (!market?.startTime) return null;
    if (market.strike_twap != null) return market.strike_twap;
    // Verificado con [PTB-CHECK]: priceToBeat oficial == TWAP 60 s publicado por Chainlink (RTDS)
    // en el instante de apertura (Δ $0.00). Usarlo cuando está; si no, el promedio propio.
    // Se fija solo cuando llegó el punto del segundo exacto de la apertura (~1-2 s tarde);
    // antes devuelve el último valor como provisorio.
    const r = rtdsStrike(market);
    if (r) { market.strike_twap = r.value; market.strike_twap_origin = r.origin; return r.value; }
    const rt = clRTDS.getTwapAt(60, market.startTime, 1000);
    // Promedio propio del spot de Chainlink: solo si el RTDS no está publicando.
    const tw = clSpot.getTwap(market.startTime, TWAP_WINDOW_MS);
    const rtdsAlive = Date.now() - (clRTDS.getLatestTWAP(60)?.received_ts ?? 0) < 10000;
    if (tw && !rtdsAlive && (clSpot.getLast()?.ts ?? 0) >= market.startTime) {
      market.strike_twap = tw.value; market.strike_twap_origin = 'promedio_spot'; return tw.value;
    }
    return rt ?? tw?.value ?? null;
  };

  // Ticks crudos de Binance (90 s) — resolución fina para comparar con Chainlink
  const bnTape = []; // [{ ts (recepción local), price }]
  const bnPriceAt = (ts) => {
    for (let i = bnTape.length - 1; i >= 0; i--) if (bnTape[i].ts <= ts) return bnTape[i].price;
    return null;
  };
  // Chainlink refleja a Binance con un desfase (lagEstimateMs, medido abajo):
  // CL(t) ≈ BN(t − desfase) − base. Proyección = último CL + movimiento de Binance
  // desde (t_CL − desfase) hasta ahora ≈ el valor que Chainlink va a publicar dentro
  // de ~desfase ms. La base USDT/USD se cancela al usar solo el delta.
  let lagEstimateMs = 0; // 0 hasta la primera medición
  const chainlinkNowcast = () => {
    const last = clSpot.getLast();
    if (!last || Date.now() - last.ts > 10000) return null;
    const bnThen = bnPriceAt(last.ts - lagEstimateMs);
    const bnNow = bnTape.length ? bnTape[bnTape.length - 1].price : null;
    return bnThen != null && bnNow != null ? last.value + (bnNow - bnThen) : last.value;
  };

  // Medición del atraso de Chainlink vs Binance, resumen cada 5 min:
  // - llegada: recepción − timestamp de origen de Chainlink
  // - desfase: el k que mejor alinea cada cambio de Chainlink con el de Binance k ms antes
  const LAG_OFFSETS = [0, 250, 500, 750, 1000, 1250, 1500, 2000, 2500, 3000];
  const lag = { n: 0, arrival: [], sqErr: LAG_OFFSETS.map(() => 0), basisSum: 0, basisN: 0, prev: null };
  const basisSamples = []; // [{ ts (recepción), d = Binance − Chainlink }] para binanceClBasis()
  clSpot.onUpdate((pt) => {
    const arrival = pt.received - pt.ts;
    if (arrival < 0 || arrival > 10000) return; // snapshot histórico
    lag.arrival.push(arrival);
    const bnAtTs = bnPriceAt(pt.ts);
    if (bnAtTs != null) {
      lag.basisSum += bnAtTs - pt.value; lag.basisN++;
      basisSamples.push({ ts: pt.received, d: bnAtTs - pt.value });
    }
    const prev = lag.prev;
    lag.prev = pt;
    if (!prev || pt.ts - prev.ts > 5000) return;
    const dCl = pt.value - prev.value;
    const errs = [];
    for (const k of LAG_OFFSETS) {
      const a = bnPriceAt(pt.ts - k), b = bnPriceAt(prev.ts - k);
      if (a == null || b == null) return;
      errs.push((dCl - (a - b)) ** 2);
    }
    errs.forEach((e, i) => { lag.sqErr[i] += e; });
    lag.n++;
  });
  setInterval(() => {
    if (lag.n < 20 || !lag.arrival.length) return;
    const arr = [...lag.arrival].sort((x, y) => x - y);
    const pct = q => arr[Math.min(arr.length - 1, Math.floor(q * arr.length))];
    const rmse = lag.sqErr.map(s => Math.sqrt(s / lag.n));
    const best = rmse.indexOf(Math.min(...rmse));
    const basis = lag.basisN ? (lag.basisSum / lag.basisN).toFixed(2) : 'n/a';
    lagEstimateMs = LAG_OFFSETS[best];
    logger.info(`[CL-LAG] n=${lag.n} | llegada p50=${pct(0.5)}ms p90=${pct(0.9)}ms | desfase vs Binance=${LAG_OFFSETS[best]}ms (rmse $${rmse[best].toFixed(2)} vs $${rmse[0].toFixed(2)} sin desfase) | base BN−CL=$${basis}`);
    lag.n = 0; lag.arrival = []; lag.sqErr = LAG_OFFSETS.map(() => 0); lag.basisSum = 0; lag.basisN = 0;
  }, 5 * 60 * 1000);

  // Base Binance − Chainlink (BTCUSDT cotiza ~$17 arriba de BTC/USD): promedio móvil de
  // los últimos 10 min de las mismas muestras que usa [CL-LAG]. null con menos de 20.
  const BASIS_WINDOW_MS = 10 * 60000;
  function binanceClBasis() {
    const cut = Date.now() - BASIS_WINDOW_MS;
    while (basisSamples.length && basisSamples[0].ts < cut) basisSamples.shift();
    if (basisSamples.length < 20) return null;
    return basisSamples.reduce((s, x) => s + x.d, 0) / basisSamples.length;
  }
  // Precio de Binance llevado a la escala del strike del mercado: si el strike es de
  // Chainlink (o Binance ya ajustado) se resta la base; si es Binance crudo, no.
  function bnVsStrike(market, bnPrice) {
    if (bnPrice == null) return null;
    if (market?.strike_source === 'binance') return bnPrice;
    const b = binanceClBasis();
    return b != null ? bnPrice - b : bnPrice;
  }

  // Strike del mercado = TWAP 60 s de Chainlink en el segundo exacto de la apertura (con lo
  // que resuelve Polymarket; Gamma publica priceToBeat recién al cierre). El punto llega
  // ~1-2 s tarde: se reintenta cada 500 ms y mientras tanto el mercado no genera señales.
  // A los 10 s sin TWAP: Binance en la apertura menos la base medida.
  const STRIKE_RETRY_MS = 500, STRIKE_WAIT_MAX_MS = 10000;
  function captureOpenStrike(m, bnAtOpen) {
    if (m.strikePrice) return; // strike explícito en la descripción del mercado
    m.binance_at_open = bnAtOpen ?? null;
    m.strike_pending = true;
    const t0 = Date.now();
    const finish = (strike, source) => {
      m.strike_pending = false;
      m.market_strike_price_captured_at_open = strike;
      m.strike_source = source;
      m.strike_basis = binanceClBasis();
      const f2 = v => (v == null ? 'n/a' : `$${v.toFixed(2)}`);
      const diff = strike != null && m.binance_at_open != null ? m.binance_at_open - strike : null;
      const origin = source === 'chainlink_twap' ? ` (${m.strike_twap_origin})` : '';
      const msg = `[STRIKE] ${marketLabel(m.question)} | strike_source=${source}${origin} | strike TWAP=${f2(m.strike_twap)} | Binance@apertura=${f2(m.binance_at_open)} | diferencia=${diff == null ? 'n/a' : (diff >= 0 ? '+' : '') + diff.toFixed(2)} | base BN−CL=${f2(m.strike_basis)} | strike=${f2(strike)} | espera=${((Date.now() - t0) / 1000).toFixed(1)}s`;
      if (source === 'chainlink_twap') logger.info(msg); else logger.warn(msg);
      if (cachedMarket === m) {
        const btcNow = btcPriceHistory.length ? btcPriceHistory[btcPriceHistory.length - 1].price : null;
        const adj = bnVsStrike(m, btcNow);
        if (strike != null && adj != null) {
          const d = adj - strike;
          logger.info(`[POLY] Strike BTC (${source}): $${strike.toFixed(2)} | BTC actual (Binance−base): $${adj.toFixed(2)} | diff: ${d >= 0 ? '+' : ''}${d.toFixed(2)}`);
        }
        mRecorder.setStrike?.(m.conditionId || m.gammaId, strike, source);
      }
    };
    const attempt = () => {
      if (!m.strike_pending) return;
      twapStrike(m);
      if (m.strike_twap != null) {
        finish(m.strike_twap, 'chainlink_twap');
        if (m.strike_twap_origin === 'promedio_spot' && process.env.STRIKE_LATE_UPGRADE !== 'false') setTimeout(upgrade, STRIKE_RETRY_MS * 2);
        return;
      }
      if (Date.now() - t0 < STRIKE_WAIT_MAX_MS) return void setTimeout(attempt, STRIKE_RETRY_MS);
      const base = binanceClBasis();
      if (m.binance_at_open != null && base != null) finish(m.binance_at_open - base, 'binance_ajustado');
      // Sin base medida todavía: Binance crudo (los cálculos no le restan la base)
      else finish(m.binance_at_open, m.binance_at_open != null ? 'binance' : null);
      if (process.env.STRIKE_LATE_UPGRADE !== 'false') setTimeout(upgrade, STRIKE_RETRY_MS * 2);
    };
    // El TWAP suele aparecer unos segundos después del fallback (04/10 10:35: gap de 18 s
    // del RTDS, binance_ajustado erró $22.77 y el TWAP llegó a +20 s con Δ $0.36). Si llega
    // dentro de STRIKE_UPGRADE_MAX_MS se reemplaza el strike; con MAX_ENTRY 240 s todavía no
    // se pudo haber entrado.
    const upgradeMaxMs = Number(process.env.STRIKE_UPGRADE_MAX_MS) || 60000;
    // También el promedio propio (promedio_spot, sin RTDS en la apertura) se reemplaza por el
    // valor publicado si este llega: 04/10 21:55 el promedio erró $3.92 contra priceToBeat.
    const upgrade = () => {
      const prev = `${m.strike_source || 'n/a'}${m.strike_twap_origin === 'promedio_spot' ? ' (promedio_spot)' : ''} $${m.market_strike_price_captured_at_open?.toFixed(2) ?? 'n/a'}`;
      if (m.strike_source === 'chainlink_twap') {
        if (m.strike_twap_origin !== 'promedio_spot') return;
        const r = rtdsStrike(m);
        if (r) {
          m.strike_twap = r.value; m.strike_twap_origin = r.origin;
          logger.warn(`[STRIKE] Mejora tardía: ${prev} → TWAP Chainlink (${r.origin})`);
          return finish(r.value, 'chainlink_twap');
        }
      } else {
        twapStrike(m);
        if (m.strike_twap != null) {
          logger.warn(`[STRIKE] Mejora tardía: ${prev} → TWAP Chainlink (${m.strike_twap_origin})`);
          finish(m.strike_twap, 'chainlink_twap');
          if (m.strike_twap_origin !== 'promedio_spot') return;
        }
      }
      if (Date.now() - t0 < upgradeMaxMs) setTimeout(upgrade, STRIKE_RETRY_MS * 2);
    };
    // Primer intento después del bloque de apertura (que registra el mercado en el recorder)
    setImmediate(attempt);
  }
  // ─────────────────────────────────────────────────────────────────────────

  // (User WebSocket eliminado: autenticaba con un header y esperaba {type,data}, que no es
  // el protocolo de Polymarket — nunca detectó un fill. Los fills se confirman por getOrder.)

  let cachedMarket = null;
  let nextMarketCache = null;   // FIX A: mercado pre-fetcheado
  let lastPolyPrice = '';
  let preFetchScheduled = false;

  // FIX A: calcular timestamp del próximo mercado de 5 minutos
  function getNextWindowTs() {
    const now = Math.floor(Date.now() / 1000);
    const currentWindow = now - (now % 300);
    return currentWindow + 300; // próximo múltiplo de 300s
  }

  // FIX A: pre-fetchear el próximo mercado antes de que el actual cierre
  async function preFetchNextMarket() {
    if (preFetchScheduled) return;
    preFetchScheduled = true;
    const nextTs = getNextWindowTs();
    const msUntilNext = (nextTs * 1000) - Date.now();
    // Pre-fetchear 30s antes del próximo mercado
    const delay = Math.max(0, msUntilNext - 30000);
    logger.info(`[POLY] Pre-fetch próximo mercado en ${Math.round(delay/1000)}s (T-30s antes de apertura)`);
    setTimeout(async () => {
      preFetchScheduled = false;
      const m = await poly.findNextBTCMarket(nextTs);
      if (m) {
        nextMarketCache = m;
        logger.info(`[POLY] ✅ Próximo mercado pre-cacheado: ${m.question}`);
      }
    }, delay);
  }

  let _polyUpdateBusy = false;
  async function actualizarPrecioPolymarket() {
    if (_polyUpdateBusy) return; // la corrida anterior todavía no terminó
    _polyUpdateBusy = true;
    try {
      await _actualizarPrecioPolymarket();
    } catch (err) {
      logger.error(`[POLY] actualizarPrecioPolymarket: ${err?.stack || err?.message || err}`);
    } finally {
      _polyUpdateBusy = false;
    }
  }
  async function _actualizarPrecioPolymarket() {
    // Cambio de mercado por horario. Antes solo se soltaba el mercado cuando Gamma
    // lo marcaba resuelto o cuando llegaba una señal post-cierre, y el bot seguía
    // en el mercado viejo 1-107s después de la apertura del nuevo.
    if (cachedMarket?.endDate && Date.now() >= new Date(cachedMarket.endDate).getTime()) {
      logger.info(`[POLY] ⏱️ Mercado cerrado por horario — activando el siguiente`);
      // Resultado del mercado para evaluar la probabilidad justa también en señales
      // no operadas. Chainlink = fuente de resolución de Polymarket (UP si cierre >= inicio);
      // Binance queda como comparación.
      const fmtRes = (s, c) => `strike=$${s.toFixed(2)} close=$${c.toFixed(2)} (${c - s >= 0 ? '+' : ''}${(c - s).toFixed(2)}) → ${c >= s ? 'UP' : 'DOWN'}`;
      const mkt = cachedMarket;
      const mktEndMs = new Date(mkt.endDate).getTime();
      const closeCtx = closeMarketAtRotation(mkt);
      const bnS = mkt.strikePrice || mkt.market_strike_price_captured_at_open;
      const bnC = btcPriceHistory.length ? btcPriceHistory[btcPriceHistory.length - 1].price : signal.getStats()?.lastPrice;
      // El precio de Chainlink del instante de cierre llega ~1.5 s tarde: esperar 3 s para
      // no tomar el del segundo anterior.
      setTimeout(() => {
        const clS = chainlinkStrike(mkt);
        const clC = clSpot.getPriceAt(mktEndMs, 10000);
        const twS = clSpot.getTwap(mkt.startTime, TWAP_WINDOW_MS)?.value ?? null;
        const twC = clSpot.getTwap(mktEndMs, TWAP_WINDOW_MS)?.value ?? null;
        const rtS = clRTDS.getTwapAt(60, mkt.startTime);
        const rtC = clRTDS.getTwapAt(60, mktEndMs);
        const parts = [];
        if (twS != null && twC != null) parts.push(`TWAP60 ${fmtRes(twS, twC)}`);
        saveOpenSnaps(mkt, rtS != null && rtC != null ? (rtC >= rtS ? 'UP' : 'DOWN') : null, rtS, rtC);
        const ofOut = rtS != null && rtC != null ? (rtC >= rtS ? 'UP' : 'DOWN') : null;
        if (ofOut || !paperOF?.hasPending(mkt)) {
          try { paperOF?.settle(mkt, ofOut); } catch (e) { logger.warn(`[PAPER-OF] cierre: ${e.message}`); }
        } else {
          // Sin TWAP del RTDS (sin Chainlink): esperar el resultado oficial de Polymarket (Gamma
          // publica outcomePrices al resolver); se reintenta hasta 15 min después del cierre.
          const delays = [90, 150, 240, 360, 600, 900];
          const tryOf = async (i) => {
            let out = null;
            try { out = await priceToBeat.officialOutcome(mkt.startTime); } catch (_) { /* reintento */ }
            if (out || i >= delays.length - 1) {
              try { paperOF.settle(mkt, out, out ? 'oficial' : null); } catch (e) { logger.warn(`[PAPER-OF] cierre: ${e.message}`); }
              return;
            }
            setTimeout(() => tryOf(i + 1), (delays[i + 1] - delays[i]) * 1000);
          };
          setTimeout(() => tryOf(0), delays[0] * 1000);
        }
        // Resultado para el cierre: TWAP RTDS (fuente de Polymarket) > TWAP propio > spot Chainlink
        const win = (a, b) => (a != null && b != null) ? (b >= a ? 'UP' : 'DOWN') : null;
        const winRt = win(rtS, rtC), winTw = win(twS, twC), winCl = win(clS, clC);
        finishMarketClose(closeCtx, winRt || winTw || winCl,
          winRt ? 'rtds_twap60' : winTw ? 'twap60_propio' : winCl ? 'chainlink_spot' : null);
        if (rtS != null && rtC != null) parts.push(`RTDS-TWAP60 ${fmtRes(rtS, rtC)}`);
        if (clS != null && clC != null) parts.push(`CL spot ${fmtRes(clS, clC)}`);
        if (bnS && bnC) parts.push(`BN−base ${fmtRes(bnS, bnVsStrike(mkt, bnC))} (aprox., strike ${mkt.strike_source || 'n/a'})`);
        const label = marketLabel(mkt.question);
        if (parts.length) logger.info(`[MARKET-RESULT] ${label} | ${parts.join(' | ')}`);
        // Precio de referencia oficial de Polymarket, cuando ya resolvió
        setTimeout(() => {
          priceToBeat.report(label, mkt.startTime, { strike: clS, close: clC, twapStrike: twS, twapClose: twC, rtdsStrike: rtS, rtdsClose: rtC,
            pbStrike: polybolt ? polybolt.valueAt('twap', mkt.startTime) : undefined,
            pbClose: polybolt ? polybolt.valueAt('twap', mktEndMs) : undefined })
            .catch(e => logger.warn(`[PTB] error: ${e.message}`));
        }, 90000);
      }, 3000);
      if (RESEARCH_MODE && marketResearch.isActive()) {
        marketResearch.closeMarket({
          finalPrice: signal.getStats()?.lastPrice,
          winner: (livePolyYes ?? 0.5) >= 0.5 ? 'UP' : 'DOWN',
        });
      }
      cachedMarket = null;
      lastPolyPrice = '';
    }

    // Si no hay mercado activo, usar el pre-cacheado si está disponible
    if (!cachedMarket?.gammaId) {
      if (nextMarketCache) {
        // Verificar que el próximo mercado ya empezó
        const now = Date.now();
        const marketStart = new Date(nextMarketCache.endDate).getTime() - 300000;
        if (now >= marketStart) {
          cachedMarket = nextMarketCache;
          cachedMarket.startTime = marketStart;
          cachedMarket.endTime = new Date(nextMarketCache.endDate).getTime();
          nextMarketCache = null;
          // Strike = TWAP 60 s de Chainlink en la apertura (captureOpenStrike). Binance en la
          // apertura queda como referencia y como respaldo ajustado por la base.
          const btcPriceNow = btcPriceHistory.length > 0
            ? btcPriceHistory[btcPriceHistory.length - 1].price
            : (signal.getStats()?.lastPrice || null);
          if (btcPriceNow) logger.info(`[POLY] 📍 Binance @apertura: $${btcPriceNow.toLocaleString()} (strike: TWAP Chainlink, pendiente)`);
          captureOpenStrike(cachedMarket, btcPriceNow);
          logger.info(`[POLY] ✅ Mercado pre-cacheado activado: ${cachedMarket.question}`);
          logger.info(`[POLY] yesToken: ${cachedMarket.yesTokenId}`);
          logger.info(`[POLY] noToken: ${cachedMarket.noTokenId}`);
          // Fix B: suscribir al nuevo mercado via WS
          polyWs.unsubscribeAll();
          polyWs.subscribe(cachedMarket.yesTokenId, cachedMarket.noTokenId, new Date(cachedMarket.endDate).getTime());
          shadow?.startMarket({
            marketId: cachedMarket.conditionId, gammaId: cachedMarket.gammaId, question: cachedMarket.question,
            endTs: new Date(cachedMarket.endDate).getTime(),
            yesTokenId: cachedMarket.yesTokenId, noTokenId: cachedMarket.noTokenId,
            botStrike: cachedMarket.binance_at_open || null, // respaldo del shadow: compara contra Binance
          });
          // Mercado nuevo: descartar precio WS del mercado anterior
          lastWsPriceAt = 0; livePolyYes = null; livePolyNo = null;
          // Bootstrap topOfBook con REST una vez — siembra el dato antes del primer tick WS
          if (poly.clobClient) {
            polyWs.bootstrapTopOfBook(cachedMarket.yesTokenId, poly.clobClient).catch(() => {});
            polyWs.bootstrapTopOfBook(cachedMarket.noTokenId, poly.clobClient).catch(() => {});
          }
          if (RESEARCH_MODE) {
            marketResearch.startMarket({
              marketId: cachedMarket.conditionId || cachedMarket.gammaId,
              question: cachedMarket.question,
              endDate: cachedMarket.endDate,
              priceAtOpen: signal.getStats()?.lastPrice || 0,
            });
          }
          // El strike (y su log "[POLY] Strike BTC") se completa en captureOpenStrike
          const effectiveStrike = cachedMarket.strikePrice || cachedMarket.market_strike_price_captured_at_open;
          // ── MarketRecorder: inicio del mercado ─────────────────────────
          mRecorder.startMarket({
            market_id:     cachedMarket.conditionId || cachedMarket.gammaId,
            question:      cachedMarket.question,
            start_ts:      Date.now(),
            end_ts:        cachedMarket.endDate ? new Date(cachedMarket.endDate).getTime() : null,
            strike_price:  effectiveStrike || null,
            strike_source: cachedMarket.strikePrice ? 'polymarket_description' : 'pendiente',  // se completa con STRIKE_SET
          });
          // ────────────────────────────────────────────────────────────────
        }
      }
      // Si no hay pre-cache, buscar normalmente
      if (!cachedMarket?.gammaId) {
        const m = await poly.findBTCMarket();
        if (m) {
          const marketEndTime = new Date(m.endDate).getTime();
          const marketStartTime = marketEndTime - 300000; // 5 minutos atrás
          m.startTime = marketStartTime;
          m.endTime = marketEndTime;
          cachedMarket = m;
          // Strike = TWAP 60 s de Chainlink en la apertura (captureOpenStrike). Al arrancar a
          // mitad de mercado puede no haber TWAP de la apertura: a los 10 s usa Binance − base.
          const btcPriceNow = btcPriceHistory.length > 0
            ? btcPriceHistory[btcPriceHistory.length - 1].price
            : (signal.getStats()?.lastPrice || null);
          if (btcPriceNow) logger.info(`[POLY] 📍 Binance ahora: $${btcPriceNow.toLocaleString()} (strike: TWAP Chainlink de la apertura, pendiente)`);
          captureOpenStrike(m, btcPriceNow);

          // PHASE 2: Log MARKET_START
          const bookSnapStart = polyWs.getBookSnapshot();
          phase2Logger.logBotEvent('MARKET_START', {
            market_id: m.yesTokenId,
            market_start_ms: marketStartTime,
            market_end_ms: marketEndTime,
            event_timestamp_ms: Date.now(),
            official_strike_price: m.strikePrice || null,
            yes_price_snapshot: livePolyYes,
            no_price_snapshot: livePolyNo,
            yes_bid_snapshot: bookSnapStart?.yes_bid,
            yes_ask_snapshot: bookSnapStart?.yes_ask,
            no_bid_snapshot: bookSnapStart?.no_bid,
            no_ask_snapshot: bookSnapStart?.no_ask,
            btc_price_snapshot: signal.getStats()?.lastPrice || null,
          });

          logger.info(`[POLY] Mercado: ${m.question}`);
          logger.info(`[POLY] yesToken: ${m.yesTokenId}`);
          logger.info(`[POLY] noToken: ${m.noTokenId}`);
          // Fix B: suscribir al WS de Polymarket para precio en tiempo real
          polyWs.unsubscribeAll();
          polyWs.subscribe(m.yesTokenId, m.noTokenId, new Date(m.endDate).getTime());
          shadow?.startMarket({
            marketId: m.conditionId, gammaId: m.gammaId, question: m.question,
            endTs: new Date(m.endDate).getTime(),
            yesTokenId: m.yesTokenId, noTokenId: m.noTokenId,
            botStrike: m.binance_at_open || null, // respaldo del shadow: compara contra Binance
          });
          // Mercado nuevo: descartar precio WS del mercado anterior
          lastWsPriceAt = 0; livePolyYes = null; livePolyNo = null;
          if (poly.clobClient) {
            polyWs.bootstrapTopOfBook(m.yesTokenId, poly.clobClient).catch(() => {});
            polyWs.bootstrapTopOfBook(m.noTokenId, poly.clobClient).catch(() => {});
          }
          if (RESEARCH_MODE) {
            marketResearch.startMarket({
              marketId: m.conditionId || m.gammaId,
              question: m.question,
              endDate: m.endDate,
              priceAtOpen: signal.getStats()?.lastPrice || 0,
            });
          }
          // ── MarketRecorder: inicio del mercado (path sin pre-cache) ────────
          mRecorder.startMarket({
            market_id:     m.conditionId || m.gammaId,
            question:      m.question,
            start_ts:      Date.now(),
            end_ts:        m.endDate ? new Date(m.endDate).getTime() : null,
            strike_price:  m.strikePrice || m.market_strike_price_captured_at_open || null,
            strike_source: m.strikePrice ? 'polymarket_description' : 'pendiente',  // se completa con STRIKE_SET
          });
          // ──────────────────────────────────────────────────────────────────
        } else {
          return;
        }
      }
      // Al arrancar con mercado activo — pre-fetchear el siguiente inmediatamente
      // sin esperar al último minuto (evita perder mercados después de redeploys)
      if (cachedMarket?.gammaId && !nextMarketCache && !preFetchScheduled) {
        preFetchNextMarket();
      }
    }

    if (!cachedMarket?.gammaId) return;
    try {
      const res = await fetch(`https://gamma-api.polymarket.com/markets/${cachedMarket.gammaId}`, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) {
        logger.warn(`[POLY] Gamma API error: ${res.status}`);
        return;
      }
      const data = await res.json();
      if (data.outcomePrices) {
        const prices = typeof data.outcomePrices === 'string'
          ? JSON.parse(data.outcomePrices)
          : data.outcomePrices;
        const yes = parseFloat(prices[0]);
        const no = parseFloat(prices[1]);
        if (yes >= 0.05 && yes <= 0.95) {
          // Gamma outcomePrices llega con minutos de atraso. Antes pisaba el precio
          // del WS cada 2s y además reseteaba polyUpdatedAt, así que el chequeo
          // POLY_PRICE_STALE (3s) nunca saltaba y señales/filtros usaban precios viejos.
          // Ahora Gamma solo alimenta la señal si el WS no mandó nada en 5s.
          const wsFresh = lastWsPriceAt && (Date.now() - lastWsPriceAt) < 5000;
          if (!wsFresh) signal.updatePolyPrice(yes, no, 'gamma');
          const tag = `YES=${yes.toFixed(3)} NO=${no.toFixed(3)}`;
          if (tag !== lastPolyPrice) {
            logger.info(`[POLY] ${tag}`);
            lastPolyPrice = tag;
          }
          if (RESEARCH_MODE && marketResearch.isActive()) {
            marketResearch.recordTick({
              btcPrice: signal.getStats()?.lastPrice,
              polyYes: yes, polyNo: no,
            });
          }
          // FIX A: pre-fetchear próximo mercado cuando quedan ~60s
          if (!cachedMarket?.endDate) return;
          const msRestantes = new Date(cachedMarket.endDate).getTime() - Date.now();
          if (msRestantes < 60000 && msRestantes > 0 && !nextMarketCache) {
            preFetchNextMarket();
          }
        }
        // Precio extremo en Gamma ya no suelta el mercado: el cambio es por horario
        // (arriba). Soltarlo antes del cierre hacía que findBTCMarket re-tomara el
        // mismo mercado cada 2s y re-capturara el strike "de apertura" a mitad de ventana.
      }
    } catch (err) {
      logger.warn(`[POLY] Error actualizando precio: ${err.message}`);
    }
  }

  // Fix B: callback del WS de Polymarket — precio en tiempo real (<50ms)
  // Guardamos el último precio en variables locales para que el signal-logger
  // pueda leerlas dinámicamente en los snapshots t0/t1/t2/t5 — antes leía
  // del objeto de señal que quedaba estático desde el momento de la señal.
  let livePolyYes = null;
  let livePolyNo  = null;
  let lastWsPriceAt = 0; // último precio recibido por WS — Gamma solo es fallback
  let lastLoggedPolyYes = null;
  let lastLoggedPolyAt = 0;

  polyWs.onPrice((yes, no) => {
    signal.updatePolyPrice(yes, no);
    livePolyYes = yes;
    livePolyNo  = no;
    lastWsPriceAt = Date.now();
    // ── MarketRecorder: precio Polymarket ──────────────────────────────────
    const bookSnap = polyWs.getBookSnapshot();
    mRecorder.recordPolymarket({
      yes, no,
      bid_yes: bookSnap?.yes_bid_depth ?? null, ask_yes: bookSnap?.yes_ask_depth ?? null,
      bid_no:  bookSnap?.no_bid_depth  ?? null, ask_no:  bookSnap?.no_ask_depth  ?? null,
      received_ts: Date.now(),
    });
    // ────────────────────────────────────────────────────────────────────────

    // PHASE 2: Log raw Polymarket data — CADA update
    // PHASE 2: Log all Polymarket updates (even when no active market)
    phase2Logger.logPolymarketRaw(
      {
        yes_price: yes,
        no_price: no,
        yes_mid: yes,
        no_mid: no,
        yes_bid: bookSnap?.yes_bid,
        yes_ask: bookSnap?.yes_ask,
        no_bid: bookSnap?.no_bid,
        no_ask: bookSnap?.no_ask,
        yes_bid_size: bookSnap?.yes_bid_size,
        yes_ask_size: bookSnap?.yes_ask_size,
        no_bid_size: bookSnap?.no_bid_size,
        no_ask_size: bookSnap?.no_ask_size,
        yes_spread: bookSnap?.yes_spread,
        no_spread: bookSnap?.no_spread,
        timestamp: Date.now(),
        event_source: 'ws',
      },
      {
        tokenId: cachedMarket?.yesTokenId || null,
        market_start_time: cachedMarket?.startTime || null,
        market_end_time: cachedMarket?.endTime || null,
      }
    );

    // Loguear solo si: cambió >0.02 desde el último log Y pasaron >5s
    // El WS manda decenas de ticks/minuto — sin este throttle llena el log
    const now = Date.now();
    const priceMoved = lastLoggedPolyYes === null || Math.abs(yes - lastLoggedPolyYes) >= 0.02;
    const timeElapsed = now - lastLoggedPolyAt > 5000;
    if (priceMoved && timeElapsed) {
      logger.info(`[POLY-WS] YES=${yes.toFixed(3)} NO=${no.toFixed(3)}`);
      lastLoggedPolyYes = yes;
      lastLoggedPolyAt = now;
    }
  });

  // MARKET RESOLUTION TRACKER — guarda señales del mercado y muestra resolución al cerrar
  // Permite saber si el bot tenía razón aunque no haya entrado
  const marketSignalLog = []; // señales del mercado actual
  let marketStartTs = null;
  let marketFillData = null; // { filled_price, filled_direction } for position_result calculation

  // Probabilidad justa (MODO SOMBRA — solo se registra, no decide entradas):
  // P(UP) = Φ( ln(BTC/strike) / (σ·√T) ), σ = volatilidad realizada por √s,
  // T = segundos restantes. fair_edge = prob. justa del lado de la señal − ask real.
  const FAIR_VOL_MULT = parseFloat(process.env.FAIR_VOL_MULT || '1.4');
  // FAIR_SIGMA_MODE: 'short' (default, como antes) = σ de ~60 s de retornos de 0.5 s;
  // 'blend' = sqrt(0.25·σcorta² + 0.75·σlarga²) con σlarga = FairValue.sigma() (15 min,
  // retornos de 5 s) y piso FAIR_SIGMA_FLOOR sobre la σ cruda. Con mercado quieto la σ corta
  // da ~15e-6 y FAIR salta a 0.98/0.09 al abrir. Las dos σ se registran siempre.
  const FAIR_SIGMA_MODE = (process.env.FAIR_SIGMA_MODE || 'short').toLowerCase();
  const FAIR_SIGMA_FLOOR = parseFloat(process.env.FAIR_SIGMA_FLOOR || '3e-5');
  const fairSigmas = (nowMs) => {
    const sS = signal.realizedVolPerSec() || null;
    const sL = fairValue.sigma(nowMs) || null;
    let raw = sS;
    if (FAIR_SIGMA_MODE === 'blend') {
      const b = sS && sL ? Math.sqrt(0.25 * sS * sS + 0.75 * sL * sL) : (sL || sS);
      raw = b ? Math.max(b, FAIR_SIGMA_FLOOR) : null;
    }
    return { raw, sS, sL };
  };
  const computeFair = (sig, btcNowBinance, nowMs) => {
    const endMs = cachedMarket?.endDate ? new Date(cachedMarket.endDate).getTime() : null;
    // σ de retornos log por √s, inflada por FAIR_VOL_MULT: con σ realizada sola FAIR salía
    // sobreconfiado (calibración contra 207 aperturas: escala óptima 0.71 → σ × 1.4).
    const { raw: rawSigma, sS, sL } = fairSigmas(nowMs || Date.now());
    if (!endMs || !rawSigma) return null;
    const sigma = rawSigma * FAIR_VOL_MULT;
    const tokenId = sig.direction === 'UP' ? cachedMarket.yesTokenId : cachedMarket.noTokenId;
    const ask = polyWs.getBestAskForToken?.(tokenId) ?? null;
    const r3 = v => parseFloat(v.toFixed(3));
    const out = (fairUp, extra) => {
      const fairSide = sig.direction === 'UP' ? fairUp : 1 - fairUp;
      return {
        fair_up: r3(fairUp),
        fair_side: r3(fairSide),
        fair_ask: ask,
        fair_edge: ask != null ? r3(fairSide - ask) : null,
        fair_sigma_ps: parseFloat(sigma.toExponential(3)),
        fair_sigma_short: sS != null ? parseFloat(sS.toExponential(3)) : null,
        fair_sigma_long: sL != null ? parseFloat(sL.toExponential(3)) : null,
        fair_sigma_mode: FAIR_SIGMA_MODE,
        ...extra,
      };
    };

    // Modelo TWAP (cómo resuelve Polymarket): A = promedio de Chainlink en [fin−60s, fin].
    // Con P = proyección Chainlink, T = segundos desde el último dato Chainlink hasta el fin
    // y σp = σ·P (movimiento browniano):
    //  - T >= 60: E[A] = P, Var = σp²·(T − 40)            (parte futura + promedio de 60 s)
    //  - T <  60: ya pasaron e = 60 − T s de la ventana con promedio m:
    //             E[A] = (e·m + T·P)/60, Var = σp²·T³/(3·60²)
    // (la fórmula está en twapFairUp, src/fair-value.js; la usa también fairAt)
    const K = twapStrike(cachedMarket);
    const last = clSpot.getLast();
    const P = chainlinkNowcast();
    if (K != null && last && P != null) {
      const W = TWAP_WINDOW_MS / 1000;
      // T = tiempo hasta el cierre desde el instante que representa P (ahora − lag de
      // Chainlink). Antes endMs − last.ts: el último dato de Chainlink puede tener segundos.
      const T = Math.max(0, (endMs - Date.now() - lagEstimateMs) / 1000);
      if (T <= 0) return null;
      const realized = T < W ? clSpot.getTwap(last.ts, (W - T) * 1000, 0.5) : null;
      const { p: fairUp, mean } = twapFairUp(P, K, T, W, sigma, realized ? realized.value : null);
      return out(fairUp, {
        fair_t_rem_s: Math.round(T),
        fair_strike: parseFloat(K.toFixed(2)),
        fair_twap_mean: parseFloat(mean.toFixed(2)),
        fair_src: 'chainlink_twap',
      });
    }

    // Respaldo (sin historial Chainlink suficiente): spot de Binance menos la base
    // Binance−Chainlink, contra el strike (TWAP de Chainlink o Binance ajustado)
    const strike = cachedMarket?.strikePrice || cachedMarket?.market_strike_price_captured_at_open;
    const tRem = (endMs - nowMs) / 1000;
    const bnAdj = bnVsStrike(cachedMarket, btcNowBinance);
    if (!strike || !bnAdj || tRem <= 0) return null;
    const fairUp = normCdf(Math.log(bnAdj / strike) / (sigma * Math.sqrt(tRem)));
    return out(fairUp, { fair_t_rem_s: Math.round(tRem), fair_strike: strike, fair_src: 'binance' });
  };

  // El mismo modelo TWAP para un strike y un cierre cualesquiera (sombra de otras series, src/series-shadow.js):
  // { p, sigma (× FAIR_VOL_MULT), sigmaShort, sigmaLong } o null sin Chainlink
  const fairAt = (K, endMs, nowMs) => {
    const { raw, sS, sL } = fairSigmas(nowMs);
    const last = clSpot.getLast(), P = chainlinkNowcast();
    if (!raw || K == null || !last || P == null) return null;
    const sigma = raw * FAIR_VOL_MULT, W = TWAP_WINDOW_MS / 1000;
    const T = Math.max(0, (endMs - Date.now() - lagEstimateMs) / 1000);
    if (T <= 0) return null;
    const realized = T < W ? clSpot.getTwap(last.ts, (W - T) * 1000, 0.5) : null;
    return { p: twapFairUp(P, K, T, W, sigma, realized ? realized.value : null).p, sigma, sigmaShort: sS, sigmaLong: sL };
  };

  // Modo sombra: usar este FAIR (TWAP de Chainlink, σ × FAIR_VOL_MULT) como modelo principal.
  // El modelo propio de shadow.js (spot de Binance) queda solo como respaldo.
  // Precio Chainlink de cada momento para el registro del mercado (gráficos; no cambia ninguna regla)
  shadow?.setClFn(() => clSpot.getLatest(5000));
  shadow?.setFairFn((gammaId, nowMs) => {
    if (!cachedMarket || cachedMarket.gammaId !== gammaId) return null;
    const bn = btcPriceHistory.length ? btcPriceHistory[btcPriceHistory.length - 1].price : null;
    const f = computeFair({ direction: 'UP' }, bn, nowMs);
    return f ? { p: f.fair_up, strike: f.fair_strike, src: f.fair_src, sigma: f.fair_sigma_ps,
      sigmaShort: f.fair_sigma_short, sigmaLong: f.fair_sigma_long } : null;
  });

  // Sombra de los mercados de BTC de 15 min (plan del 12/10, b; solo registro): libro por REST, el mismo modelo TWAP y
  // strike = TWAP 60 s de Chainlink en la apertura (src/series-shadow.js). SERIES_SHADOW=off la apaga.
  if (process.env.SERIES_SHADOW !== 'off') {
    const { SeriesShadow } = require('./series-shadow');
    // paper: cuenta B15, la regla de B en vivo en los de 15 min con fill por REST a +200 ms (PAPER_B15=off la apaga)
    new SeriesShadow({ fairFn: fairAt, strikeFn: ms => rtdsStrike({ startTime: ms })?.value ?? null,
      spotFn: () => (btcPriceHistory.length ? btcPriceHistory[btcPriceHistory.length - 1].price : null),
      paper: process.env.PAPER_B15 !== 'off' }).start();
  }
  // Sombra de ETH 5 min (plan del 12/10, b; solo registro): mismo módulo, Chainlink ETH/USD por PolyBolt (src/aux-price.js)
  if (ethPrice) {
    const { SeriesShadow } = require('./series-shadow');
    new SeriesShadow({ id: 'eth5m', slugPrefix: 'eth-updown-5m', periodS: 300,
      fairFn: (K, endMs, nowMs) => ethPrice.fair(K, endMs, nowMs, { volMult: FAIR_VOL_MULT, floor: FAIR_SIGMA_FLOOR }),
      strikeFn: ms => ethPrice.strike(ms), spotFn: () => ethPrice.last('spot')?.value ?? null }).start();
    // Sombra de ETH 15 min con su cuenta B15 en paper (pedido del 19/10: más muestra para la regla de B en 15 min).
    // SERIES_SHADOW_ETH15=off apaga la sombra; PAPER_B15_ETH=off solo la cuenta
    if (process.env.SERIES_SHADOW_ETH15 !== 'off') {
      new SeriesShadow({ id: 'eth15m', slugPrefix: 'eth-updown-15m', periodS: 900,
        fairFn: (K, endMs, nowMs) => ethPrice.fair(K, endMs, nowMs, { volMult: FAIR_VOL_MULT, floor: FAIR_SIGMA_FLOOR }),
        strikeFn: ms => ethPrice.strike(ms), spotFn: () => ethPrice.last('spot')?.value ?? null,
        paper: process.env.PAPER_B15_ETH !== 'off' }).start();
    }
  }
  // Mercados horarios de BTC (plan del 23/10: el bot de valor donde la velocidad pesa menos). Resuelven con la vela de 1 h
  // de Binance BTC/USDT: strike = su apertura (src/binance-kline.js); modelo = último precio de Binance contra el strike con
  // la σ de 15 min de esos ticks (piso FAIR_SIGMA_FLOOR, × FAIR_VOL_MULT), sin TWAP. Cuenta B1H en paper con la regla de B
  // (como B15). Gamma puede tardar en publicar el ganador: 30 min de intentos y después la vela de Binance.
  // SERIES_SHADOW_1H=off apaga la sombra; PAPER_B1H=off solo la cuenta
  if (process.env.SERIES_SHADOW_1H !== 'off') {
    const { SeriesShadow, hourlySlugs } = require('./series-shadow');
    const { BinanceKlines } = require('./binance-kline');
    const klines = new BinanceKlines();
    const fair1h = (K, endMs, nowMs) => {
      const S = bnFv.lastPrice, sL = bnFv.sigma(nowMs), T = (endMs - nowMs) / 1000;
      if (!(S > 0) || !sL || K == null || T <= 0 || nowMs - bnFv.lastTs > 10000) return null;
      const sigma = Math.max(sL, FAIR_SIGMA_FLOOR) * FAIR_VOL_MULT;
      return { p: probUp(S, K, T, sigma), sigma, sigmaShort: null, sigmaLong: sL };
    };
    new SeriesShadow({ id: 'btc1h', slugPrefix: 'bitcoin-up-or-down', periodS: 3600, slugFn: hourlySlugs, strikeSource: 'binance_1h_open', paperName: 'B1H',
      fairFn: fair1h, strikeFn: ms => klines.open(ms), spotFn: () => bnFv.lastPrice,
      winnerFn: ({ startTs }) => klines.winner(startTs), resolveTries: 90, ptbTries: 0,
      paper: process.env.PAPER_B1H !== 'off' }).start();
  }

  // ─── OPEN-SNAP (sombra): ¿el mercado abre mal valuado? ─────────────────────
  // El strike es el TWAP 60 s del minuto previo a la apertura, así que desde el segundo 0
  // el precio actual puede estar arriba/abajo del strike y P(UP) ya no es 0.50. Se registra
  // FAIR y el book de Polymarket en los primeros segundos de cada mercado; al cierre se
  // agrega el resultado (TWAP publicado) y se guarda en open-snaps.jsonl.
  const OPEN_SNAP_OFFSETS_S = [1, 3, 5, 10, 20, 30];
  // Observador OF (favorito al abrir, 18/12): decide en las fotos de +3 s y +30 s con el libro REST; solo paper
  const paperOF = process.env.PAPER_OF === 'off' ? null : new PaperOpenFav({ logger, label: m => marketLabel(m?.question) });
  if (paperOF) {
    logger.info('[PAPER-OF] ✅ Observador OF activo (no toca ninguna cuenta) — favorito al abrir con el libro REST: OF a los 3 s; OFb a los 30 s con Chainlink ≥ $40 a favor; OFc a los 3 s con Chainlink ≥ $10 a favor (OF y OFc apagadas desde el 22/12, PAPER_OF_OFF); OFd a los 30 s con Chainlink ≥ $80 a favor | $5, límite ask + 2¢, fill con el REST a +200 ms');
    const h = setInterval(() => logger.info(paperOF.summary()), 60 * 60000); h.unref?.();
  }
  // Observador S15 (señal de dirección a 15 min, 23/12): con sus propios datos y relojes, solo paper; PAPER_S15=off lo apaga
  if (process.env.PAPER_S15 !== 'off') {
    try { new PaperSenal15({ logger }).start(); } catch (e) { logger.warn(`[PAPER-S15] no arrancó: ${e.message}`); }
  }
  const OPEN_SNAPS_FILE = path.join(process.env.DATA_DIR || '/data', 'open-snaps.jsonl');
  const takeOpenSnap = (mkt, offsetS) => {
    if (cachedMarket !== mkt) return; // ya cambió de mercado
    const top = tok => (tok ? polyWs._topOfBook?.get(tok) : null) || {};
    const yes = top(mkt.yesTokenId), no = top(mkt.noTokenId);
    const f = computeFair({ direction: 'UP' }, btcPriceHistory.length ? btcPriceHistory[btcPriceHistory.length - 1].price : null, Date.now());
    const P = chainlinkNowcast();
    const r3 = v => (v == null ? null : parseFloat(Number(v).toFixed(3)));
    const snap = {
      t: offsetS,
      fair_up: f?.fair_up ?? null,
      fair_src: f?.fair_src ?? null,
      strike: f?.fair_strike ?? null,
      spot_cl: P != null ? parseFloat(P.toFixed(2)) : null,
      yes_bid: r3(yes.bestBid), yes_ask: r3(yes.bestAsk),
      no_bid: r3(no.bestBid), no_ask: r3(no.bestAsk),
    };
    snap.edge_up = snap.fair_up != null && snap.yes_ask != null ? r3(snap.fair_up - snap.yes_ask) : null;
    snap.edge_down = snap.fair_up != null && snap.no_ask != null ? r3(1 - snap.fair_up - snap.no_ask) : null;
    (mkt._openSnaps = mkt._openSnaps || []).push(snap);
    const diff = snap.spot_cl != null && snap.strike != null ? (snap.spot_cl - snap.strike).toFixed(1) : 'n/a';
    logger.info(`[OPEN-SNAP] +${offsetS}s | spot−strike=${diff} | FAIR up=${snap.fair_up ?? 'n/a'} (${snap.fair_src ?? '-'}) | YES ${snap.yes_bid ?? '-'}/${snap.yes_ask ?? '-'} NO ${snap.no_bid ?? '-'}/${snap.no_ask ?? '-'} | edge UP=${snap.edge_up ?? 'n/a'} DOWN=${snap.edge_down ?? 'n/a'}`);
    if (paperOF) paperOF.onSnap(mkt, offsetS, snap).catch(e => logger.warn(`[PAPER-OF] ${e.message}`));
  };
  setInterval(() => {
    const mkt = cachedMarket;
    if (!mkt?.startTime || mkt._openSnapScheduled) return;
    const since = Date.now() - mkt.startTime;
    if (since < 0 || since > 5000) { mkt._openSnapScheduled = true; return; } // solo mercados tomados al abrir
    mkt._openSnapScheduled = true;
    for (const s of OPEN_SNAP_OFFSETS_S) {
      setTimeout(() => { try { takeOpenSnap(mkt, s); } catch (e) { logger.warn(`[OPEN-SNAP] error: ${e.message}`); } },
        Math.max(0, s * 1000 - since));
    }
  }, 250);
  // Al cierre: resultado por TWAP publicado y registro completo
  const saveOpenSnaps = (mkt, outcome, twS, twC) => {
    if (!mkt?._openSnaps?.length) return;
    const best = mkt._openSnaps.reduce((b, s) => {
      for (const [side, e] of [['UP', s.edge_up], ['DOWN', s.edge_down]]) {
        if (e != null && (b == null || e > b.edge)) b = { t: s.t, side, edge: e };
      }
      return b;
    }, null);
    const rec = { market: mkt.question || null, start_ms: mkt.startTime, outcome, strike_twap: twS, close_twap: twC, snaps: mkt._openSnaps };
    try { fs.appendFileSync(OPEN_SNAPS_FILE, JSON.stringify(rec) + '\n'); } catch (e) { logger.warn(`[OPEN-SNAP] no se pudo guardar: ${e.message}`); }
    logger.info(`[OPEN-RESULT] ${marketLabel(mkt.question)} | resultado=${outcome ?? 'n/a'} | mayor edge en apertura: ${best ? `${best.side} ${best.edge} (+${best.t}s) → ${best.side === outcome ? 'GANA' : 'PIERDE'}` : 'n/a'}`);
  };

  // Guardar señal en el log del mercado actual
  const logMarketSignal = (sig, skipReason, bookImb) => {
    marketSignalLog.push({
      ts: Date.now(),
      direction: sig.direction,
      zscore: sig.zScore?.toFixed(2),
      score: sig.signalScore,
      bookImb: bookImb?.toFixed(3),
      skipReason: skipReason || null,
    });
  };

  // Mostrar resumen al cerrar el mercado (winner = 'UP' | 'DOWN')
  const logMarketResolution = (winner, signals) => {
    if (!signals.length) return;
    const upSignals = signals.filter(s => s.direction === 'UP').length;
    const downSignals = signals.filter(s => s.direction === 'DOWN').length;
    const correctSignals = signals.filter(s => s.direction === winner).length;
    const skippedCorrect = signals.filter(s => s.direction === winner && s.skipReason);
    logger.info(`[MARKET-RESOLUTION] ✅ Mercado cerró: ${winner}`);
    logger.info(`[MARKET-RESOLUTION] Señales UP: ${upSignals} | DOWN: ${downSignals} | Correctas: ${correctSignals}/${signals.length}`);
    if (skippedCorrect.length > 0) {
      logger.warn(`[MARKET-RESOLUTION] ⚠️ ${skippedCorrect.length} señales correctas bloqueadas:`);
      skippedCorrect.forEach(s => {
        logger.warn(`[MARKET-RESOLUTION]   ${s.direction} Z:${s.zscore} book:${s.bookImb || '-'} → SKIP: ${s.skipReason}`);
      });
    }
  };

  // Cierre del mercado. Antes corría solo en polyWs.onResolved, que en la práctica no llega
  // ([MKT] markets=50/0: endMarket nunca corría y marketSignalLog crecía sin vaciarse).
  // Ahora lo dispara la rotación por horario con el objeto del mercado viejo, en dos pasos:
  // closeMarketAtRotation (sincrónico, antes de abrir el siguiente) y finishMarketClose
  // cuando se conoce el resultado (TWAP de Chainlink del cierre, ~3 s después).
  const closedMarketIds = new Set();
  const closeMarketAtRotation = (mkt) => {
    const id = mkt?.conditionId || mkt?.gammaId;
    if (!id || closedMarketIds.has(id)) return null;
    closedMarketIds.add(id);
    if (closedMarketIds.size > 50) closedMarketIds.delete(closedMarketIds.values().next().value);
    const tw30 = clRTDS.getLatestTWAP(30); const tw60 = clRTDS.getLatestTWAP(60);
    const recRef = mRecorder.endMarket({ resolution: null, resolution_price: null,
      resolution_ts: Date.now(), twap_30_final: tw30?.value_num ?? null,
      twap_60_final: tw60?.value_num ?? null, received_ts: Date.now() });
    const ctx = {
      mkt, recRef,
      signals: marketSignalLog.splice(0), // vacía el log para el mercado nuevo
      fill: marketFillData,
      book: polyWs.getBookSnapshot(),
      yes: livePolyYes, no: livePolyNo,
      btc: signal.getStats()?.lastPrice || null,
      ts: Date.now(),
    };
    marketFillData = null;
    return ctx;
  };
  const finishMarketClose = (ctx, winner, winnerSource) => {
    if (!ctx) return;
    const { mkt } = ctx;
    if (!winner) {
      winner = (ctx.yes ?? 0.5) >= 0.5 ? 'UP' : 'DOWN';
      winnerSource = 'polymarket_precio';
    }
    mRecorder.appendResolution(ctx.recRef, { resolution: winner, resolution_source: winnerSource });
    logMarketResolution(winner, ctx.signals);
    if (mkt?.gammaId) {
      let position_result = null;
      if (ctx.fill) {
        const filledPrice = ctx.fill.filled_price;
        const won = ctx.fill.filled_direction === winner;
        position_result = ((won ? 1 : 0) - filledPrice) / filledPrice * 100;
      }
      phase2Logger.logBotEvent('MARKET_END', {
        market_id: mkt.yesTokenId,
        market_start_ms: mkt.startTime || null,
        market_end_ms: mkt.endTime || null,
        event_timestamp_ms: ctx.ts,
        market_resolution: winner === 'UP' ? 'YES' : 'NO',
        resolution_source: winnerSource,
        yes_price_snapshot: ctx.yes,
        no_price_snapshot: ctx.no,
        yes_bid_snapshot: ctx.book?.yes_bid,
        yes_ask_snapshot: ctx.book?.yes_ask,
        no_bid_snapshot: ctx.book?.no_bid,
        no_ask_snapshot: ctx.book?.no_ask,
        btc_price_snapshot: ctx.btc,
        position_result,
      });
      phase2Logger.updateMarketStats(true, ctx.signals.length > 0);
    }
  };

  polyWs.onResolved((winner) => {
    // Solo informativo: el cierre lo hace la rotación por horario (closeMarketAtRotation)
    logger.info(`[POLY-WS] Mercado resuelto (${winner}) — el cierre lo registra la rotación`);
  });


  // Conectar WS de Polymarket en paralelo
  polyWs.connect().catch(err => logger.warn(`Polymarket WS no disponible: ${err.message} — usando HTTP polling`));

  // PHASE 1: Connect User WebSocket for fill detection

  // PHASE 2: Run diagnostics at startup
  if (process.env.ENABLE_PHASE2_DIAGNOSTICS !== 'false') {
    try {
      const diagnostics = require('./phase2-diagnostics.js');
    } catch (e) {
      logger.warn(`[PHASE2] Diagnostics failed: ${e.message}`);
    }
  }

  logger.info('[POLY] Obteniendo precio inicial...');
  await actualizarPrecioPolymarket();

  // HTTP polling cada 2s como fallback si el WS falla
  setInterval(actualizarPrecioPolymarket, 2000);

  // 5s: solo consulta Gamma para posiciones cuyo mercado ya cerró.
  // Con 60s el resultado llegaba 60-130s después del cierre.
  let checkingPositions = false;
  setInterval(async () => {
    if (checkingPositions) return;
    checkingPositions = true;
    try { await tracker.checkClosedPositions(); } finally { checkingPositions = false; }
  }, 5000);

  // ─── Position Monitor: SL / TP / Lock-in ─────────────────────────────────
  // Revisa cada 3 segundos todas las posiciones abiertas. Si el precio actual
  // del token supera el umbral de take-profit (lock-in) o cae por debajo del
  // stop-loss, cierra la posición activamente vendiendo al mercado.
  //
  // Por qué importa: sin esto, una posición perdedora quema el 100% del stake
  // hasta la resolución. Con SL al 50%, rescatamos ~la mitad en pérdidas claras.
  // Con lock-in al 0.90+, aseguramos la ganancia cuando el edge ya se expresó
  // y el riesgo de reversión pesa más que lo que queda por ganar.
  //
  //   POSITION_MONITOR=true           → activa el monitor (default: false)
  //   LOCK_IN_THRESHOLD=0.92          → cierra si el token llega a $0.92+ (ganancia)
  //   STOP_LOSS_PCT=0.5               → cierra si perdiste >50% del stake (pérdida)
  //   POSITION_MONITOR_INTERVAL_MS=3000 → frecuencia de chequeo
  const monitorEnabled = process.env.POSITION_MONITOR === 'true';
  if (monitorEnabled) {
    const LOCK_IN = parseFloat(process.env.LOCK_IN_THRESHOLD || '0.92');
    const SL_PCT  = parseFloat(process.env.STOP_LOSS_PCT || '0.5');
    const MONITOR_INTERVAL = parseInt(process.env.POSITION_MONITOR_INTERVAL_MS || '3000');
    const closingPositions = new Set(); // evitar doble-cierre

    setInterval(async () => {
      const openPositions = tracker.getOpenPositions();
      if (!openPositions.length) return;

      for (const pos of openPositions) {
        if (closingPositions.has(pos.id)) continue;
        if (!pos.tokenId) continue;

        // En paper: usar el precio del WS en vez de getTokenMidPrice (requiere auth)
        let midPrice;
        if (config.DRY_RUN) {
          midPrice = polyWs.getPriceForToken(pos.tokenId);
          if (midPrice === null || midPrice === undefined) continue;
        } else {
          try {
            midPrice = await poly.getTokenMidPrice(pos.tokenId);
          } catch (e) { continue; }
          if (midPrice === null) continue;
        }

        const isBuy = pos.side === 'BUY';
        const tokenCurrentPrice = midPrice;

        // Para DOWN: vendemos NO (side=SELL) pero compramos el token NO.
        // El precio que monitoreamos es el del token NO:
        //   - Si sube → estamos ganando (el mercado va DOWN)
        //   - Si baja → estamos perdiendo (el mercado va UP)
        // Para UP: compramos YES (side=BUY):
        //   - Si sube → ganando
        //   - Si baja → perdiendo
        // En ambos casos el token monitoreado es el que tenemos en mano.
        // entryPrice es el precio que pagamos por ese token.

        // LOCK-IN: el token que tenemos subió al umbral de ganancia
        const hitLockIn = tokenCurrentPrice >= LOCK_IN;

        // STOP-LOSS: el token que tenemos bajó al umbral de pérdida
        // Si entramos a $0.545 con SL=40%, cortamos si baja a $0.545 × (1-0.40) = $0.327
        const slThreshold = pos.entryPrice * (1 - SL_PCT);
        const hitSL = tokenCurrentPrice <= slThreshold;

        if (!hitLockIn && !hitSL) continue;

        const reason = hitLockIn
          ? `LOCK-IN (precio $${tokenCurrentPrice.toFixed(3)} >= $${LOCK_IN})`
          : `STOP-LOSS (precio $${tokenCurrentPrice.toFixed(3)} <= $${slThreshold.toFixed(3)})`;
        logger.warn(`[POSITION-MONITOR] 🚨 ${reason} en ${pos.id} — cerrando`);
        closingPositions.add(pos.id);

        try {
          if (config.DRY_RUN) {
            // Vender es pegarle al bid, no al mid: el mid inflaba el P&L de los cierres anticipados
            const top = polyWs._topOfBook?.get(pos.tokenId);
            const exitPrice = top?.bestBid > 0 ? top.bestBid : tokenCurrentPrice;
            const pnl = parseFloat(((exitPrice - pos.entryPrice) * pos.size).toFixed(2));
            logger.info(`[POSITION-MONITOR] 📋 PAPER — cerrando ${pos.id} @ $${exitPrice.toFixed(3)} (${top?.bestBid > 0 ? 'bid' : 'mid, sin bid'}) | PnL simulado: $${pnl.toFixed(2)}`);
            tracker.forceClosePosition(pos.id, pnl, reason, exitPrice * pos.size);
            closingPositions.delete(pos.id);
          } else {
            const exitResult = await poly.sellPosition({
              tokenId: pos.tokenId,
              size: pos.size,
              side: pos.side,
              posId: pos.id,
            });
            if (exitResult.success) {
              const exitPrice = exitResult.price;
              const sold = exitResult.soldShares > 0 ? exitResult.soldShares : pos.size;
              if (exitResult.partial) logger.warn(`[POSITION-MONITOR] 🔶 Venta parcial de ${pos.id}: ${sold}/${pos.size} — el resto queda en la wallet hasta la resolución`);
              const pnl = parseFloat(((exitPrice - pos.entryPrice) * sold).toFixed(2));
              tracker.forceClosePosition(pos.id, pnl, reason);
              closingPositions.delete(pos.id);
            } else {
              // Venta falló — dejar en closingPositions para evitar loop
              // pero reintentar en 10 segundos
              logger.warn(`[POSITION-MONITOR] ⚠️ Venta fallida para ${pos.id} — reintentando en 10s`);
              setTimeout(() => closingPositions.delete(pos.id), 10000);
            }
          }
        } catch(e) {
          logger.error(`[POSITION-MONITOR] Error cerrando ${pos.id}: ${e.message}`);
          setTimeout(() => closingPositions.delete(pos.id), 10000);
        }
      }
    }, MONITOR_INTERVAL);
    logger.info(`[POSITION-MONITOR] ✅ Activo (${config.DRY_RUN ? 'PAPER' : 'LIVE'}) — lock-in: $${LOCK_IN} | SL: ${SL_PCT*100}% | intervalo: ${MONITOR_INTERVAL}ms`);
  }

  ws.onPrice(async (priceData) => {
    if (priceData.source && priceData.source !== 'binance') return; // solo USDT de Binance
    // ─── Telemetría de latencia ──────────────────────────────────────────
    // T1: cuándo Node.js recibió y procesó este tick
    const t1_receive = process.hrtime.bigint();
    const t1_ms = Date.now();
    // Latencia de red: diferencia entre exchange timestamp y recepción local
    const exchangeTs = priceData.exchangeTs || priceData.timestamp || t1_ms;
    const networkLatencyMs = t1_ms - exchangeTs;
    // Log cada ~5 minutos (cada 300 ticks aprox) para no spamear
    if (networkLatencyMs > 0 && Math.random() < 0.003) {
      logger.info(`[LATENCY] BTC exchange→bot: ${networkLatencyMs}ms`);
    }

    const btcPriceNow = priceData.price || priceData.currentPrice || priceData.lastPrice || 0;
    const nowMs = t1_ms;
    if (btcPriceNow > 0) fairValue.onTick(btcPriceNow, t1_ms); // modo sombra: todos los ticks

    // Cinta de ticks crudos (antes del throttle), solo Binance
    if (btcPriceNow > 0 && priceData.source !== 'coinbase') {
      bnFv.onTick(btcPriceNow, t1_ms);
      bnTape.push({ ts: t1_ms, price: btcPriceNow });
      while (bnTape.length && t1_ms - bnTape[0].ts > 90000) bnTape.shift();
    }

    // Contador de ticks — diagnosticar si el callback se invoca correctamente
    ws._tickCount = (ws._tickCount || 0) + 1;
    loopMonitor.count('bn_ticks');
    // Only log first tick and every 5000 (reduce spam from 50+ ticks/sec to 1 every 100 sec)
    if (ws._tickCount === 1 || ws._tickCount % 5000 === 0) {
      logger.info(`[BTC-TICK] #${ws._tickCount} price=$${btcPriceNow?.toFixed(2)}`);
    }

    // Throttle: aggTrade llega 10-50x/seg — procesar máximo 1 tick/seg para signal engine
    // Coinbase llegaba 1/seg con variación natural; aggTrade llena el buffer con precios iguales → stdDev=0
    const TICK_INTERVAL_MS = parseInt(process.env.BTC_TICK_INTERVAL_MS || '500');
    const lastProcessed = ws._lastProcessedTs || 0;
    const shouldProcess = (t1_ms - lastProcessed) >= TICK_INTERVAL_MS;
    if (!shouldProcess) return; // ignorar ticks intermedios
    ws._lastProcessedTs = t1_ms;

    if (btcPriceNow > 0) {
      btcPriceHistory.push({ price: btcPriceNow, ts: nowMs });
      // ── MarketRecorder: precio Binance ───────────────────────────────────
      mRecorder.recordBinance({
        price: btcPriceNow, source_ts: priceData.exchangeTs || priceData.timestamp || null,
        received_ts: nowMs, bid: priceData.bestBid || null, ask: priceData.bestAsk || null,
        is_buyer_maker: priceData.isBuyerMaker ?? null,
      });
      // ────────────────────────────────────────────────────────────────────

      // Ventana de isBuyerMaker — mantener últimos N ticks
      if (priceData.isBuyerMaker !== undefined) {
        btcBuyerMakerWindow.push(priceData.isBuyerMaker);
        if (btcBuyerMakerWindow.length > BTC_BUYER_MAKER_WINDOW) {
          btcBuyerMakerWindow.shift();
        }
      }
      // Limpiar entradas más viejas de 1 hora
      while (btcPriceHistory.length > 0 && nowMs - btcPriceHistory[0].ts > BTC_TREND_WINDOW_MS) {
        btcPriceHistory.shift();
      }
      // Historial largo — mantiene hasta BTC_TREND_WINDOW_HOURS_LONG horas
      btcPriceHistoryLong.push({ price: btcPriceNow, ts: nowMs });
      while (btcPriceHistoryLong.length > 0 && nowMs - btcPriceHistoryLong[0].ts > BTC_TREND_WINDOW_MS_LONG) {
        btcPriceHistoryLong.shift();
      }
      // Historial de 10 minutos para trend filter rápido
      btcPriceHistory10m.push({ price: btcPriceNow, ts: nowMs });
      while (btcPriceHistory10m.length > 0 && nowMs - btcPriceHistory10m[0].ts > BTC_TREND_WINDOW_10M_MS) {
        btcPriceHistory10m.shift();
      }

      // PHASE 2: Log raw Binance data (always, even between markets)
      phase2Logger.logBinanceRaw(
        {
          price: btcPriceNow,
          timestamp: nowMs,
          binance_timestamp_ms: priceData.timestamp || null,
          bestBid: priceData.bestBid || null,
          bestAsk: priceData.bestAsk || null,
          volume: priceData.volume || null,
          numberOfTrades: priceData.numberOfTrades || null,
          isBuyerMaker: priceData.isBuyerMaker !== undefined ? priceData.isBuyerMaker : null,
          source: 'binance_ws',
        },
        {
          tokenId: cachedMarket?.yesTokenId || null,
          market_start_time: cachedMarket?.startTime || null,
          market_end_time: cachedMarket?.endTime || null,
          market_resolution: null,
        },
        {
          official: cachedMarket?.strikePrice || null,
          captured: cachedMarket?.market_strike_price_captured_at_open || null,
          source: cachedMarket?.strikePrice ? 'polymarket_metadata' : (cachedMarket?.strike_source || 'pendiente'),
          timestamp: nowMs,
        }
      );
    }

    const sig = loopMonitor.time('signal', () => signal.process(priceData));
    if (!sig || sig.direction === 'NEUTRAL') return;
    // T2: cuándo se generó la señal
    const t2_signal = process.hrtime.bigint();
    const signalLatencyMs = Number(t2_signal - t1_receive) / 1_000_000;
    sig._t1_receive = t1_receive;
    sig._t2_signal = t2_signal;
    sig._networkLatencyMs = networkLatencyMs;
    sig._signalLatencyMs = signalLatencyMs;
    const MIN_BUFFER = parseInt(process.env.MIN_BUFFER_SIZE || '100');
    if (sig.bufferSize !== undefined && sig.bufferSize < MIN_BUFFER) return; // warmup
    // Sin strike todavía (esperando el TWAP de Chainlink de la apertura): no hay señales
    if (cachedMarket?.strike_pending) {
      if (global._strikePendingLoggedFor !== cachedMarket.gammaId) {
        global._strikePendingLoggedFor = cachedMarket.gammaId;
        logger.info(`[SKIP] ⏳ Strike pendiente (esperando TWAP Chainlink de la apertura) — sin señales en este mercado hasta tenerlo`);
      }
      return;
    }

    // PHASE 2: Generar signal_id único para esta señal
    const signal_id = randomUUID();
    sig._signal_id = signal_id;
    sig._fair = computeFair(sig, btcPriceNow, nowMs);

    // ── MarketRecorder: señal generada ──────────────────────────────────────
    {
      const twap30 = clRTDS.getLatestTWAP(30);
      const twap60 = clRTDS.getLatestTWAP(60);
      mRecorder.recordSignal({
        signal_id,
        direction:             sig.direction,
        zscore:                sig.zScore,
        imbalance:             sig.imbalance,
        score:                 sig.signalScore,
        edge_pct:              sig.edge?.edgePct ?? null,
        binance_price:         btcPriceNow,
        twap_30:               twap30?.value_num    ?? null,
        twap_60:               twap60?.value_num    ?? null,
        binance_to_twap_30_ms: twap30 ? nowMs - twap30.received_ts : null,
        binance_to_twap_60_ms: twap60 ? nowMs - twap60.received_ts : null,
        received_ts:           nowMs,
      });
    }
    // ────────────────────────────────────────────────────────────────────────

    // PHASE 2: Log SIGNAL_GENERATED
    if (cachedMarket?.gammaId) {
      const bookSnap = polyWs.getBookSnapshot();
      const marketStartMs = cachedMarket?.startTime || null;
      const marketEndMs = cachedMarket?.endTime || null;
      const windowElapsedSec = marketStartMs ? Math.floor((nowMs - marketStartMs) / 1000) : null;
      const windowRemainingSec = marketEndMs ? Math.floor((marketEndMs - nowMs) / 1000) : null;

      // Guard: no loguear ni procesar señales en mercados ya cerrados
      // (evita ruido en bot-events y señales con window_remaining < 0)
      if (marketEndMs && nowMs >= marketEndMs) {
        // No soltar cachedMarket acá: el cambio por horario (cada 2s) lo hace y
        // registra [MARKET-RESULT]; soltarlo antes hacía que se perdiera esa línea.
        logger.warn(`[SKIP-SIGNAL] ⏱️ Mercado ya cerrado hace ${Math.abs(windowRemainingSec)}s — descartando señal`);
        return;
      }

      phase2Logger.logBotEvent('SIGNAL_GENERATED', {
        signal_id: signal_id,
        market_id: cachedMarket?.yesTokenId,
        market_start_ms: marketStartMs,
        market_end_ms: marketEndMs,
        event_timestamp_ms: nowMs,
        window_elapsed_sec: windowElapsedSec,
        window_remaining_sec: windowRemainingSec,
        btc_price_snapshot: btcPriceNow,
        official_strike_price: cachedMarket?.strikePrice || null,
        bot_captured_strike_price: cachedMarket?.market_strike_price_captured_at_open || null,
        yes_price_snapshot: livePolyYes,
        no_price_snapshot: livePolyNo,
        yes_bid_snapshot: bookSnap?.yes_bid,
        yes_ask_snapshot: bookSnap?.yes_ask,
        no_bid_snapshot: bookSnap?.no_bid,
        no_ask_snapshot: bookSnap?.no_ask,
        signal_direction: sig.direction,
        z_score: sig.zScore || null,
        z_threshold: parseFloat(process.env.Z_THRESHOLD || '1.5'),
        edge_detected_pct: sig.edge?.edgePct || null,
        move_pct: sig.movePct || null,
        btc_velocity: null, // TODO: calcular desde btcPriceHistory
        volatility_60s: sig.volatility60s || null,
        fair: sig._fair,
      });
    }

    // ─── Filtro de horario ────────────────────────────────────────────
    if (config.TRADING_HOURS_ENABLED) {
      const utcHour = new Date().getUTCHours();
      if (config.TRADING_HOURS_BLOCKED_UTC.includes(utcHour)) {
        return; // hora bloqueada — win rate histórico < 45%
      }
    }

    // ─── Filtro "Polymarket ya se movió" ──────────────────────────────────
    // Si Polymarket ya absorbió el lag (precio lejos de 0.50), nuestro edge
    // ya es menor. Inspirado en tochiugo v3: max_poly_move_after_signal=0.03.
    //   MAX_POLY_MOVE=0.15  → si mid ya está en 0.65+/0.35-, skip
    const maxPolyMove = parseFloat(process.env.MAX_POLY_MOVE || '0');
    if (maxPolyMove > 0) {
      const polyMid = sig.direction === 'UP' ? sig.edge?.polyYes : sig.edge?.polyNo;
      if (polyMid !== undefined && Math.abs(polyMid - 0.5) > maxPolyMove) {
        logger.warn(`[SKIP] 📊 POLY-MOVIDO: mid $${polyMid?.toFixed(3)} ya absorbió el lag (umbral: ${maxPolyMove})`);
        return;
      }
    }

    // ─── Hard-gate: precio extremo de Polymarket ──────────────────────────
    // Nunca entrar si el token que compramos está en zona extrema.
    // Default: 0.95 — permite señales élite hasta $0.95 (antes era 0.85, bloqueaba demasiado)
    // Configurable via POLY_EXTREME_THRESHOLD en Railway
    const polyYesNow = sig.edge?.polyYes ?? livePolyYes;
    if (polyYesNow !== null && polyYesNow !== undefined) {
      const tokenMid = sig.direction === 'UP' ? polyYesNow : (1 - polyYesNow);
      const extremeThreshold = parseFloat(process.env.POLY_EXTREME_THRESHOLD || '0.95');
      // Bloquear cuando el token que compramos vale demasiado poco (< 5%) o demasiado (> 95%)
      // tokenMid < 0.05 = token casi sin valor, ganancia mínima con riesgo máximo
      // tokenMid > 0.95 = token casi en $1, ídem
      // El umbral bajo es SIMÉTRICO: (1 - extremeThreshold)
      if (tokenMid < (1 - extremeThreshold) || tokenMid > extremeThreshold) {
        // Una vez por mercado: al final de cada ventana se repetía ~2 veces por segundo
        const extremeKey = cachedMarket?.gammaId || cachedMarket?.conditionId || 'n/a';
        if (global._polyExtremeLoggedFor !== extremeKey) {
          global._polyExtremeLoggedFor = extremeKey;
          logger.warn(`[SKIP] 🚫 POLY-EXTREMO: token @ $${tokenMid.toFixed(3)} (polyYes=$${polyYesNow.toFixed(3)}) — sin edge real (umbral: ${(1-extremeThreshold).toFixed(2)}-${extremeThreshold}) — no se repite en este mercado`);
        }
        return;
      }
    }

    const now = Date.now();

    if (now - lastTradeTime < COOLDOWN) return;

    // ─── Circuit Breaker ──────────────────────────────────────────────────
    // OPTIMIZADO: 5 pérdidas (vs 3) + 10min pausa (vs 30) para mayor operación
    const CIRCUIT_BREAKER_LOSSES = parseInt(process.env.CIRCUIT_BREAKER_LOSSES || '5');
    const CIRCUIT_BREAKER_PAUSE_MS = parseInt(process.env.CIRCUIT_BREAKER_PAUSE_MIN || '10') * 60 * 1000;
    const consecLosses = signalLogger.getConsecutiveLosses();
    if (consecLosses >= CIRCUIT_BREAKER_LOSSES) {
      // Pausa al llegar a N pérdidas seguidas y de nuevo cada N pérdidas más (2N, 3N…).
      // Antes, pasada la primera pausa, la racha podía seguir sin volver a frenar
      // hasta que una ganancia reiniciara el contador.
      const lossesAtPause = global._cbLossesAtPause || 0;
      if (!global._lastCircuitBreakTime || consecLosses >= lossesAtPause + CIRCUIT_BREAKER_LOSSES) {
        global._lastCircuitBreakTime = now;
        global._cbLossesAtPause = consecLosses;
        logger.warn(`[CIRCUIT BREAKER] ${consecLosses} losses seguidos — pausa de ${CIRCUIT_BREAKER_PAUSE_MS / 60000}min`);
        alertOperational('Circuit breaker', `${consecLosses} pérdidas seguidas — pausa de ${CIRCUIT_BREAKER_PAUSE_MS / 60000} min`);
      }
      const pauseRemaining = Math.max(0, CIRCUIT_BREAKER_PAUSE_MS - (now - global._lastCircuitBreakTime));
      if (pauseRemaining > 0) {
        logger.warn(`[CIRCUIT BREAKER] ${consecLosses} losses seguidos — pausa ${Math.ceil(pauseRemaining/60000)}min restantes`);
        return;
      }
    } else {
      global._lastCircuitBreakTime = null;
      global._cbLossesAtPause = 0;
    }

    // ─── Pausa manual y límite de pérdida diaria ──────────────────────────
    // TRADING_PAUSED=true: no abre posiciones nuevas (las abiertas se resuelven igual).
    // MAX_DAILY_LOSS_USDC: con el P&L cerrado del día UTC ≤ −límite, no entra hasta las
    // 00:00 UTC. Sin estas variables no cambia nada.
    if (shuttingDown) return; // apagado en curso
    if (process.env.TRADING_PAUSED === 'true') {
      if (!global._pausedLogged) {
        global._pausedLogged = true;
        logger.warn('[PAUSA] TRADING_PAUSED=true — no se abren posiciones nuevas');
      }
      return;
    }
    const maxDailyLoss = parseFloat(process.env.MAX_DAILY_LOSS_USDC || '0');
    if (maxDailyLoss > 0) {
      // Peor caso del día: P&L cerrado (ya neto de comisiones) − lo comprometido en
      // posiciones abiertas sin resolver − su comisión taker. Antes solo el P&L cerrado,
      // así que varias posiciones abiertas podían pasar el límite antes de resolverse.
      const dailyPnL = tracker.getDailyPnL();
      const open = tracker.getOpenPositions();
      const committed = open.reduce((t, p) => t + (p.usdcIn || p.entryPrice * p.size), 0);
      const openFees = open.reduce((t, p) => t + 0.07 * p.entryPrice * (1 - p.entryPrice) * p.size, 0);
      const worstCase = dailyPnL - committed - openFees;
      if (worstCase <= -maxDailyLoss) {
        const day = new Date().toISOString().slice(0, 10);
        if (global._dailyLossLoggedFor !== day) {
          global._dailyLossLoggedFor = day;
          const msg = `P&L del día $${dailyPnL.toFixed(2)} − abierto $${committed.toFixed(2)} − comisiones $${openFees.toFixed(2)} = $${worstCase.toFixed(2)} ≤ −$${maxDailyLoss}`;
          logger.warn(`[LÍMITE DIARIO] ${msg} — sin entradas nuevas`);
          alertOperational('Límite de pérdida diaria alcanzado', msg);
        }
        return;
      }
    }

    // ✅ LOG DE DIAGNÓSTICO - ver qué pasa con cada señal
    const f = sig._fair;
    const fairTag = f ? ` | FAIR(${f.fair_src === 'chainlink_twap' ? 'twap' : 'bn'}) ${f.fair_side} ask=${f.fair_ask ?? 'n/a'} fEdge=${f.fair_edge ?? 'n/a'} T=${f.fair_t_rem_s}s` : ' | FAIR n/a';
    logger.info(`[SIG] ${sig.direction} | Z:${sig.zScore.toFixed(2)} Move:${sig.movePct.toFixed(3)}% | ${sig.edge?.reason} ${sig.edge?.edgePct ?? 'n/a'}%${fairTag}`);
    shadow?.recordBotSignal(sig.direction);

    // ─── BOOK_ENTRY_MODE — chequear book ANTES de BTC trend filters ──────
    // Si el book es muy fuerte (≥ umbral), entrar directo salteando filtros BTC.
    // Evidencia: book ≥0.70 = 100% WR históricamente sin importar BTC trend.
    //   BOOK_ENTRY_MODE=true           → activa la segunda vía de entrada
    //   BOOK_ENTRY_MIN_IMBALANCE=0.60  → umbral de imbalance para override
    let bookEntryOverride = false;
    if (process.env.BOOK_ENTRY_MODE === 'true') {
      const bookEntryMinImb = parseFloat(process.env.BOOK_ENTRY_MIN_IMBALANCE || '0.60');
      const bookSnap = polyWs.getBookSnapshot();
      if (bookSnap) {
        const yesBid = bookSnap.yes_bid_size || 0;
        const noBid  = bookSnap.no_bid_size  || 0;
        const total  = yesBid + noBid;
        if (total > 0) {
          const bookImb = (yesBid - noBid) / total;
          const bookDirection = bookImb < -bookEntryMinImb ? 'DOWN' : bookImb > bookEntryMinImb ? 'UP' : null;
          if (bookDirection && bookDirection === sig.direction) {
            bookEntryOverride = true;
            logger.info(`[BOOK-ENTRY] 🎯 imb=${bookImb.toFixed(3)} → override de edge para ${bookDirection} — salteando filtros BTC`);
          }
        }
      }
    }

    // ─── Filtros de tendencia BTC ─────────────────────────────────────────
    // Se saltan si bookEntryOverride=true — un book muy fuerte gana 100% WR
    // sin importar la tendencia de BTC. Solo aplican con book débil.
    if (!bookEntryOverride) {

      // Ventana 1 hora
      const trendFilter = parseInt(process.env.BTC_TREND_FILTER || '0');
      if (trendFilter > 0 && btcPriceHistory.length > 0) {
        const btcPriceNow = sig.currentPrice || btcPriceHistory[btcPriceHistory.length-1]?.price || 0;
        const oldestEntry = btcPriceHistory[0];
        const ageMinutes = (Date.now() - oldestEntry.ts) / 60000;
        const btcMoveLastHour = btcPriceNow - oldestEntry.price;
        if (btcPriceHistory.length % 300 === 1) {
          logger.info(`[TREND] Historial: ${ageMinutes.toFixed(0)}min | BTC move: $${btcMoveLastHour.toFixed(0)} | filtro: $${trendFilter}`);
        }
        if (ageMinutes >= 5) {
          if (btcMoveLastHour > trendFilter && sig.direction === 'DOWN') {
            logger.warn(`[SKIP] 📈 BTC +$${btcMoveLastHour.toFixed(0)} en ${ageMinutes.toFixed(0)}min — bloqueando DOWN`);
            return;
          }
          if (btcMoveLastHour < -trendFilter && sig.direction === 'UP') {
            logger.warn(`[SKIP] 📉 BTC $${btcMoveLastHour.toFixed(0)} en ${ageMinutes.toFixed(0)}min — bloqueando UP`);
            return;
          }
        }
      }

      // Ventana larga
      const trendFilterLong = parseInt(process.env.BTC_TREND_FILTER_LONG || '0');
      if (trendFilterLong > 0 && btcPriceHistoryLong.length > 0) {
        const btcPriceNow = sig.currentPrice || btcPriceHistoryLong[btcPriceHistoryLong.length-1]?.price || 0;
        const oldestLong = btcPriceHistoryLong[0];
        const ageHoursLong = (Date.now() - oldestLong.ts) / 3600000;
        const btcMoveLong = btcPriceNow - oldestLong.price;
        if (ageHoursLong >= BTC_TREND_WINDOW_HOURS_LONG * 0.5) {
          if (btcMoveLong > trendFilterLong && sig.direction === 'DOWN') {
            logger.warn(`[SKIP] 📈 TREND-LARGO: BTC +$${btcMoveLong.toFixed(0)} en ${(ageHoursLong).toFixed(1)}hs — bloqueando DOWN`);
            return;
          }
          if (btcMoveLong < -trendFilterLong && sig.direction === 'UP') {
            logger.warn(`[SKIP] 📉 TREND-LARGO: BTC $${btcMoveLong.toFixed(0)} en ${(ageHoursLong).toFixed(1)}hs — bloqueando UP`);
            return;
          }
        }
      }

      // Ventana 10 minutos
      const trendFilter10m = parseInt(process.env.BTC_TREND_FILTER_10M || '0');
      if (trendFilter10m > 0 && btcPriceHistory10m.length > 0) {
        const btcPriceNow10m = sig.currentPrice || btcPriceHistory10m[btcPriceHistory10m.length-1]?.price || 0;
        const oldest10m = btcPriceHistory10m[0];
        const age10mMin = (Date.now() - oldest10m.ts) / 60000;
        const btcMove10m = btcPriceNow10m - oldest10m.price;
        if (age10mMin >= 2) {
          if (btcMove10m > trendFilter10m && sig.direction === 'DOWN') {
            logger.warn(`[SKIP] 📈 TREND-10M: BTC +$${btcMove10m.toFixed(0)} en ${age10mMin.toFixed(0)}min — bloqueando DOWN`);
            return;
          }
          if (btcMove10m < -trendFilter10m && sig.direction === 'UP') {
            logger.warn(`[SKIP] 📉 TREND-10M: BTC $${btcMove10m.toFixed(0)} en ${age10mMin.toFixed(0)}min — bloqueando UP`);
            return;
          }
        }
      }

    } // fin !bookEntryOverride

    if (!bookEntryOverride) {
      if (!sig.edge || sig.edge.reason !== 'EDGE_FOUND') return;
      const maxEdgePct = config.MAX_REALISTIC_EDGE;
      if (sig.edge.edgePct < config.MIN_EDGE_PCT || sig.edge.edgePct > maxEdgePct) return;
    }

    const maxSlots = parseInt(process.env.MAX_ACTIVE_POSITIONS || '1');
    if (activePositions.size >= maxSlots) {
      logger.warn(`[SKIP] Slot ocupado (${activePositions.size}/${maxSlots}) — esperando que se libere una posición`);
      return;
    } // límite de posiciones simultáneas

    // DUAL_ENTRY_MODE: permite 2 entradas en el mismo mercado —
    // una temprana (lógica normal) y una tardía (LATE_ENTRY confirmado).
    // Sin DUAL_ENTRY_MODE, se mantiene el bloqueo clásico de 1 entrada por mercado.
    const dualEntryMode = process.env.DUAL_ENTRY_MODE === 'true';
    // Fix: antes este bloque completo se salteaba si cachedMarket.conditionId
    // era falsy (ej. durante la transición de un mercado a otro), dejando
    // pasar entradas sin chequear duplicados — "fail-open". Ahora siempre
    // se evalúa: usa gammaId como fallback, y si no hay NINGÚN id confiable
    // de mercado, trata cualquier posición activa como conflicto potencial
    // ("fail-safe" — ante la duda, bloquea en vez de dejar pasar).
    const marketKey = cachedMarket?.conditionId || cachedMarket?.gammaId || null;
    const entriesInThisMarket = marketKey
      ? Array.from(activePositions.values()).filter(p => p.marketId === marketKey)
      : Array.from(activePositions.values());

    if (!marketKey && activePositions.size > 0) {
      logger.warn(`[SKIP] Sin ID de mercado confiable y ya hay ${activePositions.size} posición(es) activa(s) — bloqueando por seguridad`);
      return;
    }

    if (marketKey || activePositions.size > 0) {
      if (dualEntryMode) {
        const maxPerMarket = parseInt(process.env.MAX_ENTRIES_PER_MARKET || '2');
        if (entriesInThisMarket.length >= maxPerMarket) {
          logger.warn(`[SKIP] Ya hay ${entriesInThisMarket.length} posiciones en este mercado (máx ${maxPerMarket})`);
          return;
        }
        if (entriesInThisMarket.length >= 1 && entriesInThisMarket[0].entryType !== 'late') {
          global.__pendingEntryType = 'late';
        } else if (entriesInThisMarket.length === 0) {
          // No hay entradas en este mercado — limpiar el flag para no contaminar
          global.__pendingEntryType = null;
        }
      } else {
        if (entriesInThisMarket.length >= 1) {
          logger.warn(`[SKIP] Ya hay posición abierta en este mercado — evitando doble entry`);
          return;
        }
      }
    } else {
      // Sin posiciones activas — limpiar el flag de entrada tardía
      global.__pendingEntryType = null;
    }

    // DYNAMIC_SIZING: escala el order size automáticamente según el balance
    // actual en Polymarket. Se define con pares "balance:size" separados por
    // coma, por ejemplo: "30:3,50:5,100:7,200:10" — usa el tramo más alto
    // que el balance actual ya haya superado.
    //
    // Fix: en PAPER, currentBalance venía del balance REAL de la wallet
    // (consultado una sola vez al arrancar) y nunca reflejaba el crecimiento
    // del capital simulado. Acá se calcula el balance simulado en vivo,
    // en cada señal, a partir del P&L acumulado del tracker.
    const balanceForSizing = config.DRY_RUN
      ? parseFloat(process.env.PAPER_CAPITAL || '25') +
        (parseFloat((tracker.getSummary().totalPnL ?? '0').replace('+', '').replace('$', '')) || 0)
      : currentBalance;

    if (!config.DRY_RUN && balanceForSizing === null) {
      logger.warn('[SIZE] ⚠️ currentBalance es null — DYNAMIC_SIZE_SCALE no puede aplicar, usando ORDER_SIZE_USDC fijo (revisar getBalance/auth)');
    }

    const exposure = getDynamicOrderSize(balanceForSizing, config.ORDER_SIZE_USDC);
    if (process.env.DYNAMIC_SIZE_SCALE && exposure !== config.ORDER_SIZE_USDC) {
      logger.info(`[SIZE] 📊 Balance $${balanceForSizing} → order size dinámico: $${exposure}`);
    }

    // Siempre el tamaño normal. El modo ÉLITE (hasta el 80% del saldo en una señal, con
    // tope de precio $0.97) se eliminó el 01/10: con $5 por orden ya dependemos de la
    // liquidez del libro, y una sola pérdida grande se llevaba casi todo el capital.
    const finalExposure = exposure;

    const totalExposure = Array.from(activePositions.values())
      .reduce((sum, p) => sum + p.exposure, 0);
    // maxExposure: usar MAX_TOTAL_EXPOSURE_USDC como tope absoluto
    // No limitar por finalExposure × maxSlots porque bloquea silenciosamente
    // cuando el size dinámico es pequeño (ej: $3 × 3 = $9 bloquea la 3ra entrada)
    const maxExposure = config.MAX_TOTAL_EXPOSURE_USDC;
    if (totalExposure + finalExposure > maxExposure) {
      logger.warn(`[SKIP] 💰 Exposición total $${(totalExposure + finalExposure).toFixed(2)} supera máximo $${maxExposure} — esperando que cierren posiciones`);
      return;
    }

    if (!cachedMarket?.gammaId) {
      logger.warn('[SKIP] No hay mercado disponible');
      return;
    }

    const marketEnd = new Date(cachedMarket.endDate).getTime();
    const msRestantes = marketEnd - now;
    const segsRestantes = Math.floor(msRestantes / 1000);

    if (msRestantes <= 0) {
      logger.warn(`[SKIP] ⏱️ Mercado YA CERRADO hace ${Math.abs(segsRestantes)}s`);
      return;
    }

    const MIN_SECS = parseInt(process.env.MIN_SECONDS_REMAINING || '60');
    if (segsRestantes < MIN_SECS) {
      logger.warn(`[SKIP] ⏱️ Solo ${segsRestantes}s restantes — muy tarde (mín ${MIN_SECS}s)`);
      return;
    }

    // No entrar al principio del mercado: con 4-5 min por delante el precio se da vuelta
    // seguido y el token ya cuesta ~0.60. En 18 h: mismo P&L con la mitad de entradas
    // (25 vs 53) y más aciertos (72% vs 66%). 0 = desactivado.
    const MAX_ENTRY_SECS = parseInt(process.env.MAX_ENTRY_SECONDS_REMAINING || '270');
    if (MAX_ENTRY_SECS > 0 && segsRestantes > MAX_ENTRY_SECS) {
      if (Date.now() - lastEarlySkipLog > 10000) {
        lastEarlySkipLog = Date.now();
        logger.info(`[SKIP] ⏱️ ${segsRestantes}s restantes — muy pronto (máx ${MAX_ENTRY_SECS}s)`);
      }
      return;
    }

    // ─── Modo entrada tardía con confirmación (LATE_ENTRY_MODE) ────────
    // Estrategia alternativa: en vez de anticiparse (latency arb clásico),
    // esperar a que la dirección ya esté confirmada dentro del período
    // y el precio del token ya refleje esa convicción (no cerca de 50/50).
    //
    // Con DUAL_ENTRY_MODE=true, este filtro SOLO aplica a la segunda entrada
    // del mismo mercado (global.__pendingEntryType === 'late'). La primera
    // entrada usa la lógica normal (temprana) sin esperar confirmación.
    const lateEntryMode = process.env.LATE_ENTRY_MODE === 'true';
    const dualEntryModeActive = process.env.DUAL_ENTRY_MODE === 'true';
    const isSecondEntry = global.__pendingEntryType === 'late';
    const applyLateEntryFilter = lateEntryMode && (!dualEntryModeActive || isSecondEntry);

    let entryType = 'early';
    if (applyLateEntryFilter) {
      const maxSecs = parseInt(process.env.MAX_SECONDS_REMAINING || '150');
      if (segsRestantes > maxSecs) {
        logger.info(`[SKIP] 🕐 LATE_ENTRY: ${segsRestantes}s restantes — muy pronto (máx ${maxSecs}s), esperando confirmación`);
        global.__pendingEntryType = null;
        return;
      }
      // Precio del token en la dirección elegida debe reflejar convicción
      const tokenPrice = sig.direction === 'UP' ? sig.edge.polyYes : sig.edge.polyNo;
      const minConviction = parseFloat(process.env.LATE_ENTRY_MAX_PRICE || '0.30');
      if (tokenPrice > minConviction) {
        logger.info(`[SKIP] 🕐 LATE_ENTRY: precio $${tokenPrice.toFixed(3)} > $${minConviction} — sin convicción suficiente todavía`);
        global.__pendingEntryType = null;
        return;
      }
      logger.info(`[LATE_ENTRY] ✅ Confirmado: ${segsRestantes}s restantes, precio $${tokenPrice.toFixed(3)} — alta convicción`);
      entryType = 'late';
    }
    global.__pendingEntryType = null; // reset — se usa una sola vez por evaluación

    // Fix (causa raíz de las "entradas duplicadas"): con DUAL_ENTRY_MODE=true
    // y LATE_ENTRY_MODE=false, la segunda entrada del mismo mercado quedaba
    // marcada como candidata 'late' pero la validación de late-entry (que
    // vive en el bloque de LATE_ENTRY_MODE) nunca corría — así que pasaba
    // directo como una entrada normal más, generando 2 posiciones casi
    // simultáneas en el mismo mercado. La regla real es: la segunda entrada
    // SOLO es válida si fue confirmada como 'late'; si no, se bloquea.
    if (isSecondEntry && entryType !== 'late') {
      // Una vez por mercado: se repetía en cada señal (~100 líneas por hora)
      if (global._secondEntryLoggedFor !== marketKey) {
        global._secondEntryLoggedFor = marketKey;
        logger.warn(`[SKIP] Segunda entrada en el mismo mercado sin confirmación LATE_ENTRY — bloqueando (DUAL_ENTRY requiere LATE_ENTRY_MODE para la 2da entrada)`);
      }
      return;
    }

    // Fix: reservar el slot ACÁ, apenas se confirma que no hay otra entrada
    // en este mercado y hay slot libre — antes esto se reservaba recién al
    // final del bloque (abajo del todo), dejando una ventana de milisegundos
    // donde dos señales casi simultáneas podían pasar los mismos chequeos
    // y terminar abriendo 2 posiciones en el mismo mercado (visto en logs
    // del 24/07: entradas duplicadas con 2-54ms de diferencia).
    // El cooldown (lastTradeTime) NO se arranca acá: si la entrada se descarta más
    // abajo (precio, tamaño), antes igual bloqueaba 30s de señales sin haber operado.
    // Snapshot del mercado de ESTA entrada: con DUAL_FILL_ORDER la orden espera hasta el
    // cierre y mientras tanto la rotación reasigna cachedMarket al mercado siguiente (o null).
    // Todo el flujo de entrada (filtros, orden, tracker, telemetría) usa este snapshot.
    if (!cachedMarket?.endDate || !cachedMarket?.yesTokenId) return;
    const mkt = {
      conditionId: cachedMarket.conditionId, gammaId: cachedMarket.gammaId,
      endDate: cachedMarket.endDate, question: cachedMarket.question,
      startTime: cachedMarket.startTime, endTime: cachedMarket.endTime,
      strikePrice: cachedMarket.strikePrice,
      market_strike_price_captured_at_open: cachedMarket.market_strike_price_captured_at_open,
      strike_source: cachedMarket.strike_source, strike_basis: cachedMarket.strike_basis,
      yesTokenId: cachedMarket.yesTokenId, noTokenId: cachedMarket.noTokenId,
      marketSlug: cachedMarket.marketSlug,
    };
    // Strike que no es el TWAP de Chainlink de la apertura (reinicio a mitad de mercado,
    // RTDS caído): binance_ajustado puede errar $1-20 y binance crudo ~$17, así que ese
    // mercado no se opera. REQUIRE_CHAINLINK_STRIKE=false vuelve a permitirlo.
    if (mkt.strike_source !== 'chainlink_twap' && process.env.REQUIRE_CHAINLINK_STRIKE !== 'false') {
      if (global._noClStrikeLoggedFor !== mkt.gammaId) {
        global._noClStrikeLoggedFor = mkt.gammaId;
        logger.warn(`[SKIP] 🚫 Strike sin TWAP de Chainlink (strike_source=${mkt.strike_source || 'n/a'}) — este mercado no se opera`);
      }
      return;
    }
    const posId = `POS_${Date.now()}`;
    activePositions.set(posId, {
      exposure: 0, openTime: now,
      marketId: marketKey,
      entryType,
    });
    // Cleanup automático: si en 2 minutos el slot sigue con exposure=0
    // (nunca llegó al fill) → es un zombie → liberarlo
    setTimeout(() => {
      const slot = activePositions.get(posId);
      if (slot && slot.exposure === 0) {
        logger.warn(`[CLEANUP] 🧹 Slot zombie ${posId} sin fill en 2min — liberando`);
        activePositions.delete(posId);
      }
    }, 2 * 60 * 1000);

    logger.info(`[TIMING] ✅ ${segsRestantes}s restantes — OK para entrar (tipo: ${entryType})`);
    logger.info(`  [IND] Imbalance:${sig.imbalance?.toFixed(2)} Spread:${sig.spreadRatio?.toFixed(2)}x Ticks/10s:${sig.tickFreq} RSI:${sig.rsi?.toFixed(1)} Score:${sig.signalScore}`);

    // ─── Filtro de Book Imbalance de Polymarket ───────────────────────────
    // BOOK_FILTER_ENABLED=true  → activa el filtro (default: false)
    // BOOK_FILTER_MIN_IMBALANCE=0.30 → umbral mínimo de confirmación
    // Lógica: si el book contradice la dirección del bot con fuerza
    // (imbalance opuesto > umbral), no entrar — el mercado ya sabe hacia
    // dónde va y no hay lag real para explotar.
    // Evidencia: 0/11 WIN cuando contradice >0.30, 100% WIN cuando confirma.
    // Fallback HTTP: si el WS no tiene el book, lo pide via REST para no
    // saltear el filtro silenciosamente cuando no hay datos en el WS.

    const bookFilterEnabled = process.env.BOOK_FILTER_ENABLED === 'true';
    logger.info(`[BOOK-FILTER-DEBUG] BOOK_FILTER_ENABLED=${bookFilterEnabled}`);

    // Registro del book en cada entrada (solo datos, no bloquea nada), para
    // evaluar el filtro contra los resultados reales:
    //  - imb: imbalance de precios, lo que usaba el filtro hasta el 23/09 (±0.30)
    //  - mov10s/mov30s: cuánto se movió el book en esa ventana (umbral ±0.10)
    const bookShadow = (() => {
      const imb = polyWs._computeImbalance?.() ?? null;
      const mov10s = polyWs.getImbalanceChange?.(10000) ?? null;
      const mov30s = polyWs.getImbalanceChange?.(30000) ?? null;
      const movWin = polyWs.getInstantImbalanceMovement?.() ?? null; // lo que usa BOOK_FILTER
      const imbThr = parseFloat(process.env.BOOK_FILTER_MIN_IMBALANCE || '0.30');
      const movThr = parseFloat(process.env.BOOK_FILTER_MIN_MOVEMENT || '0.10');
      const against = (v, thr) => v == null ? null
        : (sig.direction === 'UP' ? v < -thr : v > thr);
      // Filtro original del 10/08 (commit 4af8d6c2): profundidad de compra YES contra NO, bloquea con ±0.30 en contra
      const dep = polyWs.getDepthImbalance?.() ?? null;
      return {
        imb, mov10s, mov30s,
        imbBlock: against(imb, imbThr),
        movBlock: against(movWin, movThr),
        depImb: dep?.imb ?? null, depImb5: dep?.imb5 ?? null, depYes: dep?.yes ?? null, depNo: dep?.no ?? null,
        depBlock: against(dep?.imb ?? null, imbThr),
      };
    })();

    if (bookFilterEnabled) {
      const bookMinMovement = parseFloat(process.env.BOOK_FILTER_MIN_MOVEMENT || '0.10');

      // Use BOOK MOVEMENT (not absolute imbalance) to detect market consensus
      // Movement = cambio del imbalance en BOOK_FILTER_MOVEMENT_WINDOW_MS (30s)
      // Positive = book moved toward UP, Negative = moved toward DOWN
      const bookMovement = polyWs.getInstantImbalanceMovement?.();

      if (bookMovement != null) {
        logger.info(`[BOOK-FILTER] Book movement: ${bookMovement.toFixed(3)} (threshold: ±${bookMinMovement})`);

        // Bloquear si el book se MOVIÓ contra la dirección de la señal
        // Si signal es UP pero book se movió DOWN → rechaza (libro está en desacuerdo)
        // Si signal es DOWN pero book se movió UP → rechaza (libro está en desacuerdo)
        const movedAgainstSignal = (sig.direction === 'UP'   && bookMovement < -bookMinMovement) ||
                                   (sig.direction === 'DOWN' && bookMovement > bookMinMovement);

        if (movedAgainstSignal) {
          logger.warn(`[SKIP] 📖 BOOK-FILTER: movement=${bookMovement.toFixed(3)} contradice ${sig.direction} (umbral: ±${bookMinMovement}) — mercado se movió contra la señal`);
          logMarketSignal(sig, `BOOK movimiento contra`, bookMovement);
          activePositions.delete(posId);
          return;
        }

        // Confirma si el book se MOVIÓ a favor de la dirección
        const movedWithSignal = (sig.direction === 'UP'   && bookMovement >= bookMinMovement) ||
                                (sig.direction === 'DOWN' && bookMovement <= -bookMinMovement);

        if (movedWithSignal) {
          logger.info(`[BOOK-FILTER] ✅ movement=${bookMovement.toFixed(3)} confirma ${sig.direction}`);
          logMarketSignal(sig, null, bookMovement);
        } else {
          logger.info(`[BOOK-FILTER] ℹ️ movement=${bookMovement.toFixed(3)} neutro — permitiendo entrada`);
          logMarketSignal(sig, `BOOK neutro`, bookMovement);
        }
      } else {
        logger.info(`[BOOK-FILTER] ℹ️ movement=NULL (sin muestras de la ventana todavía) — permitiendo entrada`);
      }
    }

    // Para UP:   BUY YES tokens  (comprar YES esperando que suba a $1)
    // Para DOWN: BUY NO tokens   (comprar NO esperando que suba a $1 cuando BTC baja)
    // NUNCA SELL — el bot no tiene tokens previos para vender
    const side = 'BUY';
    const tokenId = sig.direction === 'UP' ? mkt.yesTokenId : mkt.noTokenId;
    const priceRaw = sig.direction === 'UP' ? sig.edge.polyYes : sig.edge.polyNo; // solo para filtros y logs

    // PRECIO DE ORDEN = siempre del book real (bestAsk del WS, 0ms latencia)
    const MAX_ORDER_PRICE = config.MAX_GTC_ENTRY_ASK;
    const tick = 0.005;  // Reducido de 0.01 → 0.005 para reducir slippage
    const round2 = v => parseFloat((Math.round(v * 100) / 100).toFixed(2));

    const bestAskWS = polyWs.getBestAskForToken?.(tokenId) ?? null;

    if (bestAskWS == null) {
      // Re-bootstrap asíncrono fuera del hot path
      const lastAttempt = polyWs._lastBootstrapAttempt?.get(tokenId) || 0;
      const bootstrapYaIntentado = lastAttempt > 0;
      if (poly.clobClient && polyWs.bootstrapTopOfBook) {
        polyWs.bootstrapTopOfBook(tokenId, poly.clobClient).catch(() => {});
      }
      const msgExtra = bootstrapYaIntentado
        ? '(después de bootstrap fallido)'
        : '(primer intento — re-bootstrap lanzado)';
      // Antes armaba la orden a priceRaw + 0.02 (priceRaw puede venir de Gamma, con
      // minutos de atraso) sin chequear MAX_ORDER_PRICE. Sin ask del WS de los últimos 3 s
      // no se entra.
      logger.warn(`[SKIP] 🚫 Sin ask del WS (null o > 3 s) ${msgExtra} — no se entra`);
      activePositions.delete(posId);
      return;
    }

    // Precio final: bestAsk del WS si disponible, sino priceRaw + tolerance
    const priceTolerance = parseFloat(process.env.PRICE_TOLERANCE || '0.02');
    const orderPriceFromWS = bestAskWS != null
      ? round2(Math.min(0.97, bestAskWS + tick))
      : round2(Math.min(0.97, priceRaw + priceTolerance));

    // ORDER_LIMIT_BUFFER: margen del límite sobre el ask (default = tick, como antes). Con más
    // margen la orden sigue llenando si el ask sube 1-2 centavos mientras viaja; en el CLOB
    // se paga lo publicado, no el límite. Quién entra no cambia: el tope se mira con ask + tick
    // y el límite se recorta a MAX_ORDER_PRICE.
    const limitBuffer = parseFloat(process.env.ORDER_LIMIT_BUFFER || '') || tick;
    const orderPrice = bestAskWS != null && limitBuffer > tick
      ? Math.max(orderPriceFromWS, Math.min(MAX_ORDER_PRICE, round2(Math.min(0.97, bestAskWS + limitBuffer))))
      : orderPriceFromWS;

    if (bestAskWS != null && orderPriceFromWS > MAX_ORDER_PRICE) {
      logger.warn(`[SKIP] 🚫 ask demasiado caro: bestAsk=$${bestAskWS.toFixed(2)} orderPx=$${orderPriceFromWS} > MAX=$${MAX_ORDER_PRICE} → NO_FILL conceptual`);
      activePositions.delete(posId);
      return;
    }

    logger.info(`[PRICE] ${bestAskWS != null ? `bestAsk=$${bestAskWS.toFixed(2)} (WS)` : `priceRaw=$${priceRaw?.toFixed(2)} (fallback)`} → orderPrice=$${orderPrice} (MAX=${MAX_ORDER_PRICE})`);

    const price = orderPrice;
    // FIX: Garantizar precisión de 2 decimales en makerAmount (price × size)
    // JavaScript floating-point puede producir 4.859999999... en vez de 4.86
    // CLOB rechaza si makerAmount tiene >2 decimales
    // Solución: calcular size de forma que Math.round(price*size*100)/100 = exacto
    let size = Math.floor(finalExposure / price);
    const makerAmount = parseFloat((Math.round(price * size * 100) / 100).toFixed(2));
    // Si makerAmount superó el objetivo por error de redondeo, bajar size en 1
    if (makerAmount > finalExposure + 0.01) {
      size = size - 1;
    }

    // MAX_ENTRY_PRICE — se compara contra el mayor entre priceRaw y el bestAsk real.
    // Solo con priceRaw, un precio de señal viejo (fallback Gamma ~$0.50) dejaba
    // pasar compras a $0.97 con el ask real en $0.99-$1.00.
    const maxEntryPrice = config.MAX_ENTRY_PRICE;
    const entryPriceCheck = Math.max(priceRaw ?? 0, bestAskWS ?? 0);
    if (maxEntryPrice < 0.97 && entryPriceCheck > maxEntryPrice) {
      logger.warn(`[SKIP] 🚫 MAX_ENTRY_PRICE: precio $${entryPriceCheck.toFixed(2)} (raw $${priceRaw?.toFixed(2)} ask ${bestAskWS != null ? '$' + bestAskWS.toFixed(2) : 'n/a'}) > máximo $${maxEntryPrice} — señal vieja`);
      activePositions.delete(posId);
      return;
    }

    // MIN_ENTRY_PRICE — no comprar el lado barato (contra el mercado).
    // En 137 mercados con ganador oficial (25-28/09), la primera señal con ask < $0.35
    // acertó 1 de 10 (y 1 de 25 contando los inferidos); en el paper, 3 de 4 trades a
    // $0.23-0.30 perdieron. Se compara contra el ask real (priceRaw puede ser viejo).
    const minEntryPrice = config.MIN_ENTRY_PRICE;
    const entryPriceMin = bestAskWS ?? priceRaw;
    if (entryPriceMin != null && entryPriceMin < minEntryPrice) {
      logger.warn(`[SKIP] 🚫 MIN_ENTRY_PRICE: ${bestAskWS != null ? 'ask' : 'precio raw'} $${entryPriceMin.toFixed(2)} < mínimo $${minEntryPrice} — lado barato (contra el mercado)`);
      activePositions.delete(posId);
      return;
    }

    // FAIR_GATE — entrar solo si el modelo FAIR (TWAP de Chainlink) también entraría.
    // La ventaja se mide contra el precio real de la orden (ask + tick), no contra el ask:
    // con el ask, entradas de 4.3-4.8 pts reales pasaban como ≥5.
    // 28/09 13:30-16:20: las entradas del bot contra el modelo ganaron 3 de 9, mientras la
    // variante "a favor del mercado" del shadow acertó 13 de 18. off | edge | agree (default).
    const fairGate = (process.env.FAIR_GATE || 'agree').toLowerCase();
    if (fairGate !== 'off') {
      if (!shadow) {
        if (!global._fairGateWarned) { logger.warn('[FAIR-GATE] SHADOW_MODE=false — sin modelo, el filtro no se aplica'); global._fairGateWarned = true; }
      } else {
        const gateAsk = orderPriceFromWS ?? bestAskWS ?? priceRaw; // ask + tick, sin el margen de ORDER_LIMIT_BUFFER
        const g = shadow.evaluateEntry({ gammaId: mkt?.gammaId, direction: sig.direction, ask: gateAsk, mode: fairGate });
        // Filtro anclado al mercado en sombra: solo registra qué haría (no cambia la decisión)
        const ga = shadow.evaluateEntryAnchored({ gammaId: mkt?.gammaId, direction: sig.direction, ask: gateAsk, actualOk: g.ok });
        if (ga && (ga.ok !== g.ok || g.ok) && now - (global._anchorLogTs || 0) > 10000) {
          global._anchorLogTs = now;
          logger.info(`[GATE-SOMBRA] ${sig.direction} @ $${gateAsk?.toFixed(3)} | actual: ${g.ok ? 'entra' : 'no'} | anclado: ${ga.ok ? 'entraría' : 'no'} (P=${(ga.pSide * 100).toFixed(1)}% ventaja ${(ga.edge * 100).toFixed(1)} pts, mid de hace ${ga.staleS.toFixed(1)} s)`);
        }
        if (!g.ok) {
          // Máximo un log cada 10s (las señales se repiten cada 500ms)
          if (now - (global._fairGateLogTs || 0) > 10000) {
            global._fairGateLogTs = now;
            logger.warn(`[SKIP] 🚫 FAIR-GATE (${fairGate}): ${sig.direction} — ${g.reason}`);
          }
          activePositions.delete(posId);
          return;
        }
        logger.info(`[FAIR-GATE] ✅ ${sig.direction} — ${g.reason}`);
      }
    }

    // Segunda conexión al decidir (bitácora 16/10 ~04:30 ARG): si muestra otro ask (≥ STALE_GUARD_TOL) con un dato al
    // menos STALE_GUARD_MS más nuevo que el de la principal, la principal está congelada (16/10 00:28 ARG: $0.61 contra
    // $0.86). STALE_GUARD=on no entra; por defecto solo se registra y entra igual
    if (wsProbe && bestAskWS != null) {
      let sg = null;
      try {
        sg = wsProbe.staleVs(tokenId, bestAskWS, polyWs.getTopAge?.(tokenId) ?? null,
          parseFloat(process.env.STALE_GUARD_TOL || '0.02'), parseFloat(process.env.STALE_GUARD_MS || '1000'));
      } catch (_) { sg = null; }
      if (sg) {
        const on = process.env.STALE_GUARD === 'on';
        logger.warn(`[STALE-GUARD] A ${sig.direction} ${posId}: la segunda conexión mostraba $${sg.ask.toFixed(2)} con un dato de hace ${Math.round(sg.age)} ms y la principal $${bestAskWS.toFixed(2)} de hace ${Math.round(sg.mainAge)} ms → ${on ? 'no entra' : 'entra igual (solo medición)'}`);
        if (on) { activePositions.delete(posId); return; }
      }
    }

    // Fix 1: size check ANTES del Discord alert — no alertar órdenes que no van a ejecutarse
    if (size < 5) {
      logger.warn(`[SKIP] Size ${size} < mínimo 5 tokens de Polymarket (ORDER_SIZE_USDC=$${exposure} muy bajo)`);
      activePositions.delete(posId); // liberar la reserva — esta entrada no va a ejecutarse
      return;
    }

    // Entrada confirmada (pasó todos los filtros): recién ahora corre el cooldown
    lastTradeTime = now;

    // Fire-and-forget — no bloquea la ejecución de la orden
    alertTradeSignal({
      direction: sig.direction,
      price,
      edge: sig.edge.edgePct,
      move: sig.movePct,
      zscore: sig.zScore,
      segsRestantes,
      market: mkt,
      size,
      exposure: finalExposure,
    }).catch(e => logger.warn(`Discord alert failed: ${e.message}`));

    logger.info(`[OPEN] ${sig.direction} @ $${price.toFixed(3)} | Edge: ${sig.edge.edgePct.toFixed(2)}% | Move: ${sig.movePct.toFixed(3)}%`);
    {
      // Book al momento de la señal (calculado arriba); se loguea solo si se entra
      const f = v => v == null ? 'n/a' : (v >= 0 ? '+' : '') + v.toFixed(3);
      const verdict = b => b == null ? 'sin dato' : (b ? 'BLOQUEARÍA' : 'deja pasar');
      logger.info(`[BOOK-SHADOW] ${sig.direction} imb=${f(bookShadow.imb)} (filtro viejo: ${verdict(bookShadow.imbBlock)}) | mov10s=${f(bookShadow.mov10s)} mov30s=${f(bookShadow.mov30s)} (filtro movimiento: ${verdict(bookShadow.movBlock)}) | profundidad YES ${bookShadow.depYes ?? 'n/a'} / NO ${bookShadow.depNo ?? 'n/a'} imb=${f(bookShadow.depImb)} imb5=${f(bookShadow.depImb5)} (filtro de agosto: ${verdict(bookShadow.depBlock)})`);
    }
    shadow?.recordBotTrade({ direction: sig.direction, price, zScore: sig.zScore, posId });
    logger.info(`  Exposure: $${finalExposure} | Size: ${size} | Token: ${tokenId}`);

    // Completar la reserva con el exposure real (ya sabíamos marketId/entryType desde antes)
    activePositions.set(posId, {
      exposure: finalExposure, openTime: now,
      marketId: marketKey,
      entryType,  // 'early' o 'late' — usado por el gate de DUAL_ENTRY_MODE
    });

    // Capturar tokenIds AHORA en variables locales inmutables
    // antes de pasarlos al closure — mkt es una referencia
    // que puede cambiar al siguiente mercado antes de que corran t1/t2/t5
    const snapshotYesTokenId = mkt?.yesTokenId ?? null;
    const snapshotNoTokenId  = mkt?.noTokenId  ?? null;

    // Registrar señal en volumen persistente
    const utcHour = new Date().getUTCHours();
    const btcPriceAtSignal = sig.currentPrice;
    await signalLogger.logSignalOpen({
      posId,
      direction: sig.direction,
      price,
      size,
      market: mkt,
      sig,
      utcHour,
      btcPrice: btcPriceAtSignal,
      bookShadow,
      getPolyPrice: (dir) => {
        // Usar tokenIds capturados al momento de apertura — no mkt
        // que puede ya apuntar al siguiente mercado cuando corran t1/t2/t5
        const tokenId = dir === 'UP' ? snapshotYesTokenId : snapshotNoTokenId;
        if (tokenId) {
          const wsPrice = polyWs.getPriceForToken(tokenId);
          if (wsPrice !== null && wsPrice !== undefined) return wsPrice;
        }
        // Fallback a variable global
        const wsPrice = dir === 'UP' ? livePolyYes : livePolyNo;
        if (wsPrice !== null) return wsPrice;
        return dir === 'UP' ? sig.edge?.polyYes : sig.edge?.polyNo;
      },
      // getBookSnapshot: captura la profundidad del book al momento exacto
      // de la señal — yes_bid_size, yes_ask_size, no_bid_size, no_ask_size,
      // vol_imbalance — para analizar si el order flow confirma la dirección.
      // Solo el snapshot del WS en el camino de la orden; el HTTP va en segundo plano
      getBookSnapshot: () => polyWs.getBookSnapshot(),
      getBookSnapshotHttp: async () => {
        let snap = null;
        if (mkt?.yesTokenId && mkt?.noTokenId) {
          const depth = await poly.fetchBookDepth(mkt.yesTokenId, mkt.noTokenId);
          if (depth) {
            const totalBid = depth.yesBid + depth.noBid;
            snap = {
              yes_bid_size: depth.yesBid,
              yes_ask_size: depth.yesAsk,
              no_bid_size:  depth.noBid,
              no_ask_size:  depth.noAsk,
              vol_imbalance: totalBid > 0
                ? parseFloat(((depth.yesBid - depth.noBid) / totalBid).toFixed(3))
                : 0,
              source: 'http',
            };
            logger.info(`[BOOK] HTTP (post orden): yes_bid=${depth.yesBid} no_bid=${depth.noBid} imb=${snap.vol_imbalance}`);
          }
        }
        return snap;
      },
      // getLastTradeSnapshot: captura el último trade ejecutado en Polymarket
      // al momento de la señal — tamaño, precio y dirección del trade real
      // (distinto al book que solo muestra órdenes pendientes)
      getLastTradeSnapshot: () => polyWs.getLastTradeSnapshot(),
      // btcBuyerMakerRatio: ratio de ticks donde el agressor fue comprador
      // en los últimos N ticks de Coinbase — > 0.7 = momentum UP, < 0.3 = DOWN
      btcBuyerMakerRatio: btcBuyerMakerWindow.length >= 5
        ? parseFloat((btcBuyerMakerWindow.filter(Boolean).length / btcBuyerMakerWindow.length).toFixed(3))
        : null,
      // Datos del CLOB al momento de la señal — para análisis posterior
      getClobSnapshot: async () => {
        const tokenId = sig.direction === 'UP' ? mkt?.yesTokenId : mkt?.noTokenId;
        if (!tokenId || !poly.clobClient) return null;
        try {
          const [spreadRes, tradesRes] = await Promise.allSettled([
            poly.clobClient.getSpread(tokenId),
            // Skip getTrades API call — it keeps returning HTTP 400
            // Instead derive from book imbalance and timestamp
            Promise.resolve([]),
          ]);
          const spread = spreadRes.status === 'fulfilled' ? parseFloat(spreadRes.value?.spread || 0) : null;
          if (spreadRes.status === 'rejected') logger.warn(`[CLOB-SNAP] getSpread error: ${spreadRes.reason?.message}`);

          let vol60s_yes = 0, vol60s_no = 0, trades60s_count = 0;
          if (tradesRes.status === 'fulfilled') {
            const now60 = Date.now();
            const cutoff = now60 - 60000;
            const tradesList = Array.isArray(tradesRes.value)
              ? tradesRes.value
              : tradesRes.value?.data || tradesRes.value?.trades || [];
            const recentTrades = tradesList.filter(t => {
              const raw = t.timestamp || t.created_at || t.matched_at || 0;
              // Polymarket usa segundos Unix — convertir a ms si es necesario
              const ts = raw > 1e12 ? raw : raw * 1000;
              return ts >= cutoff;
            });
            trades60s_count = recentTrades.length;
            for (const t of recentTrades) {
              const size = parseFloat(t.size || t.amount || 0);
              const outcome = (t.outcome || t.side || '').toLowerCase();
              if (outcome === 'yes' || outcome === 'buy') vol60s_yes += size;
              else vol60s_no += size;
            }
          }

          const vol60s_total = vol60s_yes + vol60s_no;
          const vol60s_imbalance = vol60s_total > 0
            ? parseFloat(((vol60s_yes - vol60s_no) / vol60s_total).toFixed(3))
            : null;

          return {
            spread:            spread,              // spread actual del book
            vol60s_yes:        parseFloat(vol60s_yes.toFixed(2)),   // volumen YES en últimos 60s
            vol60s_no:         parseFloat(vol60s_no.toFixed(2)),    // volumen NO en últimos 60s
            vol60s_total:      parseFloat(vol60s_total.toFixed(2)), // volumen total
            vol60s_imbalance:  vol60s_imbalance,   // (yes-no)/total — positivo = más YES ejecutado
            trades60s_count:   trades60s_count,    // cantidad de trades en últimos 60s
          };
        } catch (e) {
          logger.warn(`[CLOB-SNAP] Error: ${e.message}`);
          return null;
        }
      },
    });

    // BTC snapshot 1s después (mercados de 5 min, cada segundo importa)
    setTimeout(() => {
      const btcPrice1s = signal.getStats()?.lastPrice;
      signalLogger.logBtcSnapshot1s(posId, btcPriceAtSignal, btcPrice1s);
      // Log claro del estado inicial vs 1s después
      const changePct = btcPrice1s && btcPriceAtSignal
        ? ((btcPrice1s - btcPriceAtSignal) / btcPriceAtSignal * 100).toFixed(3)
        : '?';
      // Strike (TWAP Chainlink) contra Binance menos la base, en la misma escala
      const monStrike = mkt?.strikePrice || mkt?.market_strike_price_captured_at_open || null;
      const entryAdj = bnVsStrike(mkt, btcPriceAtSignal);
      const vsStrike = monStrike && entryAdj ? `${entryAdj - monStrike >= 0 ? '+' : ''}${(entryAdj - monStrike).toFixed(2)}` : '?';
      logger.info(`[SIGNAL-MONITOR] ${posId} | Strike:$${monStrike?.toFixed(2) || '?'} (${mkt?.strike_source || '?'}) | Entry-BTC:$${btcPriceAtSignal.toLocaleString()} (−base vs strike: ${vsStrike}) | BTC@1s:$${btcPrice1s?.toLocaleString() || '?'} | Change:${changePct}% | Pred:${sig.direction} | Resolved:?`);
    }, 1000);

    // Datos de ejecución para el informe real vs paper (scripts/exec-report.js)
    const marketEndMs = new Date(mkt.endDate).getTime();
    const execInfo = (extra = {}) => ({ mode: config.DRY_RUN ? 'paper' : 'live', token_id: tokenId, decision_ask: bestAskWS,
      market_start_ms: marketEndMs - 300_000, market_end_ms: marketEndMs, ...extra });

    // ✅ Ejecutar orden real (solo en LIVE)
    if (!config.DRY_RUN) {
      // Fuera del try: el catch lo usa (antes era const dentro del try → ReferenceError)
      let depthInfo = null;
      let liveFill = null, liveOpened = false; // fill confirmado / posición ya registrada
      // En real, lo que habría dicho paper: ask y tamaño hasta el límite PAPER_FILL_DELAY_MS después del envío
      let paperShadowP = null;
      const paperShadow = async () => {
        const ps = paperShadowP ? await paperShadowP : null;
        return ps ? { paper_ask_delay: ps.ask, paper_size_delay: ps.size,
          paper_would_fill: ps.ask != null && ps.ask <= price && (ps.size == null || ps.size >= size) } : {};
      };
      try {
        // Determinar tipo de orden según el número de entrada en este mercado
        // Entrada 0 (primera) → FAK (instantáneo)
        // Entrada 1 (segunda) → GTC (queda en el libro)  
        // Entrada 2+ (tercera+) → GTD (expira al cierre del mercado)
        const entryIndex = entriesInThisMarket.length;
        const entryOrderTypes = ['FAK', 'GTC', 'GTD'];
        const forcedOrderType = entryOrderTypes[Math.min(entryIndex, entryOrderTypes.length - 1)];
        logger.info(`[LIVE] 📋 Entrada #${entryIndex + 1} → tipo: ${forcedOrderType}`);

        // PHASE 1: Timestamp tracking T3-T7
        // T3: price decision (signal generated) — captured in signal-logger at logSignalOpen
        const t3_ms = signalLogger.getT3Timestamp(posId);

        // T4: order sent — right before placeLimitOrder
        const t3_orderSent = process.hrtime.bigint();
        const t4_order_sent_ms = Date.now();
        signalLogger.recordOrderSent(posId, t4_order_sent_ms);

        // ── MarketRecorder: orden enviada ──────────────────────────────────
        mRecorder.recordOrder({
          signal_id: sig._signal_id || null,
          order_id:  posId,
          order_type: forcedOrderType || 'MARKET',
          price, size,
          received_ts: t4_order_sent_ms,
        });
        // ───────────────────────────────────────────────────────────────────

        // PHASE 2: Log ORDER_SENT
        if (mkt?.gammaId) {
          const bookSnap = polyWs.getBookSnapshot();
          phase2Logger.logBotEvent('ORDER_SENT', {
            order_id: posId,
            signal_id: sig._signal_id || null,
            market_id: mkt?.yesTokenId,
            market_start_ms: mkt?.startTime || null,
            market_end_ms: mkt?.endTime || null,
            event_timestamp_ms: t4_order_sent_ms,
            btc_price_snapshot: btcPriceNow,
            official_strike_price: mkt?.strikePrice || null,
            bot_captured_strike_price: mkt?.market_strike_price_captured_at_open || null,
            yes_price_snapshot: livePolyYes,
            no_price_snapshot: livePolyNo,
            yes_bid_snapshot: bookSnap?.yes_bid,
            yes_ask_snapshot: bookSnap?.yes_ask,
            no_bid_snapshot: bookSnap?.no_bid,
            no_ask_snapshot: bookSnap?.no_ask,
            order_intent: sig.direction === 'UP' ? 'BUY_YES' : 'BUY_NO',
            order_price: price,
            order_size: size,
            order_side: 'buy',
          });
        }

        const signalToOrderMs = sig._t2_signal
          ? Number(t3_orderSent - sig._t2_signal) / 1_000_000
          : null;

        // Profundidad real del libro antes de la orden
        depthInfo = polyWs.getDepthInfo?.(tokenId, size) ?? null;
        if (depthInfo) {
          logger.info(`[DEPTH] bestAsk=$${depthInfo.bestAsk?.toFixed(2)} | avail@1tick=${depthInfo.availableAt1Tick} | avail@2ticks=${depthInfo.availableAt2Ticks} | vwap=$${depthInfo.vwap} | slippage=${(depthInfo.expectedSlippage * 100).toFixed(2)}% | fillable=${depthInfo.fillable}`);
        }

        if (signalToOrderMs != null) {
          logger.info(`[LATENCY] signal→order: ${signalToOrderMs.toFixed(1)}ms | network: ${sig._networkLatencyMs ?? '?'}ms | signal_proc: ${sig._signalLatencyMs?.toFixed(1) ?? '?'}ms`);
        }

        paperShadowP = new Promise(r => setTimeout(() => {
          try { r({ ask: polyWs.getBestAskForToken?.(tokenId) ?? null, size: polyWs.getAskSizeUpTo?.(tokenId, price) ?? null }); }
          catch (_) { r(null); }
        }, Math.max(0, parseInt(process.env.PAPER_FILL_DELAY_MS || '400') || 0)));

        // T5: order accepted (when placeLimitOrder returns)
        const orderResult = await poly.placeLimitOrder({
          marketId: mkt.conditionId,
          tokenId,
          side: 'BUY',
          price,
          size,
          marketQuestion: mkt.question,
          marketEndTs: new Date(mkt.endDate).getTime(),
          forcedOrderType,
        });

        // PHASE 1: T5 recorded when API returns
        const t5_order_accepted_ms = Date.now();
        signalLogger.recordOrderAccepted(posId, t5_order_accepted_ms);

        // Fix 2: GTC — verificar fill antes de abrir posición en tracker
        // success=true + status='live' = orden en el libro pero SIN fill todavía
        // success=true + status='matched' = fill real confirmado
        const orderStatus = (String(orderResult?.status || '')).toLowerCase();

        // PHASE 1: T6 = order resting (if status='live') or immediately filled (if status='matched')
        // T7 = order filled (either immediately or after time_to_fill_ms)
        const t6_order_resting_ms = orderStatus === 'live' ? t5_order_accepted_ms : null;
        const t7_order_filled_ms = orderStatus === 'matched' ? t5_order_accepted_ms : null;
        // Llenó si hay acciones llenadas (total o parcial). placeLimitOrder garantiza que todo
        // resultado con sizeFilled trae fillPrice promedio ponderado. Antes se exigía
        // status=matched o fillPrice, y los parciales sin fillPrice salían como NO_FILL.
        const reallyFilled = orderResult.success && orderResult.sizeFilled > 0;
        
        if (!orderResult.success || !reallyFilled) {
          const reason = orderResult.error === 'gtc_timeout'
            ? `timeout ${config.GTC_TIMEOUT_SECONDS || 60}s sin fill`
            : orderResult.error === 'ask_too_high'
            ? `bestAsk demasiado alto — ganancia insuficiente`
            : orderResult.error === 'fak_exhausted'
            ? `FAK agotó ${process.env.FAK_MAX_ATTEMPTS || 10} intentos`
            : orderStatus === 'live'
            ? `orden en libro pero sin fill confirmado (status=live)`
            : (orderResult.error || 'sin liquidez');
          logger.warn(`[LIVE] ⚠️ Orden no llenada — ${reason}`);

          // PHASE 0: Log fill telemetry for analysis
          // PHASE 1: Include latency tracking
          const latencyData = signalLogger.getLatencyTracking(posId);
          signalLogger.logFillTelemetry({
            posId,
            exec: { ...execInfo({ order_ids: [orderResult?.orderID, orderResult?.orderId].filter(Boolean) }), ...(await paperShadow()) },
            fill_result: 'NO_FILL',
            order_status: orderStatus,
            order_price: price,
            best_ask: depthInfo?.bestAsk,
            rejection_reason: reason,
            time_to_fill_ms: null,
            order_size: size,
            size_filled: 0,
            btc_price_entry: btcPriceAtSignal,
            poly_price_entry: sig.getPolyPrice?.() || sig._initialPolyPrice,
            signal_direction: sig.direction,
            market_strike_price: mkt.strikePrice || mkt.market_strike_price_captured_at_open || btcPriceAtSignal,
            market_start_time: mkt.startTime || null,
            market_end_time: mkt.endTime || null,
            // PHASE 1: Latency timestamps
            t3_price_decision_ms: t3_ms,
            t4_order_sent_ms,
            t5_order_accepted_ms,
            t6_order_resting_ms,
            t7_order_filled_ms: null,
            user_ws_fill_detected: false,
          });

          // PHASE 2: Log NO_FILL
          if (mkt?.gammaId) {
            const bookSnap = polyWs.getBookSnapshot();
            phase2Logger.logBotEvent('NO_FILL', {
              order_id: posId,
              signal_id: sig._signal_id || null,
              market_id: mkt?.yesTokenId,
              market_start_ms: mkt?.startTime || null,
              market_end_ms: mkt?.endTime || null,
              event_timestamp_ms: Date.now(),
              btc_price_snapshot: btcPriceNow,
              official_strike_price: mkt?.strikePrice || null,
              bot_captured_strike_price: mkt?.market_strike_price_captured_at_open || null,
              yes_price_snapshot: livePolyYes,
              no_price_snapshot: livePolyNo,
              yes_bid_snapshot: bookSnap?.yes_bid,
              yes_ask_snapshot: bookSnap?.yes_ask,
              no_bid_snapshot: bookSnap?.no_bid,
              no_ask_snapshot: bookSnap?.no_ask,
              fill_result: 'NO_FILL',
              order_price: price,
              order_size: size,
              fill_latency_ms: null,
            });
          }

          signalLogger.logSignalClose(posId, 'NO_FILL', 0);
          signalLogger.clearLatencyTracking(posId);
          // ── MarketRecorder: NO_FILL ──────────────────────────────────────
          mRecorder.recordNoFill({ signal_id: sig._signal_id, order_id: posId,
            reason: orderResult.error || 'no_fill', received_ts: Date.now() });
          // ─────────────────────────────────────────────────────────────────
          activePositions.delete(posId);
          return;
        }

        const fillMs = orderResult.fillTimeMs || null;
        // FIX: sizeFilled = shares recibidas (takingAmount en BUY), no USDC
        // Sin redondear: Math.round podía registrar más acciones de las compradas
        const actualSize  = parseFloat(orderResult.sizeFilled.toFixed(4));
        const actualPrice = (orderResult.fillPrice > 0 && orderResult.fillPrice < 1) ? orderResult.fillPrice : price;
        const actualUsdc  = orderResult.usdcSpent  > 0 ? orderResult.usdcSpent : actualPrice * actualSize;
        if (actualPrice !== price) {
          logger.warn(`[LIVE] 💲 Fill @ $${actualPrice.toFixed(4)} | ${actualSize} shares | USDC: $${actualUsdc.toFixed(2)}`);
        }
        if (orderResult.partial) {
          logger.warn(`[LIVE] 🔶 Fill PARCIAL: ${actualSize}/${size} shares`);
        }
        logger.info(`[LIVE] ✅ Orden llenada: ${actualSize} shares @ $${actualPrice.toFixed(4)} | USDC: $${actualUsdc.toFixed(2)} | fill_time: ${fillMs ? fillMs+'ms' : 'instantáneo'}`);

        // Datos para registrar la posición aunque algo de la telemetría de abajo lance
        liveFill = { price: actualPrice, size: actualSize };

        // ── MarketRecorder: FILL ─────────────────────────────────────────────
        mRecorder.recordFill({ signal_id: sig._signal_id, order_id: posId,
          fill_price: actualPrice, size_filled: actualSize, usdc_spent: actualUsdc,
          fill_time_ms: fillMs, received_ts: Date.now() });
        // ─────────────────────────────────────────────────────────────────────

        // PHASE 1: Update T7 if fill happened (we now know the actual fill time)
        const t7_final_ms = fillMs ? t4_order_sent_ms + fillMs : t5_order_accepted_ms;
        signalLogger.recordOrderFilled(posId, t7_final_ms);

        // PHASE 0: Log fill telemetry for analysis
        // PHASE 1: Include latency tracking
        const latencyDataFilled = signalLogger.getLatencyTracking(posId);

        // Check if this fill was detected via User WebSocket
        const wsDetectedFill = global.ws_detected_fills && global.ws_detected_fills[posId];
        const user_ws_fill_detected = !!wsDetectedFill;
        if (user_ws_fill_detected) {
          logger.info(`[PHASE1] ✅ Fill confirmed via User WebSocket for ${posId}`);
          delete global.ws_detected_fills[posId]; // Clean up after processing
        }

        // Store fill info for MARKET_END position_result calculation
        sig._filled_price = actualPrice;
        sig._filled_direction = sig.direction;
        marketFillData = {
          filled_price: actualPrice,
          filled_direction: sig.direction,
          filled_timestamp_ms: t7_final_ms,
        };

        // PHASE 2: Log FILL
        if (mkt?.gammaId) {
          const bookSnap = polyWs.getBookSnapshot();
          phase2Logger.logBotEvent('FILL', {
            order_id: posId,
            signal_id: sig._signal_id || null,
            market_id: mkt?.yesTokenId,
            market_start_ms: mkt?.startTime || null,
            market_end_ms: mkt?.endTime || null,
            event_timestamp_ms: t7_final_ms,
            btc_price_snapshot: btcPriceNow,
            official_strike_price: mkt?.strikePrice || null,
            bot_captured_strike_price: mkt?.market_strike_price_captured_at_open || null,
            yes_price_snapshot: livePolyYes,
            no_price_snapshot: livePolyNo,
            yes_bid_snapshot: bookSnap?.yes_bid,
            yes_ask_snapshot: bookSnap?.yes_ask,
            no_bid_snapshot: bookSnap?.no_bid,
            no_ask_snapshot: bookSnap?.no_ask,
            fill_result: 'FILLED',
            filled_price: actualPrice,
            filled_size: actualSize,
            fill_timestamp_ms: t7_final_ms,
            fill_latency_ms: fillMs || 0,
          });
        }

        signalLogger.logFillTelemetry({
          posId,
          exec: { ...execInfo({ fill_price: actualPrice, usdc_spent: actualUsdc, partial: !!orderResult.partial, order_ids: [orderResult?.orderID, orderResult?.orderId].filter(Boolean) }), ...(await paperShadow()) },
          fill_result: 'FILLED',
          order_status: orderStatus,
          order_price: price,
          best_ask: depthInfo?.bestAsk,
          rejection_reason: null,
          time_to_fill_ms: fillMs,
          order_size: size,
          size_filled: actualSize,
          btc_price_entry: btcPriceAtSignal,
          poly_price_entry: sig.getPolyPrice?.() || sig._initialPolyPrice,
          signal_direction: sig.direction,
          market_strike_price: mkt.strikePrice || mkt.market_strike_price_captured_at_open || btcPriceAtSignal,
          market_start_time: mkt.startTime || null,
          market_end_time: mkt.endTime || null,
          // PHASE 1: Latency timestamps
          t3_price_decision_ms: t3_ms,
          t4_order_sent_ms,
          t5_order_accepted_ms,
          t6_order_resting_ms,
          t7_order_filled_ms: t7_final_ms,
          user_ws_fill_detected,
        });

        // T4: fill confirmado — medir el recorrido completo
        const t4_fill = process.hrtime.bigint();
        if (sig._t1_receive) {
          const totalLatencyMs = Number(t4_fill - sig._t1_receive) / 1_000_000;
          logger.info(`[LATENCY] TOTAL btc_exchange→fill: network=${sig._networkLatencyMs ?? '?'}ms + signal=${sig._signalLatencyMs?.toFixed(1) ?? '?'}ms + order_exec=${fillMs ?? '?'}ms = ${totalLatencyMs.toFixed(1)}ms end-to-end`);
        }

        // Guardar fill_time_ms en signal logger
        if (fillMs !== null) signalLogger.updateFillTime(posId, fillMs);

        // Iniciar tick recorder — graba poly + BTC cada 1s mientras la posición está abierta
        signalLogger.startTickRecorder(
          posId,
          sig._getPolyPrice || sig.getPolyPrice,
          () => signal.getStats()?.lastPrice || null,
          sig.direction
        );

        // Fix 2: tracker solo se abre DESPUÉS de fill confirmado
        liveOpened = true;
        tracker.openPosition({
          marketId: mkt.conditionId,
          gammaId: mkt.gammaId,
          marketQuestion: mkt.question,
          side,
          price: actualPrice,
          size: actualSize,
          endDate: mkt.endDate,
          posId,
          tokenId,
          tokenOutcome: sig.direction === 'UP' ? 'YES' : 'NO',
          direction: sig.direction,
          mode: 'live',
          entryType,
          onClose: () => {
            activePositions.delete(posId);
            signalLogger.stopTickRecorder(posId); // parar cuando cierra la posición
          },
        });

        // Liberar el slot al cierre del mercado: la posición ya no puede cambiar de
        // resultado, y esperar la resolución de Gamma bloqueaba la apertura del siguiente.
        const msToMarketEnd = new Date(mkt.endDate).getTime() - Date.now();
        setTimeout(() => activePositions.delete(posId), Math.max(0, msToMarketEnd));
        // Fallback de seguridad por si endDate fuera inválido
        setTimeout(() => activePositions.delete(posId), 10 * 60 * 1000);

      } catch (err) {
        logger.error(`[LIVE] ❌ Error: ${err?.stack || err.message}`);

        // Excepción DESPUÉS de un fill: la posición existe en la wallet, registrarla igual
        if (liveFill && !liveOpened) {
          logger.warn(`[LIVE] ⚠️ Excepción después del fill — se registra la posición igual (${liveFill.size} @ $${liveFill.price})`);
          try {
            tracker.openPosition({
              marketId: mkt.conditionId, gammaId: mkt.gammaId, marketQuestion: mkt.question,
              side, price: liveFill.price, size: liveFill.size, endDate: mkt.endDate, posId, tokenId,
              tokenOutcome: sig.direction === 'UP' ? 'YES' : 'NO', direction: sig.direction,
              mode: 'live', entryType,
              onClose: () => { activePositions.delete(posId); signalLogger.stopTickRecorder(posId); },
            });
            const msLeft = new Date(mkt.endDate).getTime() - Date.now();
            setTimeout(() => activePositions.delete(posId), Math.max(0, msLeft));
          } catch (e2) {
            logger.error(`[LIVE] ❌ No se pudo registrar la posición llenada ${posId}: ${e2.message}`);
            alertOperational('Posición llenada sin registrar', `${posId} ${liveFill.size} @ $${liveFill.price}: ${e2.message}`);
          }
          return;
        }
        if (liveOpened) return; // la posición ya quedó registrada; el error fue después

        // PHASE 0: Log error as NO_FILL
        // PHASE 1: Include latency tracking (may be partial if error occurred mid-flow)
        const t3_err_ms = signalLogger.getT3Timestamp(posId);
        const latencyDataErr = signalLogger.getLatencyTracking(posId);
        signalLogger.logFillTelemetry({
          posId,
          exec: { ...execInfo({ error: String(err?.message || err).slice(0, 160) }), ...(await paperShadow()) },
          fill_result: 'NO_FILL',
          order_status: 'error',
          order_price: price,
          best_ask: depthInfo?.bestAsk,
          rejection_reason: `Exception: ${err.message}`,
          time_to_fill_ms: null,
          order_size: size,
          size_filled: 0,
          btc_price_entry: btcPriceAtSignal,
          poly_price_entry: sig.getPolyPrice?.() || sig._initialPolyPrice,
          signal_direction: sig.direction,
          market_strike_price: mkt.strikePrice || mkt.market_strike_price_captured_at_open || btcPriceAtSignal,
          market_start_time: mkt.startTime || null,
          market_end_time: mkt.endTime || null,
          // PHASE 1: Latency tracking (may be partial)
          t3_price_decision_ms: t3_err_ms,
          t4_order_sent_ms: latencyDataErr?.t4_order_sent_ms || null,
          t5_order_accepted_ms: latencyDataErr?.t5_order_accepted_ms || null,
          t6_order_resting_ms: null,
          t7_order_filled_ms: null,
          user_ws_fill_detected: false,
        });

        signalLogger.logSignalClose(posId, 'NO_FILL', 0);
        signalLogger.clearLatencyTracking(posId);
        activePositions.delete(posId);
        return;
      }

    } else {
      // PAPER: simular fill rate realista (GTC no siempre llena)
      // PHASE 1: Simulate latency timestamps for paper mode
      const t3_paper_ms = signalLogger.getT3Timestamp(posId);
      const t4_paper_ms = Date.now();
      const t5_paper_ms = t4_paper_ms + Math.random() * 50; // Simulate 0-50ms acceptance latency

      const paperFillRate = config.PAPER_FILL_RATE;
      // Una orden límite de compra no llena si el ask real está por encima del precio
      // (pasaba con el tope 0.97: se "llenaba" a $0.97 con el ask en $0.99-$1.00).
      // PAPER_FILL_DELAY_MS (default 0 = como antes): Polymarket retiene cada orden taker
      // en cripto ~150 ms antes de casarla y los makers pueden retirar el precio. Con N > 0
      // se espera N ms y recién ahí se mira el mejor ask y su tamaño en el WS.
      const paperDelayMs = Math.max(0, parseInt(process.env.PAPER_FILL_DELAY_MS || '0') || 0);
      // PAPER_REST_CHECK (default on con demora): además del WS se pide el libro por la API REST al
      // decidir y al momento del fill, y queda [PAPER-REST] con la comparación (solo registro: el fill
      // sigue siendo el del WS). Dice si en ese intento el WS llegaba atrasado.
      const restCheck = paperDelayMs > 0 && process.env.PAPER_REST_CHECK !== 'false';
      const restBook = () => fetchRestBook(globalThis.fetch, tokenId).catch(() => null);
      const rest0 = restCheck ? restBook() : null;
      const lag0 = polyWs._lastLagMs ?? null;
      // Ask de la segunda conexión al WS al decidir y al llenar (solo registro en [PAPER-REST])
      const ws2Snap = () => { try { return wsProbe ? wsProbe.snap(tokenId) : null; } catch (_) { return null; } };
      const ws2d = ws2Snap();
      let ws2f = null;
      // Tamaño disponible: todo lo ofrecido hasta el precio límite de la orden (antes solo
      // el mejor nivel, y 5 acciones a $0.60 con más a $0.61 daban "sin fill" a una orden de 8 a $0.61)
      const sizeUpTo = () => polyWs.getAskSizeUpTo?.(tokenId, price) ?? polyWs.getBestAskSize?.(tokenId) ?? null;
      let fillAsk = bestAskWS;
      let askSize = sizeUpTo();
      // PAPER_CHECK_MS (200): además se mira el libro a ese tiempo, solo para registro — lo que
      // tardaría una orden real (150 ms de demora de Polymarket + ~40 ms de red). No cambia el fill.
      const checkMs = Math.max(0, parseInt(process.env.PAPER_CHECK_MS || '200') || 0);
      const doCheck = paperDelayMs > 0 && checkMs > 0 && checkMs < paperDelayMs;
      let ask200 = null, size200 = null, rest200 = null;
      if (paperDelayMs > 0) {
        if (doCheck) {
          await new Promise(r => setTimeout(r, checkMs));
          ask200 = polyWs.getBestAskForToken?.(tokenId) ?? null;
          size200 = sizeUpTo();
          // Libro REST a ese tiempo (lo que encontraría una orden que llega en ~200 ms): solo registro
          if (restCheck) rest200 = restBook();
        }
        await new Promise(r => setTimeout(r, doCheck ? paperDelayMs - checkMs : paperDelayMs));
        fillAsk = polyWs.getBestAskForToken?.(tokenId) ?? null;
        askSize = sizeUpTo();
        ws2f = ws2Snap();
      }
      const restFill = restCheck ? restBook() : null;
      const fill200 = doCheck ? ask200 != null && ask200 <= price && (size200 == null || size200 >= size) : null;
      // Con demora y sin ask fresco no se puede confirmar el fill: sin fill
      const askAbovePrice = fillAsk != null ? fillAsk > price : paperDelayMs > 0;
      // Liquidez: en real solo se compra lo publicado en el libro. Se exige que lo ofrecido
      // hasta el precio de la orden alcance para el tamaño completo (sin fills parciales).
      // Sin dato de tamaño no se bloquea. PAPER_REQUIRE_DEPTH=false no mira el tamaño.
      const thinBook = process.env.PAPER_REQUIRE_DEPTH !== 'false' && askSize != null && askSize < size;
      const filled = !askAbovePrice && !thinBook && Math.random() < paperFillRate;
      // PAPER_FILL_AT_BOOK=true: se paga el promedio de los asks publicados hasta el límite, pero
      // nunca menos que ask al decidir + tick (lo que cobraba paper antes). En real el fill depende
      // de quién llega primero a esos asks; paper no gana nada por esperar a que el libro mejore,
      // solo paga más si el ask subió. Default: el límite.
      let paidPrice = price;
      if (filled && process.env.PAPER_FILL_AT_BOOK === 'true') {
        const v = polyWs.getAskVwapUpTo?.(tokenId, price, size);
        if (v?.vwap != null && v.filled >= size)
          paidPrice = Math.min(price, Math.max(orderPriceFromWS, parseFloat(v.vwap.toFixed(4))));
      }
      if (paperDelayMs > 0) {
        logger.info(`[PAPER-DELAY] ask decisión=$${bestAskWS?.toFixed(2) ?? 'n/a'}${doCheck ? ` → ask a +${checkMs}ms=$${ask200?.toFixed(2) ?? 'n/a'} (${fill200 ? 'llenaba' : 'no llenaba'})` : ''} → ask a +${paperDelayMs}ms=$${fillAsk?.toFixed(2) ?? 'n/a'} (${askSize ?? 'n/a'} tokens) | orden ${size} a $${price} | ${filled ? `lleno a $${paidPrice}` : 'no'}`);
      }
      logger.info(`[PAPER-LIQ] mejor ask $${fillAsk?.toFixed(2) ?? 'n/a'}, ${askSize ?? 'n/a'} tokens hasta $${price} | orden ${size} a $${price}${thinBook ? ' → NO alcanza' : ''}`);
      if (restCheck) {
        Promise.all([rest0, restFill, rest200]).then(([r0, r1, r2]) => {
          const sz = restSizeUpTo(r1, price);
          const restFills = r1 ? r1.ask != null && r1.ask <= price + 1e-9 && (sz == null || sz >= size) : null;
          const sz2 = restSizeUpTo(r2, price);
          const restFills2 = r2 ? r2.ask != null && r2.ask <= price + 1e-9 && (sz2 == null || sz2 >= size) : null;
          const pxs = v => (v == null ? 'n/a' : `$${v.toFixed(2)}`);
          const age = r => (r?.age != null ? ` (foto de hace ${r.age} ms)` : '');
          let two = '';
          try { if (wsProbe) two = ` | WS2 (medición): al decidir ${wsProbe.vs(ws2d, bestAskWS, r0?.ask)}; a +${paperDelayMs}ms ${wsProbe.vs(ws2f, fillAsk, r1?.ask)}`; } catch (_) {}
          logger.info(`[PAPER-REST] ${sig.direction} | al decidir: WS ${pxs(bestAskWS)} vs REST ${pxs(r0?.ask)}${age(r0)} | a +${paperDelayMs}ms: WS ${pxs(fillAsk)} vs REST ${pxs(r1?.ask)}${age(r1)}, ${sz ?? 'n/a'} tokens hasta $${price} → con REST ${restFills == null ? 'sin dato' : restFills ? 'llenaba' : 'no llenaba'} (paper con WS: ${filled ? 'lleno' : 'no'}) | retraso del WS al decidir ${lag0 ?? 'n/a'} ms${doCheck ? ` | REST a +${checkMs}ms: ${pxs(r2?.ask)} (WS ${pxs(ask200)})${age(r2)}, ${sz2 ?? 'n/a'} tokens hasta $${price} → ${restFills2 == null ? 'sin dato' : restFills2 ? 'llenaba' : 'no llenaba'}` : ''}${two}`);
        }).catch(() => {});
      }

      if (!filled) {
        logger.warn(askAbovePrice
          ? `[PAPER] ⚠️ Sin fill: ask ${fillAsk != null ? '$' + fillAsk.toFixed(2) : 'sin dato'} > precio de orden $${price}`
          : thinBook
            ? `[PAPER] ⚠️ Sin fill: hay ${askSize} tokens hasta $${price} y la orden pide ${size}`
            : `[PAPER] ⚠️ Simulando GTC sin fill (fill rate ${(paperFillRate*100).toFixed(0)}%)`);

        // PHASE 0: Log paper mode NO_FILL
        // PHASE 1: Include latency tracking (simulated)
        signalLogger.logFillTelemetry({
          posId,
          exec: execInfo({ fill_ask_delay: fillAsk, size_delay: askSize, fill_ask_200: ask200, size_200: size200, would_fill_200: fill200 }),
          fill_result: 'NO_FILL',
          order_status: 'simulated_no_fill',
          order_price: price,
          best_ask: null,
          rejection_reason: `Paper mode simulation (fill_rate=${(paperFillRate*100).toFixed(0)}%)`,
          time_to_fill_ms: null,
          order_size: size,
          size_filled: 0,
          btc_price_entry: btcPriceAtSignal,
          poly_price_entry: sig.getPolyPrice?.() || sig._initialPolyPrice,
          signal_direction: sig.direction,
          market_strike_price: mkt.strikePrice || mkt.market_strike_price_captured_at_open || btcPriceAtSignal,
          market_start_time: mkt.startTime || null,
          market_end_time: mkt.endTime || null,
          // PHASE 1: Simulated latency timestamps
          t3_price_decision_ms: t3_paper_ms,
          t4_order_sent_ms: t4_paper_ms,
          t5_order_accepted_ms: t5_paper_ms,
          t6_order_resting_ms: t5_paper_ms,
          t7_order_filled_ms: null,
          user_ws_fill_detected: false,
        });

        signalLogger.logSignalClose(posId, 'NO_FILL', 0);
        signalLogger.clearLatencyTracking(posId);
        activePositions.delete(posId);
        return;
      }

      // PHASE 0: Log paper mode FILLED
      // PHASE 1: Include latency tracking (simulated)
      const paperFillMs = Math.random() * 500;  // Simulate 0-500ms
      const t7_paper_ms = t4_paper_ms + paperFillMs;

      // In paper mode, simulate User WS fill detection for half the orders
      const paperWsDetected = Math.random() < 0.5;

      signalLogger.logFillTelemetry({
        posId,
        exec: execInfo({ fill_price: paidPrice, fill_ask_delay: fillAsk, size_delay: askSize, fill_ask_200: ask200, size_200: size200, would_fill_200: fill200 }),
        fill_result: 'FILLED',
        order_status: 'simulated_filled',
        order_price: price,
        best_ask: null,
        rejection_reason: null,
        time_to_fill_ms: paperFillMs,
        order_size: size,
        size_filled: size,
        btc_price_entry: btcPriceAtSignal,
        poly_price_entry: sig.getPolyPrice?.() || sig._initialPolyPrice,
        signal_direction: sig.direction,
        market_strike_price: mkt.strikePrice || mkt.market_strike_price_captured_at_open || btcPriceAtSignal,
        market_start_time: mkt.startTime || null,
        market_end_time: mkt.endTime || null,
        // PHASE 1: Simulated latency timestamps
        t3_price_decision_ms: t3_paper_ms,
        t4_order_sent_ms: t4_paper_ms,
        t5_order_accepted_ms: t5_paper_ms,
        t6_order_resting_ms: t5_paper_ms,
        t7_order_filled_ms: t7_paper_ms,
        user_ws_fill_detected: paperWsDetected,
      });
      signalLogger.clearLatencyTracking(posId);

      tracker.openPosition({
        marketId: mkt.conditionId,
        gammaId: mkt.gammaId,
        marketQuestion: mkt.question,
        side,
        price: paidPrice,
        size,
        endDate: mkt.endDate,
        posId,
        tokenOutcome: sig.direction === 'UP' ? 'YES' : 'NO',
        direction: sig.direction,
        mode: 'paper',
        entryType,
        onClose: () => activePositions.delete(posId),
      });

      // Antes el slot se liberaba a los 8 min fijos: con MAX_ACTIVE_POSITIONS=1
      // bloqueaba el mercado siguiente entero. Ahora se libera al cierre del mercado.
      const msToMarketEnd = new Date(mkt.endDate).getTime() - Date.now();
      setTimeout(() => activePositions.delete(posId), Math.max(0, msToMarketEnd));
      setTimeout(() => activePositions.delete(posId), 10 * 60 * 1000);
    }
  });

  ws.onError((err) => logger.error(`WS error: ${err.message}`));

  logger.info('Conectando a Binance WebSocket...');
  await ws.connect();
  // Coinbase (BTC-USD) queda solo como referencia: antes, con Binance callado >500 ms, sus
  // ticks (~$17 abajo de USDT) entraban a la señal, a FairValue y a la base BN−CL. Sin
  // Binance la señal se frena (no hay trades) hasta que el watchdog lo reconecta.
  let _cbStaleWarnAt = 0;
  wsCoinbase.onPrice(() => {
    const lastBinance = ws.getLastPrice();
    const bnAge = lastBinance.timestamp ? Date.now() - lastBinance.timestamp : Infinity;
    if (bnAge > 10000 && Date.now() - _cbStaleWarnAt > 60000) {
      _cbStaleWarnAt = Date.now();
      logger.warn(`[FEED] Binance sin datos hace ${Number.isFinite(bnAge) ? Math.round(bnAge / 1000) + 's' : 'siempre'} — Coinbase vivo pero no se usa en la señal (USD vs USDT)`);
    }
  });
  wsCoinbase.connect().catch(e => logger.warn(`Coinbase WS no disponible: ${e.message}`));
  logger.info('✓ Conectado\n');

  // Balance inicial al arrancar
  let initialBalance = null;
  let currentBalance = null;

  poly.getBalance().then(b => {
    if (b !== null) {
      initialBalance = b;
      currentBalance = b;
      logger.info(`💰 Balance inicial Polymarket: $${b} USDC`);
    }
  }).catch(() => {});

  setInterval(async () => {
    const stats = tracker.getSummary();
    const sigStats = signal.getStats();

    // Actualizar balance real cada 5 minutos
    if (!config.DRY_RUN) {
      const bal = await poly.getBalance().catch((e) => {
        logger.warn(`[BALANCE] ⚠️ getBalance() falló: ${e?.message || e}`);
        return null;
      });
      if (bal !== null) {
        currentBalance = bal;
      } else {
        logger.warn(`[BALANCE] ⚠️ getBalance() devolvió null — currentBalance sigue en ${currentBalance ?? 'null'}`);
      }
    }

    const pnlReal = (currentBalance !== null && initialBalance !== null)
      ? (currentBalance - initialBalance).toFixed(2)
      : 'n/a';
    const pnlSign = parseFloat(pnlReal) >= 0 ? '+' : '';

    // Mostrar stats del volumen si hay datos
    const volStats = signalLogger.getStats();
    if (volStats && volStats.closedTrades >= 5) {
      logger.info(`  📊 Stats volumen: ${volStats.closedTrades} trades | WR: ${volStats.winRate} | P&L: $${volStats.totalPnL}`);
    }
    logger.info('─'.repeat(60));
    logger.info('[HEALTH]');
    logger.info(`  Señales: ${sigStats.signals} | BTC: $${sigStats.lastPrice?.toFixed(2) ?? 'n/a'}`);
    logger.info(`  Poly YES: ${sigStats.polyYes ?? 'n/a'} | Poly age: ${sigStats.polyAge}`);
    logger.info(`  Active slots: ${activePositions.size}/10`);
    logger.info(`  Cooldown: ${Math.max(0, Math.ceil((lastTradeTime + COOLDOWN - Date.now()) / 1000))}s`);
    // ── Diagnóstico ChainlinkRTDS + MarketRecorder ───────────────────────────
    try {
      const clD = clRTDS.getDiag();
      const mrD = mRecorder.getDiag();
      logger.info(`  [RTDS] conn=${clD.connected} | 30s: ${clD.events_30s}evts ${clD.latest_twap_30s ?? 'n/a'} (age ${clD.age_30s_ms ?? '?'}ms) | 60s: ${clD.events_60s}evts ${clD.latest_twap_60s ?? 'n/a'} (age ${clD.age_60s_ms ?? '?'}ms)`);
      logger.info(`  [RTDS] gaps=${clD.gaps} dupl=${clD.duplicates} stale=${clD.stale} oor=${clD.out_of_range} disc=${clD.disconnections}`);
      logger.info(`  [MKT] markets=${mrD.markets_started}/${mrD.markets_completed} | bin=${mrD.events_binance} cl30=${mrD.events_chainlink_30s} cl60=${mrD.events_chainlink_60s} poly=${mrD.events_polymarket} sig=${mrD.events_signal} ord=${mrD.events_order} fill=${mrD.events_fill} nofill=${mrD.events_nofill}`);
    } catch(e) {}
    // ─────────────────────────────────────────────────────────────────────────
    logger.info('');
    logger.info('=== BALANCE REAL ===');
    if (config.DRY_RUN) {
      const s = tracker.getSummary();
      const paperPnL = parseFloat((s.totalPnL ?? '0').replace('+','').replace('$','')) || 0;
      const paperBalance = (parseFloat(process.env.PAPER_CAPITAL || '25') + paperPnL).toFixed(2);
      const sign = paperPnL >= 0 ? '+' : '';
      logger.info(`  📋 PAPER TRADING (capital inicial: $${process.env.PAPER_CAPITAL || '25'})`);
      logger.info(`  💰 Balance simulado: $${paperBalance} USDC`);
      logger.info(`  📈 P&L simulado: ${sign}$${paperPnL.toFixed(2)}`);
      logger.info(`  Trades W:${s.wins} L:${s.losses} | Win Rate: ${s.winRate}`);
    } else {
      logger.info(`  💰 Balance: $${currentBalance ?? 'consultando...'} USDC`);
      logger.info(`  📈 P&L sesión: ${pnlSign}$${pnlReal}`);
      logger.info(`  Trades W:${stats.wins} L:${stats.losses} | Win Rate: ${stats.winRate}`);
    }
    logger.info('─'.repeat(60));
  }, 5 * 60 * 1000);
}

main().catch(err => {
  logger.error(`Fatal: ${err?.stack || err?.message || err}`);
  alertOperational('Bot detenido (error fatal)', err?.stack || err?.message || String(err))
    .finally(() => process.exit(1));
});

// Errores no atrapados: antes no había handler. Una promesa rechazada se loguea y avisa
// (sin cortar el bot); una excepción sincrónica deja el proceso en estado dudoso → salir
// y que Railway lo reinicie.
let _lastRejectionAlert = 0;
process.on('unhandledRejection', (reason) => {
  const txt = reason?.stack || reason?.message || String(reason);
  logger.error(`[UNHANDLED-REJECTION] ${txt}`);
  if (Date.now() - _lastRejectionAlert > 10 * 60 * 1000) { // máx. una alerta cada 10 min
    _lastRejectionAlert = Date.now();
    alertOperational('Promesa rechazada sin manejar', txt).catch(() => {});
  }
});
process.on('uncaughtException', (err) => {
  logger.error(`[UNCAUGHT-EXCEPTION] ${err?.stack || err}`);
  alertOperational('Bot detenido (excepción no atrapada)', err?.stack || String(err))
    .finally(() => process.exit(1));
  setTimeout(() => process.exit(1), 4000).unref();
});

// Apagado ordenado (redeploy de Railway = SIGTERM): no abrir posiciones nuevas, cancelar
// órdenes abiertas (real), guardar el tracker, vaciar los buffers de archivos, cerrar el
// server HTTP y salir. Antes salía en el acto y podía cortar una escritura a medias.
async function gracefulShutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.warn(`[SHUTDOWN] ${sig} — sin entradas nuevas, cerrando ordenado`);
  setTimeout(() => process.exit(0), parseInt(process.env.SHUTDOWN_TIMEOUT_MS || '8000')).unref();
  for (const h of shutdownHooks) {
    try { await h(); } catch (e) { logger.warn(`[SHUTDOWN] ${e.message}`); }
  }
  try { tracker._saveToDisk(); } catch (e) { logger.warn(`[SHUTDOWN] tracker: ${e.message}`); }
  try { require('./async-append').flushSync(); } catch (_) {}
  await new Promise(r => { try { httpServer.close(() => r()); } catch (_) { r(); } setTimeout(r, 1500).unref(); });
  logger.info('[SHUTDOWN] listo');
  process.exit(0);
}
process.on('SIGTERM', () => { gracefulShutdown('SIGTERM'); });
process.on('SIGINT', () => { gracefulShutdown('SIGINT'); });
// build trigger 1788958727
