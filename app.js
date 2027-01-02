/* app.js (v8) — interfaz, hoja de firma, exportación y sincronización. */
(function(){
"use strict";

/* ============================================================
   Librerías pesadas: se cargan solo cuando hacen falta
============================================================ */
const libs = {};
function loadLib(src, global){
  if (window[global]) return Promise.resolve(window[global]);
  if (!libs[src]) libs[src] = new Promise((res, rej)=>{
    const el = document.createElement("script");
    el.src = src;
    el.onload = ()=> res(window[global]);
    el.onerror = ()=>{ delete libs[src]; el.remove(); rej(new Error("No se pudo cargar "+src)); };
    document.head.appendChild(el);
  });
  return libs[src];
}
async function pdfReader(){
  const lib = await loadLib("lib/pdf.min.js", "pdfjsLib");
  lib.GlobalWorkerOptions.workerSrc = "lib/pdf.worker.min.js";
  return lib;
}
const pdfWriter = ()=> loadLib("lib/pdf-lib.min.js", "PDFLib");

/* ============================================================
   Estado y utilidades
============================================================ */
const STATUS = {
  pendiente: { label:"Pendiente", es:"pendiente" },
  firmado:   { label:"Firmado",   es:"firmado" },
  exportado: { label:"Exportado", es:"exportado" },
  eliminado: { label:"Eliminado", es:"eliminado" },
};
const $ = s => document.querySelector(s);
function fmtDate(ts){
  if(!ts) return "—";
  const d = new Date(ts);
  return d.toLocaleDateString("es-MX",{day:"2-digit",month:"short"}) + " " +
         d.toLocaleTimeString("es-MX",{hour:"2-digit",minute:"2-digit"});
}
function bytesHuman(n){
  if(!n && n!==0) return "—";
  if(n < 1024) return n+" B";
  if(n < 1048576) return (n/1024).toFixed(0)+" KB";
  return (n/1048576).toFixed(1)+" MB";
}

let items = [];          // todos los resguardos (sin PDF; el PDF vive en Store.getPdf)
let filter = "todos";    // filtro activo
let query = "";          // búsqueda
let showTrash = false;

/* ============================================================
   Toast + modal de confirmación
============================================================ */
let toastT;
function toast(msg){
  const t = $("#toast"); t.textContent = msg; t.classList.add("show");
  clearTimeout(toastT); toastT = setTimeout(()=> t.classList.remove("show"), 2200);
}
function confirmDialog(title, text, okLabel, cancelLabel){
  return new Promise(res=>{
    $("#modalTitle").textContent = title;
    $("#modalText").textContent = text;
    $("#modalOk").textContent = okLabel || "Aceptar";
    $("#modalCancel").textContent = cancelLabel || "Cancelar";
    const bg = $("#modalBg"); bg.classList.add("show");
    const done = (v)=>{ bg.classList.remove("show"); $("#modalOk").onclick=null; $("#modalCancel").onclick=null; bg.onclick=null; res(v); };
    $("#modalOk").onclick = ()=>done(true);
    $("#modalCancel").onclick = ()=>done(false);
    bg.onclick = (e)=>{ if(e.target===bg) done(false); };
  });
}

/* ============================================================
   Carga de PDFs (File System Access API + respaldo input)
============================================================ */
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (/Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const live = ()=> items.filter(it=>!it.purged);

// Todo cambio local pasa por aquí: se guarda y queda pendiente de subir
async function touch(it){
  it._v = (it._v||0) + 1; it._dirty = true; it.updatedAt = Date.now();
  await Store.put(it);
  scheduleSync();
}

const adding = new Set();
// manual=true: lo eligió una persona, así que puede recuperar algo ya borrado
async function addPdfBuffer(fileName, buf, manual){
  const id = await pdfId(fileName, buf);
  if (adding.has(id)) return false;
  const name = fileName.replace(/\.pdf$/i,"");
  const old = items.find(x=>x.id===id)
    || live().find(x=>x.id[0]!=="h" && x.status!=="eliminado" && x.fileName===fileName && x.size===buf.byteLength);
  if (old){
    if (!old.purged && old.status!=="eliminado") return false;
    if (!manual) return false;
    await Store.putPdf(old.id, buf);
    Object.assign(old, { name, fileName, size:buf.byteLength, purged:null, _revive:true,
      status: countSigs(old.signatures) ? "firmado" : "pendiente" });
    await touch(old);
    return true;
  }
  adding.add(id);
  try{
    await Store.putPdf(id, buf);
    const it = { id, name, fileName, status:"pendiente", size:buf.byteLength, pages:null, signatures:{},
      firmasReq:3, createdAt:Date.now(), signedAt:null, exportedAt:null, isNew:true, _revive:!!manual };
    items.push(it);
    await touch(it);
  } finally { adding.delete(id); }
  return true;
}
async function addFiles(files, verb){
  let n = 0, dup = 0, bad = 0;
  for (const f of files){
    try{ (await addPdfBuffer(f.name, await f.arrayBuffer(), true)) ? n++ : dup++; }
    catch(e){ console.error(e); bad++; }
  }
  render();
  const p = [];
  if (n) p.push(n===1 ? "1 PDF "+verb : n+" PDFs "+verb+"s");
  if (dup) p.push(dup===1 ? "1 ya estaba" : dup+" ya estaban");
  if (bad) p.push(bad+" sin guardar (revisa el espacio)");
  if (p.length) toast(p.join(" · "));
}

async function loadViaPicker(){
  if (window.showOpenFilePicker){
    try{
      const handles = await window.showOpenFilePicker({
        multiple:true,
        types:[{ description:"PDF", accept:{ "application/pdf":[".pdf"] } }],
      });
      const files = [];
      for (const h of handles) files.push(await h.getFile());
      await addFiles(files, "cargado");
      return;
    }catch(e){ if(e && e.name==="AbortError") return; /* si no, usa respaldo */ }
  }
  $("#fileInput").click();
}

/* ---------- Carpeta enlazada (toma PDFs de una app/carpeta externa) ----------
   Modelo "jalar": eliges una vez la carpeta donde la app externa deja los PDFs;
   la app recuerda el permiso y la vuelve a leer al abrir y al pulsar Sincronizar,
   importando solo los archivos nuevos. Requiere Chrome (Android/escritorio). */

async function scanFolderHandle(dir){
  const out = [];
  for await (const entry of dir.values()){
    if (entry.kind==="file" && /\.pdf$/i.test(entry.name)) out.push(entry);
  }
  return out;
}
const fileKey = (name, size)=> (name||"") + "|" + (size||0);
// "vistos": lo que ya se tomó de la carpeta, aunque después se haya borrado aquí
// Importa solo lo nuevo. Omite lo ya tomado y los "-Firmados.pdf" que exporta esta app.
async function importNew(sources){
  const seen = new Set(await Store.getMeta("vistos") || []);
  const before = seen.size, r = { added:0, known:0, signed:0, failed:0 };
  for (const it of items) if (!it.purged) seen.add(fileKey(it.fileName, it.size));
  try{
    for (let i=0;i<sources.length;i++){
      if (/-Firmados\.pdf$/i.test(sources[i].name)){ r.signed++; continue; }
      try{
        const f = sources[i].getFile ? await sources[i].getFile() : sources[i], key = fileKey(f.name, f.size);
        if (seen.has(key)){ r.known++; continue; }
        if (sources.length > 1) toast(`Trayendo ${i+1} de ${sources.length}…`);
        (await addPdfBuffer(f.name, await f.arrayBuffer(), false)) ? r.added++ : r.known++;
        seen.add(key);
      }catch(e){ console.error(e); r.failed++; }
    }
  } finally { if (seen.size !== before) await Store.setMeta("vistos", [...seen]); }
  if (r.added) render();
  return r;
}
async function importNewFromFolder(dir){ return (await importNew(await scanFolderHandle(dir))).added; }

/* ---------- OneDrive en teléfono y tablet ----------
   Android no deja enlazar una carpeta de OneDrive (la app de OneDrive no la ofrece),
   pero sí elegir sus archivos. Se eligen todos y aquí se filtra lo nuevo. */
const isMobile = isIOS || /Android/.test(navigator.userAgent);
const canLinkFolder = !isMobile && !!window.showDirectoryPicker;
(function(){
  const svg = d => `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="display:block">${d}</svg>`;
  $("#folderIcon").innerHTML = svg(canLinkFolder
    ? '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/>'
    : '<path d="M7 17.500A4.500 4.500 0 0 1 6.600 8.500 6 6 0 0 1 18 9.800a3.900 3.900 0 0 1 .5 7.700"/><path d="M12 11.500v8m0 0 3-3m-3 3-3-3"/>');
  const t = canLinkFolder ? "Carpeta" : "OneDrive";
  $("#folderLbl").textContent = t;
  $("#btnFolder").title = canLinkFolder ? "Enlazar una carpeta de PDFs" : "Traer PDFs de OneDrive";
  $("#btnFolder").setAttribute("aria-label", $("#btnFolder").title);
  $("#odSteps").innerHTML = (isIOS
    ? ["Toca <b>Explorar</b> y elige <b>OneDrive</b>.", "Abre la carpeta de resguardos.", "Toca <b>⋯</b>, <b>Seleccionar</b> y marca los PDFs."]
    : ["Abre el menú <b>☰</b> y elige <b>OneDrive</b>.", "Entra a la carpeta de resguardos.", "Mantén presionado un PDF; luego usa <b>⋮</b> y <b>Seleccionar todo</b>."]
  ).map(x=>`<li>${x}</li>`).join("");
})();
async function onFolderButton(){
  if (canLinkFolder) return linkOrSyncFolder();
  if (await Store.getMeta("odGuia")) pickFromOneDrive(); else $("#odBg").classList.add("show");
}
async function pickFromOneDrive(){
  $("#odBg").classList.remove("show");
  if (window.showOpenFilePicker){
    try{
      const hs = await window.showOpenFilePicker({ id:"onedrive", multiple:true, types:[{ description:"PDF", accept:{ "application/pdf":[".pdf"] } }] });
      return takeFromOneDrive(hs);
    }catch(e){ if (e && e.name==="AbortError") return; }
  }
  $("#odInput").click();
}
async function takeFromOneDrive(list){
  if (!list.length) return;
  const r = await importNew(list);
  if (r.added || r.known) await Store.setMeta("odGuia", true);      // ya sabe cómo: no repetir la guía
  const p = [r.added ? (r.added===1 ? "1 PDF nuevo" : r.added+" PDFs nuevos") : "Sin PDFs nuevos"];
  if (r.known) p.push(r.known===1 ? "1 ya estaba" : r.known+" ya estaban");
  if (r.signed) p.push(r.signed===1 ? "1 firmado omitido" : r.signed+" firmados omitidos");
  if (r.failed) p.push(r.failed+" sin descargar");
  toast(p.join(", "));
}
$("#odGo").addEventListener("click", pickFromOneDrive);
$("#odClose").addEventListener("click", ()=> $("#odBg").classList.remove("show"));
$("#odBg").addEventListener("click", e=>{ if (e.target.id==="odBg") e.currentTarget.classList.remove("show"); });
$("#odInput").addEventListener("change", async e=>{
  const files = [...e.target.files].filter(f=>/\.pdf$/i.test(f.name));
  e.target.value = "";
  await takeFromOneDrive(files);
});

async function linkOrSyncFolder(){
  if (!window.showDirectoryPicker){
    toast("Tu navegador no permite enlazar carpeta — usa Cargar PDF");
    $("#fileInput").click();
    return;
  }
  let dir = await Store.getMeta("folder");
  try{
    if (dir){
      const perm = await dir.requestPermission({ mode:"read" });
      if (perm !== "granted") dir = null;     // perdió permiso → re-elegir
    }
    if (!dir){
      dir = await window.showDirectoryPicker({ id:"resguardos-src", mode:"read" });
      await Store.setMeta("folder", dir);
    }
    const n = await importNewFromFolder(dir);
    await Store.setMeta("folderSyncedAt", Date.now());
    await renderFolderBar();
    toast(n ? (n===1 ? "1 PDF nuevo de la carpeta" : n+" PDFs nuevos de la carpeta") : "Carpeta al día, sin nuevos");
  }catch(e){ if(e && e.name!=="AbortError") toast("No se pudo leer la carpeta"); }
}

async function unlinkFolder(){
  await Store.setMeta("folder", null);
  await Store.setMeta("folderSyncedAt", null);
  await renderFolderBar();
  toast("Carpeta desvinculada");
}

async function autoSyncOnLaunch(){
  if (!window.showDirectoryPicker) return;
  const dir = await Store.getMeta("folder");
  if (!dir) return;
  try{
    const perm = await dir.queryPermission({ mode:"read" });
    if (perm !== "granted"){ await renderFolderBar(); return; }  // pedirá permiso al pulsar Sincronizar
    const n = await importNewFromFolder(dir);
    await Store.setMeta("folderSyncedAt", Date.now());
    await renderFolderBar();
    if (n) toast(n===1 ? "1 PDF nuevo de la carpeta" : n+" PDFs nuevos de la carpeta");
  }catch(e){ /* sin ruido en el arranque */ }
}

async function renderFolderBar(){
  const bar = $("#folderbar");
  const dir = await Store.getMeta("folder");
  if (!dir){ bar.classList.remove("show"); return; }
  bar.classList.add("show");
  $("#fbName").textContent = dir.name || "Carpeta enlazada";
  const ts = await Store.getMeta("folderSyncedAt");
  let perm = "prompt";
  try{ perm = await dir.queryPermission({ mode:"read" }); }catch(e){}
  $("#fbSynced").textContent = (perm!=="granted")
    ? "Toca Sincronizar para dar permiso"
    : (ts ? "Sincronizada " + fmtDate(ts) : "Lista para sincronizar");
}

$("#fileInput").addEventListener("change", async (e)=>{
  const files = [...e.target.files].filter(f=>/\.pdf$/i.test(f.name));
  e.target.value = "";
  if (files.length) await addFiles(files, "cargado");
});

/* ============================================================
   Render del tablero y la lista
============================================================ */
function counts(){
  const c = { todos:0, pendiente:0, firmado:0, exportado:0, eliminado:0 };
  for (const it of live()){
    if (it.status==="eliminado"){ c.eliminado++; continue; }
    c.todos++; if (c[it.status]!=null) c[it.status]++;
  }
  return c;
}

function visibleItems(){
  let arr = live().filter(it => showTrash ? it.status==="eliminado" : it.status!=="eliminado");
  if (!showTrash && filter!=="todos") arr = arr.filter(it=>it.status===filter);
  if (query){
    const q = query.toLowerCase();
    arr = arr.filter(it => it.name.toLowerCase().includes(q));
  }
  return arr.sort((a,b)=> b.createdAt - a.createdAt);
}

const sigCountOf = it => countSigs(it.signatures);
function reqOf(it){ return it.firmasReq || 3; }
function isPartial(it){ return it.status==="firmado" && sigCountOf(it) < reqOf(it); }

function badge(it){
  const falta = reqOf(it) - sigCountOf(it);
  if (isPartial(it)) return `<span class="badge b-parcial">${falta===1 ? "Falta 1" : "Faltan "+falta}</span>`;
  return `<span class="badge b-${it.status}">${STATUS[it.status].label}</span>`;
}
function slots(it){
  const n = sigCountOf(it), r = reqOf(it);
  return `<div class="slots">${Array.from({ length:r }, (_, i)=>`<i${i<n ? ' class="on"' : ""}></i>`).join("")}<span>${n} de ${r} firmas</span></div>`;
}

function cardActions(it){
  if (it.status==="eliminado"){
    return `<button class="btn btn-ghost" data-act="restore" data-id="${escapeHtml(it.id)}">Restaurar</button>
            <button class="btn btn-ghost danger" data-act="purge" data-id="${escapeHtml(it.id)}">Borrar definitivo</button>`;
  }
  let html = `<button class="btn btn-primary" data-act="sign" data-id="${escapeHtml(it.id)}">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none"><path d="M3 21l3-1 11-11-2-2L4 18l-1 3Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="m14 5 3-3 4 4-3 3" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>
      ${it.status==="pendiente" ? "Firmar" : "Volver a firmar"}</button>`;
  if (it.status==="firmado"){
    html += `<button class="btn btn-ghost" data-act="export" data-id="${escapeHtml(it.id)}">Exportar</button>`;
  }
  if (it.status==="exportado"){
    html += `<button class="btn btn-ghost" data-act="export" data-id="${escapeHtml(it.id)}">Exportar otra vez</button>`;
  }
  html += `<button class="btn btn-ghost danger btn-trash" data-act="delete" data-id="${escapeHtml(it.id)}" aria-label="Eliminar" title="Eliminar"><svg width="17" height="17" viewBox="0 0 24 24" fill="none"><path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m2 0v12a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></button>`;
  return html;
}

function render(){
  const c = counts();
  $("#c-pendiente").textContent = c.pendiente;
  $("#c-firmado").textContent = c.firmado;
  $("#c-exportado").textContent = c.exportado;

  document.querySelectorAll(".stat").forEach(b=>{
    b.setAttribute("aria-pressed", String(!showTrash && b.dataset.filter===filter));
    b.classList.toggle("zero", !c[b.dataset.filter]);
  });

  // barra: exportar todos los firmados a la carpeta
  const qb = $("#queuebar");
  if (c.firmado > 0 && !showTrash){
    qb.classList.add("show");
    const falta = live().filter(isPartial).length, listos = c.firmado - falta;
    $("#queuetext").textContent = (listos===1 ? "1 completo" : listos+" completos") + (falta ? (falta===1 ? ", 1 incompleto" : `, ${falta} incompletos`) : "");
  } else qb.classList.remove("show");

  // papelera
  const tb = $("#btnTrash");
  $("#trashcount").textContent = c.eliminado;
  tb.hidden = c.eliminado===0 && !showTrash;
  tb.classList.toggle("danger", showTrash);

  const arr = visibleItems();
  const what = c.todos===1 ? "1 resguardo" : c.todos+" resguardos";
  $("#listcount").innerHTML = showTrash
    ? (c.eliminado ? `<button class="btn btn-ghost btn-sm danger" id="btnEmptyTrash">Vaciar papelera</button>` : "")
    : filter!=="todos" ? `<span>${arr.length} de ${what}</span><button class="linkbtn" id="btnShowAll">Ver todos</button>`
    : (c.todos ? what : "");

  const list = $("#list");
  if (arr.length === 0){
    list.innerHTML = emptyState();
    bindEmpty();
    return;
  }
  list.innerHTML = arr.map(it=>{
    const signed = sigCountOf(it);
    return `<article class="card s-${it.status}">
      <div class="card-top">
        <svg class="doc-ico" viewBox="0 0 34 42" fill="none" aria-hidden="true">
          <path d="M5 1h17l7 7v32a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1Z" fill="var(--surface-2)" stroke="var(--border-strong)" stroke-width="1.4"/>
          <path d="M22 1v7h7" stroke="var(--border-strong)" stroke-width="1.4" fill="none"/>
          <path d="M9 30c2-.6 3-6 4-6s.6 4.5 1.6 4.5S17 24 18.4 24s1.3 3.4 2 3.4" stroke="var(--green)" stroke-width="1.5" stroke-linecap="round" fill="none" opacity="${signed?1:0}"/>
          <g stroke="var(--border-strong)" stroke-width="1.3" opacity="${signed?0:1}"><path d="M9 17h16M9 22h16M9 27h10"/></g>
        </svg>
        <div class="card-main">
          <div class="name">${escapeHtml(it.name)}</div>
          <div class="meta"><span>${fmtDate(it.createdAt)}</span><span>${bytesHuman(it.size)}</span></div>
        </div>
        ${badge(it)}
      </div>
      ${slots(it)}
      <div class="actions">${cardActions(it)}</div>
    </article>`;
  }).join("");
}

function emptyState(){
  if (showTrash){
    return `<div class="empty">
      <svg class="big" viewBox="0 0 24 24" fill="none"><path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m2 0v12a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
      <h2>Papelera vacía</h2><p>Los resguardos eliminados aparecen aquí.</p></div>`;
  }
  if (query || filter!=="todos"){
    return `<div class="empty">
      <svg class="big" viewBox="0 0 24 24" fill="none"><circle cx="11" cy="11" r="7" stroke="currentColor" stroke-width="1.6"/><path d="m20 20-3-3" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
      <h2>Sin resultados</h2><p>No hay resguardos que coincidan con el filtro o la búsqueda.</p></div>`;
  }
  return `<div class="empty">
    <svg class="big" viewBox="0 0 24 24" fill="none"><path d="M5 3h9l5 5v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z" stroke="currentColor" stroke-width="1.5"/><path d="M14 3v5h5" stroke="currentColor" stroke-width="1.5"/></svg>
    <h2>Sin resguardos todavía</h2><p>Carga tus PDFs desde el dispositivo para empezar a firmar.</p>
    <button class="btn btn-primary" id="emptyLoad">Cargar PDF</button></div>`;
}
function bindEmpty(){ const b = $("#emptyLoad"); if(b) b.onclick = loadViaPicker; }
function escapeHtml(s){ return String(s).replace(/[&<>"']/g, m=>({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[m])); }

/* ============================================================
   Acciones de tarjeta
============================================================ */
$("#list").addEventListener("click", async (e)=>{
  const btn = e.target.closest("[data-act]");
  if(!btn) return;
  const it = items.find(x=>x.id===btn.dataset.id);
  if(!it) return;
  const act = btn.dataset.act;

  if (act==="sign"){ openSheet(it); return; }
  if (act==="export"){ await exportItem(it); return; }
  if (act==="delete"){ it.status="eliminado"; await touch(it); render(); toast("Movido a la papelera"); return; }
  if (act==="restore"){ it.status = sigCountOf(it) ? "firmado" : "pendiente"; await touch(it); render(); toast("Restaurado"); return; }
  if (act==="purge"){
    const ok = await confirmDialog("Borrar definitivo", `Se eliminará "${it.name}" de todos los equipos. No se puede deshacer.`, "Borrar");
    if(ok){ await purge([it]); toast("Borrado definitivamente"); }
  }
});

// Deja una marca de borrado para que ningún otro equipo lo vuelva a subir
async function purge(list){
  const seen = new Set(await Store.getMeta("vistos") || []);
  for (const it of list){
    seen.add(fileKey(it.fileName, it.size));
    Object.assign(it, { purged:Date.now(), status:"eliminado", signatures:{} });
    delete it._revive;
    await touch(it);
    await Store.delPdf(it.id);
  }
  await Store.setMeta("vistos", [...seen]);
  render();
}

/* vaciar toda la papelera de un clic */
$("#listcount").addEventListener("click", async (e)=>{
  if (e.target.closest("#btnShowAll")){ filter = "todos"; render(); return; }
  if (!e.target.closest("#btnEmptyTrash")) return;
  const trashed = live().filter(x=>x.status==="eliminado");
  if (!trashed.length) return;
  const ok = await confirmDialog("Vaciar papelera", `Se borrarán definitivamente ${trashed.length} resguardos de todos los equipos. No se puede deshacer.`, "Borrar todo");
  if(!ok) return;
  await purge(trashed); toast("Papelera vaciada");
});

/* ============================================================
   Exportar (incrustar firma con pdf-lib + guardar en dispositivo)
============================================================ */
// Convierte un punto de la hoja tal como se VE (0..1 desde arriba-izquierda) a
// coordenadas del PDF, respetando páginas rotadas o recortadas.
function pageMapper(page){
  const b = page.getCropBox(), r = ((page.getRotation().angle % 360) + 360) % 360;
  const at = (u,v)=> r===90  ? [b.x + v*b.width,       b.y + u*b.height]
                   : r===180 ? [b.x + (1-u)*b.width,   b.y + v*b.height]
                   : r===270 ? [b.x + (1-v)*b.width,   b.y + (1-u)*b.height]
                   :           [b.x + u*b.width,       b.y + (1-v)*b.height];
  return { at, viewW: (r===90||r===270) ? b.height : b.width };
}
async function buildSignedBytes(it, buf){
  const L = await pdfWriter();
  const doc = await L.PDFDocument.load(buf);
  // aplana formularios ANTES de firmar para que nada tape la firma ni quede editable
  try{ const form = doc.getForm(); if (form.getFields().length) form.flatten(); }catch(e){}
  const pages = doc.getPages(), pngs = new Map();
  for (const idx of Object.keys(it.signatures||{})){
    const page = pages[+idx];
    if (!page) continue;
    const { at, viewW } = pageMapper(page);
    for (const s of it.signatures[idx]){
      const ops = [L.pushGraphicsState()];
      if (s.v){                                        // trazos: nítidos a cualquier zoom
        const H = VW / s.v.a, k = s.nw * viewW / VW;
        ops.push(L.setStrokingColor(L.rgb(.067,.067,.067)), L.setLineCap(L.LineCapStyle.Round), L.setLineJoin(L.LineJoinStyle.Round));
        for (const run of vectorRuns(s.v)){
          ops.push(L.setLineWidth(run.w * k));
          for (let i=0;i<run.p.length;i+=2){
            const [x,y] = at(s.nx + run.p[i]/VW*s.nw, s.ny + run.p[i+1]/H*s.nh);
            ops.push(i ? L.lineTo(x,y) : L.moveTo(x,y));
          }
          ops.push(L.stroke());
        }
      } else {                                         // firma PNG de versiones anteriores
        if (!pngs.has(s.png)) pngs.set(s.png, await doc.embedPng(s.png));
        const name = page.node.newXObject("Firma", pngs.get(s.png).ref);
        const o = at(s.nx, s.ny+s.nh), x = at(s.nx+s.nw, s.ny+s.nh), y = at(s.nx, s.ny);
        ops.push(L.concatTransformationMatrix(x[0]-o[0], x[1]-o[1], y[0]-o[0], y[1]-o[1], o[0], o[1]), L.drawObject(name));
      }
      ops.push(L.popGraphicsState());
      page.pushOperators(...ops);
    }
  }
  try{ doc.setProducer("Firma de resguardos"); doc.setModificationDate(new Date()); }catch(e){}
  return await doc.save();
}

function outNameOf(it){ return it.name.trim().replace(/[\\/:*?"<>|]+/g,"-").replace(/\s+/g,"_") + "-Firmados.pdf"; }
async function markExported(it){ it.exportedAt = Date.now(); it.status = "exportado"; await touch(it); }

// iPhone/iPad: no hay "guardar en carpeta"; se usa la hoja Compartir → Guardar en Archivos
function download(blob, name){
  const url = URL.createObjectURL(blob), a = document.createElement("a");
  a.href = url; a.download = name; document.body.appendChild(a); a.click();
  a.remove(); setTimeout(()=>URL.revokeObjectURL(url), 10000);
}
// Devuelve true si se entregó, false si la persona canceló
async function shareFiles(files){
  for (let i=0;;i++){
    try{ await navigator.share({ files }); return true; }
    catch(e){
      if (e && e.name==="AbortError") return false;
      if (i || !e || e.name!=="NotAllowedError"){ for (const f of files) download(f, f.name); return true; }
      // tardó más de lo que iOS permite tras el toque: se pide uno nuevo
      if (!await confirmDialog("PDF listo", files.length===1 ? "Ya puedes guardarlo o compartirlo." : files.length+" PDFs listos para guardar o compartir.", "Compartir")) return false;
    }
  }
}
const canShare = files => isIOS && !!navigator.canShare && navigator.canShare({ files });

async function exportItem(it){
  const n = sigCountOf(it), r = reqOf(it);
  if (!n){ toast("Este resguardo aún no tiene firma"); return; }
  if (n < r && !await confirmDialog("Faltan firmas", `"${it.name}" tiene ${n} de ${r} firmas. ¿Exportar de todas formas?`, "Exportar")) return;
  toast("Generando PDF firmado…");
  let bytes;
  const v = it._v;
  try{
    const buf = await ensurePdf(it);
    if (!buf){ toast("No se pudo obtener el PDF (¿sin conexión?)"); return; }
    bytes = await buildSignedBytes(it, buf);
  }catch(e){ console.error(e); toast("No se pudo generar el PDF"); return; }
  const outName = outNameOf(it);
  const file = new File([bytes], outName, { type:"application/pdf" });
  let saved = false;
  if (canShare([file])){ if (!await shareFiles([file])) return; saved = true; }
  else if (window.showSaveFilePicker){
    try{
      const handle = await window.showSaveFilePicker({
        suggestedName: outName,
        types:[{ description:"PDF firmado", accept:{ "application/pdf":[".pdf"] } }],
      });
      const w = await handle.createWritable();
      await w.write(file); await w.close();
      saved = true;
    }catch(e){ if(e && e.name==="AbortError") return; }
  }
  if (!saved) download(file, outName);
  if (it._v === v) await markExported(it);      // si cambió mientras tanto, sigue por exportar
  render();
  toast("Exportado: " + outName);
}

// elige (y recuerda) la carpeta de destino con permiso de escritura
async function getExportDir(){
  let dir = await Store.getMeta("exportFolder");
  if (dir){
    try{ if ((await dir.requestPermission({ mode:"readwrite" }))!=="granted") dir=null; }catch(e){ dir=null; }
  }
  if (!dir){
    if (!window.showDirectoryPicker) return null;
    dir = await window.showDirectoryPicker({ id:"resguardos-out", mode:"readwrite" });
    await Store.setMeta("exportFolder", dir);
  }
  return dir;
}

// Exportar TODOS los firmados a la carpeta seleccionada, con nombre + -Firmados
$("#btnExportAll").addEventListener("click", async ()=>{
  let ready = live().filter(it=>it.status==="firmado");
  if (!ready.length) return;
  const partial = ready.filter(isPartial).length;
  let dir = null;
  try{ dir = await getExportDir(); }
  catch(e){ if(e && e.name==="AbortError") return; }
  if (partial){
    const all = await confirmDialog("Hay firmas incompletas", `${partial} de ${ready.length} aún no tienen todas las firmas. ¿Exportarlos también?`, "Incluir todos", "Solo completos");
    if (!all) ready = ready.filter(it=>!isPartial(it));
    if (!ready.length){ toast("No hay resguardos completos"); return; }
  }
  toast("Generando PDFs firmados…");
  const used = new Set(), done = [], share = !dir && isIOS && !!navigator.canShare;
  let fail = 0;
  for (const it of ready){
    try{
      const v = it._v, buf = await ensurePdf(it);
      if (!buf){ fail++; continue; }
      const bytes = await buildSignedBytes(it, buf);
      let name = outNameOf(it);                  // dos resguardos con el mismo nombre no se pisan
      for (let i=2; used.has(name.toLowerCase()); i++) name = outNameOf(it).replace(/-Firmados\.pdf$/, `_${i}-Firmados.pdf`);
      used.add(name.toLowerCase());
      const file = new File([bytes], name, { type:"application/pdf" });
      if (dir){
        const w = await (await dir.getFileHandle(name, { create:true })).createWritable();
        await w.write(file); await w.close();
      } else if (!share) download(file, name);
      if (share) done.push({ it, v, file });
      else { done.push({ it }); if (it._v === v) await markExported(it); }
    }catch(e){ console.error(e); fail++; }
  }
  if (share && done.length){
    const files = done.map(d=>d.file);
    if (canShare(files)){ if (!await shareFiles(files)) return; }
    else for (const f of files) download(f, f.name);
    for (const d of done) if (d.it._v === d.v) await markExported(d.it);
  }
  render();
  toast((done.length===1 ? "1 exportado" : done.length+" exportados") + (fail ? ` · ${fail} con error` : ""));
});

/* ============================================================
   Hoja de firma — flujo de sello:
   1) la hoja se acerca/mueve con gestos SIN rayarla
   2) "Firmar" abre un recuadro aparte para dibujar la firma
   3) la firma queda como un sello que se arrastra y ajusta sobre el nombre
============================================================ */
const sheet     = $("#sheet");
const pageCanvas= $("#pageCanvas");
const pageWrap  = $("#pageWrap");
const stage     = $("#stage");
const stampsEl  = $("#stamps");

const clamp = (v,a,b)=> Math.max(a, Math.min(b, v));
function baseWidth(){ return parseFloat($("#penWidth").value) || 4; }
function imgAspect(o){
  if (o.v) return Promise.resolve(o.v.a);
  return new Promise(res=>{ const im=new Image(); im.onload=()=>res((im.naturalWidth/im.naturalHeight)||2.2); im.onerror=()=>res(2.2); im.src=o.png; });
}

/* ---------- Detección de la línea de firma del resguardante (primero a la izquierda) ---------- */
async function detectSignatureSpots(pageIdx0){
  try{
    const page = await sign.pdfDoc.getPage(pageIdx0+1);
    const vp = page.getViewport({ scale:1 });
    const tc = await page.getTextContent();
    const W = vp.width, H = vp.height;
    // etiquetas FUERTES de bloque de firma (el resguardante es "Nombre y Firma del Responsable")
    const STRONG = /(nombre y firma|firma del responsable|del responsable|responsable|resguardante)/i;
    // evitar el párrafo legal ("Recibí de conformidad… bajo mi resguardo…")
    const NOISE  = /(recib|conformidad|bajo mi|art[íi]culo|ley|fracc|reposici[óo]n|invocada|inventariado)/i;
    const strong = [], weak = [];
    for (const it of tc.items){
      const s = (it.str||"").trim(); if(!s || s.length<4) continue;
      const tx = it.transform[4], ty = it.transform[5];
      const c = { label:s, nx: tx/W, ny: 1 - (ty/H) };
      if (c.ny <= 0.5) continue;                 // solo parte baja de la hoja
      if (NOISE.test(s)) continue;               // descarta el cuerpo de texto legal
      if (STRONG.test(s)) strong.push(c);
      else if (/firma/i.test(s)) weak.push(c);
    }
    let pool = strong.length ? strong : weak;
    if (!pool.length) return null;
    // resguardante = el primero de la izquierda (menor x)
    pool.sort((a,b)=> (a.nx-b.nx) || (a.ny-b.ny));
    return pool[0];
  }catch(e){ return null; }
}
// caja donde cae la firma: SOBRE la etiqueta (en la línea en blanco, arriba del nombre)
function spotBox(spot, nw, nh){
  return {
    nx: clamp(spot.nx, 0, 1-nw),
    ny: clamp(spot.ny - nh - 0.030, 0, 1-nh)   // se levanta para quedar sobre la línea
  };
}
async function detectCurrent(){
  if(!sign) return;
  sign.spot = sign.spot || {};
  const i = sign.pageIndex;
  if (sign.spot[i] === undefined) sign.spot[i] = await detectSignatureSpots(i);
}

/* ---------- Firmas guardadas de IT ---------- */
const IT_PRESET = [
  { name:"Danilo Gómez",    role:"Elaboró" },
  { name:"Juan Carlos",     role:"" },
  { name:"Gabriela Ortega", role:"VoBo" },
];
const ROLE_BY_NAME = { "Danilo Gómez":"Elaboró", "Juan Carlos":"", "Gabriela Ortega":"VoBo" };
let sigProfiles = [];
async function loadProfiles(){
  let p = await Store.getMeta("sigProfiles");
  if (!Array.isArray(p) || !p.length){
    p = IT_PRESET.map(x=>({ id: uid(), name:x.name, role:x.role, png:null, aspect:null }));
    await Store.setMeta("sigProfiles", p);
  }
  // asegura el campo role aunque el respaldo sea viejo
  p.forEach(x=>{ if(x.role===undefined) x.role = ROLE_BY_NAME[x.name] || ""; });
  sigProfiles = p;
}
async function saveProfileSignature(id, raw){
  const p = sigProfiles.find(x=>x.id===id); if(!p) return;
  p.v = raw.v; p.png = null; p.aspect = raw.aspect;
  await Store.setMeta("sigProfiles", sigProfiles);
  renderITPick(); renderSigMgr();
}
async function clearProfileSignature(id){
  const p = sigProfiles.find(x=>x.id===id); if(!p) return;
  p.v = null; p.png = null; p.aspect = null;
  await Store.setMeta("sigProfiles", sigProfiles);
  renderITPick(); renderSigMgr();
}
function renderITPick(){
  const list = $("#itPickList"); if(!list) return;
  list.innerHTML = sigProfiles.map(p=>`
    <button class="${hasSig(p)?"ready":""}" data-pid="${p.id}">
      <span class="st"></span>${escapeHtml(p.name)}${hasSig(p)?"":" · sin firma"}
    </button>`).join("");
}
function openITPick(){ renderITPick(); $("#itPickBg").classList.add("show"); }
function closeITPick(){ $("#itPickBg").classList.remove("show"); }
function renderSigMgr(){
  const list = $("#sigMgrList"); if(!list) return;
  list.innerHTML = sigProfiles.map(p=>`
    <div class="row-item" data-pid="${p.id}">
      ${hasSig(p) ? `<img class="prev" src="${escapeHtml(sigSrc(p))}" alt="firma de ${escapeHtml(p.name)}"/>` : `<div class="prev empty">sin firma</div>`}
      <div class="nm"><b>${escapeHtml(p.name)}</b><span>${hasSig(p)?"firma guardada":"sin firma"}</span></div>
      <button class="btn btn-ghost btn-sm" data-act="cap" data-pid="${p.id}">${hasSig(p)?"Actualizar":"Capturar"}</button>
      ${hasSig(p)?`<button class="btn btn-ghost btn-sm danger" data-act="clr" data-pid="${p.id}">Borrar</button>`:""}
    </div>`).join("");
}


let sign = null;
// { item, pdfDoc, pageCount, pageIndex, stamps:{[i]:[{id,png,aspect,nx,ny,nw,nh}]},
//   baseW, baseH, view:{scale,tx,ty}, selId, lastSig, dirty }

let opening = false;
async function openSheet(it){
  if (opening || sign) return;
  opening = true;
  let task = null;
  try{
    if (!it.original_path || await Store.getPdf(it.id)) {} else toast("Descargando PDF…");
    const [lib, data] = await Promise.all([pdfReader(), ensurePdf(it)]);
    if (!data){ toast("No se pudo obtener el PDF (¿sin conexión?)"); return; }
    // isEvalSupported:false cierra un fallo conocido de esta versión de pdf.js (CVE-2024-4367)
    task = lib.getDocument({ data, isEvalSupported:false });
    const pdfDoc = await task.promise;
    if (it.pages == null){ it.pages = pdfDoc.numPages; await Store.put(it); }
    const s0 = { item: it, task, pdfDoc, pageCount: pdfDoc.numPages, pageIndex: 0, openBase: snapshot(it.signatures),
             stamps:{}, baseW:0, baseH:0, view:{scale:1,tx:0,ty:0}, selId:null, dirty:false };
    // cargar firmas existentes como sellos editables
    for (const k of Object.keys(it.signatures))
      s0.stamps[k] = await Promise.all(it.signatures[k].map(async s=>({ ...s, aspect: await imgAspect(s) })));
    sign = s0;
    $("#sheetName").textContent = it.name;
    updateReq();
    renderITPick();
    sheet.classList.add("show"); sheet.setAttribute("aria-hidden","false");
    document.body.style.overflow = "hidden";
    await selectPage(0);                 // primero la hoja; las miniaturas van después
    buildThumbs(s0).catch(e=>{ if (sign===s0) console.error(e); });
  }catch(e){ console.error(e); if (task) task.destroy(); if (sign) closeSheet(); toast("No se pudo abrir el PDF"); }
  finally{ opening = false; }
}

function closeSheet(){
  sheet.classList.remove("show"); sheet.setAttribute("aria-hidden","true");
  document.body.style.overflow = "";
  const s = sign; sign = null;
  ptrs.clear(); panLast = pinchStart = null;
  $("#thumbs").innerHTML = ""; stampsEl.innerHTML = "";
  pageCanvas.width = pageCanvas.height = 0;            // libera memoria (importa en iPhone)
  if (s){ s.task.destroy(); if (s.item.purged) Store.delPdf(s.item.id); }
}
$("#btnClose").addEventListener("click", async ()=>{
  if (sign && sign.dirty){
    const ok = await confirmDialog("Salir sin guardar", "Hay cambios sin guardar en este resguardo. ¿Salir de todas formas?", "Salir");
    if(!ok) return;
  }
  closeSheet();
});

async function buildThumbs(s){
  const cont = $("#thumbs"); cont.innerHTML = "";
  for (let i=0;i<s.pageCount;i++){
    const btn = document.createElement("button");
    btn.className = "thumb"; btn.dataset.i = i; btn.setAttribute("aria-pressed", String(i===s.pageIndex));
    btn.style.minWidth = "65px"; btn.style.height = "96px";
    if ((s.stamps[i]||[]).length) btn.classList.add("has-sig");
    btn.innerHTML = `<span class="pg">${i+1}</span><span class="sig-dot"></span>`;
    cont.appendChild(btn);
  }
  if (!cont._bound){
    cont._bound = true;
    cont.addEventListener("click", (e)=>{
      const t = e.target.closest(".thumb"); if(!t) return;
      selectPage(parseInt(t.dataset.i,10));
    });
  }
  for (const btn of [...cont.children]){
    if (sign !== s) return;
    const page = await s.pdfDoc.getPage(+btn.dataset.i+1);
    const v = page.getViewport({ scale: 92 / page.getViewport({ scale:1 }).height });
    const c = document.createElement("canvas");
    c.width = Math.floor(v.width); c.height = Math.floor(v.height);
    await page.render({ canvasContext: c.getContext("2d"), viewport: v }).promise;
    btn.insertBefore(c, btn.firstChild);
  }
}

let renderTask = null;
async function selectPage(i){
  if (!sign) return;
  const s = sign;
  sign.pageIndex = i; sign.selId = null;
  document.querySelectorAll(".thumb").forEach(t=> t.setAttribute("aria-pressed", String(parseInt(t.dataset.i,10)===i)));
  $("#sheetSub").textContent = `Hoja ${i+1} de ${sign.pageCount}`;

  const page = await sign.pdfDoc.getPage(i+1);
  if (sign !== s || s.pageIndex !== i) return;
  if (renderTask){ const t = renderTask; renderTask = null; t.cancel(); await t.promise.catch(()=>{}); }
  if (sign !== s || s.pageIndex !== i) return;
  const base = page.getViewport({ scale: 1 });
  const pad = 20;
  const availW = stage.clientWidth  - pad*2;
  const availH = stage.clientHeight - pad*2;
  let fit = Math.min(availW / base.width, availH / base.height);
  fit = Math.max(0.2, Math.min(fit, 3));
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const vp = page.getViewport({ scale: fit });
  const cssW = Math.floor(vp.width), cssH = Math.floor(vp.height);

  sign.baseW = cssW; sign.baseH = cssH;
  pageWrap.style.width = cssW+"px"; pageWrap.style.height = cssH+"px";
  pageCanvas.width = Math.floor(cssW*dpr); pageCanvas.height = Math.floor(cssH*dpr);
  pageCanvas.style.width = cssW+"px"; pageCanvas.style.height = cssH+"px";
  const pctx = pageCanvas.getContext("2d");
  pctx.setTransform(dpr,0,0,dpr,0,0);
  const task = renderTask = page.render({ canvasContext: pctx, viewport: vp });
  await task.promise.catch(()=>{});
  if (sign !== s || renderTask !== task) return;

  sign.view = { scale:1, tx:0, ty:0 };
  clampView(); applyTransform();
  renderStamps();
}

/* ---------- Zoom / desplazamiento de la hoja (sin rayar) ---------- */
function applyTransform(){
  const v = sign.view;
  pageWrap.style.transform = `translate(${v.tx}px, ${v.ty}px) scale(${v.scale})`;
}
function clampView(){
  const v = sign.view;
  const sw = sign.baseW * v.scale, sh = sign.baseH * v.scale;
  const m = 40, W = stage.clientWidth, H = stage.clientHeight;
  v.tx = sw <= W ? (W - sw)/2 : Math.min(m, Math.max(W - sw - m, v.tx));
  v.ty = sh <= H ? (H - sh)/2 : Math.min(m, Math.max(H - sh - m, v.ty));
}
function zoomAt(fx, fy, factor){
  const v = sign.view;
  const ns = clamp(v.scale * factor, 1, 6);
  v.tx = fx - (fx - v.tx) * (ns / v.scale);
  v.ty = fy - (fy - v.ty) * (ns / v.scale);
  v.scale = ns; clampView(); applyTransform();
}
$("#zIn").addEventListener("click", ()=>{ if(sign) zoomAt(stage.clientWidth/2, stage.clientHeight/2, 1.4); });
$("#zOut").addEventListener("click",()=>{ if(sign) zoomAt(stage.clientWidth/2, stage.clientHeight/2, 1/1.4); });
$("#zFit").addEventListener("click", ()=>{ if(!sign) return; sign.view={scale:1,tx:0,ty:0}; clampView(); applyTransform(); });

// gestos sobre el escenario (pellizco + arrastre); NO dibuja
const ptrs = new Map();
let panLast = null, pinchStart = null;
function stageXY(e){ const r = stage.getBoundingClientRect(); return { x:e.clientX-r.left, y:e.clientY-r.top }; }
stage.addEventListener("pointerdown", (e)=>{
  if (!sign) return;
  if (e.target.closest(".stamp")) return;        // los sellos se mueven solos
  if (e.target.closest(".zoomctl")) return;
  stage.setPointerCapture(e.pointerId);
  ptrs.set(e.pointerId, stageXY(e));
  if (ptrs.size === 1){ panLast = stageXY(e); selectStamp(null); }
  if (ptrs.size === 2){
    const [a,b] = [...ptrs.values()];
    pinchStart = { dist: Math.hypot(a.x-b.x, a.y-b.y), scale: sign.view.scale,
                   cx:(a.x+b.x)/2, cy:(a.y+b.y)/2 };
  }
});
stage.addEventListener("pointermove", (e)=>{
  if (!sign || !ptrs.has(e.pointerId)) return;
  ptrs.set(e.pointerId, stageXY(e));
  if (ptrs.size >= 2 && pinchStart){
    const [a,b] = [...ptrs.values()];
    const dist = Math.hypot(a.x-b.x, a.y-b.y);
    const target = clamp(pinchStart.scale * (dist/pinchStart.dist), 1, 6);
    zoomAt(pinchStart.cx, pinchStart.cy, target / sign.view.scale);
  } else if (ptrs.size === 1 && panLast && sign.view.scale > 1){
    const p = stageXY(e);
    sign.view.tx += p.x - panLast.x; sign.view.ty += p.y - panLast.y;
    panLast = p; clampView(); applyTransform();
  }
});
function stageUp(e){ ptrs.delete(e.pointerId); if(ptrs.size<2) pinchStart=null; if(ptrs.size===0) panLast=null; }
stage.addEventListener("pointerup", stageUp);
stage.addEventListener("pointercancel", stageUp);
let rsT;
window.addEventListener("resize", ()=>{ clearTimeout(rsT); rsT = setTimeout(()=>{ if(sign) selectPage(sign.pageIndex); }, 120); });

/* ---------- Sellos de firma (arrastrar / ajustar / borrar) ---------- */
function styleStamp(el, s){
  el.style.left   = (s.nx*100)+"%";
  el.style.top    = (s.ny*100)+"%";
  el.style.width  = (s.nw*100)+"%";
  el.style.height = (s.nh*100)+"%";
}
function renderStamps(){
  stampsEl.innerHTML = "";
  const list = sign.stamps[sign.pageIndex] || [];
  for (const s of list){
    const el = document.createElement("div");
    el.className = "stamp" + (s.id===sign.selId ? " sel" : "");
    el.dataset.id = s.id;
    el.innerHTML = `<img src="${escapeHtml(sigSrc(s))}" alt="firma" /><button class="del" aria-label="Quitar firma">×</button><span class="handle"></span>`;
    styleStamp(el, s);
    attachStamp(el, s);
    stampsEl.appendChild(el);
  }
  const thumb = document.querySelector(`.thumb[data-i="${sign.pageIndex}"]`);
  if (thumb) thumb.classList.toggle("has-sig", list.length>0);
  $("#signHint").style.opacity = list.length ? "0" : "1";
}
function selectStamp(id){
  sign.selId = id;
  document.querySelectorAll(".stamp").forEach(el=> el.classList.toggle("sel", el.dataset.id===id));
}
function attachStamp(el, s){
  // mover
  el.addEventListener("pointerdown", (e)=>{
    if (e.target.classList.contains("handle") || e.target.classList.contains("del")) return;
    e.stopPropagation(); el.setPointerCapture(e.pointerId);
    selectStamp(s.id);
    const start = { x:e.clientX, y:e.clientY, nx:s.nx, ny:s.ny };
    el.style.cursor = "grabbing";
    const move = (ev)=>{
      const dx = (ev.clientX - start.x) / sign.view.scale / sign.baseW;
      const dy = (ev.clientY - start.y) / sign.view.scale / sign.baseH;
      s.nx = clamp(start.nx + dx, 0, 1 - s.nw);
      s.ny = clamp(start.ny + dy, 0, 1 - s.nh);
      styleStamp(el, s); sign.dirty = true;
    };
    const up = (ev)=>{ el.releasePointerCapture(ev.pointerId); el.removeEventListener("pointermove",move); el.removeEventListener("pointerup",up); el.style.cursor="grab"; };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  });
  // ajustar tamaño (manteniendo proporción)
  const handle = el.querySelector(".handle");
  handle.addEventListener("pointerdown", (e)=>{
    e.stopPropagation(); handle.setPointerCapture(e.pointerId);
    selectStamp(s.id);
    const start = { x:e.clientX, nw:s.nw };
    const move = (ev)=>{
      const dW = (ev.clientX - start.x) / sign.view.scale / sign.baseW;
      let nw = clamp(start.nw + dW, 0.06, 1 - s.nx);
      const visualW = nw * sign.baseW, visualH = visualW / s.aspect;
      s.nw = nw; s.nh = clamp(visualH / sign.baseH, 0.02, 1 - s.ny);
      styleStamp(el, s); sign.dirty = true;
    };
    const up = (ev)=>{ handle.releasePointerCapture(ev.pointerId); handle.removeEventListener("pointermove",move); handle.removeEventListener("pointerup",up); };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
  });
  // borrar
  el.querySelector(".del").addEventListener("click", (e)=>{
    e.stopPropagation();
    const list = sign.stamps[sign.pageIndex] || [];
    const idx = list.findIndex(x=>x.id===s.id);
    if (idx>=0) list.splice(idx,1);
    sign.dirty = true; sign.selId = null; renderStamps(); updateReq();
  });
}

// coloca la firma centrada en la hoja; el usuario la arrastra a la línea (estilo v2)
function placeSignature(raw){
  const i = sign.pageIndex;
  if (!sign.stamps[i]) sign.stamps[i] = [];
  const nw = 0.30;
  const aspect = raw.aspect, visualH = (nw * sign.baseW) / aspect;
  const nh = clamp(visualH / sign.baseH, 0.03, 0.5);
  const nx = clamp(0.5 - nw/2, 0, 1-nw);
  const ny = clamp(0.5 - nh/2, 0, 1-nh);
  const st = { ...raw, id:uid(), aspect, nw, nh, nx, ny };
  sign.stamps[i].push(st);
  sign.selId = st.id; sign.dirty = true;
  renderStamps(); updateReq();
}
// "Requiere N/3" — N = firmas colocadas en la sesión
function sessionSigCount(){
  if(!sign) return 0;
  let n=0; for(const k of Object.keys(sign.stamps||{})) n += (sign.stamps[k]||[]).length;
  return n;
}
function updateReq(){
  if(!sign) return;
  $("#reqVal").textContent = sessionSigCount() + "/" + (sign.item.firmasReq || 3);
}

/* ---------- Recuadro para firmar (pad) ---------- */
const padBg = $("#padBg"), padCanvas = $("#padCanvas"), pctx = padCanvas.getContext("2d");
let padStrokes = [], padDraw = false, padCur = null, padDims = {w:0,h:0,dpr:1};
let padTarget = null;   // id de perfil IT si se está capturando para alguien

function openPad(forProfileId){
  padTarget = forProfileId || null;
  padBg.classList.add("show"); padBg.setAttribute("aria-hidden","false");
  $("#padPh").style.display = "block";
  requestAnimationFrame(()=>{
    const r = padCanvas.getBoundingClientRect();
    padDims.dpr = Math.min(window.devicePixelRatio||1, 2.5);
    padDims.w = r.width; padDims.h = r.height;
    padCanvas.width = Math.floor(r.width*padDims.dpr); padCanvas.height = Math.floor(r.height*padDims.dpr);
    padStrokes = []; redrawPad();
  });
}
function closePad(){ padBg.classList.remove("show"); padBg.setAttribute("aria-hidden","true"); padTarget=null; }
function padPt(e){
  const r = padCanvas.getBoundingClientRect();
  return { x:(e.clientX-r.left)/r.width, y:(e.clientY-r.top)/r.height,
           p:(e.pointerType==="pen"&&e.pressure>0)?e.pressure:0.5 };
}
function padSeg(a,b){
  const bw = baseWidth();
  pctx.lineCap="round"; pctx.lineJoin="round"; pctx.strokeStyle="#111";
  pctx.lineWidth = bw*(0.45+((a.p+b.p)/2)*1.3);
  pctx.beginPath(); pctx.moveTo(a.x*padDims.w, a.y*padDims.h); pctx.lineTo(b.x*padDims.w, b.y*padDims.h); pctx.stroke();
}
function redrawPad(){
  pctx.setTransform(padDims.dpr,0,0,padDims.dpr,0,0);
  pctx.clearRect(0,0,padDims.w,padDims.h);
  for (const st of padStrokes){ if(st.length===1) padSeg(st[0],st[0]); for(let k=1;k<st.length;k++) padSeg(st[k-1],st[k]); }
}
padCanvas.addEventListener("pointerdown",(e)=>{ padCanvas.setPointerCapture(e.pointerId); padDraw=true; padCur=[padPt(e)]; padStrokes.push(padCur); $("#padPh").style.display="none"; e.preventDefault(); });
padCanvas.addEventListener("pointermove",(e)=>{ if(!padDraw||!padCur) return; const evs=e.getCoalescedEvents?e.getCoalescedEvents():[e]; for(const ev of evs){ const p=padPt(ev); padSeg(padCur[padCur.length-1],p); padCur.push(p);} e.preventDefault(); },{passive:false});
function padEnd(){ padDraw=false; padCur=null; }
padCanvas.addEventListener("pointerup",padEnd); padCanvas.addEventListener("pointercancel",padEnd);
$("#padUndo").addEventListener("click",()=>{ padStrokes.pop(); redrawPad(); if(!padStrokes.length) $("#padPh").style.display="block"; });
$("#padClear").addEventListener("click",()=>{ padStrokes=[]; redrawPad(); $("#padPh").style.display="block"; });
$("#padCancel").addEventListener("click", closePad);
$("#penWidth").addEventListener("input", redrawPad);

$("#padUse").addEventListener("click", async ()=>{
  if (!padStrokes.length){ toast("Dibuja tu firma primero"); return; }
  const raw = trimSignature();
  const target = padTarget;
  if (target){
    await saveProfileSignature(target, raw); // guarda la firma de la persona de IT
  }
  closePad();
  if (!sign) return;
  placeSignature(raw);
  toast("Arrastra la firma a la línea");
});
$("#btnOpenPad").addEventListener("click", ()=>{ if(sign) openPad(); });

/* selector centrado de firmas IT */
$("#btnIT").addEventListener("click", ()=>{ if(sign) openITPick(); });
$("#itPickClose").addEventListener("click", closeITPick);
$("#itPickMgr").addEventListener("click", ()=>{ closeITPick(); openSigMgr(); });
$("#itPickBg").addEventListener("click", (e)=>{ if(e.target.id==="itPickBg") closeITPick(); });
$("#itPickList").addEventListener("click", async (e)=>{
  const item = e.target.closest("button[data-pid]"); if(!item || !sign) return;
  const p = sigProfiles.find(x=>x.id===item.dataset.pid); if(!p) return;
  if (!hasSig(p)){ closeITPick(); toast(`Captura primero la firma de ${p.name}`); openPad(p.id); return; }
  closeITPick();
  placeSignature(p.v ? { v:p.v, aspect:p.v.a } : { png:p.png, aspect:p.aspect });
  toast(`Firma de ${p.name} colocada`);
});

/* gestor de firmas IT */
function openSigMgr(){ renderSigMgr(); $("#sigMgrBg").classList.add("show"); }
$("#sigMgrClose").addEventListener("click", ()=> $("#sigMgrBg").classList.remove("show"));
$("#sigMgrBg").addEventListener("click", (e)=>{ if(e.target.id==="sigMgrBg") e.currentTarget.classList.remove("show"); });
$("#sigMgrList").addEventListener("click", async (e)=>{
  const btn = e.target.closest("[data-act]"); if(!btn) return;
  const id = btn.dataset.pid, act = btn.dataset.act;
  if (act==="cap"){ $("#sigMgrBg").classList.remove("show"); if(sign) openPad(id); else toast("Abre un resguardo para capturar la firma"); }
  if (act==="clr"){ await clearProfileSignature(id); }
});

// recorta la firma a su contorno y la entrega como trazos ligeros
function trimSignature(){
  let x0=1,y0=1,x1=0,y1=0;
  for (const st of padStrokes) for (const pt of st){ x0=Math.min(x0,pt.x); y0=Math.min(y0,pt.y); x1=Math.max(x1,pt.x); y1=Math.max(y1,pt.y); }
  const mx=0.04, my=0.08;
  x0=clamp(x0-mx,0,1); y0=clamp(y0-my,0,1); x1=clamp(x1+mx,0,1); y1=clamp(y1+my,0,1);
  const bw = Math.max(0.04, x1-x0), bh = Math.max(0.04, y1-y0);
  const a = (bw*padDims.w) / (bh*padDims.h), H = VW/a, MIN = 7;      // puntos casi encimados no aportan
  const s = padStrokes.map(st=>{
    const out = []; let lx=-99, ly=-99;
    st.forEach((pt, i)=>{
      const x = Math.round((pt.x-x0)/bw*VW), y = Math.round((pt.y-y0)/bh*H);
      if (i && i<st.length-1 && Math.hypot(x-lx, y-ly) < MIN) return;
      out.push(x, y, Math.round(pt.p*100)); lx=x; ly=y;
    });
    return out;
  });
  const b = Math.round(baseWidth() * (VW/(bw*padDims.w)) * 0.9 * 10)/10;
  return { v:{ a:Math.round(a*10000)/10000, b, s }, aspect:a };
}

/* ---------- Guardar firma ---------- */
$("#btnSaveSig").addEventListener("click", async ()=>{
  if(!sign) return;
  const it = sign.item, mine = {};
  for (const k of Object.keys(sign.stamps)){
    const list = sign.stamps[k];
    if (list.length) mine[k] = list.map(({ aspect, ...s })=> s);
  }
  const changed = JSON.stringify(snapshot(mine)) !== JSON.stringify(sign.openBase);
  if (!changed){ closeSheet(); toast("Sin cambios"); return; }
  const prev = { signatures:it.signatures, status:it.status, signedAt:it.signedAt, purged:it.purged };
  // si llegó una firma de otro equipo mientras la hoja estaba abierta, se conserva
  it.signatures = mergeSigs(sign.openBase, mine, it.signatures, true);
  if (it.purged){ it.purged = null; it._revive = true; }
  const total = sigCountOf(it);
  it.status = total ? "firmado" : "pendiente"; it.signedAt = total ? Date.now() : null;
  try{ await touch(it); }
  catch(e){ console.error(e); Object.assign(it, prev); toast("No se pudo guardar: revisa el espacio del equipo"); return; }
  closeSheet(); render();
  toast(total ? "Firma guardada" : "Firma eliminada");
});

/* ============================================================
   Filtros, búsqueda, papelera
============================================================ */
$("#dash").addEventListener("click", (e)=>{
  const b = e.target.closest(".stat"); if(!b) return;
  filter = !showTrash && filter===b.dataset.filter ? "todos" : b.dataset.filter;   // tocar de nuevo quita el filtro
  showTrash = false; render();
});
let qT;
$("#search").addEventListener("input", (e)=>{ query = e.target.value.trim(); clearTimeout(qT); qT = setTimeout(render, 120); });
$("#btnTrash").addEventListener("click", ()=>{ showTrash = !showTrash; if(showTrash) filter="todos"; render(); });
$("#btnLoad").addEventListener("click", loadViaPicker);
$("#btnFolder").addEventListener("click", onFolderButton);
$("#btnSync").addEventListener("click", linkOrSyncFolder);
$("#btnUnlink").addEventListener("click", unlinkFolder);

/* ============================================================
   Recibir PDFs desde otra app
   1) "Abrir con / Compartir → Resguardos" abre el archivo en launchQueue
   2) Compartir varios PDFs llega por el service worker → ?imported=N
============================================================ */
// (2) confirmación de archivos llegados por Compartir
(function(){
  const u = new URL(location.href);
  if (u.searchParams.has("imported")){
    const n = parseInt(u.searchParams.get("imported")||"0",10);
    u.searchParams.delete("imported");
    history.replaceState({}, "", u.pathname + (u.search ? "?"+u.searchParams.toString() : ""));
    if (n) setTimeout(()=> toast(n===1 ? "1 PDF recibido" : n+" PDFs recibidos"), 500);
  }
})();
// (1) File Handling API
if ("launchQueue" in window && window.launchQueue && window.launchQueue.setConsumer){
  window.launchQueue.setConsumer(async (params)=>{
    if (!params || !params.files || !params.files.length) return;
    await ready;
    const files = [];
    for (const h of params.files){ try{ const f = await h.getFile(); if(/\.pdf$/i.test(f.name)) files.push(f); }catch(e){} }
    if (files.length) await addFiles(files, "abierto");
  });
}

/* ============================================================
   Respaldo y datos (exportar / restaurar)
   Protege la información local: se puede guardar en OneDrive.
============================================================ */
function abToB64(buf){
  let bin=""; const bytes=new Uint8Array(buf), chunk=0x8000;
  for (let i=0;i<bytes.length;i+=chunk) bin += String.fromCharCode.apply(null, bytes.subarray(i,i+chunk));
  return btoa(bin);
}
function b64ToAb(b64){
  const bin=atob(b64), len=bin.length, bytes=new Uint8Array(len);
  for (let i=0;i<len;i++) bytes[i]=bin.charCodeAt(i);
  return bytes.buffer;
}
function openBackup(){
  const total=live().filter(i=>i.status!=="eliminado").length;
  $("#backupMeta").textContent = `En este equipo: ${total===1 ? "1 resguardo" : total+" resguardos"} y ${(n=> n===1 ? "1 firma" : n+" firmas")(sigProfiles.filter(hasSig).length)} de TI.`;
  if (!cloud.run) updateCloudUI();
  $("#backupBg").classList.add("show");
}
$("#btnMore").addEventListener("click", openBackup);
document.addEventListener("keydown", e=>{
  if (e.key==="Escape" && !$("#modalBg").classList.contains("show")) for (const id of ["#odBg","#backupBg"]) $(id).classList.remove("show");
});
$("#backupClose").addEventListener("click", ()=> $("#backupBg").classList.remove("show"));
$("#backupBg").addEventListener("click", (e)=>{ if(e.target.id==="backupBg") e.currentTarget.classList.remove("show"); });

$("#btnBackupExport").addEventListener("click", async ()=>{
  try{
    toast("Generando respaldo…");
    // se arma por partes para no juntar todos los PDFs en un solo texto
    const parts = [`{"app":"firma-resguardos","version":2,"exportedAt":${Date.now()},"sigProfiles":${JSON.stringify(sigProfiles)},"items":[`];
    let sep = "", missing = 0;
    for (const it of live()){
      const buf = await ensurePdf(it);
      if (!buf) missing++;
      const { rev, base, isNew, _dirty, _v, _revive, ...clean } = it;
      parts.push(new Blob([sep, JSON.stringify({ ...clean, pdf: buf ? abToB64(buf) : null })])); sep = ",";
    }
    parts.push("]}");
    const blob = new Blob(parts, { type:"application/json" });
    const note = missing ? ` · ${missing} sin PDF (sin conexión)` : "";
    const name = "respaldo-resguardos-" + new Date().toISOString().slice(0,10) + ".json";
    if (window.showSaveFilePicker){
      try{
        const h = await window.showSaveFilePicker({ suggestedName:name, types:[{description:"Respaldo",accept:{"application/json":[".json"]}}] });
        const w = await h.createWritable(); await w.write(blob); await w.close();
        toast("Respaldo guardado"+note); return;
      }catch(e){ if(e&&e.name==="AbortError") return; }
    }
    const file = new File([blob], name, { type:"application/json" });
    if (canShare([file])){ if (!await shareFiles([file])) return; }
    else download(blob, name);
    toast("Respaldo listo"+note);
  }catch(e){ console.error(e); toast("No se pudo crear el respaldo"); }
});
$("#btnBackupImport").addEventListener("click", ()=> $("#backupInput").click());
$("#backupInput").addEventListener("change", async (e)=>{
  const file = e.target.files[0]; e.target.value="";
  if(!file) return;
  try{
    const text = await file.text();
    const data = JSON.parse(text);
    if (!data || !Array.isArray(data.items)) throw new Error("formato");
    const ok = await confirmDialog("Restaurar respaldo", `Se agregarán o actualizarán ${data.items.length} resguardos en este dispositivo. ¿Continuar?`, "Restaurar");
    if(!ok) return;
    for (const raw of data.items){
      if (!raw || !raw.id) continue;
      const { pdf, rev, base, isNew, updatedAt, _dirty, ...rest } = raw;
      if (pdf) await Store.putPdf(raw.id, b64ToAb(pdf));
      const r = hydrate(rest), old = items.find(x=>x.id===r.id);
      if (!old){ r.isNew = true; r._revive = true; items.push(r); await touch(r); continue; }
      const revive = !!old.purged || old.status==="eliminado";
      if (revive) Object.assign(old, { name:r.name, fileName:r.fileName, purged:null, _revive:true });
      // se suman las firmas del respaldo; no se quita ninguna que ya esté aquí
      const before = sigCountOf(old);
      old.signatures = mergeSigs(null, old.signatures, r.signatures, true);
      const n = sigCountOf(old);
      if (revive || n !== before){
        old.status = n ? "firmado" : "pendiente"; old.signedAt = n ? Math.max(old.signedAt||0, r.signedAt||0) || Date.now() : null;
        await touch(old);
      }
    }
    if (Array.isArray(data.sigProfiles) && data.sigProfiles.length){
      sigProfiles = data.sigProfiles;
      sigProfiles.forEach(x=>{ if(x.role===undefined) x.role = ROLE_BY_NAME[x.name] || ""; });
      await Store.setMeta("sigProfiles", sigProfiles);
    }
    $("#backupBg").classList.remove("show");
    render();
    toast("Respaldo restaurado");
  }catch(err){ console.error(err); toast("Archivo de respaldo no válido"); }
});

/* ============================================================
   Arranque
============================================================ */
function hydrate(raw){
  raw.signatures = normalizeSigs(raw.signatures);
  if (raw.status==="por_exportar") raw.status = "exportado";
  raw.firmasReq = 3;                    // fijo: resguardante + Elaboró + VoBo
  return raw;
}
// v7 guardaba el PDF dentro de cada resguardo: se separa uno por uno, primero se
// copia y luego se quita, así un cierre a la mitad no pierde nada.
async function splitInlinePdf(raw){
  await Store.putPdf(raw.id, raw.pdf);
  delete raw.pdf;
  await Store.put(raw);
}
async function loadItems(){
  if (!await Store.getMeta("pdfAparte")){
    const ids = await Store.keys();
    if (ids.length > 5) toast("Preparando la nueva versión…");
    for (const id of ids){ const raw = await Store.get(id); if (raw && raw.pdf && !raw._shared) await splitInlinePdf(raw); }
    await Store.setMeta("pdfAparte", true);
  }
  const shared = [];
  for (const raw of await Store.getAll()){
    if (raw._shared){ shared.push(raw); continue; }
    if (raw.pdf) await splitInlinePdf(raw);
    delete raw.pdf;
    items.push(hydrate(raw));
  }
  render();
  for (const raw of shared){ await addPdfBuffer(raw.fileName, raw.pdf, true); await Store.del(raw.id); }
  if (shared.length) render();
}

/* ============================================================
   Sincronización con la nube — la app funciona completa sin conexión.
   1) bajar lo que cambió   2) mezclar   3) subir SOLO lo pendiente
============================================================ */
const cloud = { user:null, channel:null, run:null, wantPull:false, again:false, timer:0, wait:0, failed:0 };
const pending = ()=> items.filter(it=> it._dirty || !it.rev);

// state: on (al día) · wait (en curso o por subir) · off (problema) · "" (sin sesión)
function setCloudStatus(state, text){
  const u = cloud.user, mail = (u && u.email) || "", meta = (u && u.user_metadata) || {};
  const name = meta.full_name || meta.name || mail.split("@")[0];
  for (const el of [$("#btnMore"), $("#acct")]){
    el.classList.toggle("out", !u);
    for (const s of ["on","wait","off"]) el.classList.toggle("is-"+s, s===state);
    el.querySelector(".av-face").innerHTML = u ? escapeHtml((name[0]||"?").toUpperCase())
      : '<svg width="55%" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><circle cx="12" cy="8" r="4"/><path d="M4.500 20.500c.8-4 3.700-6 7.500-6s6.700 2 7.500 6"/></svg>';
  }
  $("#btnMore").setAttribute("aria-label", u ? `Cuenta de ${mail}. ${text}` : "Cuenta y respaldo. Sin sesión");
  const full = meta.full_name || meta.name;
  $("#acctName").innerHTML = u ? escapeHtml(full || mail).replace("@","<wbr>@") : "Sin sesión";   // el correo se corta en la @
  $("#acctMail").textContent = !u ? "Solo en este equipo" : full ? mail : "Cuenta activa";
  $("#cloudStatus").textContent = text;
  const det = $("#acctDetail"); det.hidden = !(u && state==="off" && cloud.failed && cloud.err);
  if (!det.hidden) det.textContent = "Detalle: " + cloud.err.raw;
  $("#btnSyncNow").hidden = !u; $("#btnLogin").hidden = !!u || !window.Cloud; $("#btnLogout").hidden = !u;
  $("#btnSyncNow").disabled = !!cloud.run;
  $("#btnSyncNow").textContent = cloud.run ? "Sincronizando…" : "Sincronizar ahora";
}
function ago(ts){
  const m = Math.round((Date.now()-ts)/60000);
  return m < 1 ? "hace un momento" : m < 60 ? `hace ${m} min` : fmtDate(ts);
}

async function cloudInit(){
  if (!window.Cloud){ updateCloudUI(); return; }
  try{
    cloud.user = await window.Cloud.user();
  }catch(e){ cloud.user = null; }
  window.Cloud.onAuthChange(u=>{
    const before = cloud.user; cloud.user = u; updateCloudUI();
    if (u && !before){ hideLogin(); startRealtime(); syncAll(); }
  });

  if (cloud.user){
    updateCloudUI();
    startRealtime();
    await syncAll();
  } else if (navigator.onLine){
    showLogin();           // pide sesión (se puede omitir)
  } else {
    updateCloudUI();
  }
}
function updateCloudUI(){
  const n = pending().length, left = n===1 ? "1 cambio por subir" : n+" cambios por subir";
  if (!window.Cloud) setCloudStatus("off", "La nube no está disponible en este momento.");
  else if (!cloud.user) setCloudStatus("", "Inicia sesión para ver los mismos resguardos en todos los equipos.");
  else if (!navigator.onLine) setCloudStatus(n ? "wait" : "off", n ? `Sin conexión. ${left} al volver la red.` : "Sin conexión.");
  else if (cloud.failed) setCloudStatus("off", `${cloud.err.name ? "No se pudo subir “"+cloud.err.name+"”. " : "No se pudo sincronizar. "}${cloud.err.why}${n > 1 ? " "+left+"." : ""}`);
  else if (n) setCloudStatus("wait", left+".");
  else setCloudStatus("on", cloud.okAt ? "Todo sincronizado "+ago(cloud.okAt)+"." : "Sesión activa.");
}
window.addEventListener("offline", ()=> updateCloudUI());

function showLogin(){ $("#loginMsg").textContent=""; $("#loginBg").classList.add("show"); }
function hideLogin(){ $("#loginBg").classList.remove("show"); }
$("#loginSkip").addEventListener("click", hideLogin);
$("#loginSubmit").addEventListener("click", async ()=>{
  const email = $("#loginEmail").value.trim(), pass = $("#loginPass").value;
  if (!email || !pass){ $("#loginMsg").textContent = "Escribe correo y contraseña."; return; }
  $("#loginMsg").textContent = "Entrando…";
  try{
    cloud.user = await window.Cloud.signIn(email, pass);
    hideLogin(); updateCloudUI(); toast("Sesión iniciada");
    startRealtime(); await syncAll();
  }catch(e){ $("#loginMsg").textContent = "No se pudo entrar. Revisa los datos."; }
});
$("#btnLogin").addEventListener("click", ()=>{ $("#backupBg").classList.remove("show"); showLogin(); });
$("#btnLogout").addEventListener("click", async ()=>{
  const n = pending().length;
  if (!await confirmDialog("Cerrar sesión", "Los resguardos siguen en este equipo, pero dejarán de sincronizarse." + (n ? ` Hay ${n} sin subir.` : ""), "Cerrar sesión")) return;
  if (cloud.channel){ cloud.channel.unsubscribe(); cloud.channel = null; }
  await window.Cloud.signOut(); cloud.user = null; cloud.okAt = 0; updateCloudUI(); toast("Sesión cerrada");
});
$("#btnSyncNow").addEventListener("click", async ()=>{
  await syncAll();                         // el resultado se ve en el mismo panel
});

function syncAll(){ return sync(true); }
function scheduleSync(ms){ clearTimeout(cloud.timer); cloud.timer = setTimeout(()=> sync(cloud.failed>0), ms==null ? 250 : ms); }

// Una sola sincronización a la vez; lo que llegue mientras tanto hace otra vuelta
function sync(pull){
  if (!window.Cloud || !cloud.user) return Promise.resolve(false);
  if (pull) cloud.wantPull = true;
  if (cloud.run){ cloud.again = true; return cloud.run; }
  cloud.run = (async ()=>{
    let ok = true;
    try{
      do{
        cloud.again = false;
        if (cloud.wantPull){ cloud.wantPull = false; if (await pullChanges()) render(); }
        await pushPending();
      } while (cloud.again);
      cloud.failed = 0; cloud.wait = 0; cloud.err = null; cloud.okAt = Date.now();
    }catch(e){
      console.error(e); ok = false; cloud.failed++; cloud.err = explain(e);
      cloud.wait = Math.min(300000, (cloud.wait||7500)*2);      // 15 s, 30 s… hasta 5 min
    }
    cloud.run = null;
    updateCloudUI();
    if (!ok && navigator.onLine) scheduleSync(cloud.again ? 1000 : cloud.wait);   // volvió la red a media vuelta
    return ok;
  })();
  setCloudStatus("wait","Sincronizando…");
  return cloud.run;
}

async function pullChanges(){
  const cur = await Store.getMeta("cursorV8");
  // 30 s de traslape: cubre guardados simultáneos; lo repetido se ignora por revisión
  const rows = await window.Cloud.pull(cur ? new Date(Date.parse(cur)-30000).toISOString() : null);
  const byId = new Map(items.map(x=>[x.id, x]));
  let changed = false;
  for (const r of rows){
    let it = byId.get(r.id);
    if (it && it.rev === r.rev) continue;
    if (!it){ it = { id:r.id, signatures:{} }; items.push(it); }
    const key = fileKey(it.fileName, it.size);
    absorbRemote(it, r);
    await Store.put(it);
    if (it.purged) await forgetPdf(it, key);
    changed = true;
  }
  if (rows.length) await Store.setMeta("cursorV8", rows[rows.length-1].rev);
  return changed;
}
async function forgetPdf(it, key){
  if (key !== "|0"){
    const seen = new Set(await Store.getMeta("vistos") || []);
    if (!seen.has(key)){ seen.add(key); await Store.setMeta("vistos", [...seen]); }
  }
  if (!sign || sign.item !== it) await Store.delPdf(it.id);
}

const isNetError = e => /failed to fetch|load failed|networkerror|network request failed|timeout/i.test((e && e.message) || "");
// Motivo en palabras sencillas + el texto original para poder diagnosticar
function explain(e){
  const raw = (e && (e.message || e.error_description)) || String(e), code = String((e && (e.code || e.statusCode)) || "");
  let why = "La nube rechazó el cambio.";
  if (isNetError(e)) why = "No hubo respuesta de la nube. Revisa la conexión.";
  else if (code==="SIN_PERMISO" || code==="42501" || code==="403" || /row-level security|permission denied|unauthorized/i.test(raw)) why = "La nube no dio permiso a esta cuenta.";
  else if (/jwt|token|session/i.test(raw) || code==="401") why = "La sesión venció. Cierra sesión y vuelve a entrar.";
  else if (/quota|exceeded|too large|maximum/i.test(raw) || code==="413") why = "No hay espacio en la nube o el PDF es muy grande.";
  return { why, raw: code && !raw.includes(code) ? raw+" ("+code+")" : raw, name:(e && e.resguardo) || "" };
}
async function pushPending(){
  let err = null, net = 0;
  for (const it of pending()){
    try{ await pushOne(it); net = 0; }
    catch(e){                                  // uno rechazado no frena a los demás
      console.error(it.name, e);
      if (!err || isNetError(err)){ err = e; err.resguardo = it.name; }
      if (isNetError(e) && (++net >= 2 || !navigator.onLine)) break;
    }
  }
  if (err) throw err;
}
async function pushOne(it){
  const C = window.Cloud;
  for (let i=0;i<6;i++){
    const v = it._v;
    if (it.purged){
      if (it.original_path || it.firmado_path){ await C.removeFiles(it); it.original_path = it.firmado_path = null; }
    } else if (!it.rev || !it.original_path){
      const buf = await Store.getPdf(it.id);
      if (buf) it.original_path = await C.uploadOriginal(it.id, buf);
    }
    const base = { sigs:snapshot(it.signatures), status:it.status };
    const rev = await C.save(it);
    if (rev){
      it.rev = rev; it.base = base; delete it.isNew;
      if (it._v === v){ it._dirty = false; delete it._revive; }
    } else {                                   // otro equipo lo cambió antes: mezclar y reintentar
      const r = await C.fetchOne(it.id);
      if (r && r.rev === it.rev){              // nadie lo cambió y aun así no se guardó
        const e = new Error("UPDATE sin efecto en resguardos"); e.code = "SIN_PERMISO"; throw e;
      }
      if (!r) it.rev = null; else { const key = fileKey(it.fileName, it.size); absorbRemote(it, r); if (it.purged) await forgetPdf(it, key); }
      render();
    }
    await Store.put(it);
    if (it.rev && !it._dirty) return;
  }
  throw new Error("Demasiados cambios simultáneos en "+it.id);
}

// Devuelve el PDF original; si este equipo no lo tiene, lo baja una vez y lo guarda
async function ensurePdf(it){
  const local = await Store.getPdf(it.id);
  if (local) return local;
  if (!it.original_path || !window.Cloud || !cloud.user) return null;
  try{
    const buf = await window.Cloud.getPdf(it.original_path);
    await Store.putPdf(it.id, buf).catch(console.error);
    return buf;
  }catch(e){ console.error(e); return null; }
}

function startRealtime(){
  if (!window.Cloud || cloud.channel) return;
  const heard = new Map(); let t;
  try{
    cloud.channel = window.Cloud.subscribe((type, row)=>{
      if (type==="DELETE" || !row || !row.id) return;
      heard.set(row.id, Date.parse(row.actualizado));
      clearTimeout(t);
      t = setTimeout(()=>{                       // el eco de lo que subió este equipo se ignora
        const news = [...heard].some(([id, ts])=>{ const it = items.find(x=>x.id===id); return !it || Date.parse(it.rev) !== ts; });
        heard.clear();
        if (news) syncAll();
      }, 500);
    });
  }catch(e){ console.error(e); }
}
// Al volver la red o regresar a la app (iPhone congela la conexión en segundo plano)
let lastWake = 0;
async function wake(){
  if (!window.Cloud || Date.now()-lastWake < 4000) return;
  lastWake = Date.now();
  if (!cloud.user){ try{ cloud.user = await window.Cloud.user(); }catch(e){} updateCloudUI(); }
  if (cloud.user){ startRealtime(); syncAll(); }
}
document.addEventListener("visibilitychange", ()=>{ if(!document.hidden){ wake(); autoSyncOnLaunch(); } });
window.addEventListener("online", ()=>{ lastWake = 0; wake(); });
window.addEventListener("unhandledrejection", e=>{
  if (e.reason && e.reason.name==="QuotaExceededError") toast("Sin espacio en el equipo: no se guardó el último cambio");
});

const ready = (async function init(){
  if (!await Store.init()) toast("Este navegador bloquea el almacenamiento: nada se conservará al cerrar");
  await loadProfiles();
  await loadItems();
  await renderFolderBar();
  updateCloudUI();
  try{ if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); }catch(e){}
  autoSyncOnLaunch();
  cloudInit();
})();

/* ============================================================
   Service worker + aviso de actualización (campana en el encabezado)
============================================================ */
let swReg = null, pendingWorker = null, swRefreshing = false;
function showUpdate(worker){
  pendingWorker = worker;
  $("#btnBell").classList.add("has-update");
}
$("#btnBell").addEventListener("click", async ()=>{
  if (pendingWorker){
    toast("Actualizando…");
    pendingWorker.postMessage({ type:"SKIP_WAITING" });   // recarga vía controllerchange
    return;
  }
  if (swReg){
    toast("Buscando actualización…");
    try{ await swReg.update(); }catch(e){}
    setTimeout(()=>{ if(!pendingWorker) toast("Estás en la última versión"); }, 1200);
  } else {
    toast("Estás en la última versión");
  }
});
if ("serviceWorker" in navigator){
  let hadSW = !!navigator.serviceWorker.controller;     // la primera instalación no debe recargar la app
  navigator.serviceWorker.addEventListener("controllerchange", ()=>{
    if (!hadSW){ hadSW = true; return; }
    if (swRefreshing) return; swRefreshing = true; location.reload();
  });
  window.addEventListener("load", async ()=>{
    try{
      swReg = await navigator.serviceWorker.register("sw.js");
      if (swReg.waiting && navigator.serviceWorker.controller) showUpdate(swReg.waiting);
      swReg.addEventListener("updatefound", ()=>{
        const nw = swReg.installing; if(!nw) return;
        nw.addEventListener("statechange", ()=>{
          if (nw.state==="installed" && navigator.serviceWorker.controller) showUpdate(nw);
        });
      });
      document.addEventListener("visibilitychange", ()=>{ if(!document.hidden && swReg) swReg.update().catch(()=>{}); });
    }catch(e){ /* en vista previa puede no registrarse; es normal */ }
  });
}
})();
