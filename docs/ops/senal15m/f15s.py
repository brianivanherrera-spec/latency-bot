import numpy as np,pandas as pd,zipfile,glob,concurrent.futures as C,datetime as D,sys
A=('BTC','ETH','SOL','XRP','DOGE')
def one(f):
    z=zipfile.ZipFile(f); n=z.namelist()[0]; hd=0 if 'open' in z.open(n).readline().decode() else None
    x=pd.read_csv(z.open(n),header=hd,usecols=[0,4,7,10]); x.columns=['t','c','q','tb']; x['t']=np.where(x.t>10**14,x.t//1000,x.t); return x
def asset(a):
    X=pd.concat([one(f) for f in sorted(glob.glob(f'sp/{a}-*.zip'))]).drop_duplicates('t').sort_values('t'); X['t']//=1000; g=np.arange(1640995200,1797984000,60); X=X.set_index('t').reindex(g); X['c']=X.c.ffill().bfill(); X=X.fillna(0); return a,X.c.to_numpy(),X.q.to_numpy(),X.tb.to_numpy()
with C.ProcessPoolExecutor(5) as e: W={r[0]:r[1:] for r in e.map(asset,A)}
g=np.arange(1640995200,1797984000,60); n=len(g); i=np.arange(1440*8,n+1,15)  # i = primer minuto del mercado; se usa hasta i-1
def F(a):
    c,q,tb=W[a]; lc=np.log(c); r=np.r_[0,np.diff(lc)]; v=np.sqrt(pd.Series(r*r).ewm(halflife=720).mean().to_numpy()); cq=np.r_[0,np.cumsum(q)]; ct=np.r_[0,np.cumsum(tb)]; k=i-1
    X=[(lc[k]-lc[k-L])/(v[k]*np.sqrt(L)) for L in(1,2,3,5,10,15,30,60,240,1440)]
    X+=[2*(ct[i]-ct[i-L])/np.maximum(cq[i]-cq[i-L],1)-1 for L in(1,5,15,60)]
    X+=[(cq[i]-cq[i-5])/5/np.maximum((cq[i]-cq[i-1440])/1440,1),(cq[i]-cq[i-60])/60/np.maximum((cq[i]-cq[i-1440*7])/10080,1),v[k]*1e4]
    s=np.sqrt(np.maximum(pd.Series(r*r).rolling(30).mean().to_numpy()[k],0))/v[k]; X.append(s); j=np.minimum(i+14,n-1); y=np.where(i+14<n,lc[j]-lc[k],np.nan); return np.array(X).T,y
FX={a:F(a) for a in A}; bt=FX['BTC'][0]; hr=(((g[0]+i*60)//3600)%24)
X=np.concatenate([np.c_[FX[a][0],bt[:,[0,3,5,7]],hr,np.full(len(i),A.index(a))] for a in A]); y=np.concatenate([FX[a][1] for a in A]); t=np.tile(g[0]+i*60,5); a_=np.repeat(np.arange(5),len(i))
np.savez('f15s.npz',X=X.astype(np.float32),y=y,t=t,a=a_); print(X.shape,np.isfinite(X).all())
