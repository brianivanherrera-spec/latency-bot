import json,gzip,math,numpy as np,pandas as pd,glob
Z=np.load('../fut/p2.npz'); A=('btc','eth','sol','xrp','doge'); SC={(A[a],int(t)):float(p) for t,a,p in zip(Z['t'],Z['a'],Z['p'])}
def cl(v,g):
    v=np.asarray(v,float)
    if len(v)<8: return f'n={len(v)}'
    me=v.mean(); _,ix=np.unique(np.asarray(g),return_inverse=True); s=np.zeros(ix.max()+1); np.add.at(s,ix,v-me); return f'n={len(v)} {100*me:+.2f}c z {me/(math.sqrt((s**2).sum())/len(v)):+.2f}'
MM=[]
for f in sorted(glob.glob('h-*.json.gz'))+['m.json.gz']:
    for m in json.load(gzip.open(f,'rt')):
        p=SC.get((m['a'],m['t']))
        if p is None or not m['tr']: continue
        P=[]
        for ts,buy,oi,pr,sz in sorted(m['tr']):
            if ts>130: break
            up=(buy and oi==0) or (not buy and oi==1); y=pr if oi==0 else 1-pr; P.append((ts,0 if up else 1,y if up else 1-y,sz))
        MM.append((m['a'],m['t'],p,m['up'],m['fee'] or 0,P,m['t']>=1797206400))
def run(e0,a,b,sel=lambda p,t:0 if p>.5 else 1,lim=(.35,.65),nex=False,minsz=0,skip=0,coins=A):
    o=[]
    for c_,t,p,up,fe,P,nx in MM:
        if nx!=nex or abs(p-.5)<e0 or c_ not in coins: continue
        sd=sel(p,t); q=[(ts,c,sz) for ts,s,c,sz in P if s==sd and a<=ts<=b and lim[0]<=c<=lim[1] and sz>=minsz][skip:]
        if q: ts,c,sz=q[0]; o.append((c_,t,(up==(sd==0))-c-fe*c*(1-c),c,ts,sz))
    return pd.DataFrame(o,columns='a t r c s z'.split())
rng=np.random.default_rng(1)
f=lambda X:cl(X.r,X.t)
print('base 3-60 s',f(run(.06,3,60))); print('LADO CONTRARIO',f(run(.06,3,60,lambda p,t:1 if p>.5 else 0))); print('lado al azar',f(run(.06,3,60,lambda p,t:int(rng.integers(2)))))
print('sin señal (confianza <52%), lado del modelo',cl(*(lambda X:(X.r,X.t))(run(0,3,60).merge(pd.DataFrame([(m[0],m[1]) for m in MM if abs(m[2]-.5)<.02],columns=['a','t']))))) 
for a,b in((2,5),(5,10),(10,20),(20,40),(40,60),(60,120)): print(f'  entrando entre {a} y {b} s:',f(run(.06,a,b)))
print('operaciones de 10 acciones o mas:',f(run(.06,3,60,minsz=10)),'| tercera operacion',f(run(.06,3,60,skip=2)))
print('precio 0,45-0,55:',f(run(.06,3,60,lim=(.45,.55))),'| 0,35-0,45',f(run(.06,3,60,lim=(.35,.45))),'| 0,55-0,65',f(run(.06,3,60,lim=(.55,.65))))
for e in(.04,.06,.08): print(f'DESDE NEX (14/12-22/12) confianza >= {50+100*e:.0f}%: todas',f(run(e,3,60,nex=True)),'| BTC',f(run(e,3,60,nex=True,coins=('btc',))),'| otras 4',f(run(e,3,60,nex=True,coins=A[1:])))
# spread: suma de lo que se paga por los dos lados casi al mismo tiempo
sp={}
for c_,t,p,up,fe,P,nx in MM:
    u=next((x for x in P if x[1]==0 and x[0]>=2),None); d=next((x for x in P if x[1]==1 and x[0]>=2),None)
    if u and d and abs(u[0]-d[0])<=2: sp.setdefault((c_,nx),[]).append(u[2]+d[2]-1)
print('spread pagado (c) por moneda, antes y desde NEX',{f'{k[0]}{"*" if k[1] else ""}':round(100*np.mean(v),2) for k,v in sorted(sp.items())})
X=run(.06,3,60); X['usd']=5/X.c*X.r; d=X.groupby((X.t-10800)//86400).usd.sum(); q=X.sort_values(['t','a']).usd.cumsum(); w=d.groupby(np.arange(len(d))//7).sum()
print(f'a $5: {len(X)} ops en {len(d)} dias, total ${X.usd.sum():.0f}, por dia ${d.mean():.1f} (desvio {d.std():.0f}), peor dia ${d.min():.0f}, dias en rojo {100*(d<0).mean():.0f}%, semanas en rojo {(w<0).sum()} de {len(w)}, mayor caida ${(np.maximum.accumulate(np.r_[0,q])-np.r_[0,q]).max():.0f}')
