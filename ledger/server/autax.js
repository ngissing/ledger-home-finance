// Australian income tax estimate, per person, for the financial year (1 July to 30 June).
// Replaces the US estimate for Australian households: Australia taxes each person on their own,
// so a couple is two estimates side by side.
//
// What it works out: resident tax on taxable income, the low income tax offset, the Medicare levy
// (with its low-income shade-in), the Medicare levy surcharge for those without private hospital
// cover, HELP/HECS compulsory repayments, franking credits, and what PAYG already withheld leaves
// as a refund or a bill. Side (ABN) income gets a "set aside" rate. An estimate, not tax advice.
//
// Sources and confidence:
//  - Resident rates 2025-26 (16%), 2026-27 (15%), 2027-28 (14%): Treasury Laws Amendment (Cost of
//    Living Tax Cuts) Act 2024 and the 2025 Budget's further cut to the bottom rate.
//  - Low income tax offset ($700, shrinking from $37,500 to $66,667): unchanged since 2020-21.
//  - Medicare levy 2%; the low-income thresholds ($27,222 single, $45,907 family + $4,216 a child)
//    are the 2024-25 figures. They are raised most years: CHECK on ato.gov.au each July.
//  - Medicare levy surcharge thresholds ($101,000 single / $202,000 family) are 2025-26's. CHECK.
//  - HELP: the marginal system from 2025-26 ($67,000 threshold, 15c then 17c over $125,000).
//    The thresholds are indexed each year: CHECK for 2026-27 onward.
//  - Work from home fixed rate: 70c an hour (from 1 July 2024).
//  - Super guarantee 12% (from 1 July 2025).
import { db, getSetting, setSetting } from './db.js';

const RATES = {
  2026: { bottom: 0.16 },  // 2025-26 (the year ending 30 June 2026)
  2027: { bottom: 0.15 },  // 2026-27
  2028: { bottom: 0.14 },  // 2027-28 and after, as legislated
};
const brackets = (bottom) => [[18200, 0], [45000, bottom], [135000, 0.30], [190000, 0.37], [Infinity, 0.45]];
const MEDICARE = { rate: 0.02, single: 27222, family: 45907, perChild: 4216 };
const MLS = { single: [101000, 118000, 158000], family: [202000, 236000, 316000], perChildAfterFirst: 1500, rates: [0.01, 0.0125, 0.015] };
const HELP = { from: 67000, step: 125000, base: 8700, low: 0.15, high: 0.17 };
export const WFH_RATE = 0.70;
export const SUPER_GUARANTEE = 0.12;

/** The financial year a date falls in, named by the year it ends (2027 = 1 July 2026 to 30 June 2027). */
export const fyOf = (d = new Date()) => (d.getMonth() >= 6 ? d.getFullYear() + 1 : d.getFullYear());
export const fyLabel = (fy) => `${fy - 1}-${String(fy).slice(2)}`;
export const fySpan = (fy) => [`${fy - 1}-07-01`, `${fy}-07-01`];

function bracketTax(taxable, fy) {
  const table = brackets((RATES[fy] || RATES[fy > 2028 ? 2028 : 2026]).bottom);
  let tax = 0, floor = 0, rate = 0;
  for (const [top, r] of table) {
    if (taxable > floor) { tax += (Math.min(taxable, top) - floor) * r; rate = r; }
    floor = top;
  }
  const i = table.findIndex(([top]) => taxable <= top);
  return { tax, rate, top: table[i][0], room: table[i][0] === Infinity ? null : table[i][0] - taxable };
}

const lito = (t) => (t <= 37500 ? 700 : t <= 45000 ? 700 - 0.05 * (t - 37500) : t <= 66667 ? 325 - 0.015 * (t - 45000) : 0);

function medicareLevy(t, p) {
  const low = p.family ? MEDICARE.family + MEDICARE.perChild * p.children : MEDICARE.single;
  if (t <= low) return 0;
  return Math.min(MEDICARE.rate * t, 0.1 * (t - low));   // shaded in at 10c a dollar above the threshold
}

function surcharge(mlsIncome, p) {
  if (p.hospitalCover) return { rate: 0, amount: 0 };
  const extra = p.family ? Math.max(0, p.children - 1) * MLS.perChildAfterFirst : 0;
  const tiers = (p.family ? MLS.family : MLS.single).map((x) => x + extra);
  // For a family the test is on combined income, but each person pays on their own income.
  const tested = p.family ? mlsIncome + p.partnerIncome : mlsIncome;
  const tier = tiers.filter((x) => tested > x).length;
  const rate = tier ? MLS.rates[tier - 1] : 0;
  return { rate, amount: rate * mlsIncome };
}

