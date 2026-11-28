// Import transactions from a CSV file exported by a bank or card (for
// accounts the bank feed can't reach, such as Apple Card).
import { nameLoanPayments, loanFor, paymentName } from './loans.js';
import { applyNames, friendlyName } from './names.js';
import crypto from 'node:crypto';
import { db } from './db.js';
import { findWaiting, settle } from './waiting.js';
import { makeCategorizer, removeSampleData } from './simplefin.js';

/** Minimal CSV reader: handles quoted fields, embedded commas and newlines. */
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((f) => f.trim() !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== '')) rows.push(row);
  return rows;
}

const find = (headers, patterns, skip = () => false) => {
  for (const p of patterns) {
    const i = headers.findIndex((h, j) => p.test(h) && !skip(h, j));
    if (i >= 0) return i;
  }
  return -1;
};

// Dates. Australian banks write day first (27/11/2026), American ones month first (11/27/2026). A file is
// read one way throughout: day first unless one of its dates can only be month first, so 03/11/2026 in an
// Australian file is 3 November. Also read: 2026-11-27, 27 Nov 2026, 27-Nov-26, Nov 27, 2026, with or
// without a time after it.
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const NUMERIC = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})(?:\D|$)/;
const year4 = (y) => (y.length === 2 ? '20' + y : y);
const iso = (y, m, d) => {
  const mm = Number(m), dd = Number(d);
  if (!(mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31)) return null;
  return `${year4(String(y))}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
};
// UBank writes the time first ("17:40 27-11-26"); others put it after the date or leave it out.
const LEADING_TIME = /^\d{1,2}:\d{2}(?::\d{2})?\s*(?:[ap]\.?m\.?)?\s+/i;
function toDate(v, dayFirst = true) {
  const s = String(v || '').trim().replace(LEADING_TIME, '');
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return iso(m[1], m[2], m[3]);
  m = s.match(NUMERIC);
  if (m) return dayFirst ? iso(m[3], m[2], m[1]) : iso(m[3], m[1], m[2]);
  m = s.match(/^(\d{1,2})[\s-]([a-z]{3,9})\.?[\s-,]+(\d{2,4})/i);   // 27 Nov 2026, 27-Nov-26
  const mon = m && (MONTHS[m[2].slice(0, 4).toLowerCase()] ?? MONTHS[m[2].slice(0, 3).toLowerCase()]);
  if (mon) return iso(m[3], mon, m[1]);
  m = s.match(/^([a-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})/i);           // Nov 27, 2026
  if (m && MONTHS[m[1].slice(0, 3).toLowerCase()]) return iso(m[3], MONTHS[m[1].slice(0, 3).toLowerCase()], m[2]);
  return null;
}
/** Whether a file's numeric dates are day first: yes unless one of them can only be month first. */
function dayFirstIn(cells) {
  let dayFirst = null;
  for (const c of cells) {
    const m = String(c || '').trim().replace(LEADING_TIME, '').match(NUMERIC);
    if (!m) continue;
    if (Number(m[1]) > 12) return true;
    if (Number(m[2]) > 12) dayFirst = false;
  }
  return dayFirst ?? true;
}
// Amounts: $1,234.56, -12.40, +2450.12, (12.40), 12.40 DR, 12.40 CR, with a real minus sign or a hyphen.
const toNumber = (v) => {
  let s = String(v ?? '').trim().replace(/−/g, '-');
  if (!s) return null;
  let sign = 1;
  const dc = s.match(/\s*(CR|DR)$/i);
  if (dc) { sign = dc[1].toUpperCase() === 'DR' ? -1 : 1; s = s.slice(0, dc.index); }
  const n = Number(s.replace(/[$,\s]|AUD/gi, '').replace(/^\((.*)\)$/, '-$1'));
  return Number.isFinite(n) ? n * sign : null;
};

// A bank's export can list charges that are still pending ("Pending: CKCD AUTH 11/16 WHATABURGER 14").
// They aren't transactions yet: the date beside them is a guess at when they'll post
// and the wording changes when they do. So they are kept as waiting entries, the same
// as a purchase typed in by hand, and the posted version takes each one over later.
const PENDING = /^(?:memo\s?post:\s*)?pending:\s*/i;
const AUTH = /^(?:(?:ckcd auth|pos db|pos debit|pos purchase|debit card purchase|ach debit)\s+)?(?:(\d{1,2})\/(\d{1,2})\s+)?/i;
const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/** A pending row's merchant without the bank's boilerplate, and the day of the purchase (never in the future). */
function pendingDetails(merchant, date) {
  const today = todayIso();
  const text = merchant.replace(PENDING, '');
  const m = AUTH.exec(text);
  const name = text.slice(m[0].length).replace(/^AC-/i, '').trim() || text;
  if (m[1]) {
    const y = Number(today.slice(0, 4));
    for (const year of [y, y - 1]) {
      const d = `${year}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
      if (!Number.isNaN(Date.parse(d)) && d <= today) return { name, date: d };
    }
  }
  return { name, date: date > today ? today : date };
}

