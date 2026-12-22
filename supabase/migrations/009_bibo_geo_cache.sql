-- bibo.run — Shared Geo-Cache for 5 km Highest Peaks & Pedestrian Routes
-- Allows instant Postgres PK lookups raced in parallel against AWS S3 Terrarium /
-- FOSSGIS Valhalla / OSRM Foot so repeat visitors in an area get sub-second results
-- without hitting distant routing servers or re-downloading elevation PNG tiles.

create table if not exists public.bibo_geo_cache (
  cache_key text primary key,
  kind text not null check (kind in ('peak', 'route')),
  payload jsonb not null,
  updated_at timestamptz not null default now()
);

create index if not exists idx_bibo_geo_cache_kind_updated
  on public.bibo_geo_cache (kind, updated_at desc);

alter table public.bibo_geo_cache enable row level security;

drop policy if exists "bibo_geo_cache_public_read" on public.bibo_geo_cache;
create policy "bibo_geo_cache_public_read"
  on public.bibo_geo_cache
  for select
  to anon, authenticated
  using (true);

-- Validated upsert RPC (blocks arbitrary writes, oversized payloads, and hot-key churn)
create or replace function public.bibo_put_geo_cache(
  p_key text,
  p_kind text,
  p_payload jsonb
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_existing timestamptz;
begin
  if p_kind not in ('peak', 'route') then
    return false;
  end if;
  if p_key is null or length(p_key) > 64 then
    return false;
  end if;
  if p_key !~ '^(p[0-9]+|r):-?[0-9]+,-?[0-9]+(:-?[0-9]+,-?[0-9]+)?$' then
    return false;
  end if;
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    return false;
  end if;
  if octet_length(p_payload::text) > 12288 then
    return false;
  end if;

  select updated_at into v_existing
  from public.bibo_geo_cache
  where cache_key = p_key;

  -- Skip redundant overwrites for fresh entries (< 6 hours old)
  if v_existing is not null and v_existing > now() - interval '6 hours' then
    return false;
  end if;

  insert into public.bibo_geo_cache (cache_key, kind, payload, updated_at)
  values (p_key, p_kind, p_payload, now())
  on conflict (cache_key) do update
    set kind = excluded.kind,
        payload = excluded.payload,
        updated_at = now();

  return true;
end;
$$;

revoke all on function public.bibo_put_geo_cache(text, text, jsonb) from public;
grant execute on function public.bibo_put_geo_cache(text, text, jsonb) to anon, authenticated;
