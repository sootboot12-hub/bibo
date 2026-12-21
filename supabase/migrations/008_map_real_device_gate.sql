-- bibo.run — Tier 1 + Tier 3 Real-Device Anti-Bot Gate for World Map
-- Ensures ONLY server-verified real devices with real GPS fixes can spawn a Bibo
-- on the private Realtime channel (`bibo-world-map-v2`).
--
-- How it works:
--   1. `public.map_verified_devices` stores short-lived, server-issued spawn passes
--      created ONLY by the `verify-map-device` Edge Function (service_role).
--   2. The Edge Function verifies:
--        - Valid Supabase Auth JWT (Anonymous Auth or signed-in user)
--        - Cloudflare Turnstile human/browser challenge token
--        - Non-bot User-Agent & blocked cloud/datacenter ASN checks
--        - Per-IP (max 5) and per-/24-subnet (max 15) concurrent active Bibo caps
--        - Real GPS fix validation (accuracy <= 250m, no Null Island / fallback coords)
--        - Anti-teleport speed validation across heartbeats (auto-ban after 3 strikes)
--   3. `realtime.messages` RLS locks `bibo-world-map-v2` (`private: true`) so
--      Supabase Realtime itself rejects presence/broadcast writes from unverified clients.

-- ---------------------------------------------------------------------------
-- 1) Verified real-device spawn passes (service-role write only!)
-- ---------------------------------------------------------------------------
create table if not exists public.map_verified_devices (
  user_id uuid primary key references auth.users(id) on delete cascade,
  ip_hash text not null,
  subnet_hash text not null,
  ua_family text not null default 'unknown',
  last_lat double precision,
  last_lng double precision,
  last_accuracy double precision,
  last_fix_at timestamptz,
  speed_strikes integer not null default 0 check (speed_strikes >= 0),
  turnstile_verified_at timestamptz not null default now(),
  verified_until timestamptz not null,
  banned_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_map_verified_devices_ip_active
  on public.map_verified_devices(ip_hash, verified_until desc);

create index if not exists idx_map_verified_devices_subnet_active
  on public.map_verified_devices(subnet_hash, verified_until desc);

create index if not exists idx_map_verified_devices_until
  on public.map_verified_devices(verified_until desc);

-- ---------------------------------------------------------------------------
-- 2) Private rejection / bot audit log (service-role only)
-- ---------------------------------------------------------------------------
create table if not exists public.map_device_rejections (
  id bigint generated always as identity primary key,
  user_id uuid,
  ip_hash text not null,
  reason text not null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_map_device_rejections_ip_time
  on public.map_device_rejections(ip_hash, created_at desc);

alter table public.map_verified_devices enable row level security;
alter table public.map_device_rejections enable row level security;

-- Clients may inspect ONLY their own verification status; NEVER write directly.
drop policy if exists "map_verified_devices_self_read" on public.map_verified_devices;
create policy "map_verified_devices_self_read"
  on public.map_verified_devices
  for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "map_verified_devices_service_all" on public.map_verified_devices;
create policy "map_verified_devices_service_all"
  on public.map_verified_devices
  for all
  to service_role
  using (true)
  with check (true);

drop policy if exists "map_device_rejections_service_only" on public.map_device_rejections;
create policy "map_device_rejections_service_only"
  on public.map_device_rejections
  for all
  to service_role
  using (true)
  with check (true);

-- ---------------------------------------------------------------------------
-- 3) Helper: Is this authenticated user currently a verified real device?
-- ---------------------------------------------------------------------------
create or replace function public.is_verified_map_device(p_uid uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.map_verified_devices d
    where d.user_id = p_uid
      and d.verified_until > now()
      and (d.banned_until is null or d.banned_until <= now())
      and d.last_lat is not null
      and d.last_lng is not null
  );
$$;

revoke all on function public.is_verified_map_device(uuid) from public;
grant execute on function public.is_verified_map_device(uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 4) Supabase Realtime Private Channel RLS for `bibo-world-map-v2`
-- ---------------------------------------------------------------------------
-- Any authenticated client may view the map (`SELECT`), while ONLY server-verified
-- real devices with a valid GPS fix may spawn a Bibo or broadcast (`INSERT`).
drop policy if exists "bibo_world_map_v2_read" on realtime.messages;
create policy "bibo_world_map_v2_read"
  on realtime.messages
  for select
  to authenticated
  using (
    realtime.topic() = 'bibo-world-map-v2'
  );

drop policy if exists "bibo_world_map_v2_write" on realtime.messages;
create policy "bibo_world_map_v2_write"
  on realtime.messages
  for insert
  to authenticated
  with check (
    realtime.topic() = 'bibo-world-map-v2'
    and public.is_verified_map_device(auth.uid())
  );
