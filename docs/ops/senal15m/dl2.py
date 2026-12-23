import json,urllib.request as U,urllib.error,concurrent.futures as C,time,gzip
def g(u):
    for i in range(7):
        try: return json.load(U.urlopen(U.Request(u,headers={'User-Agent':'research-client'}),timeout=30))
        except urllib.error.HTTPError as e:
            if e.code in(429,500,502,503,504): time.sleep(1.5*(i+1)); continue
            return {'err':e.code}
        except Exception: time.sleep(1+i)
    return {'err':'red'}
import sys
T0=int(sys.argv[1]); T1=int(sys.argv[2])
A=('btc','eth','sol','xrp','doge'); S=[f'{a}-updown-15m-{t}' for a in A for t in range(T0,T1,900)]
def ev(b):
    r=g('https://gamma-api.polymarket.com/events?limit=50&'+'&'.join('slug='+s for s in b)); return r if isinstance(r,list) else []
t0=time.time(); M=[]
with C.ThreadPoolExecutor(4) as x:
    for r in x.map(ev,[S[i:i+20] for i in range(0,len(S),20)]):
        for e in r:
            m=e['markets'][0]; o=json.loads(m['outcomePrices']); mt=e.get('eventMetadata') or {}
            if o in(['1','0'],['0','1']): M.append(dict(a=e['slug'].split('-')[0],t=int(e['slug'].split('-')[-1]),c=m['conditionId'],up=o[0]=='1',k=mt.get('priceToBeat'),f=mt.get('finalPrice'),fee=(m.get('feeSchedule') or {}).get('rate'),v=float(m.get('volume') or 0)))
print('eventos',len(M),'de',len(S),round(time.time()-t0),flush=True)
def tr(m):
    o=[];cur=''
    for _ in range(12):
        r=g(f"https://data-api.polymarket.com/v2/trades?condition={m['c']}&limit=1000"+(f'&cursor={cur}' if cur else ''))
        if 'data' not in r: return m,None
        o+=[(x['timestamp']-m['t'],1 if x['side']=='BUY' else 0,x['outcome_index'],x['price'],round(x['size'],2)) for x in r['data'] if m['t']-300<=x['timestamp']<=m['t']+130]
        cur=(r.get('pagination') or {}).get('next_cursor') or ''
        if not cur or not r['data'] or r['data'][-1]['timestamp']<m['t']: break
    return m,o
bad=0
with C.ThreadPoolExecutor(9) as x:
    for i,(m,o) in enumerate(x.map(tr,M)):
        m['tr']=o; bad+=o is None
        if i%2000==0: print(i,len(M),round(time.time()-t0),'malas',bad,flush=True)
json.dump(M,gzip.open(f'h-{T0}.json.gz','wt')); print('fin',len(M),sum(len(m['tr'] or []) for m in M),'malas',bad,round(time.time()-t0))
