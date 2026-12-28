# Prueba fijada en docs/bot-monedas/PRUEBA-HISTORICA.md (28/12/2026)
import json,numpy as np,pandas as pd,sys
P={}
for i in range(4): P.update(json.load(open(f'part{i}.json')))
D0,D1=18170,20787  # 2019-10-01 .. 2026-11-30
days=np.arange(D0,D1+1); dt=pd.to_datetime(days*86400,unit='s')
ST={'USDC','BUSD','TUSD','USDP','PAX','DAI','FDUSD','USDS','USDSB','SUSD','UST','USTC','USDE','USD1','RLUSD','XUSD','BFUSD','USDD','GUSD','AEUR','EURI','EUR','GBP','AUD','TRY','RUB','NGN','UAH','BRL','BIDR','IDRT','VAI','PAXG','XAUT','WBTC','WBETH','BETH','BNSOL','STETH','WSTETH','BKRW','BVND','ZAR','PLN','RON','ARS','JPY','MXN','COP','CZK','USDSOLD','FRAX','LUSD','U'}
bases={s[:-4] for s in P}
def lev(b):
    for x in('UP','DOWN','BULL','BEAR'):
        if b==x or (b.endswith(x) and b[:-len(x)] in bases): return True
    return False
tok=lambda s: s[:-4].endswith('B') and min(map(int,P[s]))>=20615  # acciones tokenizadas, desde 2026-06-11
ST|={'RWUSD','KGST'}
S=[s for s in sorted(P) if s[:-4] not in ST and not lev(s[:-4]) and not tok(s)]
o,c,v=[np.full((len(days),len(S)),np.nan) for _ in range(3)]
for j,s in enumerate(S):
    for d,x in P[s].items():
        i=int(d)-D0
        if 0<=i<len(days): o[i,j],c[i,j],v[i,j]=x
C,V=pd.DataFrame(c),pd.DataFrame(v)
R1=C.pct_change(fill_method=None); vol=R1.rolling(60,min_periods=55).std().to_numpy()
n60=C.notna().rolling(60).sum().to_numpy()
mv=V.rolling(30,min_periods=30).median().to_numpy()
elig=(n60>=60)&np.isfinite(mv)&(vol>=.01)&np.isfinite(c)
rk=np.full(c.shape,9999)
for i in range(len(days)):
    e=np.flatnonzero(elig[i]); q=e[np.argsort(-mv[i,e])]; rk[i,q]=np.arange(1,len(q)+1)
i0=np.flatnonzero(days==18262)[0] # 2020-01-01
btc=S.index('BTCUSDT')
def strat(L=21,K=5,keep=10,pos=True,cost=.0015,lag=0):
    # equidad marcada a la apertura de cada dia; decision con el cierre del dia i-1-lag
    F=C.pct_change(L,fill_method=None).to_numpy()
    cash=1.;h={};eq=np.full(len(days),np.nan);nt=0;last={};inv=[]
    for i in range(i0,len(days)):
        k=i-1-lag
        for j in list(h): 
            if np.isfinite(o[i,j]): last[j]=o[i,j]
            elif np.isfinite(c[i-1,j]): last[j]=c[i-1,j]
        E=cash+sum(q*last[j] for j,q in h.items())
        U=np.flatnonzero((rk[k]<=20)&np.isfinite(F[k])); order=U[np.argsort(-F[k,U])]
        top=set(order[:keep]); sell=[]
        for j in h:
            f=F[k,j]; ok=np.isfinite(o[i,j]) and np.isfinite(f)
            if ok and rk[k,j]<=30 and (f>0 or not pos):
                if j in top: continue
                # fuera de las 20 pero dentro de 30: se compara su fuerza con la 10a del grupo
                if rk[k,j]>20 and len(order)>=keep and f>=F[k,order[keep-1]]: continue
            sell.append(j)
        for j in sell: cash+=h.pop(j)*last[j]*(1-cost); nt+=1
        for j in order:
            if len(h)>=K: break
            if j in h or j in sell or (pos and F[k,j]<=0) or not np.isfinite(o[i,j]): continue
            a=min(E/K,cash)
            if a<E/K*.25: break
            h[j]=a*(1-cost)/o[i,j]; last[j]=o[i,j]; cash-=a; nt+=1
        eq[i]=cash+sum(q*last[j] for j,q in h.items()); inv.append(1-cash/eq[i])
    return eq,nt,np.mean(inv)
