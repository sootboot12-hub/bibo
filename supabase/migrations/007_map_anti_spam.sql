-- bibo.run — Facebook/Meta-style Layered Anti-Bot & Anti-Spam Defense for World Map
-- Implements server-side defenses directly inside Postgres (enforced even on direct API writes):
--   1. Account Trust Score & Age Ramp (`trust_score`, `spam_strikes`, `restricted_until`)
--   2. Message Requests / Spam Bucket Separation (`bucket`: 'inbox' vs 'spam' vs 'quarantined')
--   3. Velocity / Burst Rate Limiting (sliding windows for messages, stranger DMs, friend requests)
--   4. Copy-Paste Blast / Duplicate Content Hash Detection (`body_hash`)
--   5. Heuristic Content Spam Scoring (URLs, shorteners, crypto/phishing bait, caps, repeats)
--   6. Block & Declined-Request Reputation Feedback Loop
--   7. User Reporting (`map_reports`) with Auto-Quarantine Threshold
--   8. Private Audit Log (`map_spam_events`, service-role only)

-- ---------------------------------------------------------------------------
-- 1) Extend `map_players` with reputation & restriction fields
-- ---------------------------------------------------------------------------
alter table public.map_players
  add column if not exists created_at timestamptz not null default now(),
  add column if not exists trust_score integer not null default 50 check (trust_score between 0 and 100),
  add column if not exists spam_strikes integer not null default 0 check (spam_strikes >= 0),
  add column if not exists restricted_until timestamptz,
  add column if not exists shadow_muted boolean not null default false;

-- ---------------------------------------------------------------------------
-- 2) Extend `map_messages` with spam classification & dedup hash
-- ---------------------------------------------------------------------------
alter table public.map_messages
  add column if not exists body_hash text,
  add column if not exists spam_score integer not null default 0 check (spam_score between 0 and 100),
  add column if not exists spam_reasons text[] not null default '{}',
  add column if not exists bucket text not null default 'inbox' check (bucket in ('inbox', 'spam', 'quarantined'));

create index if not exists idx_map_messages_sender_time
  on public.map_messages(from_player_id, created_at desc);

create index if not exists idx_map_messages_hash_time
  on public.map_messages(from_player_id, body_hash, created_at desc);

create index if not exists idx_map_friendships_sender_time
  on public.map_friendships(from_player_id, created_at desc);

-- ---------------------------------------------------------------------------
-- 3) User Reports & Private Spam Audit Log
-- ---------------------------------------------------------------------------
create table if not exists public.map_reports (
  id uuid primary key default gen_random_uuid(),
  reporter_id text not null references public.map_players(player_id) on delete cascade,
  target_id text not null references public.map_players(player_id) on delete cascade,
  reason text not null check (reason in ('spam', 'bot', 'scam', 'harassment', 'other')),
  details text check (details is null or char_length(details) <= 300),
  created_at timestamptz not null default now(),
  check (reporter_id <> target_id)
);

create index if not exists idx_map_reports_target_time
  on public.map_reports(target_id, created_at desc);

create table if not exists public.map_spam_events (
  id uuid primary key default gen_random_uuid(),
  player_id text references public.map_players(player_id) on delete set null,
  event_type text not null,
  score integer not null default 0,
  reasons text[] not null default '{}',
  created_at timestamptz not null default now()
);

create index if not exists idx_map_spam_events_player_time
  on public.map_spam_events(player_id, created_at desc);

alter table public.map_reports enable row level security;
alter table public.map_spam_events enable row level security;

-- Reports: players may submit reports, never read other users' reports
drop policy if exists "map_reports_insert" on public.map_reports;
create policy "map_reports_insert"
  on public.map_reports for insert to anon, authenticated with check (true);

-- Audit log: locked to service_role (no anon/authenticated access)
drop policy if exists "map_spam_events_service_only" on public.map_spam_events;
create policy "map_spam_events_service_only"
  on public.map_spam_events for all to service_role using (true) with check (true);

-- ---------------------------------------------------------------------------
-- 4) Helper: Are two players accepted friends?
-- ---------------------------------------------------------------------------
create or replace function public.map_are_friends(p_a text, p_b text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.map_friendships
    where status = 'accepted'
      and (
        (from_player_id = p_a and to_player_id = p_b)
        or (from_player_id = p_b and to_player_id = p_a)
      )
  );
$$;

