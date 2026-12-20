-- bibo.run — Verified Solana Skin Purchases Ledger
-- Prevents replay / double-claims of any Solana transaction signature.
-- Written exclusively by the `verify-solana-tx` Edge Function (service_role).

create table if not exists public.bibo_sol_purchases (
  tx_signature text primary key,
  item_id text not null,
  recipient_wallet text not null,
  sender_wallet text,
  amount_lamports bigint not null check (amount_lamports > 0),
  slot bigint,
  cluster text not null default 'mainnet-beta',
  buyer_user_id uuid,
  created_at timestamptz not null default now()
);

create index if not exists idx_bibo_sol_purchases_item_id
  on public.bibo_sol_purchases (item_id);

create index if not exists idx_bibo_sol_purchases_buyer
  on public.bibo_sol_purchases (buyer_user_id)
  where buyer_user_id is not null;

alter table public.bibo_sol_purchases enable row level security;

-- No public insert/update/delete policies: only service_role (Edge Function) writes.
-- Allow an authenticated user to read only their own purchase rows.
drop policy if exists "bibo_sol_purchases_read_own" on public.bibo_sol_purchases;
create policy "bibo_sol_purchases_read_own"
  on public.bibo_sol_purchases
  for select
  to authenticated
  using (auth.uid() = buyer_user_id);