function helpRepayment(income) {
  if (income <= HELP.from) return 0;
  if (income <= HELP.step) return HELP.low * (income - HELP.from);
  return HELP.base + HELP.high * (income - HELP.step);
}

const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const pos = (v) => Math.max(0, n(v));
const r0 = (v) => Math.round(v);

/**
 * One person. p:
 *   salary (gross, before tax, after salary sacrifice), withheld (PAYG for the year), reportableSuper,
 *   abnIncome, abnExpenses, interest, dividends (cash received), franking, rental (net, may be negative),
 *   gains (net capital gain after the 50% discount, may be 0), other,
 *   work, wfhHours, donations, agent, otherDeductions, claimed (from ticked purchases),
 *   help, hospitalCover, family, children, partnerIncome
 */
export function person(p, fy = fyOf()) {
  const abn = n(p.abnIncome) - pos(p.abnExpenses);
  const assessable = pos(p.salary) + abn + pos(p.interest) + pos(p.dividends) + pos(p.franking) + n(p.rental) + pos(p.gains) + pos(p.other);
  const wfh = pos(p.wfhHours) * WFH_RATE;
  const deductions = pos(p.work) + pos(p.claimed) + wfh + pos(p.donations) + pos(p.agent) + pos(p.otherDeductions);
  const taxable = Math.max(0, Math.floor(assessable - deductions));
  const b = bracketTax(taxable, fy);
  const offset = Math.min(b.tax, lito(taxable));
  const levy = medicareLevy(taxable, p);
  const mlsIncome = taxable + pos(p.reportableSuper) + Math.max(0, -n(p.rental));
  const mls = surcharge(mlsIncome, p);
  const help = p.help ? helpRepayment(taxable + pos(p.reportableSuper) + Math.max(0, -n(p.rental))) : 0;
  const incomeTax = b.tax - offset;
  const total = incomeTax + levy + mls.amount + help - pos(p.franking);
  const balance = pos(p.withheld) - total;   // above zero: a refund
  return {
    assessable: r0(assessable), deductions: r0(deductions), wfh: r0(wfh), taxable,
    bracketTax: r0(b.tax), lito: r0(offset), incomeTax: r0(incomeTax), medicare: r0(levy),
    mls: r0(mls.amount), mlsRate: mls.rate, help: r0(help), franking: r0(pos(p.franking)),
    total: r0(total), withheld: r0(pos(p.withheld)), balance: r0(balance),
    rate: b.rate, marginal: b.rate + (taxable > (p.family ? MEDICARE.family : MEDICARE.single) * 1.25 ? MEDICARE.rate : 0),
    room: b.room == null ? null : r0(b.room),
    superGuarantee: r0(pos(p.salary) * SUPER_GUARANTEE),
    effective: assessable > 0 ? total / assessable : 0,
  };
}

/** What the side (ABN) income adds to the bill, as a share of its gross: the rate to put aside. */
export function setAside(p, fy) {
  const gross = pos(p.abnIncome);
  if (!gross) return { rate: 0, amount: 0 };
  const extra = person(p, fy).total - person({ ...p, abnIncome: 0, abnExpenses: 0 }, fy).total;
  return { rate: Math.max(0, extra) / gross, amount: r0(Math.max(0, extra)) };
}

// ---- Stored answers, and what the transactions say ------------------------------------

const FIELDS = ['salary', 'withheld', 'reportableSuper', 'abnIncome', 'abnExpenses', 'interest', 'dividends', 'franking', 'rental', 'gains', 'other',
  'work', 'wfhHours', 'donations', 'agent', 'otherDeductions'];
const SIGNED = ['rental', 'abnIncome'];
const FLAGS = ['help', 'hospitalCover'];

function clean(b) {
  const amt = (v, signed) => { const x = Number(v); return Number.isFinite(x) && Math.abs(x) < 1e8 && (signed || x >= 0) ? Math.round(x * 100) / 100 : 0; };
  const people = (Array.isArray(b?.people) ? b.people : [{}]).slice(0, 2).map((p, i) => ({
    name: String(p?.name || (i ? 'Partner' : 'You')).trim().slice(0, 30),
    ...Object.fromEntries(FIELDS.map((k) => [k, amt(p?.[k], SIGNED.includes(k))])),
    ...Object.fromEntries(FLAGS.map((k) => [k, !!p?.[k]])),
    claimed: (Array.isArray(p?.claimed) ? p.claimed : []).map(Number).filter(Number.isInteger).slice(0, 500),
  }));
  return { people, children: Math.min(12, Math.max(0, Math.round(n(b?.children)))), partnered: !!b?.partnered };
}
const load = () => { try { return clean(JSON.parse(getSetting('au_tax', '{}') || '{}')); } catch { return clean({}); } };