def ret(eq): return np.diff(eq[i0:])/eq[i0:-1]
def basket(cost=.0015):  # las 20 en partes iguales, rebalanceo mensual
    cash=1.;h={};eq=np.full(len(days),np.nan);last={}
    for i in range(i0,len(days)):
        for j in h:
            if np.isfinite(o[i,j]): last[j]=o[i,j]
            elif np.isfinite(c[i-1,j]): last[j]=c[i-1,j]
        if i==i0 or dt[i].day==1:
            E=cash+sum(q*last[j] for j,q in h.items()); U=[j for j in np.flatnonzero(rk[i-1]<=20) if np.isfinite(o[i,j])]
            tgt={j:E/len(U) for j in U}; tr=sum(abs(tgt.get(j,0)-h.get(j,0)*last.get(j,0)) for j in set(U)|set(h)); E-=tr*cost
            h={j:E/len(U)/o[i,j] for j in U}; last={j:o[i,j] for j in U}; cash=0.
        eq[i]=cash+sum(q*last[j] for j,q in h.items())
    return eq
dd=lambda r:(1-np.cumprod(1+r)/np.maximum.accumulate(np.r_[1,np.cumprod(1+r)])[1:]).max()
Dt=dt[i0:-1]; PR=[('2020-23',Dt<'2024-01-01'),('24-jun25',(Dt>='2024-01-01')&(Dt<'2025-07-01')),('FINAL jul25-nov26',Dt>='2025-07-01'),('TOTAL',np.ones(len(Dt),bool))]
sr=lambda r:r.mean()/r.std()*np.sqrt(365)
def alpha(r,X,m):  # OLS con errores Newey-West 7 dias
    A=np.c_[np.ones(m.sum()),X[m]];y=r[m];b=np.linalg.lstsq(A,y,rcond=None)[0];u=(y-A@b)[:,None]*A;Sx=u.T@u
    for l in range(1,8): g=u[l:].T@u[:-l]; Sx+=(1-l/8)*(g+g.T)
    iv=np.linalg.inv(A.T@A); se=np.sqrt(np.diag(iv@Sx@iv)); return b[0]*365*100,b[0]/se[0]
if __name__=='__main__':
    print('monedas',len(S),'elegibles por dia (mediana)',int(np.median(elig[i0:].sum(1))),'dias',len(Dt))
    rb=ret(np.where(np.isfinite(o[:,btc]),o[:,btc],np.nan)); rk20=ret(basket()); X=np.c_[rb,rk20]
    def show(n,r,nt=None,inv=None,a=True):
        s=f'{n:34}'
        for p,m in PR:
            q=r[m]; an=(np.prod(1+q)**(365/len(q))-1)*100; s+=f' | {an:+6.0f}%/a caida {dd(q)*100:3.0f}% S{sr(q):+.2f}'
            if a: al=alpha(r,X,m); s+=f' alfa {al[0]:+4.0f}% t{al[1]:+.1f}'
        if nt: s+=f' | ops/dia {nt/len(Dt):.2f} invertido {inv*100:.0f}%'
        print(s)
    print('columnas:',' | '.join(p for p,_ in PR))
    show('tener BTC',rb,a=False); show('las 20 en partes iguales',rk20,a=False)
    e,n,iv=strat(); show('REGLA (21 dias, 5 lugares)',ret(e),n,iv)
    for nm,kw in [('  doble de costo',dict(cost=.003)),('  un dia de atraso',dict(lag=1))]: e,n,iv=strat(**kw); show(nm,ret(e),n,iv)
    print('--- variantes, solo informativas')
    for nm,kw in [('7 dias',dict(L=7)),('14 dias',dict(L=14)),('28 dias',dict(L=28)),('60 dias',dict(L=60)),('3 lugares',dict(K=3,keep=6)),('10 lugares',dict(K=10,keep=15)),('sin exigir suba',dict(pos=False))]: e,n,iv=strat(**kw); show('  '+nm,ret(e),n,iv)
