// 999lite (v.3): ① 미리 받아 둔 영상을 저장소(Cache Storage)에서 꺼내 줌. 영상 탐색에 필요한 부분 요청(Range)도 처리
//                ② 게임 화면 파일(페이지 · 그림 · 데이터)도 저장해 두고 바로 꺼내 줌 → 다시 열 때 빠르고, 인터넷이 끊겨도 열림
const CN='g999lite-v1',SH='g999shell-v1',MEM=new Map();
const ROOT=new URL('./',self.location.href);
self.addEventListener('install',e=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
// 화면 파일의 종류. 'v' = 주소에 ?v= 번호가 있음(내용이 안 바뀜: 저장본만 씀) / 's' = 번호 없는 그림(저장본을 바로 주고 뒤에서 새 것으로 갈아 둠) / 'n' = 페이지(서버 먼저, 안 되면 저장본) / '' = 건드리지 않음(소리 · version.txt · 다른 서버)
const kind=(u,nav)=>{if(u.origin!==ROOT.origin||!u.pathname.startsWith(ROOT.pathname))return '';const p=u.pathname.slice(ROOT.pathname.length);
 if(nav)return p===''||p==='index.html'?'n':'';
 if(!/^(images\/[^/]+\.(webp|png|jpg|js)|icons\/[^/]+\.png|videos\/(clips\.js|mse265\.json))$/.test(p))return '';return /[?&]v=/.test(u.search)?'v':'s'};
const put=async(u,r)=>{try{if(!r||r.status!==200||r.redirected)return;const c=await caches.open(SH),key=u.origin+u.pathname+(kind(u,false)==='v'?u.search:'');
  await c.put(key,r);for(const k of await c.keys()){const o=new URL(k.url);if(o.pathname===u.pathname&&k.url!==key)await c.delete(k)}}catch(e){}};   // 같은 파일의 옛 번호는 지움
const net=(url,ms)=>new Promise((ok,no)=>{const t=ms?setTimeout(()=>no(new Error('slow')),ms):0;fetch(url,{cache:'no-cache',credentials:'same-origin'}).then(r=>{clearTimeout(t);ok(r)},e=>{clearTimeout(t);no(e)})});
const shell=async(e,u,k)=>{
 if(k==='n'){const key=ROOT.href,c=await caches.open(SH).catch(()=>null),old=c&&await c.match(key).catch(()=>null);
  try{const r=await net(u.href,old?5000:0)   /* 바뀌었는지 서버에 꼭 확인(브라우저가 10분 동안 옛 페이지를 보여 주지 않게) */;if(r.status===200&&!r.redirected&&c){const cp=r.clone();e.waitUntil(c.put(key,cp).catch(()=>{}))}return r.status>=500&&old?old:r}catch(x){if(old)return old;throw x}}
 const c=await caches.open(SH).catch(()=>null),hit=c&&await c.match(u.origin+u.pathname+(k==='v'?u.search:'')).catch(()=>null);
 const get=()=>fetch(e.request).then(r=>{e.waitUntil(put(u,r.clone()));return r});
 if(!hit)return get();if(k==='s')e.waitUntil(fetch(e.request).then(r=>put(u,r)).catch(()=>{}));return hit};
// 처음 온 방문: 이 파일이 켜지기 전에 받은 화면 파일들을 페이지가 알려 주면 저장해 둠(브라우저에 남은 것을 쓰므로 새로 받지 않음)
self.addEventListener('message',e=>{const L=e.data&&e.data.warm;if(!Array.isArray(L))return;e.waitUntil((async()=>{const c=await caches.open(SH);
 for(const s of L.slice(0,120)){try{const u=new URL(s);if(u.href===ROOT.href){if(!(await c.match(ROOT.href))){const r=await fetch(ROOT.href);if(r.status===200)await c.put(ROOT.href,r)}continue}
  const k=kind(u,false);if(!k||await c.match(u.origin+u.pathname+(k==='v'?u.search:'')))continue;await put(u,await fetch(u.href,{cache:'force-cache'}))}catch(x){}}})())});
self.addEventListener('fetch',e=>{
 const u=new URL(e.request.url);
 if(e.request.method==='GET'){const k=kind(u,e.request.mode==='navigate');if(k){e.respondWith(shell(e,u,k));return}}
 if(!/\/videos(264|_mse|_mse265)?\/[^/]+\.(mp4|m3u8)$/.test(u.pathname))return;   // 영상 저장소가 다른 주소(R2)여도 처리
 e.respondWith((async()=>{
  const key=u.origin+u.pathname;let bp=MEM.get(key);
  if(!bp){const c=await caches.open(CN),hit=await c.match(key);if(!hit)return fetch(e.request);
   bp=hit.blob();MEM.set(key,bp);while(MEM.size>3)MEM.delete(MEM.keys().next().value)}   // 최근에 쓴 영상 3개는 다시 읽지 않도록 잡아 둠 (부분 요청마다 통째로 다시 읽으면 끊김)
  else{MEM.delete(key);MEM.set(key,bp)}
  const blob=await bp,size=blob.size,h={'Content-Type':'video/mp4','Accept-Ranges':'bytes','Cache-Control':'no-store'};
  if(e.request.method==='HEAD')return new Response(null,{status:200,headers:Object.assign(h,{'Content-Length':size})});
  const m=/bytes=(\d*)-(\d*)/.exec(e.request.headers.get('range')||'');
  if(!m)return new Response(blob,{status:200,headers:Object.assign(h,{'Content-Length':size})});
  let a=m[1]===''?Math.max(0,size-(+m[2]||0)):+m[1],b=m[1]===''||m[2]===''?size-1:Math.min(size-1,+m[2]);
  if(a>=size||a>b)return new Response(null,{status:416,headers:{'Content-Range':'bytes */'+size}});
  return new Response(blob.slice(a,b+1,'video/mp4'),{status:206,headers:Object.assign(h,{'Content-Length':b-a+1,'Content-Range':'bytes '+a+'-'+b+'/'+size})});
 })());
});
