-- bibo.run — World Map Multiplayer (Presence, Friends, Friend Requests, Chat & Spam Inbox)
-- Optional persistent backend tables matching map.html's Supabase Realtime protocol.
-- Note: map.html works immediately via Supabase Realtime Presence + Broadcast even before
-- running this migration; applying it enables cross-session persistence & RLS safety.

create table if not exists public.map_players (
  player_id text primary key,
  display_name text not null check (char_length(display_name) between 1 and 24),
  avatar_url text,
  lng double precision,
  lat double precision,
  updated_at timestamptz not null default now()
);

create table if not exists public.map_friendships (
  id uuid primary key default gen_random_uuid(),
  from_player_id text not null references public.map_players(player_id) on delete cascade,
  to_player_id text not null references public.map_players(player_id) on delete cascade,
  status text not null check (status in ('pending', 'accepted', 'declined', 'blocked')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (from_player_id, to_player_id)
);

create table if not exists public.map_messages (
  id uuid primary key default gen_random_uuid(),
  from_player_id text not null references public.map_players(player_id) on delete cascade,
  to_player_id text not null references public.map_players(player_id) on delete cascade,
  body text not null check (char_length(body) between 1 and 400),
  created_at timestamptz not null default now()
);

create index if not exists idx_map_friendships_to on public.map_friendships(to_player_id, status);
create index if not exists idx_map_messages_pair on public.map_messages(from_player_id, to_player_id, created_at desc);

alter table public.map_players enable row level security;
alter table public.map_friendships enable row level security;
alter table public.map_messages enable row level security;

drop policy if exists "map_players_public_read" on public.map_players;
create policy "map_players_public_read" on public.map_players for select to anon, authenticated using (true);

drop policy if exists "map_players_public_upsert" on public.map_players;
create policy "map_players_public_upsert" on public.map_players for insert to anon, authenticated with check (true);

drop policy if exists "map_players_public_update" on public.map_players;
create policy "map_players_public_update" on public.map_players for update to anon, authenticated using (true) with check (true);

drop policy if exists "map_friendships_read" on public.map_friendships;
create policy "map_friendships_read" on public.map_friendships for select to anon, authenticated using (true);

drop policy if exists "map_friendships_write" on public.map_friendships;
create policy "map_friendships_write" on public.map_friendships for insert to anon, authenticated with check (true);

drop policy if exists "map_friendships_update" on public.map_friendships;
create policy "map_friendships_update" on public.map_friendships for update to anon, authenticated using (true) with check (true);

drop policy if exists "map_messages_read" on public.map_messages;
create policy "map_messages_read" on public.map_messages for select to anon, authenticated using (true);

drop policy if exists "map_messages_insert" on public.map_messages;
create policy "map_messages_insert" on public.map_messages for insert to anon, authenticated with check (true);
