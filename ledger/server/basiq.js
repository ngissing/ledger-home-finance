// Basiq: read-only balances and transactions from Australian banks, through the Consumer Data Right
// (open banking). Basiq is the accredited data recipient; the household signs in to each bank on
// Basiq's consent page, never here. Ledger only ever holds the Basiq API key and a Basiq user id.
//
// API reference: https://api.basiq.io/reference (version 3.0).
//   POST /token (scope SERVER_ACCESS)            -> server token, good for an hour
//   POST /users                                    -> the household's Basiq user
//   POST /token (scope CLIENT_ACCESS, userId)      -> a token for the consent page
//   https://consent.basiq.io/home?token=...        -> where the household connects banks
//   GET  /users/{id}/accounts, /transactions, /connections
//   POST /users/{id}/connections/refresh           -> ask the banks for fresh figures
//
// Settings: basiq_key (the API key from the Basiq dashboard), basiq_user (user id), basiq_email,
// basiq_last_sync (seconds), basiq_last_result, basiq_last_error, basiq_last_refresh (ms).
// The rows Basiq brings are written by the same code as SimpleFIN's (ingest in server/simplefin.js),
// so everything downstream (budgets, recurring bills, waiting purchases, file imports) works the same.
import { db, getSetting, setSetting } from './db.js';
import { ingest } from './simplefin.js';
import { applyNames } from './names.js';
import { nameLoanPayments } from './loans.js';

const API = (process.env.BASIQ_API_URL || 'https://au-api.basiq.io').replace(/\/$/, '');
const CONSENT = (process.env.BASIQ_CONSENT_URL || 'https://consent.basiq.io/home').replace(/\/$/, '');
const HOUR = 3600000;
const DAY = 86400;
const FIRST_SYNC_DAYS = 365;     // about a year of history the first time
const REFRESH_EVERY = 6 * HOUR;  // banks are asked for new figures at most this often

export const connected = () => getSetting('basiq_key') !== '' && getSetting('basiq_user') !== '';
export const hasKey = () => getSetting('basiq_key') !== '';

// ---- Talking to Basiq -------------------------------------------------------

let serverToken = { value: '', until: 0 };

