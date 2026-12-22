# bibo.run

Fast, lightweight world map & 5 km highest-peak finder with A* routing, live multiplayer pins, friends, chat, and location sharing.

- **Live App**: https://bibo.run/
- **Bibo AR ("Find My Wife") Game & SDK**: Moved to its own standalone repo at https://github.com/sootboot12-hub/bibo-ar-find-wife

## Structure

- `index.html` — MapLibre GL world map, fast two-stage GPS locator, 5 km peak finder UI, friends/chat/share
- `js/peak-finder.js` — Highest elevation peak lookup within 5 km
- `js/astar-router.js` — Client-side A* trail/road route solver
- `sw.js` — Lean Service Worker precaching only the 6 core map files
- `supabase/` — Real-device Turnstile verification Edge Function (`verify-map-device`) and multiplayer/anti-spam SQL migrations

## Local Dev

```bash
awk -f serve.awk
```