// Purchases that often belong in a teacher's or office worker's work-related deductions. Only a hint:
// the household ticks the ones that really were for work.
const WORKLIKE = /officeworks|jb hi-?fi|harvey norman|the good guys|apple|microsoft|adobe|canva|zoom|dropbox|teachers? ?pay|teacher superstore|educational experience|modern teaching|aeu|ieu|union|stationery|kikki|smiggle|book ?depot|booktopia|dymocks|qbd|textbook|course|seminar|conference|registration|vit\b|teachers registration|working with children|wwc|first aid|st john|red cross training|telstra|optus|vodafone|internet|mobile/i;

function purchases(fy) {
  const [from, to] = fySpan(fy);
  return db.prepare(`SELECT t.id, t.date, t.merchant, t.amount FROM transactions t
    WHERE t.amount < 0 AND t.date >= ? AND t.date < ? AND t.split_of IS NULL AND t.pending = 0
    ORDER BY t.date DESC LIMIT 4000`).all(from, to);
}

function fromBank(fy) {
  const [from, to] = fySpan(fy);
  const incomeId = db.prepare("SELECT id FROM categories WHERE COALESCE(key, name) = 'Income'").get()?.id ?? -1;
  const pay = db.prepare('SELECT COALESCE(SUM(amount), 0) s, COUNT(*) c FROM transactions WHERE category_id = ? AND amount > 0 AND date >= ? AND date < ?').get(incomeId, from, to);
  const start = new Date(`${from}T00:00:00`), end = new Date(`${to}T00:00:00`), now = new Date();
  const done = Math.min(1, Math.max(1 / 365, (now - start) / (end - start)));
  return { payInSoFar: r0(pay.s), payments: pay.c, yearDone: done, payInProjected: r0(pay.s / done) };
}

export function estimate() {
  const fy = fyOf(), a = load();
  const all = purchases(fy);
  const byId = new Map(all.map((t) => [t.id, t]));
  const two = a.partnered && a.people.length > 1;
  const people = (two ? a.people : a.people.slice(0, 1)).map((p, i, list) => {
    const claimed = p.claimed.map((id) => byId.get(id)).filter(Boolean).reduce((s, t) => s - t.amount, 0);
    const other = two ? list[1 - i] : null;
    const partnerIncome = other ? pos(other.salary) + n(other.abnIncome) - pos(other.abnExpenses) + pos(other.interest) + pos(other.dividends) : 0;
    const input = { ...p, claimed, family: two || a.children > 0, children: a.children, partnerIncome };
    return { name: p.name, input: p, claimedTotal: r0(claimed), result: person(input, fy), setAside: setAside(input, fy) };
  });
  const claimedIds = new Set(a.people.flatMap((p) => p.claimed));
  const hints = all.filter((t) => WORKLIKE.test(t.merchant) || claimedIds.has(t.id)).slice(0, 80)
    .map((t) => ({ ...t, claimedBy: a.people.findIndex((p) => p.claimed.includes(t.id)) }));
  const [, end] = fySpan(fy);
  return {
    fy, label: fyLabel(fy), ends: `${fy}-06-30`, lodgeBy: `${fy}-10-31`, partnered: a.partnered, children: a.children,
    people, hints, bank: fromBank(fy), bottomRate: (RATES[fy] || RATES[2028]).bottom, wfhRate: WFH_RATE, superGuarantee: SUPER_GUARANTEE,
    instalments: [`${fy - 1}-10-28`, `${fy}-02-28`, `${fy}-04-28`, `${fy}-07-28`], nextFyStarts: end,
  };
}

export function installAuTax(app) {
  app.get('/api/autax', (_req, res) => res.json(estimate()));
  app.put('/api/autax', (req, res) => {
    const cur = load(), b = req.body || {};
    const next = clean({ ...cur, ...b, people: Array.isArray(b.people) ? b.people.map((p, i) => ({ ...cur.people[i], ...p })) : cur.people });
    setSetting('au_tax', JSON.stringify(next));
    res.json(estimate());
  });
  // Tick or untick a purchase as a work deduction for one person.
  app.post('/api/autax/claim', (req, res) => {
    const a = load(), id = Number(req.body?.id), who = req.body?.who === 1 ? 1 : 0, on = !!req.body?.on;
    while (a.people.length <= who) a.people.push(clean({ people: [{}, {}] }).people[a.people.length]);
    for (const p of a.people) p.claimed = p.claimed.filter((x) => x !== id);
    if (on && Number.isInteger(id)) a.people[who].claimed.push(id);
    setSetting('au_tax', JSON.stringify(clean(a)));
    res.json(estimate());
  });
}