/**
 * The columns of a file with no header row, as CommBank and ANZ export them: date, amount, description and,
 * for CommBank, the balance after it. Found by what the cells hold: the date column, the numeric columns
 * (the first is the amount, a second the balance), and the longest text column as the description.
 */
function guessColumns(rows) {
  const sample = rows.slice(0, 40), width = Math.max(...sample.map((r) => r.length));
  const share = (i, test) => { const vals = sample.map((r) => String(r[i] ?? '').trim()).filter(Boolean); return vals.length ? vals.filter(test).length / vals.length : 0; };
  const cols = [...Array(width).keys()];
  const date = cols.find((i) => share(i, (v) => toDate(v) != null) > 0.8) ?? -1;
  const numeric = cols.filter((i) => i !== date && share(i, (v) => toNumber(v) != null) > 0.8);
  const text = cols.filter((i) => i !== date && !numeric.includes(i))
    .sort((a, b) => sample.reduce((t, r) => t + String(r[b] ?? '').length, 0) - sample.reduce((t, r) => t + String(r[a] ?? '').length, 0));
  return { date, merchant: [text[0] ?? -1], amount: numeric[0] ?? -1, debit: -1, credit: -1, balance: numeric[1] ?? -1, type: -1, from: -1, to: -1, account: -1, category: -1 };
}

