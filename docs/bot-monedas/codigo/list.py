import urllib.request,urllib.parse,re,json,concurrent.futures as C
B='https://s3-ap-northeast-1.amazonaws.com/data.binance.vision?'
def ls(prefix,delim='/'):
    out=[];mk=''
    while True:
        q=dict(prefix=prefix,**({'delimiter':delim} if delim else {}),**({'marker':mk} if mk else {}))
        x=urllib.request.urlopen(B+urllib.parse.urlencode(q),timeout=30).read().decode()
        k=re.findall(r'<CommonPrefixes><Prefix>([^<]+)',x) if delim else re.findall(r'<Key>([^<]+)',x)
        out+=k
        if '<IsTruncated>true' not in x: return out
        m=re.search(r'<NextMarker>([^<]+)',x); mk=m.group(1) if m else k[-1]
S=[p.rstrip('/').split('/')[-1] for p in ls('data/spot/monthly/klines/')]
U=[s for s in S if s.endswith('USDT')]; print('pares',len(S),'contra USDT',len(U))
def f(s): return s,[k for k in ls(f'data/spot/monthly/klines/{s}/1d/',None) if k.endswith('.zip')]
with C.ThreadPoolExecutor(24) as ex: K=dict(ex.map(f,U))
json.dump(K,open('keys.json','w')); print('archivos',sum(map(len,K.values())))
