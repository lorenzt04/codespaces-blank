const CACHE="skitour-shell-dev",SHELL=["./","./index.html"];
self.addEventListener("install",(e)=>{self.skipWaiting();e.waitUntil(caches.open(CACHE).then((c)=>c.addAll(SHELL).catch(()=>{})));});
self.addEventListener("activate",(e)=>{e.waitUntil(caches.keys().then((ks)=>Promise.all(ks.filter((k)=>k.startsWith("skitour-shell-")&&k!==CACHE).map((k)=>caches.delete(k)))).then(()=>self.clients.claim()));});
self.addEventListener("fetch",(e)=>{
  const r=e.request,u=new URL(r.url);
  if(r.method!=="GET"||u.origin!==location.origin||r.headers.has("range")||/\.(pmtiles|geojson)$/i.test(u.pathname))return;
  if(r.mode==="navigate"||u.pathname.endsWith(".html")||/\/data\/.*\.json$/i.test(u.pathname)){
    const isJ=u.pathname.endsWith(".json");
    e.respondWith(fetch(r.url,{cache:"no-store"}).then((res)=>{const ct=res.headers.get("content-type")||"";if(res.ok&&(!isJ||ct.includes("application/json"))){const cl=res.clone();caches.open(CACHE).then((c)=>c.put(r.url,cl)).catch(()=>{});}return res.redirected&&res.status!==204?new Response(res.body,{status:res.status,statusText:res.statusText,headers:res.headers}):res;}).catch(()=>caches.match(r.url).then((h)=>h||(isJ?Response.error():caches.match("./index.html").then((i)=>i||Response.error())))));
    return;
  }
  e.respondWith(caches.match(r).then((h)=>h||fetch(r).then((res)=>{const ct=res.headers.get("content-type")||"";if(res.ok&&!ct.includes("text/html")){const cl=res.clone();caches.open(CACHE).then((c)=>c.put(r,cl)).catch(()=>{});}return res;})));
});
