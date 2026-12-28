import json,urllib.parse,urllib.request,zipfile,io,datetime as D,time
K=json.load(open('keys.json')); 
for sh in range(4):
    P=json.load(open(f'part{sh}.json')); S=[s for i,s in enumerate(sorted(K)) if i%4==sh]; n=0;bad=[]
    for s in S:
        have={str(D.date.fromordinal(719163+int(d)))[:7] for d in P.get(s,{})}
        for k in K[s]:
            ym=k[-11:-4]
            if not('2019-10'<=ym<='2026-11') or ym in have: continue
            for t in range(5):
                try:
                    b=urllib.request.urlopen('https://data.binance.vision/'+urllib.parse.quote(k),timeout=20).read(); z=zipfile.ZipFile(io.BytesIO(b)); r=[x.split(',') for x in z.read(z.namelist()[0]).decode().splitlines() if x[:1].isdigit()]
                    for x in r:
                        q=int(x[0]); q=q//1000 if q>1e14 else q; P.setdefault(s,{})[str(q//86400000)]=(float(x[1]),float(x[4]),float(x[7]))
                    n+=1; break
                except Exception as e: err=e; time.sleep(1)
            else: bad.append((k,str(err)))
    json.dump(P,open(f'part{sh}.json','w')); print(sh,'recuperados',n,'siguen mal',bad[:3])
