// Nova Horizon — the suite entrance running ON NovaCloud.
// One account/login, app launcher tiles with live (real) status, client
// workspace, right Needs attention / Suite health panels aligned with the
// tile rows, Settings pinned at the sidebar bottom. Design per the mock
// approved 2026-12-28: Apple HIG visual design, Liquid Glass functional
// layer (sidebar/toolbar) over standard-material content, semantic colors
// in light and dark, horizon gradient wash, logo concept A exactly as
// approved (see logo.ts), wordmark on one line, version only in
// Settings > About. Desktop layout is separate from the mobile layout
// (responsive collapse); Android/iPhone reuse this mobile web app with
// native functionality added on top in their shells.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Bell, ChevronDown, Eye, FileText, FolderOpen, HardDrive, Headphones,
  Home, Mail, MonitorSmartphone, Network, Search, Server, Settings,
  ShieldCheck, Users, LayoutGrid,
} from 'lucide-react';
import { NOVA_HORIZON_LOGO } from './logo';
import './horizon.css';

interface Tile {
  kind: string; name: string;
  status: 'online' | 'offline' | 'degraded' | 'not-configured' | 'built-in';
  detail: string; launchable: boolean;
}
interface HorizonHome {
  user: { id: string; email: string; displayName: string; role: string };
  workspaceName: string | null;
  tagline: string;
  tiles: Tile[];
  needsAttention: Array<{ severity: string; title: string; detail: string }>;
  suiteHealth: Array<{ label: string; value: string }>;
  infrastructure: { label: string; detail: string };
  termsAccepted: boolean;
}

const TILE_ICONS: Record<string, React.ComponentType<{ size?: number }>> = {
  horus: Eye, nexusrmm: Network, horussupport: Headphones, nexuscrm: Users,
  novamdm: MonitorSmartphone, workspace: LayoutGrid, novamail: Mail,
  sites: FolderOpen, lightnas: HardDrive,
};