async function token(scope = 'SERVER_ACCESS', userId) {
  if (scope === 'SERVER_ACCESS' && serverToken.value && Date.now() < serverToken.until) return serverToken.value;
  const key = getSetting('basiq_key');
  if (!key) throw new Error('Add your Basiq API key first.');
  const body = new URLSearchParams({ scope });
  if (userId) body.set('userId', userId);
  const res = await fetch(`${API}/token`, {
    method: 'POST',
    headers: { Authorization: `Basic ${key}`, 'basiq-version': '3.0', 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body,
  });
  if (res.status === 401 || res.status === 403) throw new Error('Basiq did not accept that API key. Copy it again from the Basiq dashboard (API keys) and paste the whole thing.');
  if (!res.ok) throw new Error(`Basiq returned an error (status ${res.status}). Try again later.`);
  const j = await res.json();
  if (!j.access_token) throw new Error('Basiq returned an unexpected reply to the sign-in.');
  if (scope === 'SERVER_ACCESS') serverToken = { value: j.access_token, until: Date.now() + Math.max(60, (Number(j.expires_in) || 3600) - 120) * 1000 };
  return j.access_token;
}

async function call(path, { method = 'GET', body } = {}) {
  const url = path.startsWith('http') ? path : `${API}${path}`;
  // Only ever send the token to Basiq itself (a `next` link is followed, but must stay on the same host).
  if (new URL(url).origin !== new URL(API).origin) throw new Error('Basiq returned a link to another site; it was not followed.');
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${await token()}`, 'basiq-version': '3.0', Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'error',
  });
  if (res.status === 401) { serverToken = { value: '', until: 0 }; throw new Error('Basiq refused the request. The API key may have been revoked; add a new one.'); }
  if (res.status === 404) throw new Error('Basiq could not find this household\'s user. Disconnect and connect again.');
  if (res.status === 429) throw new Error('Basiq says too many requests have been made. Ledger will try again later.');
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json())?.data?.[0]?.detail || ''; } catch { /* no body */ }
    throw new Error(`Basiq returned an error (status ${res.status})${detail ? `: ${String(detail).slice(0, 200)}` : ''}.`);
  }
  return res.status === 204 ? {} : res.json();
}

/** Every page of a Basiq list. */
async function all(path, cap = 60) {
  const out = [];
  let next = path;
  for (let i = 0; next && i < cap; i++) {
    const j = await call(next);
    out.push(...(j.data || []));
    next = j.links?.next || null;
  }
  return out;
}

// ---- Connecting ---------------------------------------------------------------

/** Keeps the API key and makes the household's Basiq user (once). */
export async function setup(apiKey, email) {
  const key = String(apiKey || '').trim().replace(/^Basic\s+/i, '');
  if (!/^[A-Za-z0-9+/=_-]{20,}$/.test(key)) throw new Error("That doesn't look like a Basiq API key. In the Basiq dashboard open API keys, copy the key and paste it here.");
  const mail = String(email || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) throw new Error('Basiq needs an email address for your household (it is where it sends notices about your consent).');
  const before = getSetting('basiq_key');
  setSetting('basiq_key', key);
  serverToken = { value: '', until: 0 };
  try {
    await token();   // checks the key before anything else is made
  } catch (e) {
    setSetting('basiq_key', before);
    throw e;
  }
  if (!getSetting('basiq_user') || getSetting('basiq_email') !== mail) {
    const u = await call('/users', { method: 'POST', body: { email: mail } });
    if (!u.id) throw new Error('Basiq did not return a user for your household.');
    setSetting('basiq_user', u.id);
    setSetting('basiq_email', mail);
    setSetting('basiq_last_sync', '');
  }
  // Australian households: dollars, formatted the Australian way, unless a currency was already chosen.
  if (!getSetting('currency')) { setSetting('currency', 'AUD'); setSetting('currency_locale', 'en-AU'); }
}

/** A one-time link to Basiq's consent page, where the household picks banks and signs in to them. */
export async function consentLink(action) {
  const user = getSetting('basiq_user');
  if (!user) throw new Error('Add your Basiq API key and email first.');
  const t = await token('CLIENT_ACCESS', user);
  const u = new URL(CONSENT);
  u.searchParams.set('token', t);
  // With a consent already in place Basiq's page opens on that consent; 'connect' goes straight to the bank list.
  if (action === 'manage' || action === 'connect') u.searchParams.set('action', action);
  return u.toString();
}

/** Forget Basiq. The accounts and transactions already read stay. Consent is withdrawn at Basiq or the bank. */
export function disconnect() {
  for (const k of ['basiq_key', 'basiq_user', 'basiq_email', 'basiq_last_sync', 'basiq_last_result', 'basiq_last_error', 'basiq_last_refresh']) setSetting(k, '');
  serverToken = { value: '', until: 0 };
}

// ---- Turning Basiq's replies into Ledger's rows --------------------------------

/** Basiq's account classes, as Ledger's account types. */
export function typeOf(a) {
  const t = String(a.class?.type || '').toLowerCase();
  const name = `${a.name || ''} ${a.class?.product || ''}`.toLowerCase();
  if (t === 'transaction') return 'checking';
  if (t === 'savings' || t === 'term-deposit') return 'savings';
  if (t === 'credit-card') return 'credit';
  if (t === 'mortgage') return 'mortgage';
  if (t === 'loan') return /car|auto|vehicle/.test(name) ? 'auto' : /home|mortgage/.test(name) ? 'mortgage' : 'loan';
  if (t === 'investment' || t === 'pension') return 'investment';   // super funds arrive as "pension"
  if (t === 'insurance') return 'insurance';
  return null;   // unknown: ingest guesses from the name
}

const seconds = (d) => { const ms = Date.parse(d || ''); return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0; };
const isoDay = (sec) => new Date(sec * 1000).toISOString().slice(0, 10);

async function institutions(ids) {
  let cache = {};
  try { cache = JSON.parse(getSetting('basiq_institutions', '{}') || '{}'); } catch { cache = {}; }
  for (const id of ids) {
    if (!id || cache[id]) continue;
    try {
      const i = await call(`/institutions/${encodeURIComponent(id)}`);
      cache[id] = i.shortName || i.name || id;
    } catch { cache[id] = id; }
  }
  setSetting('basiq_institutions', JSON.stringify(cache));
  return cache;
}

/** Ask the banks for new figures (at most every six hours; Basiq does the asking in the background). */
async function refresh(user, force) {
  const last = Number(getSetting('basiq_last_refresh')) || 0;
  if (!force && Date.now() - last < REFRESH_EVERY) return false;
  try {
    await call(`/users/${encodeURIComponent(user)}/connections/refresh`, { method: 'POST' });
    setSetting('basiq_last_refresh', String(Date.now()));
    return true;
  } catch { return false; }   // a failed refresh still lets the last figures be read
}

export async function sync({ force = false } = {}) {
  if (!connected()) throw new Error('Connect Basiq first.');
  const user = encodeURIComponent(getSetting('basiq_user'));
  const now = Math.floor(Date.now() / 1000);
  await refresh(getSetting('basiq_user'), force);

  const messages = new Set();
  const connections = await all(`/users/${user}/connections`);
  const accounts = await all(`/users/${user}/accounts`);
  const names = await institutions([...new Set([...accounts.map((a) => a.institution), ...connections.map((c) => c.institution?.id)].filter(Boolean))]);
  for (const c of connections) {
    const bank = names[c.institution?.id] || c.institution?.shortName || c.institution?.name || 'your bank';
    // Same wording SimpleFIN uses, so the "needs attention" notices work for both.
    if (['invalid', 'revoked', 'expired'].includes(String(c.status).toLowerCase())) messages.add(`Connection to ${bank} may need attention: reconnect it on Basiq's page.`);
  }
  if (!connections.length) messages.add('No banks are connected at Basiq yet. Press "Connect a bank" and follow Basiq\'s steps.');

  const seenAccounts = new Map();
  for (const a of accounts) {
    if (String(a.status || '').toLowerCase() === 'closed') continue;
    seenAccounts.set(a.id, {
      id: a.id,
      name: a.name || a.class?.product || 'Account',
      institution: names[a.institution] || 'Bank',
      balance: Number(a.balance) || 0,
      'available-balance': a.availableFunds != null && a.availableFunds !== '' ? Number(a.availableFunds) : null,
      'balance-date': seconds(a.lastUpdated),
      type: typeOf(a),
    });
  }

  // After the first read, the last ten days are read again: banks post late and pending ones settle.
  const last = Number(getSetting('basiq_last_sync')) || 0;
  const from = isoDay(last ? last - 10 * DAY : now - FIRST_SYNC_DAYS * DAY);
  const filter = encodeURIComponent(`transaction.postDate.gteq('${from}')`);
  // Pending ones may have no posting date yet, so they are asked for on their own.
  const pendingFilter = encodeURIComponent("transaction.status.eq('pending')");
  const raw = seenAccounts.size ? [
    ...await all(`/users/${user}/transactions?limit=500&filter=${filter}`, 200),
    ...await all(`/users/${user}/transactions?limit=500&filter=${pendingFilter}`, 10).catch(() => []),
  ] : [];
  const seenTx = new Set();
  const txs = [];
  for (const t of raw) {
    if (!seenAccounts.has(t.account) || seenTx.has(t.id)) continue;
    seenTx.add(t.id);
    const pending = String(t.status).toLowerCase() === 'pending';
    txs.push({
      id: t.id,
      account: t.account,
      amount: Number(t.amount),
      posted: pending ? 0 : seconds(t.postDate) || seconds(t.transactionDate),
      transacted_at: seconds(t.transactionDate) || seconds(t.postDate),
      pending,
      payee: t.enrich?.merchant?.businessName || '',
      description: t.description || '',
    });
  }

  const counts = ingest(seenAccounts, txs, now);
  applyNames();
  nameLoanPayments();
  const result = { at: Date.now(), ...counts, accounts: seenAccounts.size, messages: [...messages] };
  setSetting('basiq_last_sync', String(now));
  setSetting('basiq_last_result', JSON.stringify(result));
  return result;
}

