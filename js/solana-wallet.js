// bibo.run — Zero-Dependency Solana Wallet Connector
// Supports:
//   - Solana Wallet Standard (Phantom, Solflare, Backpack, Jupiter, Glow, Coinbase, OKX, Trust, Brave, etc.)
//   - Legacy injected providers (window.phantom.solana, window.solflare, window.backpack.solana, window.solana)
//   - Same-origin iframe bridge (automatically inspects window.top when map.html is embedded in index.html)
//   - Mobile deep links (Phantom, Solflare, Backpack universal browse links on mobile browsers)
//   - Silent auto-reconnect, cryptographic signMessage ownership proof, live SOL balance, and 1-click SOL payments.

const STORAGE_KEY = 'bibo_sol_wallet_v1';
const BASE58_ADDR_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SOLANA_RPC_URLS = [
  'https://api.mainnet-beta.solana.com',
  'https://rpc.ankr.com/solana',
];

const state = {
  connected: false,
  connecting: false,
  address: null,
  walletId: null,
  walletName: null,
  verified: false,
  balanceSol: null,
};

const listeners = new Set();
const standardWallets = new Map(); // normalized id -> Wallet Standard wallet object
let activeProvider = null; // { kind: 'standard' | 'injected', wallet, id, name }
let discoveryBooted = false;

function loadStored() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveStored(patch) {
  try {
    const prev = loadStored();
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...prev, ...patch }));
  } catch {}
}

function emit() {
  const snap = getWalletState();
  for (const fn of listeners) {
    try { fn(snap); } catch {}
  }
}

export function getWalletState() {
  return { ...state };
}

export function subscribeWallet(fn) {
  listeners.add(fn);
  try { fn(getWalletState()); } catch {}
  return () => listeners.delete(fn);
}

export function shortAddress(addr) {
  if (!addr || typeof addr !== 'string' || addr.length < 10) return addr || '';
  return `${addr.slice(0, 4)}…${addr.slice(-4)}`;
}

export function isValidSolanaAddress(addr) {
  return typeof addr === 'string' && BASE58_ADDR_RE.test(addr.trim());
}

function getHostWindows() {
  const wins = [];
  if (typeof window !== 'undefined') wins.push(window);
  try {
    if (
      typeof window !== 'undefined' &&
      window.top &&
      window.top !== window &&
      window.top.location?.origin === window.location?.origin
    ) {
      wins.push(window.top);
    }
  } catch {}
  return wins;
}

function slugifyWallet(name) {
  return String(name || 'solana').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'solana';
}

function isSolanaStandardWallet(wallet) {
  if (!wallet || typeof wallet !== 'object' || !wallet.features) return false;
  const chains = Array.isArray(wallet.chains) ? wallet.chains : [];
  const hasSolChain = chains.some((c) => String(c).startsWith('solana:'));
  const hasConnect = Boolean(wallet.features['standard:connect']?.connect);
  const hasSolFeature = Object.keys(wallet.features).some((k) => k.startsWith('solana:'));
  return hasConnect && (hasSolChain || hasSolFeature);
}

function registerStandardWallet(wallet) {
  if (!isSolanaStandardWallet(wallet)) return;
  const id = slugifyWallet(wallet.name);
  if (!standardWallets.has(id)) {
    standardWallets.set(id, wallet);
    emit();
  }
}

export function initWalletDiscovery() {
  if (discoveryBooted) return;
  discoveryBooted = true;
  const appApi = Object.freeze({ register: (...wallets) => wallets.forEach(registerStandardWallet) });

  for (const win of getHostWindows()) {
    try {
      win.addEventListener('wallet-standard:register-wallet', (event) => {
        try {
          if (typeof event?.detail === 'function') event.detail(appApi);
        } catch {}
      });
      if (typeof win.CustomEvent === 'function') {
        win.dispatchEvent(new win.CustomEvent('wallet-standard:app-ready', { detail: appApi }));
      }
    } catch {}
  }
}

