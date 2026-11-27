// Australian tax estimate for the financial year (server/autax.js): one column per person, since
// Australia taxes individuals. Figures are typed in once and saved as they are left; purchases from
// the bank that look work-related can be ticked as deductions.
import { useState } from 'react';
import { api, cents, dayShort, money, pct, useData } from '../lib';
import { NumField } from '../ui';

type Est = any;
const longDate = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString('en-AU', { day: 'numeric', month: 'long', year: 'numeric' });

function Line({ label, value, sub, strong, minus }: { label: string; value: number; sub?: string; strong?: boolean; minus?: boolean }) {
  if (!value && !strong) return null;
  return (
    <div className="row">
      <span className="grow">{strong ? <b>{label}</b> : label}{sub && <small>{sub}</small>}</span>
      <span className="num">{strong ? <b>{minus ? '−' : ''}{money(value)}</b> : `${minus ? '−' : ''}${money(value)}`}</span>
    </div>
  );
}

function Person({ i, p, save }: { i: number; p: any; save: (i: number, patch: any) => Promise<unknown> }) {
  const x = p.result, inp = p.input;
  const f = (k: string, label: string, hint?: string) => (
    <NumField key={k} label={label} value={inp[k] || ''} allowBlank placeholder="0" hint={hint} onSave={(v) => save(i, { [k]: v === '' ? 0 : Number(v) })} />
  );
  const flag = (k: string, label: string) => (
    <label className="check"><input type="checkbox" checked={!!inp[k]} onChange={(e) => save(i, { [k]: e.target.checked })} /> {label}</label>
  );
  return (
    <section className="card">
      <div className="card-head">
        <h2>{p.name}</h2>
        <span className={x.balance >= 0 ? 'good' : 'bad'}>{x.balance >= 0 ? `Refund about ${money(x.balance)}` : `Owe about ${money(-x.balance)}`}</span>
      </div>
      <div className="stack">
        <Line label="Taxable income" value={x.taxable} sub={`Income ${money(x.assessable)} less deductions ${money(x.deductions)}`} strong />
        <Line label="Tax on that income" value={x.bracketTax} sub={`Top rate ${pct(x.rate)}${x.room != null ? `, ${money(x.room)} until the next rate` : ''}`} />
        <Line label="Low income tax offset" value={x.lito} minus />
        <Line label="Medicare levy (2%)" value={x.medicare} />
        <Line label="Medicare levy surcharge" value={x.mls} sub={`${pct(x.mlsRate, 2)}: no private hospital cover`} />
        <Line label="HELP / HECS repayment" value={x.help} />
        <Line label="Franking credits" value={x.franking} minus />
        <Line label="Total for the year" value={x.total} sub={`${pct(x.effective, 1)} of income; ${pct(x.marginal)} on your next dollar`} strong />
        <Line label="PAYG already withheld" value={x.withheld} minus />
        <Line label={x.balance >= 0 ? 'Estimated refund' : 'Estimated to pay'} value={Math.abs(x.balance)} strong />
        {p.setAside.amount > 0 && <p className="advice">Put aside about <b>{pct(p.setAside.rate)}</b> of each side-income payment ({money(p.setAside.amount)} for the year): nobody withholds tax from ABN income.</p>}
        {x.superGuarantee > 0 && <small>Your employer should also pay about {money(x.superGuarantee)} into super this year (12%). That is not in your take-home pay.</small>}
      </div>
      <h3 className="group-title">Income for the year</h3>
      <div className="split two">
        {f('salary', 'Salary and wages (gross)', 'Before tax, after any salary sacrifice')}
        {f('withheld', 'Tax withheld (PAYG)', 'From your payslip or income statement, for the full year')}
        {f('abnIncome', 'Side income (ABN)', 'Tutoring, marking, contract work')}
        {f('abnExpenses', 'Side income costs')}
        {f('interest', 'Bank interest')}
        {f('dividends', 'Dividends received')}
        {f('franking', 'Franking credits')}
        {f('rental', 'Net rental income', 'Can be negative (negatively geared)')}
        {f('gains', 'Net capital gains', 'After the 50% discount for assets held over a year')}
        {f('reportableSuper', 'Reportable super', 'Salary-sacrificed super: on your income statement')}
        {f('other', 'Other income')}
      </div>
      <h3 className="group-title">Deductions</h3>
      <div className="split two">
        {f('work', 'Work-related expenses', 'Typed in; ticked purchases below are added on top')}
        {f('wfhHours', 'Hours worked from home', `At 70c an hour: ${money(x.wfh)}`)}
        {f('donations', 'Donations ($2 or more, to a DGR)')}
        {f('agent', 'Tax agent fees')}
        {f('otherDeductions', 'Other deductions', 'Income protection, union fees not ticked below')}
      </div>
      {p.claimedTotal > 0 && <p className="sub">Plus {money(p.claimedTotal)} of purchases ticked below.</p>}
      <div className="stack" style={{ marginTop: 10 }}>
        {flag('help', 'I have a HELP / HECS debt')}
        {flag('hospitalCover', 'I have private hospital cover (no Medicare levy surcharge)')}
      </div>
    </section>
  );
}

