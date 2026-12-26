-- bibo.run — Verified Summits, Digital Summit Register, First Ascent / Peak Crown & Passport
-- Stores server-verified peak check-ins, guestbook notes + optional summit photos,
-- First Ascent (Pioneer) & King of the Peak records, and denormalized player summit stats.

-- ---------------------------------------------------------------------------
-- 1) Public Summit Photo Storage Bucket (`bibo-summits`)
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'bibo-summits',
  'bibo-summits',
  true,
  1048576,
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update set
  public = true,
  file_size_limit = 1048576,
  allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp'];

drop policy if exists "bibo_summits_photos_public_read" on storage.objects;
create policy "bibo_summits_photos_public_read"
  on storage.objects
  for select
  to anon, authenticated
  using (bucket_id = 'bibo-summits');

drop policy if exists "bibo_summits_photos_auth_insert" on storage.objects;
create policy "bibo_summits_photos_auth_insert"
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = 'bibo-summits'
    and public.is_bibo_user()
  );

-- ---------------------------------------------------------------------------
-- 2) Extend `map_players` with fast denormalized summit summary stats
-- ---------------------------------------------------------------------------
alter table public.map_players
  add column if not exists summit_count integer not null default 0 check (summit_count >= 0),
  add column if not exists unique_peaks integer not null default 0 check (unique_peaks >= 0),
  add column if not exists highest_ele integer not null default 0 check (highest_ele >= 0),
  add column if not exists highest_peak_name text,
  add column if not exists total_ele_m integer not null default 0 check (total_ele_m >= 0);

-- ---------------------------------------------------------------------------
-- 3) Canonical Claimed Peaks Registry (`bibo_peaks`)
-- ---------------------------------------------------------------------------
create table if not exists public.bibo_peaks (
  peak_key text primary key check (peak_key ~ '^pk:-?[0-9]+,-?[0-9]+$'),
  name text not null check (char_length(name) between 1 and 80),
  ele integer not null check (ele between -500 and 9000),
  lat double precision not null check (lat between -90 and 90),
  lng double precision not null check (lng between -180 and 180),
  first_player_id text references public.map_players(player_id) on delete set null,
  first_player_name text,
  first_player_avatar text,
  first_summited_at timestamptz not null default now(),
  latest_player_id text references public.map_players(player_id) on delete set null,
  latest_player_name text,
  latest_player_avatar text,
  latest_summited_at timestamptz not null default now(),
  king_player_id text references public.map_players(player_id) on delete set null,
  king_player_name text,
  king_player_avatar text,
  king_count integer not null default 1 check (king_count >= 1),
  total_ascents integer not null default 1 check (total_ascents >= 1),
  updated_at timestamptz not null default now()
);

create index if not exists idx_bibo_peaks_updated on public.bibo_peaks(updated_at desc);

-- ---------------------------------------------------------------------------
-- 4) Individual Verified Summit Logbook Entries (`bibo_summits`)
-- ---------------------------------------------------------------------------
create table if not exists public.bibo_summits (
  id uuid primary key default gen_random_uuid(),
  peak_key text not null references public.bibo_peaks(peak_key) on delete cascade,
  player_id text not null references public.map_players(player_id) on delete cascade,
  player_name text not null check (char_length(player_name) between 1 and 24),
  player_avatar text,
  peak_name text not null check (char_length(peak_name) between 1 and 80),
  ele integer not null check (ele between -500 and 9000),
  lat double precision not null check (lat between -90 and 90),
  lng double precision not null check (lng between -180 and 180),
  walk_distance_m integer check (walk_distance_m is null or walk_distance_m between 0 and 500000),
  walk_duration_s integer check (walk_duration_s is null or walk_duration_s between 0 and 172800),
  elevation_gain_m integer check (elevation_gain_m is null or elevation_gain_m between 0 and 9000),
  note text check (note is null or char_length(note) <= 140),
  photo_url text check (photo_url is null or char_length(photo_url) <= 512),
  verified boolean not null default true,
  is_first_ascent boolean not null default false,
  summit_day date not null default ((now() at time zone 'utc')::date),
  created_at timestamptz not null default now(),
  unique (player_id, peak_key, summit_day)
);

