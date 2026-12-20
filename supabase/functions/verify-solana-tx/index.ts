// bibo.run — Server-Side Solana Transaction Validator for Skin Unlocks
// Deploy with: supabase functions deploy verify-solana-tx
// Optional secrets:
//   SOLANA_RPC_URL          (defaults to https://api.mainnet-beta.solana.com)
//   SOLANA_RECIPIENT_WALLET (defaults to 4q2bkdJdnHxRiTUcH4MkNuUNNTjgwXQ2wZ2Wd4HYx9w3)
//
// Security guarantees:
//   1. Authoritative SOL price table lives strictly server-side.
//   2. Verifies confirmed on-chain transaction via Solana JSON-RPC `getTransaction`.
//   3. Checks recipient wallet balance delta (postBalances - preBalances) >= required lamports.
//   4. Rejects failed transactions (meta.err !== null).
//   5. Enforces unique tx_signature PRIMARY KEY in `public.bibo_sol_purchases` to block replays.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const DEFAULT_RECIPIENT_WALLET = '4q2bkdJdnHxRiTUcH4MkNuUNNTjgwXQ2wZ2Wd4HYx9w3';
const DEFAULT_RPC_URL = 'https://api.mainnet-beta.solana.com';
const LAMPORTS_PER_SOL = 1_000_000_000;

// Authoritative server-side catalog prices (in lamports)
const SKIN_PRICES_LAMPORTS: Record<string, number> = {
  'skin-sunburst-explorer': Math.round(0.15 * LAMPORTS_PER_SOL), // 0.15 SOL
  'skin-celestial-astro': Math.round(0.25 * LAMPORTS_PER_SOL),   // 0.25 SOL
  'skin-prism-samurai': Math.round(0.35 * LAMPORTS_PER_SOL),     // 0.35 SOL
};

