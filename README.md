# RomiRaw • Mensajería y Bóveda Sin Compresión

App web **PWA** instalable (móvil y computadora) + **APK nativo de Android** + backend en la nube con **Supabase** (Auth, PostgreSQL, Storage RAW sin compresión y Realtime).

## Archivos incluidos
- `index.html` — Aplicación principal (modo híbrido: Local IndexedDB + Nube Supabase).
- `config.js` — Configuración pública opcional de Supabase (`url` y `anonKey`).
- `supabase-cloud.js` — Cliente Supabase (Auth, CRUD, Storage privado con URLs firmadas, Realtime).
- `supabase-schema.sql` — Esquema completo de base de datos, RLS, funciones RPC, bucket `romiraw-files` (50 MB, sin compresión) y publicación Realtime.
- `manifest.webmanifest`, `sw.js`, `icons/` — Soporte PWA instalable y offline.
- `releases/RomiRaw-Android.apk` — Instalador firmado para Android 7.0 a 15 (v2.0.0).

## Activar el backend en la nube (Supabase) — 2 minutos
1. Crea un proyecto gratuito en https://supabase.com.
2. Ve a **SQL Editor → New query**, pega el contenido de [`supabase-schema.sql`](./supabase-schema.sql) y pulsa **Run**.
3. Ve a **Project Settings → API** y copia:
   - **Project URL** (`https://xxxxx.supabase.co`)
   - **anon / publishable key** (¡nunca uses `service_role`!)
4. Abre **RomiRaw**, pulsa **Conectar Nube** (abajo a la izquierda o en **Ajustes → Nube y Mensajería**), pega esos datos y crea tu cuenta.
   - *(Opcional)* Si quieres que todos tus dispositivos ya tengan el proyecto precargado, pega la URL y la clave pública en [`config.js`](./config.js) y haz commit.

## Instalar en tus dispositivos
- **Android (APK):** instala `releases/RomiRaw-Android.apk`.
- **Android / PC / Mac / Linux (PWA):** abre la URL de GitHub Pages en Chrome/Edge y pulsa **Instalar RomiRaw**.
- **iPhone / iPad (Safari):** abre la URL → **Compartir → Añadir a pantalla de inicio**.