-- ---------------------------------------------------------------------------
-- 5) Helper: Heuristic Spam Scorer (0–100) + Reason Tags
-- ---------------------------------------------------------------------------
create or replace function public.map_score_message(
  p_sender text,
  p_recipient text,
  p_body text,
  out score integer,
  out reasons text[]
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_norm text := lower(btrim(coalesce(p_body, '')));
  v_hash text := md5(v_norm);
  v_url_count integer := 0;
  v_dup_recipients integer := 0;
  v_age_mins double precision := 0;
  v_trust integer := 50;
begin
  score := 0;
  reasons := '{}';

  -- Sender age & trust score ramp (new accounts get stricter scrutiny)
  select
    extract(epoch from (now() - created_at)) / 60.0,
    trust_score
  into v_age_mins, v_trust
  from public.map_players
  where player_id = p_sender;

  if v_age_mins is not null and v_age_mins < 10 then
    score := score + 15;
    reasons := array_append(reasons, 'new_account');
  end if;

  if v_trust is not null and v_trust < 35 then
    score := score + 20;
    reasons := array_append(reasons, 'low_trust');
  end if;

  -- URL / phishing / shortener detection
  select count(*) into v_url_count
  from regexp_matches(v_norm, '(https?://|www\.)', 'g');

  if v_url_count >= 1 then
    score := score + least(35, v_url_count * 20);
    reasons := array_append(reasons, 'contains_link');
  end if;

  if v_norm ~ '(bit\.ly|tinyurl\.com|t\.me/|wa\.me/|discord\.gg/|goo\.gl|rb\.gy|shorturl\.at)' then
    score := score + 30;
    reasons := array_append(reasons, 'shortener_or_offplatform');
  end if;

  -- Common scam / crypto / giveaway bait phrases
  if v_norm ~ '(free crypto|airdrop|seed phrase|claim prize|double your|guaranteed profit|whatsapp me|dm me for money|verify wallet|connect wallet|free robux|free sol)' then
    score := score + 40;
    reasons := array_append(reasons, 'scam_keyword');
  end if;

  -- Excessive character repetition (e.g. "helloooooo!!!!!!")
  if v_norm ~ '(.)\1{6,}' then
    score := score + 15;
    reasons := array_append(reasons, 'char_flood');
  end if;

  -- Excessive ALL CAPS shouting (for messages >= 12 chars)
  if char_length(p_body) >= 12
     and p_body ~ '[A-Z]'
     and char_length(regexp_replace(p_body, '[^A-Z]', '', 'g'))::numeric
         / greatest(1, char_length(regexp_replace(p_body, '[^A-Za-z]', '', 'g'))) > 0.78 then
    score := score + 12;
    reasons := array_append(reasons, 'all_caps');
  end if;

  -- Copy-paste blast detection: same text sent to 2+ OTHER recipients in last 15 min
  select count(distinct to_player_id) into v_dup_recipients
  from public.map_messages
  where from_player_id = p_sender
    and body_hash = v_hash
    and to_player_id <> p_recipient
    and created_at > now() - interval '15 minutes';

  if v_dup_recipients >= 2 then
    score := score + 45;
    reasons := array_append(reasons, 'duplicate_blast');
  elsif v_dup_recipients = 1 then
    score := score + 15;
    reasons := array_append(reasons, 'duplicate_repeat');
  end if;

  score := least(100, greatest(0, score));
end;
$$;

-- ---------------------------------------------------------------------------
-- 6) Trigger: Enforce Anti-Bot & Anti-Spam on Every Message Insert
-- ---------------------------------------------------------------------------
create or replace function public.map_guard_message_insert()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_restricted_until timestamptz;
  v_shadow_muted boolean := false;
  v_is_friend boolean := false;
  v_is_blocked boolean := false;
  v_msgs_1m integer := 0;
  v_msgs_1h integer := 0;
  v_new_strangers_1h integer := 0;
  v_pending_to_recipient integer := 0;
  v_score integer := 0;
  v_reasons text[] := '{}';
  v_norm text := lower(btrim(coalesce(new.body, '')));
