// bibo.run — Web Push Subscription & Broadcast Edge Function
// Deploy with: supabase functions deploy push-notify
// Required secrets for `action: "send"`:
//   VAPID_PUBLIC_KEY
//   VAPID_PRIVATE_KEY
//   VAPID_SUBJECT       (e.g. mailto:hello@bibo.run)
//   PUSH_ADMIN_SECRET   (required in `x-admin-secret` header to send broadcasts)

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import webpush from 'npm:web-push@3.6.7';

const ALLOWED_TOPICS = new Set(['daily', 'beacons', 'drops', 'comics']);

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-admin-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function jsonRes(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function isValidHttpsUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:';
  } catch {
    return false;
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return jsonRes({ ok: false, error: 'Method not allowed' }, 405);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !serviceRoleKey) {
    return jsonRes({ ok: false, error: 'Server misconfigured (missing Supabase env).' }, 500);
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return jsonRes({ ok: false, error: 'Invalid JSON body.' }, 400);
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const action = typeof body.action === 'string' ? body.action : '';

  // -------------------- SUBSCRIBE --------------------
  if (action === 'subscribe') {
    const sub = body.subscription as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | undefined;
    const endpoint = typeof sub?.endpoint === 'string' ? sub.endpoint.trim() : '';
    const p256dh = typeof sub?.keys?.p256dh === 'string' ? sub.keys.p256dh.trim() : '';
    const auth = typeof sub?.keys?.auth === 'string' ? sub.keys.auth.trim() : '';

    if (!endpoint || !isValidHttpsUrl(endpoint) || !p256dh || !auth) {
      return jsonRes({ ok: false, error: 'Invalid push subscription object.' }, 400);
    }

    const rawTopics = Array.isArray(body.topics) ? body.topics : ['daily', 'beacons', 'drops', 'comics'];
    const topics = rawTopics
      .filter((t): t is string => typeof t === 'string' && ALLOWED_TOPICS.has(t));
    if (topics.length === 0) topics.push('daily', 'beacons', 'drops', 'comics');

    const { error } = await admin.from('bibo_push_subs').upsert(
      {
        endpoint,
        p256dh,
        auth,
        topics,
        user_agent: (req.headers.get('user-agent') || '').slice(0, 240),
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'endpoint' },
    );

    if (error) {
      return jsonRes({ ok: false, error: `DB error: ${error.message}` }, 500);
    }
    return jsonRes({ ok: true, subscribed: true, topics });
  }

  // -------------------- UNSUBSCRIBE --------------------
  if (action === 'unsubscribe') {
    const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
    if (!endpoint) {
      return jsonRes({ ok: false, error: 'Missing endpoint.' }, 400);
    }
    await admin.from('bibo_push_subs').delete().eq('endpoint', endpoint);
    return jsonRes({ ok: true, unsubscribed: true });
  }

  // -------------------- SEND BROADCAST (ADMIN ONLY) --------------------
  if (action === 'send') {
    const adminSecret = Deno.env.get('PUSH_ADMIN_SECRET');
    const provided = req.headers.get('x-admin-secret') || '';
    if (!adminSecret || provided !== adminSecret) {
      return jsonRes({ ok: false, error: 'Unauthorized.' }, 401);
    }

    const vapidPub = Deno.env.get('VAPID_PUBLIC_KEY');
    const vapidPriv = Deno.env.get('VAPID_PRIVATE_KEY');
    const vapidSubject = Deno.env.get('VAPID_SUBJECT') || 'mailto:hello@bibo.run';
    if (!vapidPub || !vapidPriv) {
      return jsonRes({ ok: false, error: 'VAPID keys are not configured.' }, 500);
    }

    webpush.setVapidDetails(vapidSubject, vapidPub, vapidPriv);

    const topic = typeof body.topic === 'string' && ALLOWED_TOPICS.has(body.topic) ? body.topic : null;
    const title = typeof body.title === 'string' ? body.title.slice(0, 80) : 'bibo.run';
    const message = typeof body.body === 'string' ? body.body.slice(0, 200) : 'Step outside and follow Bibo!';
    const url = typeof body.url === 'string' ? body.url : './index.html';
    const tag = typeof body.tag === 'string' ? body.tag : 'bibo-alert';

    let query = admin.from('bibo_push_subs').select('endpoint, p256dh, auth');
    if (topic) query = query.contains('topics', [topic]);
    const { data: subs, error } = await query;
    if (error) {
      return jsonRes({ ok: false, error: `DB error: ${error.message}` }, 500);
    }

    const payload = JSON.stringify({ title, body: message, url, tag });
    let sent = 0;
    let failed = 0;
    const staleEndpoints: string[] = [];

    await Promise.all(
      (subs || []).map(async (row) => {
        try {
          await webpush.sendNotification(
            {
              endpoint: row.endpoint,
              keys: { p256dh: row.p256dh, auth: row.auth },
            },
            payload,
          );
          sent += 1;
        } catch (err: unknown) {
          failed += 1;
          const statusCode = (err as { statusCode?: number })?.statusCode;
          if (statusCode === 404 || statusCode === 410) {
            staleEndpoints.push(row.endpoint);
          }
        }
      }),
    );

    if (staleEndpoints.length > 0) {
      await admin.from('bibo_push_subs').delete().in('endpoint', staleEndpoints);
    }

    return jsonRes({ ok: true, sent, failed, pruned: staleEndpoints.length });
  }

  return jsonRes({ ok: false, error: `Unknown action: ${action}` }, 400);
});
