-- ============================================================================
-- RomiRaw • Esquema completo de Backend en Supabase
-- Ejecutar completo en: Supabase Dashboard → SQL Editor → New query → Run
-- Es idempotente: puedes ejecutarlo más de una vez sin errores.
-- ============================================================================

create extension if not exists pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. PERFILES DE USUARIO (sincronizados con auth.users)
-- ----------------------------------------------------------------------------
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text unique not null,
  full_name text not null default 'Usuario RomiRaw',
  phone text default '',
  avatar_url text,
  updated_at timestamptz not null default now()
);

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, full_name)
  values (
    new.id,
    lower(new.email),
    coalesce(nullif(trim(new.raw_user_meta_data ->> 'full_name'), ''), split_part(new.email, '@', 1))
  )
  on conflict (id) do update
    set email = excluded.email;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute procedure public.handle_new_user();

-- ----------------------------------------------------------------------------
-- 2. CHATS / PROYECTOS Y MIEMBROS
-- ----------------------------------------------------------------------------
create table if not exists public.chats (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  initials text not null default 'RR',
  color text not null default 'from-sky-500 to-blue-700',
  created_by uuid not null references auth.users(id) on delete cascade,
  last_message_text text default '',
  last_message_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create table if not exists public.chat_members (
  chat_id uuid not null references public.chats(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'member' check (role in ('owner', 'member')),
  pinned boolean not null default false,
  joined_at timestamptz not null default now(),
  primary key (chat_id, user_id)
);

-- ----------------------------------------------------------------------------
-- 3. CARPETAS DE LA BÓVEDA
-- ----------------------------------------------------------------------------
create table if not exists public.folders (
  id uuid primary key default gen_random_uuid(),
  chat_id uuid not null references public.chats(id) on delete cascade,
  name text not null,
  is_system boolean not null default false,
  created_at timestamptz not null default now()
);

-- ----------------------------------------------------------------------------
-- 4. ARCHIVOS RAW (metadatos; el binario original vive en Storage sin compresión)
-- ----------------------------------------------------------------------------
create table if not exists public.files (
  id uuid primary key default gen_random_uuid(),
  chat_id uuid not null references public.chats(id) on delete cascade,
  folder_id uuid references public.folders(id) on delete set null,
  uploaded_by uuid not null references auth.users(id) on delete cascade,
  name text not null,
  ext text not null default 'FILE',
  file_type text not null default 'doc',
  mime_type text default 'application/octet-stream',
  size_bytes bigint not null default 0,
  storage_path text not null,
  has_unread_comments boolean not null default false,
  created_at timestamptz not null default now()
);

-- ----------------------------------------------------------------------------
-- 5. MENSAJES
-- ----------------------------------------------------------------------------
create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  chat_id uuid not null references public.chats(id) on delete cascade,
  sender_id uuid not null references auth.users(id) on delete cascade,
  sender_name text not null default 'Usuario',
  text text not null default '',
  file_id uuid references public.files(id) on delete set null,
  reply_to_id uuid references public.messages(id) on delete set null,
  reactions jsonb not null default '{}'::jsonb,
  edited boolean not null default false,
  created_at timestamptz not null default now()
);

-- ----------------------------------------------------------------------------
-- 6. COMENTARIOS SOBRE ARCHIVOS
-- ----------------------------------------------------------------------------
create table if not exists public.file_comments (
  id uuid primary key default gen_random_uuid(),
  file_id uuid not null references public.files(id) on delete cascade,
  chat_id uuid not null references public.chats(id) on delete cascade,
  author_id uuid not null references auth.users(id) on delete cascade,
  author_name text not null default 'Usuario',
  text text not null,
  created_at timestamptz not null default now()
);

-- Índices para consultas rápidas
create index if not exists idx_chat_members_user on public.chat_members(user_id);
create index if not exists idx_folders_chat on public.folders(chat_id);
create index if not exists idx_files_chat on public.files(chat_id, created_at desc);
create index if not exists idx_messages_chat on public.messages(chat_id, created_at asc);
create index if not exists idx_comments_file on public.file_comments(file_id, created_at asc);

-- ----------------------------------------------------------------------------
-- 7. FUNCIONES AUXILIARES (SECURITY DEFINER evita recursión RLS)
-- ----------------------------------------------------------------------------
create or replace function public.is_chat_member(p_chat_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.chat_members
    where chat_id = p_chat_id
      and user_id = auth.uid()
  );
$$;

create or replace function public.create_chat_with_member(
  p_name text,
  p_initials text default 'RR',
  p_color text default 'from-sky-500 to-blue-700',
  p_member_emails text[] default array[]::text[]
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_chat_id uuid;
  v_uid uuid := auth.uid();
  v_email text;
  v_member_id uuid;
begin
  if v_uid is null then
    raise exception 'Debes iniciar sesión';
  end if;

  insert into public.chats (name, initials, color, created_by)
  values (trim(p_name), upper(left(coalesce(nullif(trim(p_initials), ''), 'RR'), 2)), p_color, v_uid)
  returning id into v_chat_id;

  insert into public.chat_members (chat_id, user_id, role, pinned)
  values (v_chat_id, v_uid, 'owner', false);

  insert into public.folders (chat_id, name, is_system)
  values (v_chat_id, 'General', true);

  if p_member_emails is not null then
    foreach v_email in array p_member_emails loop
      select id into v_member_id
      from public.profiles
      where lower(email) = lower(trim(v_email))
      limit 1;

      if v_member_id is not null and v_member_id <> v_uid then
        insert into public.chat_members (chat_id, user_id, role, pinned)
        values (v_chat_id, v_member_id, 'member', false)
        on conflict (chat_id, user_id) do nothing;
      end if;
    end loop;
  end if;

  return v_chat_id;
end;
$$;

create or replace function public.add_chat_member_by_email(
  p_chat_id uuid,
  p_email text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_member record;
begin
  if not public.is_chat_member(p_chat_id) then
    raise exception 'No perteneces a este chat';
  end if;

  select id, email, full_name into v_member
  from public.profiles
  where lower(email) = lower(trim(p_email))
  limit 1;

  if v_member.id is null then
    return jsonb_build_object('ok', false, 'error', 'No se encontró una cuenta RomiRaw con ese correo.');
  end if;

  insert into public.chat_members (chat_id, user_id, role)
  values (p_chat_id, v_member.id, 'member')
  on conflict (chat_id, user_id) do nothing;

  return jsonb_build_object('ok', true, 'id', v_member.id, 'email', v_member.email, 'full_name', v_member.full_name);
end;
$$;

create or replace function public.get_chat_members(p_chat_id uuid)
returns table (
  user_id uuid,
  email text,
  full_name text,
  role text
)
language sql
stable
security definer
set search_path = public
as $$
  select p.id, p.email, p.full_name, cm.role
  from public.chat_members cm
  join public.profiles p on p.id = cm.user_id
  where cm.chat_id = p_chat_id
    and public.is_chat_member(p_chat_id)
  order by cm.role desc, p.full_name asc;
$$;

-- Actualizar último mensaje en chats automáticamente
create or replace function public.touch_chat_last_message()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.chats
  set last_message_text = case
      when new.text <> '' then new.text
      when new.file_id is not null then '📎 Archivo RAW'
      else ''
    end,
    last_message_at = new.created_at
  where id = new.chat_id;
  return new;
end;
$$;

drop trigger if exists on_message_inserted on public.messages;
create trigger on_message_inserted
  after insert on public.messages
  for each row execute procedure public.touch_chat_last_message();

-- ----------------------------------------------------------------------------
-- 8. ROW LEVEL SECURITY (RLS)
-- ----------------------------------------------------------------------------
alter table public.profiles enable row level security;
alter table public.chats enable row level security;
alter table public.chat_members enable row level security;
alter table public.folders enable row level security;
alter table public.files enable row level security;
alter table public.messages enable row level security;
alter table public.file_comments enable row level security;

-- Profiles
drop policy if exists "profiles_select_auth" on public.profiles;
create policy "profiles_select_auth" on public.profiles
  for select to authenticated using (true);

drop policy if exists "profiles_update_own" on public.profiles;
create policy "profiles_update_own" on public.profiles
  for update to authenticated using (auth.uid() = id) with check (auth.uid() = id);

drop policy if exists "profiles_insert_own" on public.profiles;
create policy "profiles_insert_own" on public.profiles
  for insert to authenticated with check (auth.uid() = id);

-- Chats
drop policy if exists "chats_select_member" on public.chats;
create policy "chats_select_member" on public.chats
  for select to authenticated using (public.is_chat_member(id));

drop policy if exists "chats_insert_auth" on public.chats;
create policy "chats_insert_auth" on public.chats
  for insert to authenticated with check (auth.uid() = created_by);

drop policy if exists "chats_update_member" on public.chats;
create policy "chats_update_member" on public.chats
  for update to authenticated using (public.is_chat_member(id));

drop policy if exists "chats_delete_owner" on public.chats;
create policy "chats_delete_owner" on public.chats
  for delete to authenticated using (auth.uid() = created_by);

-- Chat Members
drop policy if exists "chat_members_select" on public.chat_members;
create policy "chat_members_select" on public.chat_members
  for select to authenticated using (user_id = auth.uid() or public.is_chat_member(chat_id));

drop policy if exists "chat_members_update_own" on public.chat_members;
create policy "chat_members_update_own" on public.chat_members
  for update to authenticated using (user_id = auth.uid());

drop policy if exists "chat_members_delete_own_or_owner" on public.chat_members;
create policy "chat_members_delete_own_or_owner" on public.chat_members
  for delete to authenticated using (
    user_id = auth.uid()
    or exists (select 1 from public.chats c where c.id = chat_id and c.created_by = auth.uid())
  );

-- Folders
drop policy if exists "folders_all_member" on public.folders;
create policy "folders_all_member" on public.folders
  for all to authenticated
  using (public.is_chat_member(chat_id))
  with check (public.is_chat_member(chat_id));

-- Files
drop policy if exists "files_all_member" on public.files;
create policy "files_all_member" on public.files
  for all to authenticated
  using (public.is_chat_member(chat_id))
  with check (public.is_chat_member(chat_id));

-- Messages
drop policy if exists "messages_all_member" on public.messages;
create policy "messages_all_member" on public.messages
  for all to authenticated
  using (public.is_chat_member(chat_id))
  with check (public.is_chat_member(chat_id));

-- File Comments
drop policy if exists "file_comments_all_member" on public.file_comments;
create policy "file_comments_all_member" on public.file_comments
  for all to authenticated
  using (public.is_chat_member(chat_id))
  with check (public.is_chat_member(chat_id));

-- ----------------------------------------------------------------------------
-- 9. BUCKET PRIVADO DE ARCHIVOS RAW EN SUPABASE STORAGE (SIN COMPRESIÓN)
-- ----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit)
values ('romiraw-files', 'romiraw-files', false, 52428800)
on conflict (id) do update
  set public = false,
      file_size_limit = 52428800;

drop policy if exists "romiraw_storage_select" on storage.objects;
create policy "romiraw_storage_select" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'romiraw-files'
    and (storage.foldername(name))[1] ~* '^[0-9a-f-]{36}$'
    and public.is_chat_member(((storage.foldername(name))[1])::uuid)
  );

drop policy if exists "romiraw_storage_insert" on storage.objects;
create policy "romiraw_storage_insert" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'romiraw-files'
    and (storage.foldername(name))[1] ~* '^[0-9a-f-]{36}$'
    and public.is_chat_member(((storage.foldername(name))[1])::uuid)
  );

drop policy if exists "romiraw_storage_delete" on storage.objects;
create policy "romiraw_storage_delete" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'romiraw-files'
    and (storage.foldername(name))[1] ~* '^[0-9a-f-]{36}$'
    and public.is_chat_member(((storage.foldername(name))[1])::uuid)
  );

-- ----------------------------------------------------------------------------
-- 10. REALTIME (sincronización instantánea entre móvil y computadora)
-- ----------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['chats', 'chat_members', 'folders', 'files', 'messages', 'file_comments'] loop
    begin
      execute format('alter publication supabase_realtime add table public.%I', t);
    exception when duplicate_object then
      null;
    end;
  end loop;
end $$;

-- ----------------------------------------------------------------------------
-- 11. PERMISOS EXPLÍCITOS PARA LA API (Data API / PostgREST)
-- ----------------------------------------------------------------------------
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on table
  public.profiles,
  public.chats,
  public.chat_members,
  public.folders,
  public.files,
  public.messages,
  public.file_comments
to authenticated;
grant execute on function
  public.is_chat_member(uuid),
  public.create_chat_with_member(text, text, text, text[]),
  public.add_chat_member_by_email(uuid, text),
  public.get_chat_members(uuid)
to authenticated;
