# señal para sep-dic 2026 con un modelo que solo vio datos hasta el 31/8/2026 (parametros iguales a los de m15.py)
import numpy as np,datetime as D
from sklearn.ensemble import HistGradientBoostingClassifier as G
from sklearn.metrics import roc_auc_score as auc
Z=np.load('f15s.npz'); X,y,t,a=np.nan_to_num(Z['X'],posinf=0,neginf=0),Z['y'],Z['t'],Z['a']; ts=lambda *q:int(D.datetime(*q,tzinfo=D.UTC).timestamp())
ok=np.isfinite(y)&(y!=0); w=ok&(t<ts(2026,8,31)); f=G(max_iter=200,learning_rate=.05,max_leaf_nodes=15,min_samples_leaf=1500,l2_regularization=10,random_state=1).fit(X[w],y[w]>0)
d=(t>=ts(2026,9,1)); p=f.predict_proba(X[d])[:,1]; np.savez('p2s.npz',t=t[d],a=a[d],p=p); q=ok[d]&(t[d]<ts(2026,12,14)); e=np.abs(p-.5); h=(p>.5)==(y[d]>0)
print('1/9-14/12 en Binance: AUC',round(auc(y[d][q]>0,p[q]),4),[(f'>={50+100*s:.0f}%',int((q&(e>=s)).sum()),round(100*h[q&(e>=s)].mean(),2)) for s in(0,.02,.04,.06,.08)])
for k,n in enumerate(('BTC','ETH','SOL','XRP','DOGE')): s=q&(e>=.06)&(a[d]==k); print(n,int(s.sum()),round(100*h[s].mean(),2),end=' | ')
import collections
m=np.array([D.datetime.fromtimestamp(x,D.UTC).month for x in t[d]]); print('\npor mes >=56%:',{int(k):round(100*h[q&(e>=.06)&(m==k)].mean(),2) for k in(9,10,11,12)})