function getInjectedEntries() {
  const found = new Map();
  const add = (id, name, provider) => {
    if (!provider || typeof provider.connect !== 'function') return;
    if (!found.has(id)) found.set(id, { id, name, kind: 'injected', wallet: provider, installed: true });
  };

  for (const win of getHostWindows()) {
    try {
      if (win.phantom?.solana?.isPhantom) add('phantom', 'Phantom', win.phantom.solana);
      if (win.solflare?.isSolflare) add('solflare', 'Solflare', win.solflare);
      if (win.backpack?.solana) add('backpack', 'Backpack', win.backpack.solana);
      else if (win.xnft?.solana) add('backpack', 'Backpack', win.xnft.solana);
      if (win.braveSolana) add('brave', 'Brave Wallet', win.braveSolana);
      if (win.coinbaseSolana) add('coinbase', 'Coinbase Wallet', win.coinbaseSolana);
      if (win.okxwallet?.solana) add('okx', 'OKX Wallet', win.okxwallet.solana);
      if (win.trustwallet?.solana) add('trust', 'Trust Wallet', win.trustwallet.solana);
      if (win.solana && typeof win.solana.connect === 'function') {
        if (win.solana.isPhantom) add('phantom', 'Phantom', win.solana);
        else if (win.solana.isSolflare) add('solflare', 'Solflare', win.solana);
        else if (win.solana.isBackpack) add('backpack', 'Backpack', win.solana);
        else add('solana', 'Solana Wallet', win.solana);
      }
    } catch {}
  }
  return found;
}

export function listWallets() {
  initWalletDiscovery();
  const byId = new Map();

  for (const [id, w] of standardWallets.entries()) {
    byId.set(id, {
      id,
      name: String(w.name || id),
      icon: typeof w.icon === 'string' ? w.icon : null,
      kind: 'standard',
      wallet: w,
      installed: true,
    });
  }
  for (const [id, entry] of getInjectedEntries().entries()) {
    if (!byId.has(id)) {
      byId.set(id, {
        id,
        name: entry.name,
        icon: null,
        kind: 'injected',
        wallet: entry.wallet,
        installed: true,
      });
    }
  }

  // Prefer popular wallets first
  const rank = { phantom: 1, solflare: 2, backpack: 3, jupiter: 4, brave: 5, coinbase: 6, okx: 7, trust: 8 };
  return Array.from(byId.values()).sort((a, b) => (rank[a.id] || 99) - (rank[b.id] || 99) || a.name.localeCompare(b.name));
}

export function getMobileDeepLinks(rawUrl) {
  let targetUrl = rawUrl;
  if (!targetUrl && typeof window !== 'undefined') {
    try {
      const topLoc = window.top && window.top.location?.origin === window.location?.origin ? window.top.location : window.location;
      targetUrl = `${topLoc.origin}${topLoc.pathname}`;
    } catch {
      targetUrl = 'https://bibo.run/';
    }
  }
  const url = targetUrl || 'https://bibo.run/';
  let ref = 'https://bibo.run';
  try { ref = new URL(url).origin; } catch {}
  const encUrl = encodeURIComponent(url);
  const encRef = encodeURIComponent(ref);
  return [
    { id: 'phantom', name: 'Phantom', href: `https://phantom.app/ul/browse/${encUrl}?ref=${encRef}` },
    { id: 'solflare', name: 'Solflare', href: `https://solflare.com/ul/v1/browse/${encUrl}?ref=${encRef}` },
    { id: 'backpack', name: 'Backpack', href: `https://backpack.app/ul/v1/browse/${encUrl}?ref=${encRef}` },
  ];
}

function extractPubkeyString(res, provider) {
  const candidates = [
    res?.accounts?.[0]?.address,
    res?.publicKey?.toBase58?.(),
    res?.publicKey?.toString?.(),
    provider?.publicKey?.toBase58?.(),
    provider?.publicKey?.toString?.(),
  ];
  for (const c of candidates) {
    if (isValidSolanaAddress(c)) return c.trim();
  }
  return null;
}

function bindProviderEvents(entry) {
  try {
    if (entry.kind === 'standard') {
      const events = entry.wallet.features?.['standard:events'];
      if (typeof events?.on === 'function') {
        events.on('change', ({ accounts }) => {
          if (!activeProvider || activeProvider.id !== entry.id) return;
          const nextAddr = accounts?.[0]?.address || null;
          if (!nextAddr) {
            clearConnectedState(false);
          } else if (nextAddr !== state.address && isValidSolanaAddress(nextAddr)) {
            const stored = loadStored();
            state.address = nextAddr;
            state.verified = Boolean(stored.verifiedAddresses?.[nextAddr]);
            state.balanceSol = null;
            saveStored({ walletId: entry.id, walletName: entry.name, address: nextAddr });
            emit();
            refreshSolBalance();
          }
        });
      }
    } else if (typeof entry.wallet.on === 'function') {
      entry.wallet.on('disconnect', () => {
        if (activeProvider && activeProvider.id === entry.id) clearConnectedState(false);
      });
      entry.wallet.on('accountChanged', (pk) => {
        if (!activeProvider || activeProvider.id !== entry.id) return;
        const nextAddr = pk?.toBase58?.() || pk?.toString?.() || null;
        if (!nextAddr || !isValidSolanaAddress(nextAddr)) {
          clearConnectedState(false);
        } else if (nextAddr !== state.address) {
          const stored = loadStored();
          state.address = nextAddr;
          state.verified = Boolean(stored.verifiedAddresses?.[nextAddr]);
          state.balanceSol = null;
          saveStored({ walletId: entry.id, walletName: entry.name, address: nextAddr });
          emit();
          refreshSolBalance();
        }
      });
    }
  } catch {}
}

