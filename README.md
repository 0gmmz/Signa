# Firma de resguardos — PWA (v8)

Firma resguardos en PDF con el dedo o pluma en Android, iPhone y iPad, sin imprimir.
Funciona sin conexión y, con sesión iniciada, sincroniza entre equipos con Supabase.

## Archivos

| Archivo | Qué hace |
|---|---|
| `index.html` | Pantallas y estilos |
| `app.js` | Lista, hoja de firma, exportación y sincronización |
| `datos.js` | Almacenamiento local, firmas como trazos y mezcla de cambios |
| `supabase-sync.js` | Acceso a Supabase (sesión, tabla, PDFs) |
| `sw.js` | Uso sin conexión y "Compartir → Resguardos" |
| `supabase/permisos-equipo.sql` | Permisos para que las cuentas compartan todo (solo si la app avisa que falta permiso) |
| `lib/` | pdf.js 3.11.174, pdf-lib 1.17.1 y supabase-js 2.121.0 (copias propias, versión fija) |

Sube **toda la carpeta**, incluida `lib/`. Si falta un archivo de la lista de `sw.js`, los equipos se quedan en la versión anterior.

## Pasar de v7 a v8

1. En cada equipo con v7: menú ⋯ (en v8, el círculo de tu cuenta) → **Exportar respaldo**.
2. Prueba v8 en una dirección de vista previa de Cloudflare con **"Usar solo en este dispositivo"**. La vista previa usa la **misma base de datos** que producción, así que no inicies sesión ahí hasta estar conforme.
3. Publica y actualiza **todos los equipos el mismo día** con la campana. La v7 no sabe leer las firmas nuevas (trazos) y puede revivir borrados.
4. Abre cada equipo con conexión y toca el círculo de tu cuenta: debe decir "Todo sincronizado".

No requiere cambios en la base de datos. Usa la tabla `resguardos` y los buckets `originales` y `firmados` de v7.

**Volver a v7:** es posible, pero no mostrará las firmas hechas en v8 y tendrá que bajar los PDFs de la nube. Usa los respaldos del paso 1.

## Cómo sincroniza

- Solo sube lo que cambió. Antes de guardar comprueba que nadie más haya modificado la fila; si cambió, mezcla y reintenta.
- Dos personas pueden firmar el mismo resguardo sin conexión: se conservan ambas firmas.
- El mismo PDF (nombre y contenido) recibe el mismo identificador en todos los equipos.
- "Borrar definitivo" quita los PDFs y deja una marca `(borrado)` en la tabla. **No borres esas filas a mano.**

## Si un equipo no sincroniza (punto rojo)

Toca el círculo de la cuenta: dice qué resguardo falló, el motivo y el detalle técnico.
Si dice "La nube no dio permiso a esta cuenta", ejecuta `supabase/permisos-equipo.sql` en Supabase → SQL Editor.

## Traer PDFs de OneDrive

- **Teléfono y tablet:** el botón de la nube abre el selector de archivos. Entra a tu carpeta de OneDrive y elige todos: la app solo toma los nuevos y omite los `-Firmados.pdf`. Android no permite enlazar la carpeta de forma permanente.
- **PC con OneDrive instalado (Chrome o Edge):** el botón Carpeta la enlaza una vez y se revisa sola al abrir la app. Con sesión iniciada, lo que traiga la PC llega a los demás equipos.

## Publicar cambios

Edita los archivos y sube el número de `CACHE` en `sw.js` (`resguardos-v9`, etc.).

## Seguridad

- En Supabase, desactiva el registro de usuarios nuevos: las reglas dan acceso a cualquier cuenta con sesión.
- Nunca pongas la llave `service_role` en estos archivos.
