/* ============================================================
   datos.js (v8) — almacenamiento local, firmas como trazos y mezcla.
============================================================ */
"use strict";

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2,7);

/* ============================================================
   Almacenamiento local (IndexedDB)
   - resguardos-db   (igual que v7): datos ligeros de cada resguardo
   - resguardos-pdf  (nuevo): los PDFs, que se leen solo al abrir/exportar
============================================================ */
const Store = (function(){
  let mem = null;                       // solo si el navegador bloquea IndexedDB
  const conns = {};
  const DBS = {
    main: { name:"resguardos-db", v:2, up(db){
      if (!db.objectStoreNames.contains("items")) db.createObjectStore("items", { keyPath:"id" });
      if (!db.objectStoreNames.contains("meta"))  db.createObjectStore("meta",  { keyPath:"key" });
    }},
    pdf: { name:"resguardos-pdf", v:1, up(db){
      if (!db.objectStoreNames.contains("pdf")) db.createObjectStore("pdf", { keyPath:"id" });
    }},
  };
  const dbOf = st => st === "pdf" ? "pdf" : "main";

  function open(k){
    if (!conns[k]) conns[k] = new Promise((res, rej)=>{
      const d = DBS[k], req = indexedDB.open(d.name, d.v);
      req.onupgradeneeded = ()=> d.up(req.result);
      req.onsuccess = ()=>{
        const db = req.result;
        db.onversionchange = ()=>{ db.close(); delete conns[k]; };
        db.onclose = ()=>{ delete conns[k]; };      // iOS puede cerrar la conexión en segundo plano
        res(db);
      };
      req.onerror = ()=>{ delete conns[k]; rej(req.error); };
    });
    return conns[k];
  }
  async function run(st, mode, fn, retry){
    if (mem) return fn(memStore(st)).result;
    const db = await open(dbOf(st));
    let tx;
    try{ tx = db.transaction(st, mode); }
    catch(e){
      if (retry) throw e;
      delete conns[dbOf(st)];                        // conexión muerta: se reabre una vez
      return run(st, mode, fn, true);
    }
    return new Promise((res, rej)=>{
      const r = fn(tx.objectStore(st));
      tx.oncomplete = ()=> res(r.result);            // confirmado, no solo encolado
      tx.onabort = tx.onerror = ()=> rej(tx.error || (r && r.error));
    });
  }
  function memStore(st){
    const m = mem[st];
    return { getAll:()=>({ result:[...m.values()] }), getAllKeys:()=>({ result:[...m.keys()] }),
             get:k=>({ result:m.get(k) }), delete:k=>({ result:void m.delete(k) }),
             put:o=>({ result:void m.set(st==="meta" ? o.key : o.id, o) }) };
  }
  return {
    // Solo se usa memoria si NO se puede abrir. Un error al guardar nunca vacía la lista.
    async init(){
      try{ await open("main"); await open("pdf"); return true; }
      catch(e){ console.error(e); mem = { items:new Map(), meta:new Map(), pdf:new Map() }; return false; }
    },
    getAll:  ()=> run("items","readonly", s=>s.getAll()),
    keys:    ()=> run("items","readonly", s=>s.getAllKeys()),
    get:     id=> run("items","readonly", s=>s.get(id)),
    put:     it=> run("items","readwrite", s=>s.put(it)),
    del:     id=> run("items","readwrite", s=>s.delete(id)),
    getPdf:  async id=> { const r = await run("pdf","readonly", s=>s.get(id)); return r ? r.buf : null; },
    putPdf:  (id, buf)=> run("pdf","readwrite", s=>s.put({ id, buf })),
    delPdf:  id=> run("pdf","readwrite", s=>s.delete(id)),
    getMeta: async k=> { const r = await run("meta","readonly", s=>s.get(k)); return r ? r.value : null; },
    setMeta: (key, value)=> run("meta","readwrite", s=>s.put({ key, value })),
  };
})();

// Mismo archivo = mismo id en todos los equipos (evita duplicados)
async function pdfId(fileName, buf){
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
  const n = new Uint8Array(await crypto.subtle.digest("SHA-256",
    await new Blob([h, new TextEncoder().encode(String(fileName).normalize("NFC").toLowerCase())]).arrayBuffer()));
  return "h" + [...n.slice(0,16)].map(b=>b.toString(16).padStart(2,"0")).join("");
}

/* ============================================================
   Firmas como trazos (vector)
   v = { a:proporción, b:grosor base, s:[[x,y,presión, x,y,presión…], …] }
   Ancho lógico VW. Las firmas PNG de versiones anteriores siguen sirviendo.
============================================================ */
const VW = 2000;
function vectorRuns(v){               // tramos seguidos con el mismo grosor
  const runs = [];
  for (const st of v.s){
    if (st.length < 6){ runs.push({ w:v.b*(0.45+(st[2]/100)*1.3), p:[st[0],st[1],st[0]+1,st[1]] }); continue; }
    let cur = null, lw = -1;
    for (let k=3; k<st.length; k+=3){
      const pr = Math.round((st[k-1]+st[k+2])/2/8)*8;           // presión en escalones
      if (pr !== lw){ cur = { w:v.b*(0.45+(pr/100)*1.3), p:[st[k-3],st[k-2]] }; runs.push(cur); lw = pr; }
      cur.p.push(st[k], st[k+1]);
    }
  }
  return runs;
}
const svgCache = new WeakMap();
function sigSrc(o){                   // sirve para sellos y perfiles
  if (!o.v) return o.png || "";
  let src = svgCache.get(o.v);
  if (!src){
    const H = Math.round(VW/o.v.a);
    const paths = vectorRuns(o.v).map(r=>{
      let d = "M"+r.p[0]+" "+r.p[1];
      for (let i=2;i<r.p.length;i+=2) d += "L"+r.p[i]+" "+r.p[i+1];
      return `<path d="${d}" stroke-width="${r.w.toFixed(1)}"/>`;
    }).join("");
    src = "data:image/svg+xml," + encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${VW}" height="${H}" viewBox="0 0 ${VW} ${H}" preserveAspectRatio="none"><g fill="none" stroke="#111" stroke-linecap="round" stroke-linejoin="round">${paths}</g></svg>`);
    svgCache.set(o.v, src);
  }
  return src;
}
const hasSig = o => !!(o && (o.v || o.png));

