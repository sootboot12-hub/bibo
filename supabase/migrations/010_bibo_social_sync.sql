-- bibo.run — Offline-Safe Friend Requests & Direct Message Persistence
-- Extends map_messages with client_msg_id (for deduplication against Realtime broadcast)
-- and location jsonb (for shared map pin cards), and adds atomic RPCs that guarantee
-- map_players rows exist before writing friendships/messages while preserving all
-- anti-spam triggers from 007_map_anti_spam.sql.

alter table public.map_messages
  add column if not exists client_msg_id text,
  add column if not exists location jsonb;

create unique index if not exists uq_map_messages_sender_client_id
  on public.map_messages (from_player_id, client_msg_id)
  where client_msg_id is not null;

create index if not exists idx_map_messages_recipient_time
  on public.map_messages (to_player_id, created_at desc);

create index if not exists idx_map_friendships_from_status
  on public.map_friendships (from_player_id, status);

-- 1) Upsert a player's display profile & optional last position
create or replace function public.bibo_upsert_player(
  p_id text,
  p_name text,
  p_avatar text default null,
  p_lng double precision default null,
  p_lat double precision default null
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text := left(coalesce(nullif(btrim(p_name), ''), 'Walker'), 24);
  v_avatar text := left(coalesce(p_avatar, ''), 512);
begin
  if p_id is null or char_length(p_id) < 4 or char_length(p_id) > 80 then
    return false;
  end if;

  insert into public.map_players (player_id, display_name, avatar_url, lng, lat, updated_at)
  values (p_id, v_name, nullif(v_avatar, ''), p_lng, p_lat, now())
  on conflict (player_id) do update
    set display_name = excluded.display_name,
        avatar_url = coalesce(excluded.avatar_url, map_players.avatar_url),
        lng = coalesce(excluded.lng, map_players.lng),
        lat = coalesce(excluded.lat, map_players.lat),
        updated_at = now();

  return true;
end;
$$;

-- 2) Atomic friend action: request | accept | decline | remove | block
create or replace function public.bibo_set_friendship(
  p_from text,
  p_from_name text,
  p_from_avatar text,
  p_to text,
  p_to_name text,
  p_to_avatar text,
  p_action text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_from_name text := left(coalesce(nullif(btrim(p_from_name), ''), 'Walker'), 24);
  v_to_name text := left(coalesce(nullif(btrim(p_to_name), ''), 'Walker'), 24);
begin
  if p_from is null or p_to is null or p_from = p_to then
    return false;
  end if;
  if p_action not in ('request', 'accept', 'decline', 'remove', 'block') then
    return false;
  end if;

  -- Ensure both players exist so FK constraints never fail for first-time visitors
  insert into public.map_players (player_id, display_name, avatar_url, updated_at)
  values (p_from, v_from_name, nullif(left(coalesce(p_from_avatar, ''), 512), ''), now())
  on conflict (player_id) do update
    set display_name = excluded.display_name,
        avatar_url = coalesce(excluded.avatar_url, map_players.avatar_url),
        updated_at = now();

  insert into public.map_players (player_id, display_name, avatar_url, updated_at)
  values (p_to, v_to_name, nullif(left(coalesce(p_to_avatar, ''), 512), ''), now())
  on conflict (player_id) do nothing;

  if p_action = 'request' then
    -- If reverse pending request already exists, auto-accept both sides!
    if exists (
      select 1 from public.map_friendships
      where from_player_id = p_to and to_player_id = p_from and status = 'pending'
    ) then
      update public.map_friendships
        set status = 'accepted', updated_at = now()
      where from_player_id = p_to and to_player_id = p_from;
      return true;
    end if;

    insert into public.map_friendships (from_player_id, to_player_id, status, updated_at)
    values (p_from, p_to, 'pending', now())
    on conflict (from_player_id, to_player_id) do update
      set status = case
            when map_friendships.status = 'accepted' then 'accepted'
            else 'pending'
          end,
          updated_at = now();

  elsif p_action = 'accept' then
    -- p_from is accepting a request originally sent by p_to
    update public.map_friendships
      set status = 'accepted', updated_at = now()
    where (from_player_id = p_to and to_player_id = p_from)
       or (from_player_id = p_from and to_player_id = p_to);
    if not found then
      insert into public.map_friendships (from_player_id, to_player_id, status, updated_at)
      values (p_to, p_from, 'accepted', now())
      on conflict (from_player_id, to_player_id) do update
        set status = 'accepted', updated_at = now();
    end if;

  elsif p_action = 'decline' then
    update public.map_friendships
      set status = 'declined', updated_at = now()
    where from_player_id = p_to and to_player_id = p_from and status = 'pending';

  elsif p_action = 'remove' then
    delete from public.map_friendships
    where (from_player_id = p_from and to_player_id = p_to)
       or (from_player_id = p_to and to_player_id = p_from);

  elsif p_action = 'block' then
    delete from public.map_friendships
    where from_player_id = p_to and to_player_id = p_from;

    insert into public.map_friendships (from_player_id, to_player_id, status, updated_at)
    values (p_from, p_to, 'blocked', now())
    on conflict (from_player_id, to_player_id) do update
      set status = 'blocked', updated_at = now();
  end if;

  return true;
end;
$$;

-- 3) Atomic offline-safe DM insert (runs full anti-spam triggers from 007_map_anti_spam.sql)
create or replace function public.bibo_send_message(
  p_from text,
  p_from_name text,
  p_from_avatar text,
  p_to text,
  p_to_name text,
  p_to_avatar text,
  p_body text,
  p_client_msg_id text default null,
  p_location jsonb default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_body text := left(btrim(coalesce(p_body, '')), 400);
  v_from_name text := left(coalesce(nullif(btrim(p_from_name), ''), 'Walker'), 24);
  v_to_name text := left(coalesce(nullif(btrim(p_to_name), ''), 'Walker'), 24);
  v_loc jsonb := case
    when p_location is not null and jsonb_typeof(p_location) = 'object' and octet_length(p_location::text) <= 1024
    then p_location
    else null
  end;
  v_row record;
begin
  if p_from is null or p_to is null or p_from = p_to or char_length(v_body) < 1 then
    return jsonb_build_object('ok', false, 'error', 'invalid');
  end if;

  insert into public.map_players (player_id, display_name, avatar_url, updated_at)
  values (p_from, v_from_name, nullif(left(coalesce(p_from_avatar, ''), 512), ''), now())
  on conflict (player_id) do update
    set display_name = excluded.display_name,
        avatar_url = coalesce(excluded.avatar_url, map_players.avatar_url),
        updated_at = now();

  insert into public.map_players (player_id, display_name, avatar_url, updated_at)
  values (p_to, v_to_name, nullif(left(coalesce(p_to_avatar, ''), 512), ''), now())
  on conflict (player_id) do nothing;

  insert into public.map_messages (from_player_id, to_player_id, body, client_msg_id, location)
  values (p_from, p_to, v_body, nullif(left(coalesce(p_client_msg_id, ''), 80), ''), v_loc)
  on conflict (from_player_id, client_msg_id) where client_msg_id is not null do nothing
  returning id, bucket, created_at into v_row;

  return jsonb_build_object(
    'ok', true,
    'id', v_row.id,
    'bucket', coalesce(v_row.bucket, 'inbox'),
    'created_at', v_row.created_at
  );
end;
$$;

-- 4) Single-call sync of all friendships, pending requests, and recent messages for a player
create or replace function public.bibo_sync_social(
  p_player_id text,
  p_since timestamptz default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_since timestamptz := coalesce(p_since, now() - interval '30 days');
  v_friendships jsonb;
  v_messages jsonb;
begin
  if p_player_id is null or char_length(p_player_id) < 4 then
    return jsonb_build_object('friendships', '[]'::jsonb, 'messages', '[]'::jsonb);
  end if;

  select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)
  into v_friendships
  from (
    select
      f.from_player_id,
      f.to_player_id,
      f.status,
      extract(epoch from f.updated_at) * 1000 as updated_ms,
      case when f.from_player_id = p_player_id then f.to_player_id else f.from_player_id end as peer_id,
      coalesce(p.display_name, 'Walker') as peer_name,
      p.avatar_url as peer_avatar,
      p.lng as peer_lng,
      p.lat as peer_lat
    from public.map_friendships f
    left join public.map_players p
      on p.player_id = case when f.from_player_id = p_player_id then f.to_player_id else f.from_player_id end
    where f.from_player_id = p_player_id or f.to_player_id = p_player_id
    order by f.updated_at desc
    limit 200
  ) t;

  select coalesce(jsonb_agg(row_to_json(m)), '[]'::jsonb)
  into v_messages
  from (
    select
      coalesce(msg.client_msg_id, msg.id::text) as id,
      msg.from_player_id as "from",
      msg.to_player_id as "to",
      msg.body as text,
      msg.location,
      msg.bucket,
      extract(epoch from msg.created_at) * 1000 as ts,
      coalesce(p.display_name, 'Walker') as sender_name,
      p.avatar_url as sender_avatar
    from public.map_messages msg
    left join public.map_players p on p.player_id = msg.from_player_id
    where (msg.from_player_id = p_player_id or msg.to_player_id = p_player_id)
      and msg.bucket <> 'quarantined'
      and msg.created_at >= v_since
    order by msg.created_at asc
    limit 200
  ) m;

  return jsonb_build_object(
    'friendships', v_friendships,
    'messages', v_messages,
    'server_ts', extract(epoch from now()) * 1000
  );
end;
$$;

revoke all on function public.bibo_upsert_player(text, text, text, double precision, double precision) from public;
grant execute on function public.bibo_upsert_player(text, text, text, double precision, double precision) to anon, authenticated;

revoke all on function public.bibo_set_friendship(text, text, text, text, text, text, text) from public;
grant execute on function public.bibo_set_friendship(text, text, text, text, text, text, text) to anon, authenticated;

revoke all on function public.bibo_send_message(text, text, text, text, text, text, text, text, jsonb) from public;
grant execute on function public.bibo_send_message(text, text, text, text, text, text, text, text, jsonb) to anon, authenticated;

revoke all on function public.bibo_sync_social(text, timestamptz) from public;
grant execute on function public.bibo_sync_social(text, timestamptz) to anon, authenticated;
