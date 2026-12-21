# Deploying Server-Enforced Golden Beacon Matchmaking (`bibo.run`)

The `bibo.run` client calls `POST /functions/v1/golden-beacon-match` automatically with a Supabase Anonymous Auth JWT. To activate full server-side enforcement on your Supabase project (`pqrrgnvjocofeazswerw`):

1. **Enable Anonymous Sign-Ins** in Supabase Dashboard:
   - `Authentication → Providers → Anonymous Sign-Ins → Enable`
2. **Apply the RLS + Private Realtime Room Migration**:
   - Paste and run `supabase/migrations/001_golden_beacon_safety.sql` in the Supabase SQL Editor (or run `supabase db push`).
3. **Create the Opt-In Trail Snapshots Bucket**:
   - Paste and run `supabase/migrations/002_trail_snapshots.sql` in the Supabase SQL Editor to configure the private `bibo-snap` Storage bucket (512 KB limit, JPEG/WebP only, insert-only policy for players; view submissions in **Supabase Dashboard → Storage → bibo-snap**).
4. **Deploy the Edge Function**:
   ```bash
   supabase functions deploy golden-beacon-match
   ```
5. **Enable Solana Skin Purchase Validation**:
   - Paste and run `supabase/migrations/003_solana_skin_purchases.sql` in the Supabase SQL Editor (creates `public.bibo_sol_purchases` with unique `tx_signature` primary key and service-role-only writes).
   - Deploy the validator function:
     ```bash
     supabase functions deploy verify-solana-tx
     ```
   - Optional secrets: `SOLANA_RECIPIENT_WALLET` (defaults to `4q2bkdJdnHxRiTUcH4MkNuUNNTjgwXQ2wZ2Wd4HYx9w3`) and `SOLANA_RPC_URL` (defaults to `https://api.mainnet-beta.solana.com`; use a dedicated RPC like Helius/QuickNode in production for higher rate limits).
6. **Enable Opt-In Web Push Notifications**:
   - Paste and run `supabase/migrations/004_web_push_subscriptions.sql` in the Supabase SQL Editor (creates `public.bibo_push_subs`).
   - Set Edge Function secrets: `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` (e.g. `mailto:hello@bibo.run`), and `PUSH_ADMIN_SECRET`.
   - Deploy `supabase functions deploy push-notify`.
7. **Enable Multiplayer Map & Facebook-style Anti-Bot / Anti-Spam Defenses**:
   - Paste and run `supabase/migrations/006_map_multiplayer.sql` in the Supabase SQL Editor (creates `map_players`, `map_friendships`, `map_messages`).
   - Paste and run `supabase/migrations/007_map_anti_spam.sql` in the Supabase SQL Editor (adds `trust_score`, `spam_strikes`, `restricted_until`, `shadow_muted`, `map_reports`, `map_spam_events`, heuristic spam scoring, sliding-window rate limits, copy-paste blast detection, stranger message-request caps, decline/block reputation penalties, and auto-quarantine after 3 unique reports in 24h).
8. **Enable Tier 1 + Tier 3 Real-Device Anti-Bot Spawn Gate (No Bots on World Map)**:
   - Create a free **Cloudflare Turnstile** widget (`dash.cloudflare.com → Turnstile`, Widget Mode: *Invisible* or *Managed*, Hostname: `bibo.run`). Copy the **Site Key** and **Secret Key**.
   - In Supabase Dashboard → **Authentication → Providers → Anonymous Sign-Ins**: toggle **Enable** (optionally also paste your Turnstile Secret Key in **Authentication → Attack Protection**).
   - Paste and run `supabase/migrations/008_map_real_device_gate.sql` in the Supabase SQL Editor (creates `public.map_verified_devices`, `public.map_device_rejections`, `public.is_verified_map_device()`, and locks private Realtime channel `bibo-world-map-v2` via `realtime.messages` RLS).
   - Set Edge Function secrets and deploy `verify-map-device`:
     ```bash
     supabase secrets set TURNSTILE_SECRET_KEY=<your-turnstile-secret-key> DEVICE_IP_SALT=$(openssl rand -hex 24)
     supabase functions deploy verify-map-device
     ```
   - In `map.html`, paste your Turnstile Site Key into `TURNSTILE_SITE_KEY` (which automatically switches `STRICT_REAL_DEVICE_GATE = true` and joins private channel `bibo-world-map-v2`).
   - Finally, in Supabase Dashboard → **Project Settings → Realtime**, turn **Allow public access: OFF** so unverified scripts can no longer connect to the legacy public channel `bibo-world-map-v1`.

Once deployed:
- Zero player location coordinates ever touch the global Realtime lobby.
- Only verified public landmarks (parks, plazas, cafés, libraries, transit stations) can become Golden Beacons.
- Private Realtime rooms require authenticated JWT + membership in `bibo_beacons.member_ids`.
- Blocks, abuse reports, 5 km radius, rate limits, anti-spoof checks, and physical QR/6-char handshake rewards are all enforced server-side.
