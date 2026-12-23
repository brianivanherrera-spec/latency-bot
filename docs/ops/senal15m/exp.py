# Modelo final (spot, datos hasta el 22/12/2026, mismos parametros que la prueba) → JSON para Node + caso de prueba con velas sinteticas
import numpy as np,pandas as pd,json,math
from sklearn.ensemble import HistGradientBoostingClassifier as G
Z=np.load('f15s.npz'); X,y,t=np.nan_to_num(Z['X'],posinf=0,neginf=0),Z['y'],Z['t']; w=np.isfinite(y)&(y!=0)&(t<1797984000-900)
f=G(max_iter=200,learning_rate=.05,max_leaf_nodes=15,min_samples_leaf=1500,l2_regularization=10,random_state=1).fit(X[w],y[w]>0)
T=[]
for [p] in f._predictors:
    n=p.nodes; assert not n['is_categorical'].any(); T.append([[int(a['feature_idx']),float(a['num_threshold']),int(a['left']),int(a['right'])] if not a['is_leaf'] else [round(float(a['value']),10)] for a in n])
M=dict(version='2026-12-23',fuente='velas de 1 min de Binance spot, 01/2022 a 22/12/2026',monedas=['btc','eth','sol','xrp','doge'],base=float(np.ravel(f._baseline_prediction)[0]),arboles=T)
json.dump(M,open('/home/user/latency-bot/src/models/senal15m.json','w'),separators=(',',':'))
def pred(x):
    s=M['base']
    for tr in T:
        n=tr[0]
        while len(n)>1: n=tr[n[2] if x[n[0]]<=n[1] else n[3]]
        s+=n[0]
    return 1/(1+math.exp(-s))
i=np.random.default_rng(0).integers(0,len(X),300); print('paridad arboles',max(abs(pred(X[j].astype(float))-f.predict_proba(X[j:j+1])[0,1]) for j in i),'nodos',sum(map(len,T)))
# velas sinteticas: generador congruencial, igual en Node
N=10200
def syn(seed):
    s=seed; c=[];q=[];b=[]; p=100.0*seed
    def r():
        nonlocal s; s=(s*16807)%2147483647; return s/2147483647
    for _ in range(N): p*=math.exp((r()-.5)*.002); v=1000+9000*r(); c.append(p); q.append(v); b.append(v*r())
    return np.array(c),np.array(q),np.array(b)
def F(c,q,tb):
    lc=np.log(c); r=np.r_[0,np.diff(lc)]; v=np.sqrt(pd.Series(r*r).ewm(halflife=720).mean().to_numpy())[-1]; k=len(c)-1; S=lambda a,L:a[-L:].sum()
    return [(lc[k]-lc[k-L])/(v*math.sqrt(L)) for L in(1,2,3,5,10,15,30,60,240,1440)]+[2*S(tb,L)/max(S(q,L),1)-1 for L in(1,5,15,60)]+[S(q,5)/5/max(S(q,1440)/1440,1),S(q,60)/60/max(S(q,10080)/10080,1),v*1e4,math.sqrt((r[-30:]**2).mean())/v]
FF=[F(*syn(k+1)) for k in range(5)]; hr=14; O=[]
for k in range(5): x=np.float32(FF[k]+[FF[0][j] for j in(0,3,5,7)]+[hr,k]).astype(float); O.append(dict(x=[float(z) for z in x],p=pred(x)))
json.dump(dict(n=N,hora=hr,esperado=O),open('/home/user/latency-bot/test/fixtures/senal15.json','w')); print([round(o['p'],4) for o in O])
