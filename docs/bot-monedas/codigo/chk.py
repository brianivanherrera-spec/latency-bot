import sys; sys.path.insert(0,'.')
from bt import *
# control independiente: pesos diarios de las 5 mas fuertes (rebalanceo diario), retorno cierre a cierre, sin el resto del programa
F=C.pct_change(21,fill_method=None).to_numpy(); r=R1.to_numpy(); res=[];W0=np.zeros(len(S));to=[]
for i in range(i0,len(days)-1):
    U=np.flatnonzero((rk[i-1]<=20)&(F[i-1]>0)); t=U[np.argsort(-F[i-1,U])[:5]]; w=np.zeros(len(S)); w[t]=.2
    res.append(np.nansum(w*np.nan_to_num(r[i]))); to.append(abs(w-W0).sum()); W0=w
g=np.array(res); n=g-np.array(to)*.0015
for p,m in PR: print(p,'bruto %+.0f%%/a neto %+.0f%%/a'%tuple((np.prod(1+x[m])**(365/m.sum())-1)*100 for x in(g,n)))
rng=np.random.default_rng(3)
e,_,_=strat(); q=ret(e); rb=ret(o[:,btc])
for p,m in PR: print(p,'US$ 1000 ->', round(1000*np.prod(1+q[m])),'| BTC', round(1000*np.prod(1+rb[m])))
# azar: 5 cualesquiera de las 20, mismo esquema de control
z=[]
for s in range(60):
    a=[]
    for i in range(i0,len(days)-1,1):
        if (i-i0)%7==0: t=rng.permutation(np.flatnonzero(rk[i-1]<=20))[:5]
        a.append(np.nan_to_num(r[i,t]).mean())
    a=np.array(a); z.append([np.prod(1+a[m])**(365/m.sum())-1 for _,m in PR])
z=np.array(z)*100; print('5 al azar cada semana, sin costos, mediana %/a:',np.median(z,0).round(0),' p5',np.quantile(z,.05,0).round(0),' p95',np.quantile(z,.95,0).round(0))