begin
  if new.from_player_id = new.to_player_id then
    raise exception 'Cannot message yourself';
  end if;

  -- Check restriction / mute state
  select restricted_until, shadow_muted
  into v_restricted_until, v_shadow_muted
  from public.map_players
  where player_id = new.from_player_id;

  if v_restricted_until is not null and v_restricted_until > now() then
    insert into public.map_spam_events (player_id, event_type, score, reasons)
    values (new.from_player_id, 'message_blocked_restricted', 100, array['restricted']);
    raise exception 'Account temporarily restricted due to spam activity';
  end if;

  -- Check if recipient blocked sender
  select exists (
    select 1 from public.map_friendships
    where from_player_id = new.to_player_id
      and to_player_id = new.from_player_id
      and status = 'blocked'
  ) into v_is_blocked;

  if v_is_blocked then
    raise exception 'Message could not be delivered';
  end if;

  v_is_friend := public.map_are_friends(new.from_player_id, new.to_player_id);

  -- Velocity / burst rate limits (sliding windows)
  select count(*) into v_msgs_1m
  from public.map_messages
  where from_player_id = new.from_player_id
    and created_at > now() - interval '1 minute';

  if v_msgs_1m >= 20 then
    update public.map_players
    set spam_strikes = spam_strikes + 1,
        trust_score = greatest(0, trust_score - 10),
        restricted_until = case when spam_strikes + 1 >= 3 then now() + interval '1 hour' else restricted_until end
    where player_id = new.from_player_id;

    insert into public.map_spam_events (player_id, event_type, score, reasons)
    values (new.from_player_id, 'rate_limit_1m', 80, array['burst_1m']);
    raise exception 'Slow down: too many messages per minute';
  end if;

  select count(*) into v_msgs_1h
  from public.map_messages
  where from_player_id = new.from_player_id
    and created_at > now() - interval '1 hour';

  if v_msgs_1h >= 120 then
    insert into public.map_spam_events (player_id, event_type, score, reasons)
    values (new.from_player_id, 'rate_limit_1h', 80, array['burst_1h']);
    raise exception 'Hourly message limit reached';
  end if;

  -- Non-friend (Messenger Message Request / Spam) caps
  if not v_is_friend then
    -- Max 2 messages to the same stranger until they reply or accept friend request
    select count(*) into v_pending_to_recipient
    from public.map_messages
    where from_player_id = new.from_player_id
      and to_player_id = new.to_player_id
      and created_at > now() - interval '24 hours';

    if v_pending_to_recipient >= 2 then
      if not exists (
        select 1 from public.map_messages
        where from_player_id = new.to_player_id
          and to_player_id = new.from_player_id
      ) then
        raise exception 'Wait for reply or friend accept before sending more messages';
      end if;
    end if;

    -- Max 5 brand-new stranger threads per hour
    select count(distinct to_player_id) into v_new_strangers_1h
    from public.map_messages m
    where m.from_player_id = new.from_player_id
      and m.created_at > now() - interval '1 hour'
      and not public.map_are_friends(m.from_player_id, m.to_player_id);

    if v_new_strangers_1h >= 5 then
      update public.map_players
      set spam_strikes = spam_strikes + 1,
          trust_score = greatest(0, trust_score - 12),
          restricted_until = case when spam_strikes + 1 >= 3 then now() + interval '6 hours' else restricted_until end
      where player_id = new.from_player_id;

      insert into public.map_spam_events (player_id, event_type, score, reasons)
      values (new.from_player_id, 'stranger_fanout_limit', 85, array['stranger_fanout']);
      raise exception 'Too many new message requests sent this hour';
    end if;
  end if;

  -- Compute spam score & assign delivery bucket
  new.body_hash := md5(v_norm);
  select s.score, s.reasons into v_score, v_reasons
  from public.map_score_message(new.from_player_id, new.to_player_id, new.body) s;

  new.spam_score := v_score;
  new.spam_reasons := v_reasons;

  if v_shadow_muted or v_score >= 60 then
    new.bucket := 'quarantined';
    update public.map_players
    set spam_strikes = spam_strikes + 1,
        trust_score = greatest(0, trust_score - 15),
        restricted_until = case when spam_strikes + 1 >= 4 then now() + interval '12 hours' else restricted_until end
    where player_id = new.from_player_id;

    insert into public.map_spam_events (player_id, event_type, score, reasons)
    values (new.from_player_id, 'message_quarantined', v_score, v_reasons);
  elsif not v_is_friend or v_score >= 30 then
    new.bucket := 'spam';
  else
    new.bucket := 'inbox';
  end if;

  return new;
end;
$$;

drop trigger if exists trg_map_guard_message_insert on public.map_messages;
create trigger trg_map_guard_message_insert
  before insert on public.map_messages
  for each row execute function public.map_guard_message_insert();