function greeting(): string {
  const hour = new Date().getHours();
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

export default function HorizonApp() {
  const [home, setHome] = useState<HorizonHome | null>(null);
  const [authState, setAuthState] = useState<'loading' | 'anonymous' | 'ready'>('loading');
  const [tab, setTab] = useState<'apps' | 'activity' | 'health'>('apps');
  const [view, setView] = useState<'home' | 'settings'>('home');
  const [search, setSearch] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [activity, setActivity] = useState<Array<Record<string, string>>>([]);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [about, setAbout] = useState<Record<string, string> | null>(null);
  const [terms, setTerms] = useState<{ version: string; body: string } | null>(null);
  const [novagate, setNovagate] = useState<Record<string, any> | null>(null);

  const loadHome = useCallback(async () => {
    const res = await fetch('/api/horizon/home');
    if (res.status === 401) { setAuthState('anonymous'); return; }
    if (!res.ok) { setNotice('Nova Horizon could not load your workspace.'); setAuthState('anonymous'); return; }
    setHome(await res.json());
    setAuthState('ready');
  }, []);

  useEffect(() => { void loadHome(); }, [loadHome]);

  useEffect(() => {
    if (tab === 'activity' && authState === 'ready') {
      fetch('/api/activity').then(async (r) => {
        if (r.ok) {
          const data = await r.json();
          setActivity(Array.isArray(data) ? data : data.activities || data.events || []);
        }
      }).catch(() => undefined);
    }
    if (tab === 'health' && authState === 'ready' && !novagate) {
      fetch('/api/novagate/status').then(async (r) => {
        if (r.ok) setNovagate(await r.json());
      }).catch(() => undefined);
    }
  }, [tab, authState, novagate]);

  useEffect(() => {
    if (view === 'settings' && authState === 'ready') {
      fetch('/api/horizon/about').then(async (r) => { if (r.ok) setAbout(await r.json()); }).catch(() => undefined);
      fetch('/api/terms/current').then(async (r) => { if (r.ok) setTerms(await r.json()); }).catch(() => undefined);
    }
  }, [view, authState]);

  const launch = async (tile: Tile) => {
    setNotice(null);
    const res = await fetch(`/api/horizon/apps/${tile.kind}/launch`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setNotice(data.error || `${tile.name} is not configured yet.`);
      return;
    }
    if (data.url && data.url !== '/') window.open(data.url, '_blank', 'noopener');
    else setNotice(data.note || `${tile.name} is administered inside NovaCloud.`);
  };

  const login = async (event: React.FormEvent) => {
    event.preventDefault();
    setLoginError(null);
    const res = await fetch('/api/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setLoginError(data.error || 'Sign-in failed');
      return;
    }
    await loadHome();
  };

  const acceptTerms = async () => {
    if (!terms) return;
    const res = await fetch('/api/terms/accept', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: terms.version }),
    });
    if (res.ok) { setNotice('Terms accepted.'); await loadHome(); }
  };

  const visibleTiles = useMemo(() => {
    if (!home) return [];
    const q = search.trim().toLowerCase();
    return q ? home.tiles.filter((t) => t.name.toLowerCase().includes(q)) : home.tiles;
  }, [home, search]);

  if (authState === 'loading') {
    return <div className="hz-shell hz-center"><p className="hz-muted">Loading Nova Horizon…</p></div>;
  }

  if (authState === 'anonymous' || !home) {
    return (
      <div className="hz-shell hz-center">
        <form className="hz-login" onSubmit={login}>
          <div className="hz-brand hz-brand-login">
            <img src={NOVA_HORIZON_LOGO} alt="" className="hz-logo" />
            <span className="hz-wordmark">Nova <span className="hz-wordmark-accent">Horizon</span></span>
          </div>
          <p className="hz-tagline">Endless solutions. Endless support.</p>
          <label className="hz-field">
            <span>Email or username</span>
            <input value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required />
          </label>
          <label className="hz-field">
            <span>Password</span>
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password" required />
          </label>
          {loginError && <p className="hz-error" role="alert">{loginError}</p>}
          {notice && <p className="hz-muted">{notice}</p>}
          <button type="submit" className="hz-primary">Sign in</button>
          <p className="hz-muted hz-small">One account for every Nova app, protected by Eye of Horus.</p>
        </form>
      </div>
    );
  }

  const firstName = home.user.displayName.split(' ')[0] || home.user.displayName;
  const initial = (home.user.displayName || home.user.email).charAt(0).toUpperCase();

  return (
    <div className="hz-shell">
      <aside className="hz-sidebar">
        <div className="hz-brand">
          <img src={NOVA_HORIZON_LOGO} alt="" className="hz-logo" />
          <span className="hz-wordmark">Nova <span className="hz-wordmark-accent">Horizon</span></span>
        </div>
        <nav className="hz-nav" aria-label="Nova apps">
          <button className={view === 'home' ? 'hz-nav-item hz-nav-active' : 'hz-nav-item'}
            onClick={() => setView('home')}>
            <Home size={19} /> Home
          </button>
          {home.tiles.map((tile) => {
            const Icon = TILE_ICONS[tile.kind] || LayoutGrid;
            return (
              <button key={tile.kind} className="hz-nav-item" onClick={() => void launch(tile)}>
                <Icon size={19} /> {tile.name}
              </button>
            );
          })}
        </nav>
        <button className={view === 'settings' ? 'hz-nav-item hz-settings hz-nav-active' : 'hz-nav-item hz-settings'}
          onClick={() => setView('settings')}>
          <Settings size={19} /> Settings
        </button>
      </aside>

      <main className="hz-main">
        <header className="hz-toolbar">
          <label className="hz-search">
            <Search size={17} />
            <input value={search} onChange={(e) => setSearch(e.target.value)}
              placeholder="Search" aria-label="Search apps" />
          </label>
          <div className="hz-toolbar-right">
            <span className="hz-workspace">
              <span className="hz-workspace-dot" aria-hidden="true" />
              {home.workspaceName ? `${home.workspaceName} Workspace` : 'My Workspace'}
              <ChevronDown size={15} />
            </span>
            <span className="hz-icon-button" aria-label={`${home.needsAttention.length} items need attention`}>
              <Bell size={18} />
              {home.needsAttention.length > 0 && <span className="hz-badge" aria-hidden="true" />}
            </span>
            <span className="hz-avatar" aria-label={home.user.displayName}>{initial}</span>
          </div>
        </header>

        {view === 'settings' ? (
          <section className="hz-settings-view">
            <h1 className="hz-title">Settings</h1>
            <div className="hz-panel">
              <h2>About</h2>
              {about ? (
                <>
                  <p><strong>{about.product}</strong> · Version {about.version}</p>
                  <p className="hz-muted">{about.tagline}</p>
                  <p className="hz-muted">{about.note}</p>
                </>
              ) : <p className="hz-muted">Loading…</p>}
            </div>
            <div className="hz-panel">
              <h2><FileText size={17} /> Terms &amp; Conditions</h2>
              {terms ? (
                <>
                  <pre className="hz-terms">{terms.body}</pre>
                  {home.termsAccepted
                    ? <p className="hz-muted"><ShieldCheck size={15} /> Accepted (version {terms.version})</p>
                    : <button className="hz-primary hz-primary-inline" onClick={() => void acceptTerms()}>
                        Accept version {terms.version}
                      </button>}
                </>
              ) : <p className="hz-muted">Loading…</p>}
            </div>
            {notice && <p className="hz-notice" role="status">{notice}</p>}
          </section>
        ) : (
          <>
            <h1 className="hz-title">{greeting()}, {firstName}</h1>
            <p className="hz-tagline">{home.tagline}</p>

            <div className="hz-tabs" role="tablist" aria-label="Horizon sections">
              {(['apps', 'activity', 'health'] as const).map((t) => (
                <button key={t} role="tab" aria-selected={tab === t}
                  className={tab === t ? 'hz-tab hz-tab-active' : 'hz-tab'}
                  onClick={() => setTab(t)}>
                  {t === 'apps' ? 'Apps' : t === 'activity' ? 'Activity' : 'Health'}
                </button>
              ))}
            </div>

            {notice && <p className="hz-notice" role="status">{notice}</p>}

            {tab === 'apps' && (
              <section className="hz-grid" aria-label="Apps">
                {visibleTiles.map((tile) => {
                  const Icon = TILE_ICONS[tile.kind] || LayoutGrid;
                  return (
                    <button key={tile.kind} className="hz-tile" onClick={() => void launch(tile)}>
                      <span className={`hz-tile-icon hz-tile-icon-${tile.kind}`}><Icon size={26} /></span>
                      <span className="hz-tile-text">
                        <span className="hz-tile-name">{tile.name}</span>
                        <span className="hz-tile-detail">
                          <span className={`hz-status-dot hz-status-${tile.status}`} aria-hidden="true" />
                          {tile.detail}
                        </span>
                      </span>
                    </button>
                  );
                })}
                {visibleTiles.length === 0 && (
                  <p className="hz-muted">No apps match “{search}”.</p>
                )}

                <aside className="hz-panel hz-panel-attention">
                  <div className="hz-panel-head">
                    <h2>Needs attention</h2>
                  </div>
                  {home.needsAttention.length === 0
                    ? <p className="hz-muted">Nothing needs attention right now.</p>
                    : home.needsAttention.map((item, i) => (
                      <div key={i} className="hz-attention-item">
                        <span className={`hz-attention-dot hz-attention-${item.severity}`} aria-hidden="true" />
                        <span>
                          <strong>{item.title}</strong>
                          <span className="hz-muted">{item.detail}</span>
                        </span>
                      </div>
                    ))}
                </aside>

                <aside className="hz-panel hz-panel-health">
                  <div className="hz-panel-head">
                    <h2>Suite health</h2>
                    <button className="hz-link" onClick={() => setTab('health')}>View Report</button>
                  </div>
                  {home.suiteHealth.map((row) => (
                    <div key={row.label} className="hz-health-row">
                      <span>{row.label}</span>
                      <span className="hz-muted">{row.value}</span>
                    </div>
                  ))}
                </aside>

                <aside className="hz-panel hz-panel-infra">
                  <h2><Server size={17} /> {home.infrastructure.label}</h2>
                  <p className="hz-muted">{home.infrastructure.detail}</p>
                </aside>
              </section>
            )}

            {tab === 'activity' && (
              <section className="hz-panel hz-wide">
                <h2>Recent activity</h2>
                {activity.length === 0
                  ? <p className="hz-muted">No activity recorded yet.</p>
                  : activity.slice(0, 25).map((event, i) => (
                    <div key={i} className="hz-health-row">
                      <span>{event.action || event.type || 'Event'}</span>
                      <span className="hz-muted">{event.resource || ''} {event.created_at ? `· ${new Date(event.created_at).toLocaleString()}` : ''}</span>
                    </div>
                  ))}
              </section>
            )}

            {tab === 'health' && (
              <section className="hz-panel hz-wide">
                <h2>Suite health report</h2>
                {home.suiteHealth.map((row) => (
                  <div key={row.label} className="hz-health-row">
                    <span>{row.label}</span><span className="hz-muted">{row.value}</span>
                  </div>
                ))}
                {novagate && (
                  <>
                    <div className="hz-health-row"><span>NovaGate SAML</span>
                      <span className="hz-muted">{novagate.saml?.state} · {novagate.saml?.registeredServiceProviders} SPs</span></div>
                    <div className="hz-health-row"><span>NovaGate LDAP</span>
                      <span className="hz-muted">{novagate.ldap?.state}{novagate.ldap?.port ? ` · port ${novagate.ldap.port}` : ''}</span></div>
                    <div className="hz-health-row"><span>Replication</span>
                      <span className="hz-muted">{novagate.replication?.peers} peers · {novagate.replication?.journalChanges} journaled changes</span></div>
                    <div className="hz-health-row"><span>Graph service</span>
                      <span className="hz-muted">{novagate.graphService?.instances} instances</span></div>
                  </>
                )}
              </section>
            )}
          </>
        )}
      </main>
    </div>
  );
}