export default function AuTax() {
  const { data: e, reload } = useData<Est>('/api/autax');
  const [err, setErr] = useState('');
  const [showAll, setShowAll] = useState(false);
  if (!e) return null;
  const put = async (body: any) => { setErr(''); try { await api('/api/autax', { method: 'PUT', body }); reload(); } catch (x: any) { setErr(x.message); } };
  const save = (i: number, patch: any) => {
    const people = [0, 1].map((j) => (j === i ? patch : {}));
    return put({ people });
  };
  const claim = async (id: number, who: number, on: boolean) => { await api('/api/autax/claim', { method: 'POST', body: { id, who, on } }); reload(); };
  const total = e.people.reduce((s: number, p: any) => s + p.result.balance, 0);
  const hints = showAll ? e.hints : e.hints.slice(0, 15);

  return (
    <div className="stack">
      <section className="tiles">
        <div className="tile">
          <div className="label">Financial year</div>
          <div className="value">{e.label}</div>
          <div className="sub">Ends {longDate(e.ends)}</div>
        </div>
        <div className="tile">
          <div className="label">{total >= 0 ? 'Estimated refund' : 'Estimated to pay'}</div>
          <div className="value">{money(Math.abs(total))}</div>
          <div className={total >= 0 ? 'good' : 'bad'}>{e.people.length > 1 ? 'Both of you together' : 'At tax time'}</div>
        </div>
        <div className="tile">
          <div className="label">Pay into the bank so far</div>
          <div className="value">{money(e.bank.payInSoFar)}</div>
          <div className="sub">On track for about {money(e.bank.payInProjected)} after tax this year</div>
        </div>
        <div className="tile">
          <div className="label">Lodge by</div>
          <div className="value">{dayShort(e.lodgeBy)}</div>
          <div className="sub">{e.fy}, if you lodge yourself; later through a tax agent</div>
        </div>
      </section>

      <section className="card">
        <div className="card-head"><h2>Your household</h2></div>
        <p className="sub first">Australia taxes each person on their own, so a couple gets one estimate each. A partner and children still matter for the Medicare levy and its surcharge.</p>
        <div className="stack">
          <label className="check"><input type="checkbox" checked={e.partnered} onChange={(x) => put({ partnered: x.target.checked })} /> I have a spouse or de facto partner</label>
          <NumField label="Dependent children" value={e.children} onSave={(v) => put({ children: Number(v) })} />
        </div>
      </section>

      <div className={e.people.length > 1 ? 'split two' : 'stack'}>
        {e.people.map((p: any, i: number) => <Person key={i} i={i} p={p} save={save} />)}
      </div>

      <section className="card">
        <div className="card-head"><h2>Possible work deductions</h2></div>
        <p className="sub first">Purchases this financial year that often turn out to be work-related: stationery, tech, union and registration fees, phone and internet. Tick the ones that were for work, and keep the receipts. Only the work share of something you also use privately can be claimed.</p>
        {!e.hints.length && <p className="sub">Nothing yet. They appear here once your bank is connected or a file is imported.</p>}
        {hints.map((t: any) => (
          <div key={t.id} className="row">
            <span className="grow">{t.merchant}<small>{dayShort(t.date)}</small></span>
            <span className="num">{cents(-t.amount)}</span>
            {e.people.map((p: any, who: number) => (
              <label key={who} className="check" style={{ marginLeft: 10 }}>
                <input type="checkbox" checked={t.claimedBy === who} onChange={(x) => claim(t.id, who, x.target.checked)} /> {e.people.length > 1 ? p.name : 'Work'}
              </label>
            ))}
          </div>
        ))}
        {e.hints.length > 15 && <button className="link" onClick={() => setShowAll(!showAll)}>{showAll ? 'Show fewer' : `Show all ${e.hints.length}`}</button>}
      </section>

      <section className="card">
        <div className="card-head"><h2>Dates for {e.label}</h2></div>
        <div className="row"><span className="grow">Financial year ends</span><span>{longDate(e.ends)}</span></div>
        <div className="row"><span className="grow">Tax return due (lodging yourself)</span><span>{longDate(e.lodgeBy)}</span></div>
        <div className="row"><span className="grow">PAYG instalments, if the ATO has asked you for them</span><span>{e.instalments.map((d: string) => dayShort(d)).join(', ')}</span></div>
        <p className="sub">Through a registered tax agent you can usually lodge later, as long as you are on their books by 31 October.</p>
      </section>

      {err && <p className="error" role="alert">{err}</p>}
      <p className="sub">An estimate for Australian residents for the whole year, not tax advice. It leaves out the private health insurance rebate, the seniors and pensioners offset, foreign income, Division 293 and employee share schemes. The Medicare levy and surcharge thresholds and HELP thresholds are raised most years: check them on ato.gov.au. Rates used: {pct(e.bottomRate)} / 30% / 37% / 45%.</p>
    </div>
  );
}
