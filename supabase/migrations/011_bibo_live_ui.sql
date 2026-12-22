-- bibo.run — Realtime Server-Driven UI Config (Theme, Map Style, Banner, Labels, Toggles, Radius)
-- Publicly readable & pushed instantly over Supabase Realtime (postgres_changes),
-- while writes require a valid admin passphrase verified against a salted SHA-256 hash
-- stored in private `bibo_admin_secrets` (RLS locked to service_role only).

create extension if not exists pgcrypto;

create table if not exists public.bibo_admin_secrets (
  secret_name text primary key,
  pass_salt text not null,
  pass_hash text not null,
  updated_at timestamptz not null default now()
);

alter table public.bibo_admin_secrets enable row level security;

drop policy if exists "bibo_admin_secrets_service_only" on public.bibo_admin_secrets;
create policy "bibo_admin_secrets_service_only"
  on public.bibo_admin_secrets
  for all
  to service_role
  using (true)
  with check (true);

create table if not exists public.bibo_ui_config (
  id text primary key default 'default',
  config jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.bibo_ui_config enable row level security;

drop policy if exists "bibo_ui_config_public_read" on public.bibo_ui_config;
create policy "bibo_ui_config_public_read"
  on public.bibo_ui_config
  for select
  to anon, authenticated
  using (true);

-- Seed default UI config row if absent
insert into public.bibo_ui_config (id, config, updated_at)
values (
  'default',
  jsonb_build_object(
    'theme', jsonb_build_object(
      'paper', '#f4eee2',
      'ink', '#141914',
      'gold', '#f4b400',
      'blaze', '#ff4d1a',
      'pine', '#1f6e43',
      'muted', '#5a605a',
      'radiusPx', 3,
      'shadowPx', 5
    ),
    'mapStyle', 'liberty',
    'peakRadiusKm', 5,
    'labels', jsonb_build_object(
      'findPeak', 'FIND PEAK',
      'findPeakSub', 'HIGHEST IN 5 KM',
      'friends', 'FRIENDS',
      'share', 'SHARE'
    ),
    'toggles', jsonb_build_object(
      'showSearch', true,
      'showFriends', true,
      'showShare', true,
      'showInstall', true,
      'showAvatarDock', true,
      'showVersion', true
    ),
    'banner', jsonb_build_object(
      'enabled', false,
      'text', '',
      'tone', 'gold',
      'url', ''
    ),
    'customCss', ''
  ),
  now()
)
on conflict (id) do nothing;

-- Add bibo_ui_config to Supabase Realtime publication so every connected phone updates live
do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'bibo_ui_config'
  ) then
    alter publication supabase_realtime add table public.bibo_ui_config;
  end if;
end $$;

-- Validated passphrase-protected RPC for live UI updates from admin.html
create or replace function public.bibo_update_ui_config(
  p_passphrase text,
  p_config jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_sec record;
  v_computed text;
  v_css text;
begin
  if p_passphrase is null or length(p_passphrase) < 6 then
    return jsonb_build_object('ok', false, 'error', 'Invalid admin key');
  end if;

  select pass_salt, pass_hash into v_sec
  from public.bibo_admin_secrets
  where secret_name = 'ui_admin';

  if not found then
    return jsonb_build_object('ok', false, 'error', 'Admin key not configured');
  end if;

  v_computed := encode(digest(v_sec.pass_salt || ':' || p_passphrase, 'sha256'), 'hex');
  if v_computed <> v_sec.pass_hash then
    return jsonb_build_object('ok', false, 'error', 'Wrong admin key');
  end if;

  if p_config is null or jsonb_typeof(p_config) <> 'object' then
    return jsonb_build_object('ok', false, 'error', 'Config must be a JSON object');
  end if;
  if octet_length(p_config::text) > 16384 then
    return jsonb_build_object('ok', false, 'error', 'Config too large (max 16 KB)');
  end if;

  v_css := coalesce(p_config->>'customCss', '');
  if v_css ~* '(url\s*\(|@import|expression\s*\(|javascript:|</style)' then
    return jsonb_build_object('ok', false, 'error', 'Unsafe pattern blocked in customCss');
  end if;

  insert into public.bibo_ui_config (id, config, updated_at)
  values ('default', p_config, now())
  on conflict (id) do update
    set config = excluded.config,
        updated_at = now();

  return jsonb_build_object(
    'ok', true,
    'updated_at', now()
  );
end;
$$;

revoke all on function public.bibo_update_ui_config(text, jsonb) from public;
grant execute on function public.bibo_update_ui_config(text, jsonb) to anon, authenticated;