export function status() {
  let lastResult = null;
  try { lastResult = JSON.parse(getSetting('basiq_last_result', 'null')); } catch { /* none yet */ }
  const again = [...new Set((lastResult?.messages || []).map((m) => /^Connection to (.+?) may need attention/i.exec(m)?.[1]).filter(Boolean))];
  const failed = getSetting('basiq_last_error');
  return {
    hasKey: hasKey(), connected: connected(), email: getSetting('basiq_email'),
    lastResult, lastError: failed, attention: connected() && (again.length || failed) ? { again, stale: [], failed } : null,
    sampleData: getSetting('sample_removed') !== '1',
    accounts: db.prepare('SELECT id, name, institution, type, balance FROM accounts WHERE sfin_id IS NOT NULL ORDER BY institution, name').all(),
  };
}

/** Reads every two hours while the app runs; the banks themselves are asked at most every six. */
export function startAutoSync() {
  const tick = async () => {
    if (!connected()) return;
    const last = (Number(getSetting('basiq_last_sync')) || 0) * 1000;
    if (Date.now() - last < 2 * HOUR) return;
    try { await sync(); setSetting('basiq_last_error', ''); } catch (e) { setSetting('basiq_last_error', e.message); }
  };
  setTimeout(tick, 25000);
  setInterval(tick, 10 * 60000);
}
