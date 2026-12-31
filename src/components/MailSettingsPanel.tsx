import React, { useCallback, useEffect, useState } from 'react';
import { Mail, Search, Send, Eye, Save } from 'lucide-react';

// Settings > Mail: NovaCloud outbound relay / smart-host SMTP GUI,
// SMTP+IMAP auto-discovery, branded templates with preview, test send.
// NovaCloud is the infrastructure console; Nova Horizon is the suite.
type TemplateId = 'password_reset' | 'email_verify' | 'test';
interface Candidate {
  protocol: 'smtp' | 'imap'; host: string; port: number;
  security: string; username: string; source: string; detail: string;
}

export const MailSettingsPanel: React.FC<{ isLight: boolean }> = ({ isLight }) => {
  const [form, setForm] = useState<any>(null);
  const [password, setPassword] = useState('');
  const [state, setState] = useState('not_configured');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [discoverEmail, setDiscoverEmail] = useState('');
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [templateId, setTemplateId] = useState<TemplateId>('password_reset');
  const [preview, setPreview] = useState<{ subject: string; text: string; html: string } | null>(null);
  const [testTo, setTestTo] = useState('');

  const card = `p-5 rounded-xl border ${isLight ? 'bg-white border-slate-200 shadow-xs' : 'bg-slate-900/80 border-slate-800'}`;
  const input = `w-full px-3 py-2 text-xs rounded-md border focus:outline-hidden ${
    isLight ? 'bg-slate-50 border-slate-300 text-slate-900 focus:border-cyan-500'
      : 'bg-slate-950 border-slate-800 text-white focus:border-cyan-500'}`;
  const label = `block text-xs font-semibold mb-1 ${isLight ? 'text-slate-700' : 'text-slate-300'}`;
  const btn = 'flex items-center gap-2 px-3.5 py-2 bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs rounded-lg transition-colors cursor-pointer';

  const load = useCallback(async () => {
    const res = await fetch('/api/novamail/settings');
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { setError(data.error || 'Mail settings need an admin account'); return; }
    setForm(data); setState(data.state);
    setDiscoverEmail(data.fromAddress || data.username || '');
  }, []);
  useEffect(() => { load(); }, [load]);

  if (!form) {
    return <div className={card}><p className="text-xs">{error || 'Loading mail settings…'}</p></div>;
  }
  const set = (patch: any) => setForm({ ...form, ...patch });
  const setTemplate = (patch: any) => setForm({
    ...form,
    templates: { ...form.templates, [templateId]: { ...form.templates[templateId], ...patch } },
  });

  const save = async () => {
    setError(''); setMessage('');
    const res = await fetch('/api/novamail/settings', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...form, password: password || undefined }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { setError(data.error || 'Save failed'); return; }
    setForm(data); setState(data.state); setPassword('');
    setMessage('Mail settings saved. Send a test message to verify delivery.');
  };

  const discover = async () => {
    setError(''); setCandidates([]);
    const res = await fetch('/api/novamail/settings/discover', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: discoverEmail }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { setError(data.error || 'Discovery failed'); return; }
    setCandidates(data.candidates || []);
  };

  const applyCandidate = (c: Candidate) => {
    if (c.protocol !== 'smtp') return;
    set({ mode: 'smarthost', host: c.host, port: c.port, security: c.security, username: c.username });
    setMessage(`Applied ${c.source} SMTP candidate ${c.host}:${c.port}. Enter the password, save, then test.`);
  };

  const showPreview = async () => {
    const res = await fetch('/api/novamail/settings/preview', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ template: templateId,
        subject: form.templates[templateId].subject, body: form.templates[templateId].body }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) setPreview(data); else setError(data.error || 'Preview failed');
  };

  const sendTest = async () => {
    setError(''); setMessage('');
    const res = await fetch('/api/novamail/settings/test', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: testTo }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { setError(data.error || 'Test send failed'); return; }
    setState(data.state);
    setMessage(data.note + (data.error ? `: ${data.error}` : ''));
  };

  return (
    <div className="space-y-6">
      <div className={card}>
        <div className="flex items-center gap-2 mb-1">
          <Mail className="w-4 h-4 text-cyan-500" />
          <h3 className={`text-sm font-bold ${isLight ? 'text-slate-900' : 'text-white'}`}>Mail (NovaCloud)</h3>
          <span className="text-xs font-mono text-cyan-500">{state}</span>
        </div>
        <p className={`text-xs mb-4 ${isLight ? 'text-slate-600' : 'text-slate-400'}`}>
          Outbound relay for NovaCloud console mail (password reset, verification, tests).
          Direct MX delivery, or a smart host (your SMTP provider). The password is
          write-only and stored encrypted; it is never shown again.
        </p>
        {message && <p className="text-xs mb-3 text-emerald-500 font-semibold">{message}</p>}
        {error && <p className="text-xs mb-3 text-red-500 font-semibold">{error}</p>}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className={label}>Delivery mode</label>
            <select className={input} value={form.mode} onChange={(e) => set({ mode: e.target.value })}>
              <option value="mx">Direct to recipient MX</option>
              <option value="smarthost">Smart host (SMTP provider)</option>
            </select>
          </div>
          <div>
            <label className={label}>Outbound relay</label>
            <select className={input}
              value={form.relayEnabled === null ? 'env' : String(form.relayEnabled)}
              onChange={(e) => set({ relayEnabled: e.target.value === 'env' ? null : e.target.value === 'true' })}>
              <option value="env">Follow NOVAMAIL_RELAY environment ({form.relayEnabledEffective ? 'on' : 'off'})</option>
              <option value="true">Enabled</option>
              <option value="false">Disabled (queue only)</option>
            </select>
          </div>
          <div>
            <label className={label}>From name</label>
            <input className={input} value={form.fromName} onChange={(e) => set({ fromName: e.target.value })} />
          </div>
          <div>
            <label className={label}>From address</label>
            <input className={input} value={form.fromAddress} placeholder="nova@your-domain.example"
              onChange={(e) => set({ fromAddress: e.target.value })} />
          </div>
        </div>

        {form.mode === 'smarthost' && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mt-4">
            <div>
              <label className={label}>Smart-host host</label>
              <input className={input} value={form.host} placeholder="smtp.provider.example"
                onChange={(e) => set({ host: e.target.value })} />
            </div>
            <div>
              <label className={label}>Port</label>
              <input className={input} type="number" value={form.port}
                onChange={(e) => set({ port: Number(e.target.value) })} />
            </div>
            <div>
              <label className={label}>Security</label>
              <select className={input} value={form.security} onChange={(e) => set({ security: e.target.value })}>
                <option value="starttls">STARTTLS (587)</option>
                <option value="ssl">SSL/TLS (465)</option>
                <option value="none">None (no credentials allowed)</option>
              </select>
            </div>
            <div>
              <label className={label}>Username</label>
              <input className={input} value={form.username} onChange={(e) => set({ username: e.target.value })} />
            </div>
            <div>
              <label className={label}>Password {form.passwordSet ? '(saved — leave blank to keep)' : ''}</label>
              <input className={input} type="password" value={password} autoComplete="new-password"
                onChange={(e) => setPassword(e.target.value)} />
            </div>
          </div>
        )}

        <div className="mt-4">
          <label className={label}>Email footer</label>
          <input className={input} value={form.footer} onChange={(e) => set({ footer: e.target.value })} />
        </div>
        <button type="button" className={`${btn} mt-4`} onClick={save}>
          <Save className="w-4 h-4" /><span>Save mail settings</span>
        </button>
      </div>

      <div className={card}>
        <h3 className={`text-sm font-bold mb-1 ${isLight ? 'text-slate-900' : 'text-white'}`}>
          Auto-discovery (SMTP / IMAP)
        </h3>
        <p className={`text-xs mb-3 ${isLight ? 'text-slate-600' : 'text-slate-400'}`}>
          Enter a mailbox address. DNS answers are labelled discovered, known
          providers provider-preset, and common hostnames guessed — confirm a
          guess with your provider before trusting it.
        </p>
        <div className="flex gap-2">
          <input className={input} value={discoverEmail} placeholder="you@your-domain.example"
            onChange={(e) => setDiscoverEmail(e.target.value)} />
          <button type="button" className={btn} onClick={discover}>
            <Search className="w-4 h-4" /><span>Discover</span>
          </button>
        </div>
        {candidates.length > 0 && (
          <ul className="mt-3 space-y-2">
            {candidates.map((c, i) => (
              <li key={i} className="flex items-center justify-between gap-2 text-xs">
                <span>
                  <strong>{c.protocol.toUpperCase()}</strong> {c.host}:{c.port} ({c.security})
                  {' '}— {c.source}: {c.detail}
                </span>
                {c.protocol === 'smtp' && (
                  <button type="button" className={btn} onClick={() => applyCandidate(c)}>Apply</button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className={card}>
        <h3 className={`text-sm font-bold mb-3 ${isLight ? 'text-slate-900' : 'text-white'}`}>
          Branded templates
        </h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className={label}>Template</label>
            <select className={input} value={templateId}
              onChange={(e) => setTemplateId(e.target.value as TemplateId)}>
              <option value="password_reset">Password reset</option>
              <option value="email_verify">Email verification</option>
              <option value="test">Test message</option>
            </select>
          </div>
          <div>
            <label className={label}>Subject</label>
            <input className={input} value={form.templates[templateId].subject}
              onChange={(e) => setTemplate({ subject: e.target.value })} />
          </div>
        </div>
        <div className="mt-4">
          <label className={label}>Body — variables {'{{name}} {{link}} {{expiry}} {{appName}}'}</label>
          <textarea className={input} rows={7} value={form.templates[templateId].body}
            onChange={(e) => setTemplate({ body: e.target.value })} />
        </div>
        <div className="flex gap-2 mt-4">
          <button type="button" className={btn} onClick={save}>
            <Save className="w-4 h-4" /><span>Save template</span>
          </button>
          <button type="button" className={btn} onClick={showPreview}>
            <Eye className="w-4 h-4" /><span>Preview</span>
          </button>
        </div>
        {preview && (
          <div className="mt-4">
            <p className="text-xs font-semibold mb-2">Subject: {preview.subject}</p>
            <iframe title="Mail preview" sandbox="" srcDoc={preview.html}
              className="w-full h-80 rounded-lg border border-slate-300 bg-white" />
          </div>
        )}
      </div>

      <div className={card}>
        <h3 className={`text-sm font-bold mb-3 ${isLight ? 'text-slate-900' : 'text-white'}`}>Test send</h3>
        <div className="flex gap-2">
          <input className={input} value={testTo} placeholder="recipient@example.com"
            onChange={(e) => setTestTo(e.target.value)} />
          <button type="button" className={btn} onClick={sendTest}>
            <Send className="w-4 h-4" /><span>Send test</span>
          </button>
        </div>
        <p className={`text-xs mt-2 ${isLight ? 'text-slate-600' : 'text-slate-400'}`}>
          Smart-host tests verify only when the provider accepts the message.
          MX tests queue honestly until the relay delivers.
        </p>
      </div>
    </div>
  );
};
