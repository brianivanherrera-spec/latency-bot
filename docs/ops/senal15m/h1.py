# prueba fijada antes de mirar los datos: 1) el modelo agrega sobre el precio; 2) comprar el lado de la señal (confianza >= 56 %) en la primera operacion ajena de ese lado a los 3-60 s, precio 0,35-0,65
import json,gzip,math,numpy as np,pandas as pd,glob,datetime as D
Z=np.load('../fut/p2.npz'); A=('btc','eth','sol','xrp','doge'); SC={(A[a],int(t)):float(p) for t,a,p in zip(Z['t'],Z['a'],Z['p'])}
def cl(v,g):
    v=np.asarray(v,float)
    if len(v)<8: return f'n={len(v)}'
    me=v.mean(); _,ix=np.unique(np.asarray(g),return_inverse=True); s=np.zeros(ix.max()+1); np.add.at(s,ix,v-me); return f'n={len(v)} {100*me:+.2f}c z {me/(math.sqrt((s**2).sum())/len(v)):+.2f}'
lg=lambda p:np.log(p/(1-p)); sig=lambda z:1/(1+np.exp(-z)); R=[];X=[];fees=set()
for f in sorted(glob.glob('h-*.json.gz')):
    for m in json.load(gzip.open(f,'rt')):
        p=SC.get((m['a'],m['t']))
        if p is None or not m['tr']: continue
        fe=m['fee'] or 0; fees.add((m['a'],fe)); P=[]
        for ts,buy,oi,pr,sz in sorted(m['tr']):
            up=(buy and oi==0) or (not buy and oi==1); y=pr if oi==0 else 1-pr; P.append((ts,y,0 if up else 1,sz))
        u=[x[1] for x in P if 1<=x[0]<=45]
        if u: R.append((m['a'],m['t'],p,np.mean(u),m['up']))
        sd=0 if p>.5 else 1; q=[(ts,(y if sd==0 else 1-y),sz) for ts,y,s,sz in P if s==sd and 3<=ts<=60]
        k=[(c,sz) for ts,c,sz in q if .35<=c<=.65]; w=m['up']==(sd==0)
        if k: X.append((m['a'],m['t'],abs(p-.5),w,k[0][0],w-k[0][0]-fe*k[0][0]*(1-k[0][0]),(w-k[1][0]-fe*k[1][0]*(1-k[1][0])) if len(k)>1 else np.nan,k[0][1],fe))
        else: X.append((m['a'],m['t'],abs(p-.5),w,np.nan,np.nan,np.nan,0,fe))
R=pd.DataFrame(R,columns='a t p mk y'.split()); X=pd.DataFrame(X,columns='a t e w c r r2 sz fe'.split()); X.to_pickle('X.pkl'); R.to_pickle('R.pkl'); print('mercados',len(X),'con precio de apertura',len(R),'comisiones',sorted(fees))
def reg(M,off,y,g):
    b=np.zeros(M.shape[1])
    for _ in range(30):
        q=sig(off+M@b); H=M.T@(M*(q*(1-q))[:,None]); b+=np.linalg.solve(H,M.T@(y-q))
    V=np.linalg.inv(H); s=M*(y-sig(off+M@b))[:,None]; _,ix=np.unique(g,return_inverse=True); G=np.zeros((ix.max()+1,M.shape[1])); np.add.at(G,ix,s); C=V@(G.T@G)@V; return b,b/np.sqrt(np.diag(C))
Q=R[(R.mk>.05)&(R.mk<.95)]
for nm,q in [('todas',Q.a!='')]+[(a,Q.a==a) for a in A]:
    d=Q[q]; b,z=reg(np.c_[np.ones(len(d)),lg(d.p)],lg(d.mk).to_numpy(),d.y.astype(float).to_numpy(),d.t.to_numpy()); s=np.polyfit(lg(d.p),lg(d.mk),1)[0]; print(f'1) {nm}: n={len(d)} el modelo agrega sobre el precio: coef {b[1]:+.2f} z {z[1]:+.2f} | señal ya incluida en el precio {s:+.2f}')
X['mes']=[D.datetime.fromtimestamp(x,D.UTC).month for x in X.t]
for s in(.06,.04,.08):
    K=X[X.e>=s]; J=K.dropna(subset=['r']); print(f'2) confianza >= {50+100*s:.0f}%: señales {len(K)} ({len(K)/104:.0f} por dia), llenadas {len(J)}, acierto {100*J.w.mean():.1f}%, precio medio {100*J.c.mean():.1f} | neto',cl(J.r,J.t),'| en la segunda operacion',cl(J.r2.dropna(),J.t[J.r2.notna()]),'| tamaño mediano',round(J.sz.median(),1))
    print('    ',{a:cl(J.r[J.a==a],J.t[J.a==a]) for a in A}); print('    ',{int(k):cl(J.r[J.mes==k],J.t[J.mes==k]) for k in sorted(J.mes.unique())})
