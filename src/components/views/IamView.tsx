import React, { useEffect, useState } from 'react';
import { RefreshCw, Users } from 'lucide-react';

interface IamViewProps {
  themeMode?: 'dark' | 'light';
  activeSubTab?: string;
  onTabChange?: (tab: string) => void;
}

interface UserRecord {
  id: string;
  email: string;
  displayName: string;
  role: string;
  active: boolean;
  createdAt: string;
  lastLoginAt?: string | null;
}

interface HybridOverview {
  counts: Record<string, number>;
  parity: { row: string; state: string; detail: string }[];
}

interface StackService {
  id: string;
  kind: string;
  name: string;
  base_url?: string | null;
  status: string;
  last_health_at?: string | null;
}

export const IamView: React.FC<IamViewProps> = ({ themeMode = 'dark' }) => {
  const isLight = themeMode === 'light';
  const [users, setUsers] = useState<UserRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [overview, setOverview] = useState<HybridOverview | null>(null);
  const [stackServices, setStackServices] = useState<StackService[]>([]);
  const [terms, setTerms] = useState<{ currentVersion: string; accepted: boolean } | null>(null);
  const [tenantName, setTenantName] = useState('');
  const [tenantSlug, setTenantSlug] = useState('');
  const [hybridMessage, setHybridMessage] = useState('');
  const [sites, setSites] = useState<any[]>([]);
  const [libraries, setLibraries] = useState<any[]>([]);
  const [documents, setDocuments] = useState<any[]>([]);
  const [selectedLibrary, setSelectedLibrary] = useState('');
  const [shareToken, setShareToken] = useState('');

  const load = async () => {
    setLoading(true);
    try {
      const response = await fetch('/api/iam/users');
      if (!response.ok) throw new Error('Unable to load users');
      setUsers(await response.json());
    } catch {
      setUsers([]);
    } finally {
      setLoading(false);
    }
  };

  const loadHybrid = async () => {
    try {
      const [overviewRes, stackRes, termsRes] = await Promise.all([
        fetch('/api/hybrid/overview'),
        fetch('/api/hybrid/stack-services'),
        fetch('/api/terms/status'),
      ]);
      if (overviewRes.ok) setOverview(await overviewRes.json());
      if (stackRes.ok) setStackServices(await stackRes.json());
      if (termsRes.ok) setTerms(await termsRes.json());
    } catch {
      // Hybrid panel stays in its honest empty state below.
    }
  };

  const loadSites = async (libraryId?: string) => {
    try {
      const [sitesRes, libsRes] = await Promise.all([
        fetch('/api/hybrid/nova-sites'), fetch('/api/hybrid/site-libraries'),
      ]);
      if (sitesRes.ok) setSites(await sitesRes.json());
      const libs = libsRes.ok ? await libsRes.json() : [];
      setLibraries(libs);
      const libId = libraryId || selectedLibrary || libs[0]?.id || '';
      if (libId) {
        setSelectedLibrary(libId);
        const docsRes = await fetch(`/api/hybrid/site-libraries/${libId}/documents`);
        setDocuments(docsRes.ok ? await docsRes.json() : []);
      } else setDocuments([]);
    } catch { /* Sites panel keeps its honest empty state. */ }
  };

  useEffect(() => { load(); loadHybrid(); loadSites(); }, []);

  const uploadDocument = async (file: File) => {
    if (!selectedLibrary) return;
    const response = await fetch(
      `/api/hybrid/site-libraries/${selectedLibrary}/documents?path=${encodeURIComponent(file.name)}`,
      { method: 'PUT', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file });
    const body = await response.json().catch(() => ({}));
    setHybridMessage(response.ok
      ? `Uploaded ${body.path} as version ${body.version}.`
      : body.error || 'Upload failed.');
    loadSites(selectedLibrary);
  };

  const documentAction = async (id: string, action: string) => {
    const response = await fetch(`/api/hybrid/site-documents/${id}/${action}`, { method: 'POST' });
    const body = await response.json().catch(() => ({}));
    setHybridMessage(response.ok ? `${action} done.` : body.error || `${action} failed.`);
    loadSites(selectedLibrary);
  };

  const shareDocument = async (id: string) => {
    const response = await fetch('/api/hybrid/sharing-links', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ object_type: 'document', object_id: id, access: 'view' }),
    });
    const body = await response.json().catch(() => ({}));
    if (response.ok && body.token) {
      setShareToken(`${window.location.origin}/api/shared/${body.token}`);
      setHybridMessage('View-only sharing link created (shown once; only its hash is stored).');
    } else setHybridMessage(body.error || 'Could not create sharing link.');
  };

  const acceptTerms = async () => {
    const response = await fetch('/api/terms/accept', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    setHybridMessage(response.ok ? 'Terms accepted.' : 'Unable to accept terms.');
    loadHybrid();
  };

  const createTenant = async () => {
    const response = await fetch('/api/hybrid/tenants', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: tenantName, slug: tenantSlug }),
    });
    const body = await response.json().catch(() => ({}));
    setHybridMessage(response.ok ? `Tenant ${body.name} created.` : body.error || 'Unable to create tenant.');
    if (response.ok) { setTenantName(''); setTenantSlug(''); }
    loadHybrid();
  };

  const healthCheck = async (id: string) => {
    await fetch(`/api/hybrid/stack-services/${id}/health-check`, { method: 'POST' });
    loadHybrid();
  };

  return (
    <div className="space-y-6 pb-12">
      <div className="flex items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <Users className="w-5 h-5 text-cyan-500" />
            <h1 className="text-xl font-bold">Identity & Access Management</h1>
          </div>
          <p className={`text-xs mt-1 ${isLight ? 'text-slate-500' : 'text-slate-400'}`}>
            Active accounts stored in the NovaCloud PostgreSQL database.
          </p>
        </div>
        <button onClick={load} disabled={loading} className="inline-flex items-center gap-2 px-3 py-2 rounded-lg border text-xs font-semibold disabled:opacity-50">
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} /> Refresh
        </button>
      </div>

      <div className={`rounded-xl border overflow-hidden ${isLight ? 'bg-white border-slate-200' : 'bg-slate-900/70 border-slate-800'}`}>
        {users.length === 0 ? (
          <div className={`p-8 text-center text-sm ${isLight ? 'text-slate-500' : 'text-slate-400'}`}>
            No users found.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className={isLight ? 'bg-slate-50' : 'bg-slate-950/60'}>
                <tr className="text-left text-xs text-slate-500">
                  <th className="px-4 py-3">User</th>
                  <th className="px-4 py-3">Role</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Created</th>
                  <th className="px-4 py-3">Last Login</th>
                </tr>
              </thead>
              <tbody>
                {users.map((user) => (
                  <tr key={user.id} className="border-t border-slate-800/40">
                    <td className="px-4 py-3">
                      <div className="font-semibold">{user.displayName}</div>
                      <div className={`text-xs ${isLight ? 'text-slate-500' : 'text-slate-400'}`}>{user.email}</div>
                    </td>
                    <td className="px-4 py-3 font-mono text-xs">{user.role}</td>
                    <td className="px-4 py-3">{user.active ? 'Active' : 'Disabled'}</td>
                    <td className="px-4 py-3 text-xs font-mono">{new Date(user.createdAt).toLocaleDateString()}</td>
                    <td className="px-4 py-3 text-xs font-mono">{user.lastLoginAt ? new Date(user.lastLoginAt).toLocaleString() : 'Never'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className={`rounded-xl border p-5 space-y-4 ${isLight ? 'bg-white border-slate-200' : 'bg-slate-900/70 border-slate-800'}`}>
        <div>
          <h2 className="text-sm font-bold">Nova Identity & Hybrid Management</h2>
          <p className={`text-xs mt-1 ${isLight ? 'text-slate-500' : 'text-slate-400'}`}>
            Directory, policy, federation, device management, updates, provisioning, mail/sites
            administration, managed SQL and stack integration. States below are honest:
            partial or unverified means exactly that, not Microsoft equivalence.
          </p>
        </div>

        {terms && !terms.accepted && (
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3">
            <p className="text-xs flex-1">
              Terms & License Conditions version {terms.currentVersion} must be accepted before
              creating tenants. Abusing licenses or misusing the products can bring legal
              repercussions; Cyverax will use all available legal remedies.
            </p>
            <button onClick={acceptTerms} className="px-3 py-2 rounded-lg bg-cyan-600 text-white text-xs font-semibold">
              Accept Terms
            </button>
          </div>
        )}

        {overview ? (
          <>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              {Object.entries(overview.counts).map(([key, value]) => (
                <div key={key} className={`rounded-lg border px-3 py-2 ${isLight ? 'border-slate-200' : 'border-slate-800'}`}>
                  <div className="text-lg font-bold">{value}</div>
                  <div className="text-[11px] uppercase tracking-wide text-slate-500">{key.replace(/_/g, ' ')}</div>
                </div>
              ))}
            </div>
            <div className="space-y-2">
              {overview.parity.map((item) => (
                <div key={item.row} className="flex gap-3 text-xs">
                  <span className={`shrink-0 font-mono font-semibold ${item.state === 'unverified' ? 'text-amber-500' : 'text-cyan-500'}`}>
                    {item.state}
                  </span>
                  <span>
                    <span className="font-semibold">{item.row}.</span>{' '}
                    <span className={isLight ? 'text-slate-500' : 'text-slate-400'}>{item.detail}</span>
                  </span>
                </div>
              ))}
            </div>
          </>
        ) : (
          <p className={`text-sm ${isLight ? 'text-slate-500' : 'text-slate-400'}`}>
            Hybrid overview unavailable. Run the database migration, then refresh.
          </p>
        )}

        <div className="flex flex-wrap items-end gap-2">
          <label className="text-xs">
            <span className="block mb-1 font-semibold">New tenant name</span>
            <input value={tenantName} onChange={(e) => setTenantName(e.target.value)}
              className={`px-3 py-2 rounded-lg border bg-transparent ${isLight ? 'border-slate-300' : 'border-slate-700'}`} />
          </label>
          <label className="text-xs">
            <span className="block mb-1 font-semibold">Slug</span>
            <input value={tenantSlug} onChange={(e) => setTenantSlug(e.target.value)}
              className={`px-3 py-2 rounded-lg border bg-transparent ${isLight ? 'border-slate-300' : 'border-slate-700'}`} />
          </label>
          <button onClick={createTenant} disabled={!tenantName || !tenantSlug}
            className="px-3 py-2 rounded-lg bg-cyan-600 text-white text-xs font-semibold disabled:opacity-50">
            Create Tenant
          </button>
          {hybridMessage && <span className="text-xs">{hybridMessage}</span>}
        </div>


        <div>
          <h3 className="text-xs font-bold uppercase tracking-wide text-slate-500 mb-2">Nova Sites Libraries</h3>
          {libraries.length === 0 ? (
            <p className={`text-xs ${isLight ? 'text-slate-500' : 'text-slate-400'}`}>
              No site libraries yet ({sites.length} site{sites.length === 1 ? '' : 's'}). Create a site and
              library via the API, then upload real documents here — versioning, check-out and
              sharing links are enforced by the server. No coauthoring (WOPI) or sync client yet.
            </p>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <select value={selectedLibrary} onChange={(e) => loadSites(e.target.value)}
                  className={`px-3 py-2 rounded-lg border bg-transparent text-xs ${isLight ? 'border-slate-300' : 'border-slate-700'}`}>
                  {libraries.map((lib) => (
                    <option key={lib.id} value={lib.id}>
                      {lib.name}{lib.checkout_required ? ' (check-out required)' : ''}{lib.versioning ? '' : ' (no versioning)'}
                    </option>
                  ))}
                </select>
                <label className="px-3 py-2 rounded-lg bg-cyan-600 text-white text-xs font-semibold cursor-pointer">
                  Upload Document
                  <input type="file" className="hidden"
                    onChange={(e) => { const f = e.target.files?.[0]; if (f) uploadDocument(f); e.target.value = ''; }} />
                </label>
              </div>
              {documents.length === 0 ? (
                <p className={`text-xs ${isLight ? 'text-slate-500' : 'text-slate-400'}`}>This library is empty.</p>
              ) : documents.map((doc) => (
                <div key={doc.id} className="flex flex-wrap items-center gap-3 text-xs">
                  <span className="font-semibold">{doc.path}</span>
                  <span className="font-mono text-slate-500">v{doc.current_version} · {Number(doc.size_bytes)} bytes</span>
                  {doc.checked_out_by && <span className="text-amber-500">checked out</span>}
                  <a href={`/api/hybrid/site-documents/${doc.id}/download`} className="underline">Download</a>
                  {doc.checked_out_by
                    ? <button onClick={() => documentAction(doc.id, 'checkin')} className="px-2 py-1 rounded border text-[11px] font-semibold">Check In</button>
                    : <button onClick={() => documentAction(doc.id, 'checkout')} className="px-2 py-1 rounded border text-[11px] font-semibold">Check Out</button>}
                  <button onClick={() => shareDocument(doc.id)} className="px-2 py-1 rounded border text-[11px] font-semibold">Share (view)</button>
                  <button onClick={() => documentAction(doc.id, 'delete')} className="px-2 py-1 rounded border text-[11px] font-semibold">Delete</button>
                </div>
              ))}
              {shareToken && <p className="text-xs break-all font-mono">{shareToken}</p>}
            </div>
          )}
        </div>

        <div>
          <h3 className="text-xs font-bold uppercase tracking-wide text-slate-500 mb-2">Stack Services</h3>
          {stackServices.length === 0 ? (
            <p className={`text-xs ${isLight ? 'text-slate-500' : 'text-slate-400'}`}>
              No stack services registered. Register Horus, Nexus Workspace, NexusRMM, NovaMDM,
              LightNas or ReForge via the API; unconfigured services report as not configured,
              never as healthy.
            </p>
          ) : (
            <div className="space-y-2">
              {stackServices.map((svc) => (
                <div key={svc.id} className="flex flex-wrap items-center gap-3 text-xs">
                  <span className="font-semibold">{svc.name}</span>
                  <span className="font-mono text-slate-500">{svc.kind}</span>
                  <span className={svc.status === 'online' ? 'text-emerald-500' : svc.status === 'not-configured' ? 'text-amber-500' : 'text-red-500'}>
                    {svc.status}
                  </span>
                  <span className="text-slate-500">{svc.base_url || 'no URL configured'}</span>
                  <button onClick={() => healthCheck(svc.id)} className="px-2 py-1 rounded border text-[11px] font-semibold">
                    Health Check
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};