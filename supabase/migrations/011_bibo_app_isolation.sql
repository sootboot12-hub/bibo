-- ============================================================================
-- bibo.run — Cross-App Auth Isolation (Reject tunl.ac JWTs on bibo.run)
-- Ensures tunl.ac accounts (`app_metadata.app = 'tunl'` or `*@u.tunl.ac`)
-- cannot use their JWTs against bibo.run auth-gated tables or Realtime rooms
-- inside the shared Supabase project.
-- ============================================================================

create or replace function public.is_bibo_user()
returns boolean
language sql
stable
as $$
  select auth.uid() is not null
     and coalesce(auth.jwt() -> 'app_metadata' ->> 'app', '') <> 'tunl'
     and lower(coalesce(auth.jwt() ->> 'email', '')) not like '%@u.tunl.ac';
$$;

revoke all on function public.is_bibo_user() from public;
grant execute on function public.is_bibo_user() to anon, authenticated, service_role;

-- Harden map_verified_devices self-read policy
drop policy if exists "map_verified_devices_self_read" on public.map_verified_devices;
create policy "map_verified_devices_self_read"
  on public.map_verified_devices
  for select
  to authenticated
  using (
    public.is_bibo_user()
    and auth.uid() = user_id
  );

-- Harden Solana purchases self-read policy (if table exists)
do $$
begin
  if to_regclass('public.bibo_sol_purchases') is not null then
    drop policy if exists "bibo_sol_purchases_read_own" on public.bibo_sol_purchases;
    create policy "bibo_sol_purchases_read_own"
      on public.bibo_sol_purchases
      for select
      to authenticated
      using (
        public.is_bibo_user()
        and auth.uid() = buyer_user_id
      );
  end if;
end $$;

-- Harden Realtime private world-map channel RLS
drop policy if exists "bibo_world_map_v2_read" on realtime.messages;
create policy "bibo_world_map_v2_read"
  on realtime.messages
  for select
  to authenticated
  using (
    realtime.topic() = 'bibo-world-map-v2'
    and public.is_bibo_user()
  );

drop policy if exists "bibo_world_map_v2_write" on realtime.messages;
create policy "bibo_world_map_v2_write"
  on realtime.messages
  for insert
  to authenticated
  with check (
    realtime.topic() = 'bibo-world-map-v2'
    and public.is_bibo_user()
    and public.is_verified_map_device(auth.uid())
  );