const BASE58_SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{64,96}$/;

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function jsonRes(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function extractPubkey(entry: unknown): string {
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object' && 'pubkey' in entry) {
    return String((entry as { pubkey: unknown }).pubkey);
  }
  return '';
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return jsonRes({ ok: false, error: 'Method not allowed' }, 405);
  }

  let body: { txSignature?: unknown; itemId?: unknown };
  try {
    body = await req.json();
  } catch {
    return jsonRes({ ok: false, error: 'Invalid JSON body' }, 400);
  }

  const txSignature = typeof body.txSignature === 'string' ? body.txSignature.trim() : '';
  const itemId = typeof body.itemId === 'string' ? body.itemId.trim() : '';

  if (!BASE58_SIG_RE.test(txSignature)) {
    return jsonRes({ ok: false, error: 'Invalid Solana transaction signature format.' }, 400);
  }
  const requiredLamports = SKIN_PRICES_LAMPORTS[itemId];
  if (!requiredLamports) {
    return jsonRes({ ok: false, error: `Unknown or non-SOL item: ${itemId}` }, 400);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  if (!supabaseUrl || !serviceRoleKey) {
    return jsonRes({ ok: false, error: 'Server misconfigured (missing Supabase env).' }, 500);
  }

  const recipientWallet = (Deno.env.get('SOLANA_RECIPIENT_WALLET') || DEFAULT_RECIPIENT_WALLET).trim();
  const rpcUrl = (Deno.env.get('SOLANA_RPC_URL') || DEFAULT_RPC_URL).trim();
  const cluster = rpcUrl.includes('devnet') ? 'devnet' : rpcUrl.includes('testnet') ? 'testnet' : 'mainnet-beta';

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Optional: capture authenticated caller uid if an Authorization JWT is supplied
  let buyerUserId: string | null = null;
  const authHeader = req.headers.get('Authorization');
  if (authHeader && anonKey) {
    try {
      const userClient = createClient(supabaseUrl, anonKey, {
        global: { headers: { Authorization: authHeader } },
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { data } = await userClient.auth.getUser();
      if (data?.user?.id) buyerUserId = data.user.id;
    } catch {
      // Optional auth; verification still works for anonymous browser sessions
    }
  }

  // 1. Check if this signature was already redeemed
  const { data: existing } = await admin
    .from('bibo_sol_purchases')
    .select('tx_signature, item_id, buyer_user_id')
    .eq('tx_signature', txSignature)
    .maybeSingle();

  if (existing) {
    const sameUser = Boolean(buyerUserId && existing.buyer_user_id && buyerUserId === existing.buyer_user_id);
    if (sameUser && existing.item_id === itemId) {
      return jsonRes({
        ok: true,
        alreadyVerified: true,
        itemId: existing.item_id,
        txSignature,
        recipientWallet,
      });
    }
    return jsonRes(
      { ok: false, error: 'This transaction signature has already been redeemed.' },
      409,
    );
  }

  // 2. Verify confirmed transaction directly against Solana RPC
  let rpcPayload: {
    result?: {
      slot?: number;
      meta?: {
        err: unknown;
        preBalances?: number[];
        postBalances?: number[];
      } | null;
      transaction?: {
        message?: {
          accountKeys?: unknown[];
        };
      };
    } | null;
    error?: { message?: string };
  };

  try {
    const rpcRes = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getTransaction',
        params: [
          txSignature,
          {
            encoding: 'jsonParsed',
            maxSupportedTransactionVersion: 0,
            commitment: 'confirmed',
          },
        ],
      }),
    });
    if (!rpcRes.ok) {
      return jsonRes(
        { ok: false, error: `Solana RPC error (${rpcRes.status}). Please retry in a moment.` },
        502,
      );
    }
    rpcPayload = await rpcRes.json();
  } catch {
    return jsonRes({ ok: false, error: 'Could not reach Solana RPC. Please retry.' }, 502);
  }

  if (rpcPayload.error) {
    return jsonRes({ ok: false, error: rpcPayload.error.message || 'Solana RPC rejected request.' }, 502);
  }

  const tx = rpcPayload.result;
  if (!tx || !tx.meta || !tx.transaction?.message?.accountKeys) {
    return jsonRes(
      {
        ok: false,
        error: 'Transaction not found or not yet confirmed on Solana. Wait a few seconds and retry.',
      },
      404,
    );
  }

  if (tx.meta.err !== null) {
    return jsonRes({ ok: false, error: 'On-chain transaction failed (meta.err is non-null).' }, 400);
  }

  const accountKeys = tx.transaction.message.accountKeys.map(extractPubkey);
  const recipientIdx = accountKeys.indexOf(recipientWallet);
  if (recipientIdx < 0) {
    return jsonRes(
      { ok: false, error: `Transaction does not include official wallet ${recipientWallet}.` },
      400,
    );
  }

  const preBalances = tx.meta.preBalances || [];
  const postBalances = tx.meta.postBalances || [];
  if (recipientIdx >= preBalances.length || recipientIdx >= postBalances.length) {
    return jsonRes({ ok: false, error: 'Missing balance metadata for recipient account.' }, 400);
  }

  const receivedLamports = postBalances[recipientIdx] - preBalances[recipientIdx];
  if (receivedLamports < requiredLamports) {
    const gotSol = Math.max(0, receivedLamports) / LAMPORTS_PER_SOL;
    const needSol = requiredLamports / LAMPORTS_PER_SOL;
    return jsonRes(
      {
        ok: false,
        error: `Insufficient SOL received: got ${gotSol.toFixed(4)} SOL, need at least ${needSol} SOL.`,
      },
      400,
    );
  }

  const senderWallet = accountKeys[0] || null;
  const slot = typeof tx.slot === 'number' ? tx.slot : null;

  // 3. Persist verified purchase atomically (PRIMARY KEY blocks concurrent double-claims)
  const { error: insertErr } = await admin.from('bibo_sol_purchases').insert({
    tx_signature: txSignature,
    item_id: itemId,
    recipient_wallet: recipientWallet,
    sender_wallet: senderWallet,
    amount_lamports: receivedLamports,
    slot,
    cluster,
    buyer_user_id: buyerUserId,
  });

  if (insertErr) {
    if (insertErr.code === '23505') {
      return jsonRes(
        { ok: false, error: 'This transaction signature has already been redeemed.' },
        409,
      );
    }
    return jsonRes({ ok: false, error: `Could not record purchase: ${insertErr.message}` }, 500);
  }

  return jsonRes({
    ok: true,
    itemId,
    txSignature,
    senderWallet,
    recipientWallet,
    amountSol: receivedLamports / LAMPORTS_PER_SOL,
    slot,
    cluster,
  });
});