create index if not exists idx_bibo_summits_peak_time on public.bibo_summits(peak_key, created_at desc);
create index if not exists idx_bibo_summits_player_time on public.bibo_summits(player_id, created_at desc);
create index if not exists idx_bibo_summits_peak_player on public.bibo_summits(peak_key, player_id);

alter table public.bibo_peaks enable row level security;
alter table public.bibo_summits enable row level security;

drop policy if exists "bibo_peaks_public_read" on public.bibo_peaks;
create policy "bibo_peaks_public_read"
  on public.bibo_peaks
  for select
  to anon, authenticated
  using (true);

drop policy if exists "bibo_peaks_service_all" on public.bibo_peaks;
create policy "bibo_peaks_service_all"
  on public.bibo_peaks
  for all
  to service_role
  using (true)
  with check (true);

drop policy if exists "bibo_summits_public_read" on public.bibo_summits;
create policy "bibo_summits_public_read"
  on public.bibo_summits
  for select
  to anon, authenticated
  using (true);

drop policy if exists "bibo_summits_service_all" on public.bibo_summits;
create policy "bibo_summits_service_all"
  on public.bibo_summits
  for all
  to service_role
  using (true)
  with check (true);

-- ---------------------------------------------------------------------------
-- 5) Service-Role Atomic Summit Recorder (called ONLY by verify-map-device)
-- ---------------------------------------------------------------------------
create or replace function public.bibo_record_verified_summit(
  p_player_id text,
  p_player_name text,
  p_player_avatar text,
  p_peak_key text,
  p_peak_name text,
  p_ele integer,
  p_lat double precision,
  p_lng double precision,
  p_walk_distance_m integer default null,
  p_walk_duration_s integer default null,
  p_elevation_gain_m integer default null,
  p_note text default null,
  p_photo_url text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text := left(coalesce(nullif(btrim(p_player_name), ''), 'Walker'), 24);
  v_avatar text := nullif(left(coalesce(p_player_avatar, ''), 512), '');
  v_peak_name text := left(coalesce(nullif(btrim(p_peak_name), ''), 'Area Peak'), 80);
  v_ele integer := greatest(-500, least(9000, coalesce(p_ele, 0)));
  v_note text := case
    when nullif(left(btrim(coalesce(p_note, '')), 140), '') is not null
         and lower(p_note) !~ '(https?://|www\.|bit\.ly|tinyurl\.com|t\.me/|wa\.me/|free crypto|seed phrase|claim prize)'
    then left(btrim(p_note), 140)
    else null
  end;
  v_photo text := nullif(left(btrim(coalesce(p_photo_url, '')), 512), '');
  v_day date := (now() at time zone 'utc')::date;
  v_existing_summit record;
  v_peak_existed boolean := false;
  v_inserted_peak integer := 0;
  v_is_first_ascent boolean := false;
  v_prev_king_id text := null;
  v_is_new_king boolean := false;
  v_summit record;
  v_king record;
  v_total_ascents integer := 1;
  v_peak_row record;
  v_stats record;
begin
  if p_player_id is null or char_length(p_player_id) < 4 or p_peak_key !~ '^pk:-?[0-9]+,-?[0-9]+$' then
    return jsonb_build_object('ok', false, 'error', 'invalid_args');
  end if;

  -- Ensure player profile row exists
  insert into public.map_players (player_id, display_name, avatar_url, lng, lat, updated_at)
  values (p_player_id, v_name, v_avatar, p_lng, p_lat, now())
  on conflict (player_id) do update
    set display_name = excluded.display_name,
        avatar_url = coalesce(excluded.avatar_url, map_players.avatar_url),
        lng = excluded.lng,
        lat = excluded.lat,
        updated_at = now();

  -- Check if already claimed today by this player
  select * into v_existing_summit
  from public.bibo_summits
  where player_id = p_player_id
    and peak_key = p_peak_key
    and summit_day = v_day;

  if found then
    -- Optionally enrich note/photo if provided on retry
    if (v_note is not null and v_existing_summit.note is null)
       or (v_photo is not null and v_existing_summit.photo_url is null) then
      update public.bibo_summits
      set note = coalesce(v_note, note),
          photo_url = coalesce(v_photo, photo_url)
      where id = v_existing_summit.id
      returning * into v_existing_summit;
    end if;

    select * into v_peak_row from public.bibo_peaks where peak_key = p_peak_key;
    select summit_count, unique_peaks, highest_ele, highest_peak_name, total_ele_m
      into v_stats
      from public.map_players where player_id = p_player_id;

    return jsonb_build_object(
      'ok', true,
      'alreadyClaimedToday', true,
      'isFirstAscent', v_existing_summit.is_first_ascent,
      'isNewKing', false,
      'summit', row_to_json(v_existing_summit),
      'peak', row_to_json(v_peak_row),
      'stats', row_to_json(v_stats)
    );
  end if;

  -- Upsert canonical peak & determine First Ascent (Pioneer)
  select king_player_id into v_prev_king_id
  from public.bibo_peaks
  where peak_key = p_peak_key;
  v_peak_existed := found;

  if not v_peak_existed then
    insert into public.bibo_peaks (
      peak_key, name, ele, lat, lng,
      first_player_id, first_player_name, first_player_avatar, first_summited_at,
      latest_player_id, latest_player_name, latest_player_avatar, latest_summited_at,
      king_player_id, king_player_name, king_player_avatar, king_count,
      total_ascents, updated_at
    )
    values (
      p_peak_key, v_peak_name, v_ele, p_lat, p_lng,
      p_player_id, v_name, v_avatar, now(),
      p_player_id, v_name, v_avatar, now(),
      p_player_id, v_name, v_avatar, 1,
      1, now()
    )
    on conflict (peak_key) do nothing;
    get diagnostics v_inserted_peak = row_count;
    v_is_first_ascent := (v_inserted_peak > 0);
    if not v_is_first_ascent then
      v_peak_existed := true;
      select king_player_id into v_prev_king_id from public.bibo_peaks where peak_key = p_peak_key;
    end if;
  end if;

  -- Insert individual verified summit log entry
  insert into public.bibo_summits (
    peak_key, player_id, player_name, player_avatar,
    peak_name, ele, lat, lng,
    walk_distance_m, walk_duration_s, elevation_gain_m,
    note, photo_url, verified, is_first_ascent, summit_day
  )
  values (
    p_peak_key, p_player_id, v_name, v_avatar,
    v_peak_name, v_ele, p_lat, p_lng,
    case when p_walk_distance_m is not null then greatest(0, least(500000, p_walk_distance_m)) else null end,
    case when p_walk_duration_s is not null then greatest(0, least(172800, p_walk_duration_s)) else null end,
    case when p_elevation_gain_m is not null then greatest(0, least(9000, p_elevation_gain_m)) else null end,
    v_note, v_photo, true, v_is_first_ascent, v_day
  )
  returning * into v_summit;

  -- Recompute Peak Crown (total_ascents + King of the Peak)
  select count(*)::integer into v_total_ascents
  from public.bibo_summits
  where peak_key = p_peak_key;

  select
    s.player_id,
    max(s.player_name) as player_name,
    max(s.player_avatar) as player_avatar,
    count(*)::integer as cnt
  into v_king
  from public.bibo_summits s
  where s.peak_key = p_peak_key
  group by s.player_id
  order by count(*) desc, min(s.created_at) asc
  limit 1;

  v_is_new_king := (v_peak_existed and v_king.player_id = p_player_id and v_prev_king_id is distinct from p_player_id);

  update public.bibo_peaks
  set name = case when name = 'Area Peak' and v_peak_name <> 'Area Peak' then v_peak_name else name end,
      ele = greatest(ele, v_ele),
      latest_player_id = p_player_id,
      latest_player_name = v_name,
      latest_player_avatar = v_avatar,
      latest_summited_at = now(),
      king_player_id = coalesce(v_king.player_id, king_player_id),
      king_player_name = coalesce(v_king.player_name, king_player_name),
      king_player_avatar = coalesce(v_king.player_avatar, king_player_avatar),
      king_count = greatest(1, coalesce(v_king.cnt, 1)),
      total_ascents = greatest(1, v_total_ascents),
      updated_at = now()
  where peak_key = p_peak_key
  returning * into v_peak_row;

  -- Recompute player's denormalized summit stats on map_players
  with agg as (
    select
      count(*)::integer as summit_count,
      count(distinct peak_key)::integer as unique_peaks,
      coalesce(max(greatest(0, ele)), 0)::integer as highest_ele,
      coalesce(sum(greatest(0, coalesce(elevation_gain_m, ele))), 0)::integer as total_ele_m
    from public.bibo_summits
    where player_id = p_player_id
  ),
  top_pk as (
    select peak_name
    from public.bibo_summits
    where player_id = p_player_id
    order by ele desc, created_at asc
    limit 1
  )
  update public.map_players mp
  set summit_count = agg.summit_count,
      unique_peaks = agg.unique_peaks,
      highest_ele = agg.highest_ele,
      highest_peak_name = (select peak_name from top_pk),
      total_ele_m = agg.total_ele_m,
      updated_at = now()
  from agg
  where mp.player_id = p_player_id
  returning mp.summit_count, mp.unique_peaks, mp.highest_ele, mp.highest_peak_name, mp.total_ele_m
  into v_stats;

  return jsonb_build_object(
    'ok', true,
    'alreadyClaimedToday', false,
    'isFirstAscent', v_is_first_ascent,
    'isNewKing', v_is_new_king,
    'summit', row_to_json(v_summit),
    'peak', row_to_json(v_peak_row),
    'stats', row_to_json(v_stats)
  );
end;
$$;

revoke all on function public.bibo_record_verified_summit(text, text, text, text, text, integer, double precision, double precision, integer, integer, integer, text, text) from public, anon, authenticated;
grant execute on function public.bibo_record_verified_summit(text, text, text, text, text, integer, double precision, double precision, integer, integer, integer, text, text) to service_role;

-- ---------------------------------------------------------------------------
-- 6) Authenticated RPC: Sign the Summit Register (add note/photo to own summit)
-- ---------------------------------------------------------------------------
create or replace function public.bibo_sign_summit_register(
  p_summit_id uuid,
  p_note text default null,
  p_photo_url text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid text := auth.uid()::text;
  v_note text := nullif(left(btrim(coalesce(p_note, '')), 140), '');
  v_photo text := nullif(left(btrim(coalesce(p_photo_url, '')), 512), '');
  v_row record;
begin
  if not public.is_bibo_user() or v_uid is null then
    return jsonb_build_object('ok', false, 'error', 'unauthorized');
  end if;

  if v_photo is not null and v_photo !~ '^https://pqrrgnvjocofeazswerw\.supabase\.co/storage/v1/object/public/(bibo-summits|bibo-avatars)/' then
    return jsonb_build_object('ok', false, 'error', 'invalid_photo_url');
  end if;

  if v_note is not null and lower(v_note) ~ '(https?://|www\.|bit\.ly|tinyurl\.com|t\.me/|wa\.me/|free crypto|seed phrase|claim prize)' then
    return jsonb_build_object('ok', false, 'error', 'links_not_allowed_in_register');
  end if;

  update public.bibo_summits
  set note = coalesce(v_note, note),
      photo_url = coalesce(v_photo, photo_url)
  where id = p_summit_id
    and player_id = v_uid
    and created_at > now() - interval '24 hours'
  returning * into v_row;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'summit_not_found_or_expired');
  end if;

  return jsonb_build_object('ok', true, 'summit', row_to_json(v_row));
