/* ============================================================
   supabase-sync.js (v8) — acceso a Supabase: sesión, tabla y PDFs.
   Aquí NO se decide quién gana un conflicto: eso vive en datos.js/app.js.
   La llave "anon" es pública y segura solo junto con RLS y con el registro
   de usuarios nuevos desactivado. La "service_role" jamás se pone aquí.
============================================================ */
(function(){
"use strict";
if (!window.supabase || !window.supabase.createClient){ window.Cloud = null; return; }

const SUPABASE_URL      = "https://moiartcxprcogqcavbik.supabase.co";
const SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im1vaWFydGN4cHJjb2dxY2F2YmlrIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODI0MzUwNTcsImV4cCI6MjA5ODAxMTA1N30.FOPsta7-yZRLr3QQ0k8arzshagj-7H3zZLpt0dR-X2U";

const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: true, autoRefreshToken: true }
});

/* ---------- Sesión ---------- */
async function signIn(email, password){
  const { data, error } = await sb.auth.signInWithPassword({ email, password });
  if (error) throw error;
  return data.user;
}
async function signOut(){ await sb.auth.signOut(); }
// getSession lee la sesión guardada: funciona también si se abre sin conexión
async function user(){
  const { data } = await sb.auth.getSession();
  return data && data.session ? data.session.user : null;
}
// setTimeout: llamar a Supabase dentro de este callback puede bloquear la sesión
function onAuthChange(cb){
  sb.auth.onAuthStateChange((_e, session)=> setTimeout(()=> cb(session ? session.user : null), 0));
}

/* ---------- PDFs en Storage ---------- */
// El PDF original nunca cambia (el id sale de su contenido). Si ya está en la nube,
// lo haya subido quien lo haya subido, sirve tal cual: no se pide permiso de sobrescribir.
async function uploadOriginal(id, buf){
  const path = id + ".pdf";
  const { error } = await sb.storage.from("originales")
    .upload(path, new Blob([buf], { type:"application/pdf" }), { upsert:false, contentType:"application/pdf" });
  if (error && !(String(error.statusCode) === "409" || /already exists|duplicate/i.test(error.message + " " + error.error))) throw error;
  return path;
}
async function getPdf(path){
  const { data, error } = await sb.storage.from("originales").download(path);
  if (error) throw error;
  return await data.arrayBuffer();
}
async function removeFiles(item){
  for (const [bucket, path] of [["originales", item.original_path], ["firmados", item.firmado_path]]){
    if (!path) continue;
    const { error } = await sb.storage.from(bucket).remove([path]);
    if (error) throw error;
  }
}

/* ---------- Filas ---------- */
const iso = t => t ? new Date(t).toISOString() : null;
const ms  = t => t ? Date.parse(t) : null;
function itemToRow(it){
  // Borrado definitivo: la fila queda como marca para que ningún equipo la reviva
  const firmas = it.purged ? { _borrado: it.purged } : (it.signatures || {});
  return {
    id: it.id, nombre: it.purged ? "(borrado)" : it.name, archivo: it.purged ? "(borrado)" : it.fileName,
    estatus: it.purged ? "eliminado" : it.status, firmas_req: it.firmasReq || 3, firmas,
    size: it.size || null, pages: it.pages || null,
    original_path: it.original_path || null, firmado_path: it.firmado_path || null,
    creado: iso(it.createdAt), firmado_en: iso(it.signedAt), exportado_en: iso(it.exportedAt),
    actualizado: new Date().toISOString(),
  };
}
function rowToItem(r){
  const f = r.firmas || {}, purged = f._borrado || null;
  return {
    id: r.id, name: r.nombre || "", fileName: r.archivo || "", status: r.estatus, firmasReq: r.firmas_req || 3,
    signatures: purged ? {} : f, purged, size: r.size, pages: r.pages,
    original_path: r.original_path, firmado_path: r.firmado_path,
    createdAt: ms(r.creado) || Date.now(), signedAt: ms(r.firmado_en), exportedAt: ms(r.exportado_en),
    rev: r.actualizado,
  };
}

// Cambios desde "since", por páginas (el servidor corta en 1000 filas)
async function pull(since){
  const out = [], N = 500;
  for (let from = 0;; from += N){
    let q = sb.from("resguardos").select("*")
      .order("actualizado", { ascending:true }).order("id", { ascending:true }).range(from, from+N-1);
    if (since) q = q.gt("actualizado", since);
    const { data, error } = await q;
    if (error) throw error;
    out.push(...data.map(rowToItem));
    if (data.length < N) return out;
  }
}
async function fetchOne(id){
  const { data, error } = await sb.from("resguardos").select("*").eq("id", id).maybeSingle();
  if (error) throw error;
  return data ? rowToItem(data) : null;
}
// Guarda SOLO si nadie cambió la fila desde item.rev.
// Devuelve la nueva revisión, o null si hay que mezclar primero.
async function save(item){
  const row = itemToRow(item);
  if (!item.rev){
    const { data, error } = await sb.from("resguardos").insert(row).select("actualizado").single();
    if (error){ if (error.code === "23505") return null; throw error; }
    return data.actualizado;
  }
  const { data, error } = await sb.from("resguardos").update(row)
    .eq("id", item.id).eq("actualizado", item.rev).select("actualizado");
  if (error) throw error;
  return data.length ? data[0].actualizado : null;
}

/* ---------- Tiempo real ---------- */
function subscribe(onChange){
  return sb.channel("rt-resguardos")
    .on("postgres_changes", { event:"*", schema:"public", table:"resguardos" },
        p => onChange(p.eventType, p.eventType === "DELETE" ? p.old : p.new))
    .subscribe();
}

window.Cloud = { signIn, signOut, user, onAuthChange, uploadOriginal, getPdf, removeFiles,
                 pull, fetchOne, save, subscribe };
})();