function clearConnectedState(clearStorage = true) {
  activeProvider = null;
  state.connected = false;
  state.connecting = false;
  state.address = null;
  state.walletId = null;
  state.walletName = null;
  state.verified = false;
  state.balanceSol = null;
  if (clearStorage) {
    saveStored({ walletId: null, walletName: null, address: null });
  }
  emit();
}

export async function connectWallet(walletId, { silent = false } = {}) {
  const wallets = listWallets();
  const entry = walletId ? wallets.find((w) => w.id === walletId) : wallets[0];
  if (!entry) {
    throw new Error('No Solana wallet detected in this browser.');
  }

  state.connecting = true;
  emit();

  try {
    let res;
    if (entry.kind === 'standard') {
      res = await entry.wallet.features['standard:connect'].connect(silent ? { silent: true } : undefined);
    } else {
      res = await entry.wallet.connect(silent ? { onlyIfTrusted: true } : undefined);
    }
    const address = extractPubkeyString(res, entry.wallet);
    if (!address) {
      throw new Error('Wallet connected without returning a Solana address.');
    }
    const stored = loadStored();
    activeProvider = entry;
    state.connected = true;
    state.connecting = false;
    state.address = address;
    state.walletId = entry.id;
    state.walletName = entry.name;
    state.verified = Boolean(stored.verifiedAddresses?.[address]);
    state.balanceSol = null;
    saveStored({ walletId: entry.id, walletName: entry.name, address });
    bindProviderEvents(entry);
    emit();
    refreshSolBalance();
    return getWalletState();
  } catch (err) {
    state.connecting = false;
    emit();
    throw err;
  }
}

export async function disconnectWallet() {
  const prev = activeProvider;
  clearConnectedState(true);
  if (!prev) return;
  try {
    if (prev.kind === 'standard' && typeof prev.wallet.features?.['standard:disconnect']?.disconnect === 'function') {
      await prev.wallet.features['standard:disconnect'].disconnect();
    } else if (typeof prev.wallet.disconnect === 'function') {
      await prev.wallet.disconnect();
    }
  } catch {}
}

export async function autoReconnectWallet() {
  initWalletDiscovery();
  const stored = loadStored();
  if (!stored.walletId) return null;
  try {
    return await connectWallet(stored.walletId, { silent: true });
  } catch {
    return null;
  }
}

export async function refreshSolBalance() {
  const addr = state.address;
  if (!isValidSolanaAddress(addr)) return null;
  const bal = await fetchSolBalance(addr);
  if (state.address === addr && bal !== null) {
    state.balanceSol = bal;
    emit();
  }
  return bal;
}

export async function fetchSolBalance(address) {
  if (!isValidSolanaAddress(address)) return null;
  for (const rpc of SOLANA_RPC_URLS) {
    try {
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 5000) : null;
      const res = await fetch(rpc, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: ctrl?.signal,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'getBalance',
          params: [address, { commitment: 'confirmed' }],
        }),
      });
      if (timer) clearTimeout(timer);
      if (!res.ok) continue;
      const json = await res.json();
      const lamports = json?.result?.value;
      if (Number.isFinite(lamports)) {
        return lamports / 1_000_000_000;
      }
    } catch {}
  }
  return null;
}