end;
$$;

revoke all on function public.bibo_sign_summit_register(uuid, text, text) from public, anon;
grant execute on function public.bibo_sign_summit_register(uuid, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 7) Public Read RPCs: Peak Register, Player Passport & Batch Peer Summaries
-- ---------------------------------------------------------------------------
create or replace function public.bibo_get_peak_register(p_peak_key text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_peak jsonb;
  v_entries jsonb;
begin
  if p_peak_key is null or p_peak_key !~ '^pk:-?[0-9]+,-?[0-9]+$' then
    return jsonb_build_object('peak', null, 'entries', '[]'::jsonb);
  end if;

  select to_jsonb(p) into v_peak
  from public.bibo_peaks p
  where p.peak_key = p_peak_key;

  select coalesce(jsonb_agg(to_jsonb(e)), '[]'::jsonb)
  into v_entries
  from (
    select
      s.id,
      s.player_id,
      s.player_name,
      s.player_avatar,
      s.peak_name,
      s.ele,
      s.walk_distance_m,
      s.walk_duration_s,
      s.note,
      s.photo_url,
      s.verified,
      s.is_first_ascent,
      extract(epoch from s.created_at) * 1000 as ts
    from public.bibo_summits s
    where s.peak_key = p_peak_key
    order by s.created_at desc
    limit 30
  ) e;

  return jsonb_build_object(
    'peak', v_peak,
    'entries', v_entries
  );
end;
$$;

revoke all on function public.bibo_get_peak_register(text) from public;
grant execute on function public.bibo_get_peak_register(text) to anon, authenticated;

create or replace function public.bibo_get_player_passport(p_player_id text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_stats jsonb;
  v_summits jsonb;
begin
  if p_player_id is null or char_length(p_player_id) < 4 then
    return jsonb_build_object('stats', null, 'summits', '[]'::jsonb);
  end if;

  select jsonb_build_object(
    'summit_count', coalesce(p.summit_count, 0),
    'unique_peaks', coalesce(p.unique_peaks, 0),
    'highest_ele', coalesce(p.highest_ele, 0),
    'highest_peak_name', p.highest_peak_name,
    'total_ele_m', coalesce(p.total_ele_m, 0)
  )
  into v_stats
  from public.map_players p
  where p.player_id = p_player_id;

  select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb)
  into v_summits
  from (
    select
      s.id,
      s.peak_key,
      s.peak_name,
      s.ele,
      s.lat,
      s.lng,
      s.walk_distance_m,
      s.walk_duration_s,
      s.elevation_gain_m,
      s.note,
      s.photo_url,
      s.verified,
      s.is_first_ascent,
      s.summit_day,
      extract(epoch from s.created_at) * 1000 as ts
    from public.bibo_summits s
    where s.player_id = p_player_id
    order by s.created_at desc
    limit 200
  ) t;

  return jsonb_build_object(
    'stats', coalesce(v_stats, jsonb_build_object(
      'summit_count', 0,
      'unique_peaks', 0,
      'highest_ele', 0,
      'highest_peak_name', null,
      'total_ele_m', 0
    )),
    'summits', v_summits
  );
end;
$$;

revoke all on function public.bibo_get_player_passport(text) from public;
grant execute on function public.bibo_get_player_passport(text) to anon, authenticated;

create or replace function public.bibo_get_player_summaries(p_player_ids text[])
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_rows jsonb;
begin
  if p_player_ids is null or array_length(p_player_ids, 1) is null then
    return '[]'::jsonb;
  end if;

  select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb)
  into v_rows
  from (
    select
      p.player_id,
      p.summit_count,
      p.unique_peaks,
      p.highest_ele,
      p.highest_peak_name,
      p.total_ele_m
    from public.map_players p
    where p.player_id = any(p_player_ids[1:60])
      and p.summit_count > 0
  ) t;

  return v_rows;
end;
$$;

revoke all on function public.bibo_get_player_summaries(text[]) from public;
grant execute on function public.bibo_get_player_summaries(text[]) to anon, authenticated;
