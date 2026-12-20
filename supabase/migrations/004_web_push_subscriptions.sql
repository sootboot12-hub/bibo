-- bibo.run — Opt-In Web Push Subscriptions
-- Stores browser push endpoints for Golden Beacon alerts, daily reminders, comics & skin drops.
-- Written exclusively by the `push-notify` Edge Function (service_role).

create table if not exists public.bibo_push_subs (
  endpoint text primary key,
  p256dh text not null,
  auth text not null,
  topics text[] not null default array['daily', 'beacons', 'drops', 'comics']::text[],
  user_id uuid,
  user_agent text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_bibo_push_subs_topics
  on public.bibo_push_subs using gin (topics);

alter table public.bibo_push_subs enable row level security;
-- No public read/write policies: endpoints are private and managed only by service_role.
