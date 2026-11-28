// The bank connection for Australian households: Basiq, through the Consumer Data Right (server/basiq.js).
// Step one keeps a Basiq API key and an email; step two opens Basiq's consent page, where the
// household picks banks and signs in to them; then Ledger reads the accounts.
import { useState } from 'react';
import { api, useData } from '../lib';

const ago = (ms: number) => {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'} ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} hour${h === 1 ? '' : 's'} ago`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? '' : 's'} ago`;
};

export function BasiqCard({ onChanged }: { onChanged: () => void }) {
  const { data: s, reload } = useData('/api/basiq');
  const [key, setKey] = useState('');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [opened, setOpened] = useState(false);
  if (!s) return null;

  const run = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label); setErr('');
    try { await fn(); } catch (e: any) { setErr(e.message); }
    setBusy(''); reload(); onChanged();
  };
  // The consent page opens in a new tab. The tab is opened before the request, so a phone's
  // pop-up blocker treats it as the tap's own window.
  const openConsent = (get: () => Promise<{ link: string }>) => run('Opening Basiq…', async () => {
    const tab = window.open('about:blank', '_blank');
    try {
      const { link } = await get();
      if (tab) tab.location.href = link; else location.href = link;
      setOpened(true);
    } catch (e) { tab?.close(); throw e; }
  });
  const setup = (e: React.FormEvent) => {
    e.preventDefault();
    if (!key.trim()) return setErr('Paste your Basiq API key.');
    if (!email.trim()) return setErr('Add an email address for Basiq.');
    openConsent(async () => { const r = await api('/api/basiq/setup', { method: 'POST', body: { key, email } }); setKey(''); return r; });
  };
  const needsPassword = !s.passwordSet && !s.locked && s.networkOpen;
  const r = s.lastResult;

  return (
    <section className="card" data-go="bank-token">
      <div className="card-head"><h2>Basiq bank sync</h2>{s.connected && r?.accounts > 0 && <span className="good">Connected</span>}</div>
      {s.demo ? <p className="sub first">Bank connections are switched off in the demo.</p> : !s.connected ? (
        <>
          <p className="sub first">
            Ledger reads Australian banks through Basiq, an accredited open-banking (Consumer Data Right) provider.
            You sign in to your bank on Basiq's consent page, never here, and you can withdraw consent at any time from your bank's app.
            It is optional: without it you can still add purchases yourself or import a CSV from your bank.
            {s.sampleData ? ' Your first sync replaces the sample data with your real accounts.' : ''}
          </p>
          <div className="key-guide">
            <ol>
              <li><b>Make a Basiq account</b> and an application in its dashboard. <a className="button" href="https://dashboard.basiq.io/" target="_blank" rel="noreferrer">Open Basiq in a new tab</a></li>
              <li><b>In the application, open API keys</b> and create one. Copy the whole key.</li>
              <li><b>Paste it below with your email</b> and press Continue. Basiq's consent page opens in a new tab.</li>
              <li><b>Choose your bank and agree</b> on Basiq's page, then come back here and press Sync now.</li>
            </ol>
          </div>
          <p className="sub"><b>Good to know:</b> Basiq's free developer plan is meant for testing. Before connecting real accounts, check in its dashboard that your application can reach real banks (not only Basiq's test bank) and what that costs.</p>
          {needsPassword ? (
            <p className="advice">Set a password in the box above first. The boxes for Basiq appear here once you have.</p>
          ) : (
            <form onSubmit={setup} noValidate className="token-form">
              <label className="field"><span>Basiq API key</span>
                <input type="password" value={key} autoComplete="off" spellCheck={false} placeholder="Paste the key from the Basiq dashboard" disabled={!!busy} onChange={(e) => { setKey(e.target.value); setErr(''); }} />
              </label>
              <label className="field"><span>Email for Basiq</span>
                <input type="email" value={email} placeholder={s.email || 'you@example.com'} disabled={!!busy} onChange={(e) => { setEmail(e.target.value); setErr(''); }} />
              </label>
              <button type="submit" className="primary" disabled={!!busy}>Continue</button>
            </form>
          )}
        </>
      ) : (
        <>
          <p className="sub first">
            {r ? `Last synced ${ago(r.at)}: ${r.added} new transaction${r.added === 1 ? '' : 's'} across ${r.accounts} account${r.accounts === 1 ? '' : 's'}.` : 'Connected to Basiq. Once you have agreed on Basiq\'s page, press Sync now.'}{' '}
            Ledger reads Basiq every two hours while it's running and asks your banks for new figures about four times a day.
          </p>
          {opened && <p className="advice">Finished on Basiq's page? Press Sync now. A new bank can take a minute or two to arrive.</p>}
          <div className="add-actions" style={{ flexWrap: 'wrap' }}>
            <button className="primary" disabled={!!busy} onClick={() => run('Syncing… the first read can take a minute', () => api('/api/basiq/sync', { method: 'POST' }))}>Sync now</button>
            <button disabled={!!busy} onClick={() => openConsent(() => api('/api/basiq/link', { method: 'POST', body: { action: 'connect' } }))}>Connect a bank</button>
            <button disabled={!!busy} onClick={() => openConsent(() => api('/api/basiq/link', { method: 'POST', body: { action: 'manage' } }))}>Manage consents</button>
            <button disabled={!!busy} onClick={() => confirm('Disconnect Basiq? Your accounts and transactions stay, but they stop updating. To withdraw consent itself, use "Manage consents" first or your bank\'s app.') && run('', () => api('/api/basiq/disconnect', { method: 'POST' }))}>Disconnect</button>
          </div>
        </>
      )}
      {busy && <p className="sub" role="status">{busy}</p>}
      {err && <p className="error" role="alert">{err}</p>}
      {!err && s.lastError && <p className="error">The last automatic sync failed: {s.lastError}</p>}
      {r?.messages?.length > 0 && (
        <div className="advice">
          <p><b>Messages about your banks</b></p>
          {r.messages.map((m: string) => <p key={m}>{m}</p>)}
        </div>
      )}
    </section>
  );
}
