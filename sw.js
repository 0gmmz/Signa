/* Firma de resguardos — service worker (v8)
   - Guarda la app completa para usarla sin conexión.
   - Recibe PDFs con "Compartir → Resguardos" (Android).
   - AL PUBLICAR CUALQUIER CAMBIO: sube el número de CACHE. */
const CACHE = "resguardos-v8.3";

// Todo es propio y con versión fija: no depende de otros sitios
const ASSETS = [
  "./", "./manifest.json", "./app.js", "./datos.js", "./supabase-sync.js",
  "./lib/supabase.min.js", "./lib/pdf.min.js", "./lib/pdf.worker.min.js", "./lib/pdf-lib.min.js",
  "./icons/icon-192.png", "./icons/icon-512.png", "./icons/icon-maskable-512.png",
];

// Si algo no baja, la instalación falla completa y sigue la versión anterior
self.addEventListener("install", (e)=>{
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS.map(u => new Request(u, { cache:"reload" })))));
});
self.addEventListener("activate", (e)=>{
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k=>k!==CACHE).map(k=>caches.delete(k)))));
  self.clients.claim();
});

self.addEventListener("message", (e)=>{ if(e.data && e.data.type==="SKIP_WAITING") self.skipWaiting(); });

/* ---------- IndexedDB (mismo esquema que la app) ---------- */
function swOpenDB(){
  return new Promise((res, rej)=>{
    const req = indexedDB.open("resguardos-db", 2);
    req.onupgradeneeded = ()=>{
      const db = req.result;
      if (!db.objectStoreNames.contains("items")) db.createObjectStore("items", { keyPath:"id" });
      if (!db.objectStoreNames.contains("meta"))  db.createObjectStore("meta",  { keyPath:"key" });
    };
    req.onsuccess = ()=> res(req.result);
    req.onerror = ()=> rej(req.error);
  });
}
async function swAddResguardo(fileName, buf){
  const db = await swOpenDB();
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2,7);
  const item = {
    id, name: (fileName||"compartido").replace(/\.pdf$/i,""), fileName: fileName||"compartido.pdf",
    status:"pendiente", size: buf.byteLength, pages:null, pdf: buf, signatures:{}, firmasReq:3, _shared:true,
    createdAt: Date.now(), signedAt:null, exportedAt:null
  };
  await new Promise((res, rej)=>{
    const tx = db.transaction("items","readwrite");
    tx.objectStore("items").put(item);
    tx.oncomplete = ()=>res(); tx.onerror = ()=>rej(tx.error);
  });
}

/* ---------- Recibir "Compartir → Resguardos" ---------- */
async function handleShare(request){
  let added = 0;
  try{
    const form = await request.formData();
    const files = form.getAll("pdfs");
    for (const f of files){
      if (!f || typeof f.arrayBuffer !== "function") continue;
      const isPdf = /pdf/i.test(f.type||"") || /\.pdf$/i.test(f.name||"");
      if (!isPdf) continue;
      const buf = await f.arrayBuffer();
      await swAddResguardo(f.name, buf);
      added++;
    }
  }catch(e){ /* sigue al redirect */ }
  return Response.redirect("./?imported=" + added, 303);
}

/* ---------- Fetch ---------- */
self.addEventListener("fetch", (e)=>{
  const req = e.request;
  const url = new URL(req.url);

  // destino de Compartir (POST)
  if (req.method === "POST" && url.pathname.endsWith("/share-target")){
    e.respondWith(handleShare(req));
    return;
  }
  if (req.method !== "GET" || url.origin !== location.origin) return;   // Supabase va directo a la red

  e.respondWith((async ()=>{
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req.mode === "navigate" ? "./" : req, { ignoreSearch: req.mode === "navigate" });
    return hit || fetch(req);
  })());
});