/** Read a CSV into rows of { date, merchant, amount, balance } where spending is negative. */
export function readFile(text, flip) {
  let rows = parseCsv(String(text || ''));
  if (!rows.length) throw new Error("That file doesn't have any transactions in it.");
  // A header row is one whose cells aren't a date: some banks (CommBank, ANZ) send none.
  const headerless = rows[0].some((c) => toDate(c) != null);
  let col;
  if (headerless) col = guessColumns(rows);
  else {
    const headers = rows[0].map((h) => h.trim().toLowerCase());
    rows = rows.slice(1);
    const notCard = (h) => /credit card|debit card/.test(h);
    col = {
      date: find(headers, [/^transaction date$/, /^date$/, /^effective date$/, /^posted date$/, /^posting date$/, /^value date$/, /date/]),
      // Several columns can name the other side; each row uses the first that isn't blank (NAB fills
      // "Merchant Name" only for purchases, and "Transaction Details" always).
      merchant: [/^merchant name$/, /^merchant$/, /^payee$/, /^description$/, /^narrative$/, /^transaction details$/, /^details$/, /^memo$/, /description|narrative|details|payee|merchant|memo|reference/]
        .map((p) => headers.findIndex((h) => p.test(h))).filter((i, k, a) => i >= 0 && a.indexOf(i) === k),
      amount: find(headers, [/^amount$/, /^amount/, /amount/], (h) => /debit|credit|balance|withdraw|deposit/.test(h)),
      debit: find(headers, [/^debit/, /debit/, /withdrawal/, /money out/, /paid out/], notCard),
      credit: find(headers, [/^credit/, /credit/, /deposit/, /money in/, /paid in/], notCard),
      balance: find(headers, [/^balance$/, /balance/]),
      type: find(headers, [/^type$/, /transaction type/]),
      // Files that hold several accounts: UBank names the account money left (From) and arrived in (To).
      from: find(headers, [/^from account$/]),
      to: find(headers, [/^to account$/]),
      account: find(headers, [/^account$/, /^account name$/]),
      category: find(headers, [/^category$/, /^categories$/]),
    };
  }
  if (col.date < 0 || !col.merchant.length || col.merchant[0] < 0 || (col.amount < 0 && col.debit < 0 && col.credit < 0)) {
    throw new Error("Couldn't find date, description, and amount columns in that file. Export it as CSV and try again.");
  }
  const dayFirst = dayFirstIn(rows.map((r) => r[col.date]));
  const out = [];
  for (const r of rows) {
    const date = toDate(r[col.date], dayFirst);
    let amount = col.amount >= 0 ? toNumber(r[col.amount]) : null;
    if (amount == null && (col.debit >= 0 || col.credit >= 0)) {
      const debit = col.debit >= 0 ? toNumber(r[col.debit]) : null, credit = col.credit >= 0 ? toNumber(r[col.credit]) : null;
      if (debit) amount = -Math.abs(debit);
      else if (credit) amount = Math.abs(credit);
    }
    if (!date || amount == null || amount === 0) continue;
    const said = col.merchant.map((i) => String(r[i] ?? '').trim()).find(Boolean);
    const merchant = String(said || 'Unknown').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Unknown';
    const balance = col.balance >= 0 ? toNumber(r[col.balance]) : null;
    const cell = (i) => (i >= 0 ? String(r[i] ?? '').trim() : '');
    // The account the row belongs to: where money left for a debit, where it arrived for a credit.
    const account = cell(col.account) || (amount < 0 ? cell(col.from) || cell(col.to) : cell(col.to) || cell(col.from));
    out.push({ date, merchant, amount, balance, account, bankCategory: cell(col.category), type: col.type >= 0 ? String(r[col.type] || '').toLowerCase() : '', pending: PENDING.test(merchant) });
  }
  if (!out.length) throw new Error("Couldn't read any transactions from that file.");
  // Card exports usually list purchases as positive numbers. Detect that from
  // a Type column when there is one, otherwise from which sign is more common.
  const purchases = out.filter((t) => /purchase|sale|debit/.test(t.type));
  const suggestFlip = col.amount >= 0 && (purchases.length ? purchases.filter((t) => t.amount > 0).length > purchases.length / 2 : out.filter((t) => t.amount > 0).length > out.length * 0.6);
  const useFlip = flip == null ? suggestFlip : !!flip;
  for (const t of out) if (useFlip) t.amount = -t.amount;
  return { rows: out, suggestFlip, flipped: useFlip };
}

/**
 * The account's balance at the end of the file, where the file lists a balance beside each row: the row on
 * the latest date, taking the file's own order for rows on the same day (banks list newest first or last).
 */
function closingBalance(rows) {
  const withBal = rows.filter((r) => r.balance != null && !r.pending);
  if (!withBal.length) return null;
  const newestFirst = withBal[0].date > withBal.at(-1).date;
  const last = withBal.reduce((best, r) => (r.date > best.date || (r.date === best.date && !newestFirst) ? r : best), newestFirst ? withBal.at(-1) : withBal[0]);
  return { date: last.date, balance: last.balance };
}