-- ---------------------------------------------------------------------------
-- 7) Trigger: Enforce Friend-Request Rate Limits & Decline/Block Penalty
-- ---------------------------------------------------------------------------
create or replace function public.map_guard_friendship_write()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_restricted_until timestamptz;
  v_req_1h integer := 0;
  v_req_24h integer := 0;
  v_declines_24h integer := 0;
begin
  if new.from_player_id = new.to_player_id then
    raise exception 'Cannot add yourself as a friend';
  end if;

  if tg_op = 'INSERT' and new.status = 'pending' then
    select restricted_until into v_restricted_until
    from public.map_players
    where player_id = new.from_player_id;

    if v_restricted_until is not null and v_restricted_until > now() then
      raise exception 'Account temporarily restricted from sending friend requests';
    end if;

    select count(*) into v_req_1h
    from public.map_friendships
    where from_player_id = new.from_player_id
      and status = 'pending'
      and created_at > now() - interval '1 hour';

    if v_req_1h >= 10 then
      insert into public.map_spam_events (player_id, event_type, score, reasons)
      values (new.from_player_id, 'friend_req_limit_1h', 70, array['friend_req_burst']);
      raise exception 'Friend request limit reached (max 10/hour)';
    end if;

    select count(*) into v_req_24h
    from public.map_friendships
    where from_player_id = new.from_player_id
      and status = 'pending'
      and created_at > now() - interval '24 hours';

    if v_req_24h >= 30 then
      raise exception 'Daily friend request limit reached (max 30/day)';
    end if;
  end if;

  -- Reputation feedback: repeated declines or blocks lower trust score
  if new.status in ('declined', 'blocked') then
    update public.map_players
    set trust_score = greatest(0, trust_score - case when new.status = 'blocked' then 12 else 6 end)
    where player_id = case when new.status = 'blocked' then new.to_player_id else new.from_player_id end;

    if new.status = 'declined' then
      select count(*) into v_declines_24h
      from public.map_friendships
      where from_player_id = new.from_player_id
        and status = 'declined'
        and updated_at > now() - interval '24 hours';

      if v_declines_24h >= 5 then
        update public.map_players
        set restricted_until = greatest(coalesce(restricted_until, now()), now() + interval '6 hours')
        where player_id = new.from_player_id;

        insert into public.map_spam_events (player_id, event_type, score, reasons)
        values (new.from_player_id, 'auto_restrict_declines', 75, array['repeated_declines']);
      end if;
    end if;
  end if;

  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists trg_map_guard_friendship_write on public.map_friendships;
create trigger trg_map_guard_friendship_write
  before insert or update on public.map_friendships
  for each row execute function public.map_guard_friendship_write();

-- ---------------------------------------------------------------------------
-- 8) Trigger: User Reports Deduplication & Auto-Quarantine (3 reporters / 24h)
-- ---------------------------------------------------------------------------
create or replace function public.map_handle_report_insert()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_dup_24h integer := 0;
  v_unique_reporters integer := 0;
begin
  -- Prevent report brigading by same reporter within 24h
  select count(*) into v_dup_24h
  from public.map_reports
  where reporter_id = new.reporter_id
    and target_id = new.target_id
    and created_at > now() - interval '24 hours';

  if v_dup_24h >= 1 then
    raise exception 'You already reported this player recently';
  end if;

  update public.map_players
  set trust_score = greatest(0, trust_score - 10)
  where player_id = new.target_id;

  select count(distinct reporter_id) into v_unique_reporters
  from public.map_reports
  where target_id = new.target_id
    and created_at > now() - interval '24 hours';

  -- Including current report: 3+ unique reporters in 24h triggers 24h quarantine
  if v_unique_reporters + 1 >= 3 then
    update public.map_players
    set restricted_until = greatest(coalesce(restricted_until, now()), now() + interval '24 hours'),
        spam_strikes = spam_strikes + 1
    where player_id = new.target_id;

    insert into public.map_spam_events (player_id, event_type, score, reasons)
    values (new.target_id, 'auto_quarantine_reports', 95, array['3_unique_reporters']);
  end if;

  return new;
end;
$$;

drop trigger if exists trg_map_handle_report_insert on public.map_reports;
create trigger trg_map_handle_report_insert
  before insert on public.map_reports
  for each row execute function public.map_handle_report_insert();
