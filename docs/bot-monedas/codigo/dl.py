import json,sys,io,zipfile,http.client,threading,concurrent.futures as C,os,urllib.request,time
sh,ns=int(sys.argv[1]),int(sys.argv[2]); K=json.load(open('keys.json'))
L=[(s,k) for i,s in enumerate(sorted(K)) if i%ns==sh for k in K[s] if '2019-10'<=k[-11:-4]<='2026-11']
def g(a):
    s,k=a
    for t in range(4):
        try:
            b=urllib.request.urlopen('https://data.binance.vision/'+k,timeout=20).read(); z=zipfile.ZipFile(io.BytesIO(b)); n=z.namelist()[0]
            return s,[r.split(',')[:8] for r in z.read(n).decode().splitlines() if r[:1].isdigit()]
        except Exception as e: err=str(e); time.sleep(.5*(t+1))
    return s,None
O={};bad=0
with C.ThreadPoolExecutor(40) as ex:
    for s,r in ex.map(g,L):
        if r is None: bad+=1; continue
        for x in r: 
            t=int(x[0]); t=t//1000 if t>1e14 else t
            O.setdefault(s,{})[t//86400000]=(float(x[1]),float(x[4]),float(x[7]))
json.dump(O,open(f'part{sh}.json','w')); print(sh,'archivos',len(L),'fallaron',bad,'monedas',len(O))