export async function signOwnershipProof() {
  if (!state.connected || !state.address || !activeProvider) {
    throw new Error('Connect a Solana wallet first.');
  }
  const message = `bibo.run Wallet Ownership Proof\nAddress: ${state.address}\nIssued: ${new Date().toISOString()}`;
  const bytes = new TextEncoder().encode(message);

  let sigBytes = null;
  if (activeProvider.kind === 'standard') {
    const signFeature = activeProvider.wallet.features?.['solana:signMessage'];
    const account = activeProvider.wallet.accounts?.find((a) => a.address === state.address) || activeProvider.wallet.accounts?.[0];
    if (!signFeature?.signMessage || !account) {
      throw new Error(`${state.walletName} does not support message signing.`);
    }
    const out = await signFeature.signMessage({ account, message: bytes });
    const first = Array.isArray(out) ? out[0] : out;
    sigBytes = first?.signature || null;
  } else {
    if (typeof activeProvider.wallet.signMessage !== 'function') {
      throw new Error(`${state.walletName} does not support message signing.`);
    }
    const out = await activeProvider.wallet.signMessage(bytes, 'utf8');
    sigBytes = out?.signature || out || null;
  }

  if (!sigBytes || !sigBytes.length) {
    throw new Error('Signature was not returned by wallet.');
  }
  const stored = loadStored();
  const verifiedAddresses = { ...(stored.verifiedAddresses || {}), [state.address]: Date.now() };
  saveStored({ verifiedAddresses });
  state.verified = true;
  emit();
  return { address: state.address, message, signatureHex: Array.from(sigBytes, (b) => b.toString(16).padStart(2, '0')).join('') };
}

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function bytesToBase58(bytes) {
  if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits = [0];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = '1'.repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) out += BASE58_ALPHABET[digits[i]];
  return out;
}

export async function sendSolPayment({ toAddress, solAmount }) {
  if (!state.connected || !state.address || !activeProvider) {
    throw new Error('Connect your Solana wallet first.');
  }
  if (!isValidSolanaAddress(toAddress)) {
    throw new Error('Invalid recipient Solana address.');
  }
  const lamports = Math.round(Number(solAmount) * 1_000_000_000);
  if (!Number.isFinite(lamports) || lamports <= 0) {
    throw new Error('Invalid SOL payment amount.');
  }

  const web3 = await import('https://esm.sh/@solana/web3.js@1.98.0');
  const { Connection, PublicKey, SystemProgram, Transaction } = web3;
  const fromPubkey = new PublicKey(state.address);
  const toPubkey = new PublicKey(toAddress);

  let conn = null;
  let blockhashInfo = null;
  for (const rpc of SOLANA_RPC_URLS) {
    try {
      const c = new Connection(rpc, 'confirmed');
      blockhashInfo = await c.getLatestBlockhash('confirmed');
      conn = c;
      break;
    } catch {}
  }
  if (!conn || !blockhashInfo) {
    throw new Error('Could not reach Solana mainnet RPC. Try again.');
  }

  const tx = new Transaction({
    feePayer: fromPubkey,
    recentBlockhash: blockhashInfo.blockhash,
  }).add(
    SystemProgram.transfer({
      fromPubkey,
      toPubkey,
      lamports,
    }),
  );

  let signature = null;
  if (activeProvider.kind === 'standard') {
    const signAndSend = activeProvider.wallet.features?.['solana:signAndSendTransaction'];
    const account = activeProvider.wallet.accounts?.find((a) => a.address === state.address) || activeProvider.wallet.accounts?.[0];
    if (!signAndSend?.signAndSendTransaction || !account) {
      throw new Error(`${state.walletName} does not support signAndSendTransaction.`);
    }
    const serialized = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
    const out = await signAndSend.signAndSendTransaction({
      account,
      transaction: serialized,
      chain: 'solana:mainnet',
    });
    const first = Array.isArray(out) ? out[0] : out;
    if (typeof first?.signature === 'string') signature = first.signature;
    else if (first?.signature) signature = bytesToBase58(first.signature);
  } else if (typeof activeProvider.wallet.signAndSendTransaction === 'function') {
    const out = await activeProvider.wallet.signAndSendTransaction(tx);
    signature = typeof out === 'string' ? out : (out?.signature || null);
  } else if (typeof activeProvider.wallet.signTransaction === 'function') {
    const signed = await activeProvider.wallet.signTransaction(tx);
    signature = await conn.sendRawTransaction(signed.serialize());
  } else {
    throw new Error(`${state.walletName} does not support sending Solana transactions.`);
  }

  if (!signature) throw new Error('Transaction signature not returned.');

  // Wait briefly for confirmation so server-side verifier sees confirmed tx immediately
  try {
    await conn.confirmTransaction({
      signature,
      blockhash: blockhashInfo.blockhash,
      lastValidBlockHeight: blockhashInfo.lastValidBlockHeight,
    }, 'confirmed');
  } catch {}
  refreshSolBalance();
  return signature;
}