function accountsIn(rows) {
  const by = new Map();
  for (const r of rows) {
    if (!r.account) continue;
    const a = by.get(r.account) || { name: r.account, count: 0, from: r.date, to: r.date };
    a.count++; if (r.date < a.from) a.from = r.date; if (r.date > a.to) a.to = r.date;
    by.set(r.account, a);
  }
  return by.size > 1 ? [...by.values()].sort((a, b) => b.count - a.count) : [];
}

export function preview(text, flip) {
  const { rows: all, suggestFlip, flipped } = readFile(text, flip);
  const rows = all.filter((r) => !r.pending).length ? all.filter((r) => !r.pending) : all;
  const dates = rows.map((r) => r.date).sort();
  return {
    pending: all.filter((r) => r.pending).length,
    count: rows.length, from: dates[0], to: dates.at(-1), suggestFlip, flipped,
    spending: Math.round(-rows.filter((r) => r.amount < 0).reduce((a, r) => a + r.amount, 0) * 100) / 100,
    sample: rows.slice(0, 6).map(({ date, merchant, amount }) => ({ date, merchant, amount })),
    closing: closingBalance(rows),
    // More than one account in the file: each is listed so it can go to an account of its own.
    accounts: accountsIn(all),
  };
}

// Fingerprints of file rows the bank connection has since taken over (server/simplefin.js), so the same file,
// or one that overlaps it, can be brought in again without adding them back.
db.exec('CREATE TABLE IF NOT EXISTS file_rows (id TEXT PRIMARY KEY)');
if (!db.prepare('PRAGMA table_info(file_rows)').all().some((c) => c.name === 'tx_id')) db.exec('ALTER TABLE file_rows ADD COLUMN tx_id INTEGER');

// The bank's own categories (UBank and others put one on every row), as Ledger's. A merchant rule the
// household has taught Ledger still wins; a bank category with no match here falls back to Ledger's guess.
// A few that Australian banks use and Ledger had no home for get categories of their own when first seen.
const BANK_CATEGORIES = [
  [/^groceries/i, 'Groceries'],
  [/eating|drinking out|takeaway|food delivery|restaurant|cafe|alcohol/i, 'Dining out'],
  [/petrol|fuel|parking|vehicle|car |tolls|public transport|transport/i, 'Gas and car'],
  [/utilities|phone|internet|electricity|gas bill|water/i, 'Bills and utilities'],
  [/subscription|apps|streaming/i, 'Subscriptions'],
  [/insurance/i, 'Insurance'],
  [/health|medical|pharmacy|gym|fitness/i, 'Health'],
  [/holiday|travel|accommodation/i, 'Travel'],
  [/entertainment|hobbies|books|games/i, 'Entertainment'],
  [/shopping|clothing|electronics|furniture|homewares|beauty|grooming|gifts|renovation|maintenance/i, 'Shopping'],
  [/^rent|mortgage|housing/i, 'Rent'],
  [/salary|wages|^income/i, 'Income'],
  [/transfer/i, 'Transfer'],
  [/fees|interest charged/i, 'Fees and interest'],
  [/children|family|childcare|kids/i, 'Kids and family', '🧸', '#c27ba0'],
  [/work expenses/i, 'Work expenses', '💼', '#5b6b8c'],
  [/professional services/i, 'Professional services', '🧾', '#7a7f8c'],
  [/donation|charity/i, 'Donations', '🎗️', '#b0413e'],
  [/education|school|tuition/i, 'Education', '🎓', '#3f7fbf'],
  [/pets?$/i, 'Pets'],
];
function bankCategorizer(accountType) {
  const categorize = makeCategorizer();
  const find = db.prepare('SELECT id FROM categories WHERE COALESCE(key, name) = ? OR name = ? LIMIT 1');
  const rule = db.prepare('SELECT 1 FROM rules WHERE merchant = ?');
  const made = new Map();
  const idFor = (name, icon, color) => {
    if (made.has(name)) return made.get(name);
    let id = find.get(name, name)?.id;
    if (!id && name === 'Rent') id = find.get('Housing', 'Housing')?.id;
    if (!id && icon) {
      const sort = (db.prepare("SELECT MAX(sort) m FROM categories WHERE kind = 'expense'").get().m || 10) + 0.1;
      id = Number(db.prepare("INSERT INTO categories (name, icon, color, kind, fixed, budget, sort) VALUES (?, ?, ?, 'expense', 0, 0, ?)").run(name, icon, color, sort).lastInsertRowid);
    }
    made.set(name, id ?? null);
    return id ?? null;
  };
  return (merchant, amount, bankCategory) => {
    if (bankCategory && !rule.get(merchant)) {
      const hit = BANK_CATEGORIES.find(([re]) => re.test(bankCategory));
      if (hit && !(hit[1] === 'Income' && amount < 0)) {
        const id = idFor(hit[1], hit[2], hit[3]);
        if (id) return id;
      }
    }
    return categorize(merchant, amount, accountType);
  };
}