/* ============================================================
   Modelo de firmas: { [hoja]: [ {id, v|png, nx,ny,nw,nh} ] }
============================================================ */
function fnv(s){ let h=2166136261; for (let i=0;i<s.length;i++){ h^=s.charCodeAt(i); h=Math.imul(h,16777619); } return (h>>>0).toString(36); }
// Da id estable a las firmas de v7 (que no traían) y descarta lo que no sea firma
function normalizeSigs(sigs){
  const out = {};
  for (const k of Object.keys(sigs||{})){
    if (!/^\d+$/.test(k)) continue;
    const raw = sigs[k], seen = {};
    const list = typeof raw === "string" ? [{ png:raw, nx:0, ny:0, nw:1, nh:1 }] : (Array.isArray(raw) ? raw : []);
    const ok = list.filter(hasSig).map(s=>{
      if (s.id) return s;
      const h = fnv(s.png || JSON.stringify(s.v)); seen[h] = (seen[h]||0)+1;
      return { ...s, id:`L${k}_${h}_${seen[h]}` };
    });
    if (ok.length) out[k] = ok;
  }
  return out;
}
function countSigs(sigs){ let n=0; for (const k of Object.keys(sigs||{})) n += sigs[k].length; return n; }
function flat(sigs){
  const m = new Map();
  for (const k of Object.keys(sigs||{})) for (const s of sigs[k]) m.set(s.id, { k, s });
  return m;
}
const posKey = e => [e.k, e.s.nx, e.s.ny, e.s.nw, e.s.nh].map(x=>typeof x==="number"?x.toFixed(5):x).join("|");
// Foto ligera de las firmas (id → posición) para saber después qué cambió cada quien
function snapshot(sigs){ const o={}; for (const [id,e] of flat(sigs)) o[id]=posKey(e); return o; }

// Mezcla de tres vías: conserva lo que agregó cada equipo y respeta lo que quitó cada uno
function mergeSigs(base, mine, theirs, preferMine){
  const A = flat(mine), B = flat(theirs), out = {};
  const add = e => { (out[e.k] = out[e.k] || []).push(e.s); };
  for (const id of new Set([...B.keys(), ...A.keys()])){
    const a = A.get(id), b = B.get(id), was = base ? base[id] : undefined;
    if (a && b) add(base ? (posKey(a) !== was ? a : b) : (preferMine ? a : b));
    else { const e = a || b; if (was === undefined || posKey(e) !== was) add(e); }
  }
  return out;
}

const SHARED = ["name","fileName","status","firmasReq","signatures","purged","size","pages",
                "original_path","firmado_path","createdAt","signedAt","exportedAt"];
// Deja item al día con la nube. Si tenía cambios propios los conserva y sigue pendiente.
function absorbRemote(it, r){
  const theirs = normalizeSigs(r.signatures);
  const legacy = !it.rev && !it.isNew;                      // venía de v7, sin revisión conocida
  const changed = it._dirty || (legacy && (it.signedAt||0) > (r.signedAt||0));
  const base = { sigs:snapshot(theirs), status:r.status };
  if (r.purged && !it._revive) Object.assign(it, { purged:r.purged, signatures:{}, status:"eliminado", _dirty:false });
  else if (it.purged && it._dirty) {}                        // borrado aquí y aún sin subir: se impone
  else if (!changed) { for (const k of SHARED) it[k] = r[k]; it.signatures = theirs; it._dirty = false; }
  else {
    const preferMine = (it.signedAt||0) >= (r.signedAt||0);
    const b = it.base || null;
    const merged = r.purged ? it.signatures : mergeSigs(b && b.sigs, it.signatures, theirs, preferMine);
    const mineS = JSON.stringify(snapshot(it.signatures)), S = JSON.stringify(snapshot(merged));
    let status = r.purged ? it.status
      : b ? (it.status !== b.status ? it.status : r.status)
      : (it.isNew ? r.status : (preferMine ? it.status : r.status));
    if (status === "eliminado" && it._revive) status = "firmado";   // se recuperó a propósito
    // el PDF exportado ya no trae todas las firmas: hay que volver a exportar
    if (status === "exportado" && S !== mineS && S !== JSON.stringify(base.sigs)) status = "firmado";
    const n = countSigs(merged);
    if (status !== "eliminado"){ if (!n) status = "pendiente"; else if (status === "pendiente") status = "firmado"; }
    Object.assign(it, { signatures:merged, status, purged:null,
      pages: it.pages || r.pages, original_path: r.original_path || (r.purged ? null : it.original_path),
      firmado_path: r.firmado_path,
      signedAt: n ? Math.max(it.signedAt||0, r.signedAt||0) || null : null,
      exportedAt: Math.max(it.exportedAt||0, r.exportedAt||0) || null, _dirty:true });
  }
  it.rev = r.rev; it.base = base; delete it.isNew;
}
