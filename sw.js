// Network first, so a new push shows up; saved copy is used offline
const C="kharcha",FILES=["./","index.html","firebase-config.js","manifest.json","icon-192.png","https://www.gstatic.com/firebasejs/12.0.0/firebase-app.js","https://www.gstatic.com/firebasejs/12.0.0/firebase-auth.js","https://www.gstatic.com/firebasejs/12.0.0/firebase-firestore.js"];
self.addEventListener("install",e=>{self.skipWaiting();e.waitUntil(caches.open(C).then(c=>c.addAll(FILES)))});
self.addEventListener("activate",e=>e.waitUntil(clients.claim()));
self.addEventListener("fetch",e=>{const u=new URL(e.request.url);
 if(e.request.method!=="GET"||(u.origin!==location.origin&&u.host!=="www.gstatic.com"))return;
 e.respondWith(fetch(e.request,{cache:"no-cache"}).then(r=>{if(r.ok){const copy=r.clone();caches.open(C).then(c=>c.put(e.request,copy))}return r}).catch(()=>caches.match(e.request,{ignoreSearch:true})))});
