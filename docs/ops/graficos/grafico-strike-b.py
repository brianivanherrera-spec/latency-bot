import json, datetime, sys
ops = json.load(open(sys.argv[1]))
W, rowh, top, left, right = 1080, 34, 116, 250, 120
plot_bottom = top + rowh * len(ops)
H = plot_bottom + 112
xmin, xmax = -35, 60
X = lambda v: left + (v - xmin) / (xmax - xmin) * (W - left - right)
BLUE, ORANGE, TXT, TXT2, GRID = '#257de0', '#f47230', '#1f1f1f', '#6b6b6b', '#e4e4e4'
s = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" font-family="Inter,Segoe UI,Arial,sans-serif">',
     f'<rect width="{W}" height="{H}" fill="#ffffff"/>',
     f'<text x="24" y="34" font-size="20" font-weight="600" fill="{TXT}">B: dónde estaba BTC contra el strike al comprar y al cerrar</text>',
     f'<text x="24" y="58" font-size="13" fill="{TXT2}">{len(ops)} operaciones de B del 01/12 15:05 al 02/12 10:11 ARG. La línea negra es el strike.</text>',
     f'<text x="24" y="76" font-size="13" fill="{TXT2}">A la derecha, BTC está del lado que compramos (si cierra ahí, gana); a la izquierda, del lado contrario (pierde).</text>']
for v in range(-30, 61, 10):
    s.append(f'<line x1="{X(v):.1f}" y1="{top-8}" x2="{X(v):.1f}" y2="{plot_bottom}" stroke="{GRID}" stroke-width="1"/>')
    s.append(f'<text x="{X(v):.1f}" y="{plot_bottom+18}" font-size="12" fill="{TXT2}" text-anchor="middle">{"+" if v > 0 else ""}{v}</text>')
s.append(f'<rect x="{X(-6):.1f}" y="{top-8}" width="{X(6)-X(-6):.1f}" height="{rowh*len(ops)+8}" fill="{ORANGE}" fill-opacity="0.07"/>')
s.append(f'<text x="{X(6)+4:.1f}" y="{top-14}" font-size="11" fill="#b4531f">zona ±$6 del strike</text>')
s.append(f'<line x1="{X(0):.1f}" y1="{top-14}" x2="{X(0):.1f}" y2="{plot_bottom}" stroke="{TXT}" stroke-width="2"/>')
s.append(f'<text x="{X(0):.1f}" y="{top-20}" font-size="12" font-weight="600" fill="{TXT}" text-anchor="middle">STRIKE</text>')
s.append(f'<text x="{X(12):.1f}" y="{plot_bottom+38}" font-size="12" fill="{TXT2}" text-anchor="middle">BTC menos strike, en dólares, a favor del lado comprado</text>')
s.append(f'<text x="{W-24}" y="{top-14}" font-size="11" fill="{TXT2}" text-anchor="end">resultado</text>')
for i, o in enumerate(ops):
    y = top + rowh * i + rowh / 2
    t = datetime.datetime.fromisoformat(o['ts'][:19]) - datetime.timedelta(hours=3)
    c = BLUE if o['win'] else ORANGE
    lab = f"{t:%d/%m %H:%M} · {o['side']:<4} · {o['sl']} s · ${o['paid']:.2f}"
    s.append(f'<text x="24" y="{y+4:.1f}" font-size="12.5" fill="{TXT}" font-family="Consolas,Menlo,monospace" xml:space="preserve">{lab}</text>')
    e, cl = max(xmin, o['dist']), max(xmin, min(xmax, o['close_fav']))
    s.append(f'<line x1="{X(e):.1f}" y1="{y:.1f}" x2="{X(cl):.1f}" y2="{y:.1f}" stroke="{c}" stroke-width="2"/>')
    s.append(f'<circle cx="{X(e):.1f}" cy="{y:.1f}" r="5" fill="#ffffff" stroke="{c}" stroke-width="2"/>')
    if o['win']:
        s.append(f'<circle cx="{X(cl):.1f}" cy="{y:.1f}" r="6" fill="{c}" stroke="#ffffff" stroke-width="2"/>')
    else:
        x0 = X(cl)
        s.append(f'<path d="M{x0-6:.1f},{y-6:.1f}L{x0+6:.1f},{y+6:.1f}M{x0-6:.1f},{y+6:.1f}L{x0+6:.1f},{y-6:.1f}" stroke="{c}" stroke-width="3"/>')
    res = f"gana +${o['pnl']:.2f}" if o['win'] else f"pierde −${-o['pnl']:.2f}"
    s.append(f'<text x="{W-24}" y="{y+4:.1f}" font-size="12" fill="{TXT}" text-anchor="end">{res}</text>')
ly = H - 34
s += [f'<circle cx="34" cy="{ly}" r="5" fill="#fff" stroke="{TXT2}" stroke-width="2"/>', f'<text x="46" y="{ly+4}" font-size="12" fill="{TXT}">BTC al comprar</text>',
      f'<circle cx="170" cy="{ly}" r="6" fill="{BLUE}"/>', f'<text x="182" y="{ly+4}" font-size="12" fill="{TXT}">cierre, ganó</text>',
      f'<path d="M282,{ly-6}L294,{ly+6}M282,{ly+6}L294,{ly-6}" stroke="{ORANGE}" stroke-width="3"/>', f'<text x="304" y="{ly+4}" font-size="12" fill="{TXT}">cierre, perdió</text>',
      f'<text x="420" y="{ly+4}" font-size="11.5" fill="{TXT2}">Al comprar: distancia estimada por el modelo (aprox.). Al cerrar: strike del mercado siguiente.</text>', '</svg>']
open(sys.argv[2], 'w').write('<!doctype html><meta charset="utf-8"><body style="margin:0">' + '\n'.join(s) + '</body>')