export function importFile(text, flip, accountId, only) {
  const { rows: all } = readFile(text, flip);
  // `only`: the one account of a several-account file that goes into this Ledger account.
  return importRows(only == null ? all : all.filter((r) => r.account === only), accountId);
}

export function importRows(rows, accountId) {
  const account = db.prepare('SELECT id, type, manual FROM accounts WHERE id = ?').get(Number(accountId));
  if (!account) throw new Error('Choose an account to import into.');
  const pick = bankCategorizer(account.type);
  const categorize = (merchant, amount) => pick(merchant, amount, '');
  const claimRule = db.prepare('SELECT pct, kind FROM deduct_rules WHERE ? LIKE merchant ORDER BY length(merchant) DESC LIMIT 1');
  // A row is already here under its own fingerprint, or was and the bank's entry has since taken it over (file_rows).
  const exists = db.prepare('SELECT date FROM transactions WHERE sfin_id = ?1 UNION ALL SELECT (SELECT date FROM transactions WHERE id = f.tx_id) FROM file_rows f WHERE f.id = ?1');
  const insert = db.prepare('INSERT INTO transactions (account_id, date, merchant, amount, category_id, notes, sfin_id, deduct_pct, deduct_kind) VALUES (?,?,?,?,?,?,?,?,?)');
  // Each row gets a fingerprint, so importing the same file twice (or two
  // overlapping months) doesn't create duplicates. Identical rows on the same
  // day are told apart by their position.
  const seen = {};
  // Rows the bank feed already delivered are skipped too: a row counts as
  // already here if this account has a synced transaction with the same date
  // and amount that an earlier row in this file hasn't been matched to.
  // A purchase that was split across categories is matched by its whole amount (its own row plus its parts).
  // Rows that came from an earlier file count as well (2026-11-24): months first loaded from statements are
  // worded differently in the bank's own export, so their fingerprints never match, and without this a file
  // reaching back that far added them all again. Only rows that were here before this import began count
  // (`before`), so two alike in one file are still two; and a row of this file that is matched some other way
  // (its fingerprint, or a waiting entry it took over) uses up one of the matches for its day and amount.
  // `before` is read after the sample data is cleared (below): new rows can reuse the ids the sample rows
  // freed, and read earlier they would count as already here (found 2026-11-28 on a first UBank import,
  // where a second charge of the same amount on the same day was skipped).
  let before = 0;
  const synced = db.prepare(`SELECT COUNT(*) n FROM transactions t WHERE account_id = ? AND date = ? AND split_of IS NULL AND waiting = 0 AND (sfin_id IS NULL OR sfin_id NOT LIKE 'csv:%' OR t.id <= ?)
    AND ABS(amount + COALESCE((SELECT SUM(k.amount) FROM transactions k WHERE k.split_of = t.id), 0) - ?) < 0.005`);
  const matched = {};
  let added = 0, skipped = 0, pendingAdded = 0, pendingKnown = 0;
  // Only an account the bank reports on can have entries waiting for the bank.
  const waits = account.type !== 'cash' && !account.manual;
  const posted = waits ? rows.filter((t) => !t.pending) : rows;
  const pending = waits ? rows.filter((t) => t.pending) : [];
  const insertWaiting = db.prepare('INSERT INTO transactions (account_id, date, merchant, amount, category_id, notes, manual, waiting) VALUES (?,?,?,?,?,?,1,1)');
  db.exec('BEGIN');
  try {
    removeSampleData();
    before = db.prepare('SELECT COALESCE(MAX(id), 0) m FROM transactions').get().m;
    // Pending charges: one you've already entered is left alone; the rest are added as waiting.
    const used = new Set();
    for (const t of pending) {
      const { name, date } = pendingDetails(t.merchant, t.date);
      const mine = findWaiting(account.id, date, t.amount, name, used);
      if (mine) { used.add(mine.id); pendingKnown++; continue; }
      const loan = t.amount < 0 ? loanFor(name, t.amount) : null;
      const shown = loan ? paymentName(loan) : friendlyName(name, t.amount) || name;
      const id = Number(insertWaiting.run(account.id, date, shown, t.amount, categorize(name, t.amount, account.type), `Pending at the bank, from a file${shown === name ? '' : ` (${name})`}`).lastInsertRowid);
      used.add(id);
      pendingAdded++;
    }
    for (const t of posted) {
      const key = `${account.id}|${t.date}|${t.amount.toFixed(2)}|${t.merchant}`;
      seen[key] = (seen[key] || 0) + 1;
      const id = 'csv:' + crypto.createHash('sha1').update(`${key}|${seen[key]}`).digest('hex').slice(0, 20);
      const sameDay = `${t.date}|${t.amount.toFixed(2)}`;
      const here = exists.get(id);
      if (here) { if (here.date === t.date) matched[sameDay] = (matched[sameDay] || 0) + 1; skipped++; continue; }
      // A purchase you typed in ahead of the statement: this row takes over your entry.
      const mine = findWaiting(account.id, t.date, t.amount, t.merchant);
      if (mine) { settle(mine.id, id, t.date, t.amount, t.merchant); matched[sameDay] = (matched[sameDay] || 0) + 1; added++; continue; }
      if ((matched[sameDay] || 0) < synced.get(account.id, t.date, before, t.amount).n) { matched[sameDay] = (matched[sameDay] || 0) + 1; skipped++; continue; }
      const claim = t.amount < 0 ? claimRule.get(t.merchant) : null;
      insert.run(account.id, t.date, t.merchant, t.amount, pick(t.merchant, t.amount, t.bankCategory), '', id, claim?.pct ?? 0, claim?.kind ?? 'vipkid');
      added++;
    }
    db.exec('COMMIT');
    applyNames();
    nameLoanPayments();
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  // A file that lists balances sets the account's balance, for an account that only gets its figures from
  // files (never one a bank connection keeps up to date), and only if it is newer than what was there.
  let balance = null;
  const closing = closingBalance(rows);
  const acc = db.prepare('SELECT sfin_id, balance_at FROM accounts WHERE id = ?').get(account.id);
  if (closing && !acc.sfin_id) {
    const at = Date.parse(`${closing.date}T23:59:00`);
    if (!acc.balance_at || at >= acc.balance_at) {
      db.prepare('UPDATE accounts SET balance = ?, balance_at = ? WHERE id = ?').run(closing.balance, at, account.id);
      db.prepare('INSERT INTO balance_history (account_id, date, balance) VALUES (?,?,?) ON CONFLICT(account_id, date) DO UPDATE SET balance = excluded.balance').run(account.id, closing.date, closing.balance);
      balance = closing;
    }
  }
  return { added, skipped, pendingAdded, pendingKnown, balance };
}
