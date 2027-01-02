-- ============================================================
-- Permisos del equipo: todas las cuentas con sesión ven, firman,
-- suben y borran los mismos resguardos, sin importar quién los cargó.
--
-- Solo hace falta si la app muestra "La nube no dio permiso a esta cuenta".
-- Dónde: Supabase → SQL Editor → pegar todo → Run. Se puede repetir.
-- No borra datos ni las reglas que ya existen: solo agrega las que falten.
--
-- IMPORTANTE: da acceso a CUALQUIER cuenta con sesión. Mantén desactivado
-- el registro de usuarios nuevos (Authentication → Sign In / Providers).
-- ============================================================
begin;

-- Tabla de resguardos
alter table public.resguardos enable row level security;
grant select, insert, update, delete on public.resguardos to authenticated;

drop policy if exists equipo_resguardos_todo on public.resguardos;
create policy equipo_resguardos_todo on public.resguardos
  for all to authenticated
  using ((select auth.uid()) is not null)
  with check ((select auth.uid()) is not null);

-- PDFs (buckets "originales" y "firmados")
drop policy if exists equipo_pdfs_ver     on storage.objects;
drop policy if exists equipo_pdfs_subir   on storage.objects;
drop policy if exists equipo_pdfs_cambiar on storage.objects;
drop policy if exists equipo_pdfs_borrar  on storage.objects;
create policy equipo_pdfs_ver on storage.objects
  for select to authenticated using (bucket_id in ('originales','firmados'));
create policy equipo_pdfs_subir on storage.objects
  for insert to authenticated with check (bucket_id in ('originales','firmados'));
create policy equipo_pdfs_cambiar on storage.objects
  for update to authenticated using (bucket_id in ('originales','firmados'))
  with check (bucket_id in ('originales','firmados'));
create policy equipo_pdfs_borrar on storage.objects
  for delete to authenticated using (bucket_id in ('originales','firmados'));

-- Avisos en tiempo real entre equipos
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables
       where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'resguardos') then
    alter publication supabase_realtime add table public.resguardos;
  end if;
end $$;

commit;

-- Resultado: la lista de reglas que quedaron activas
select schemaname, tablename, policyname, cmd, roles
from pg_policies
where (schemaname = 'public' and tablename = 'resguardos')
   or (schemaname = 'storage' and tablename = 'objects')
order by schemaname, cmd, policyname;
