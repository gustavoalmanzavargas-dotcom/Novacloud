import React, { FormEvent, useEffect, useState } from 'react';
import { Cloud, Eye, EyeOff, Lock, Mail } from 'lucide-react';

// Sign-in for the NovaCloud console. Design unchanged; the fields below are
// the login-10 minimum: show-password, forgot/reset, email verification,
// TOTP step, configured-only external sign-in, readable errors, loading
// state, and resuming an SSO returnTo after login.
type Mode = 'login' | 'setup' | 'forgot' | 'reset' | 'verify' | 'totp' | 'change' | 'enroll';

interface AuthConfig {
  externalOidc: { configured: boolean; label?: string };
  emailDelivery: string;
  adminTotpRequired: boolean;
  needsSetup?: boolean;
}

function queryParam(name: string): string {
  return new URLSearchParams(window.location.search).get(name) || '';
}

export function LoginScreen({ onAuthenticated, secureOnly = false }: {
  onAuthenticated: () => Promise<void>;
  secureOnly?: boolean;
}) {
  const [mode, setMode] = useState<Mode>(() => {
    if (secureOnly) return 'change';
    if (queryParam('resetToken')) return 'reset';
    if (queryParam('verifyToken')) return 'verify';
    if (queryParam('totp')) return 'totp';
    return 'login';
  });
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [totpCode, setTotpCode] = useState('');
  const [needsTotp, setNeedsTotp] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState(() => {
    const authError = queryParam('authError');
    if (authError === 'external_no_account') {
      return 'That external account has no NovaCloud account yet. Ask an administrator to create one with the same email.';
    }
    if (authError) return 'External sign-in did not complete. Please try again or use your password.';
    return '';
  });
  const [submitting, setSubmitting] = useState(false);
  const [config, setConfig] = useState<AuthConfig | null>(null);
  const [enrollSecret, setEnrollSecret] = useState('');
  const [mustChange, setMustChange] = useState(secureOnly);
  const returnTo = queryParam('returnTo');

  useEffect(() => {
    fetch('/api/auth/config')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        setConfig(data);
        // Fresh install: create the first administrator in the GUI
        // instead of showing a login form nobody can pass.
        if (data?.needsSetup && !secureOnly) setMode('setup');
      })
      .catch(() => undefined);
    if (secureOnly) {
      fetch('/api/auth/me').then(async (r) => {
        if (!r.ok) return;
        const data = await r.json();
        setMustChange(Boolean(data.user?.mustChangePassword));
        if (!data.user?.mustChangePassword) setMode('enroll');
      }).catch(() => undefined);
    }
  }, [secureOnly]);

  const post = async (path: string, body: unknown) => {
    const response = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const err = new Error(data.error || 'Something went wrong. Please try again.') as Error & { code?: string };
      err.code = data.code;
      throw err;
    }
    return data;
  };

  const finish = async (serverReturnTo?: string | null) => {
    const target = serverReturnTo || returnTo;
    if (target && target.startsWith('/') && !target.startsWith('//')) {
      window.location.assign(target);
      return;
    }
    await onAuthenticated();
  };

  const afterLogin = async (data: any) => {
    if (data.user?.mustChangePassword) {
      setMustChange(true);
      setMode('change');
      setNotice('Set a new password to continue.');
      return;
    }
    if (config?.adminTotpRequired && data.user?.role === 'admin' && !data.user?.totpEnabled) {
      setMode('enroll');
      setNotice('Administrators must set up two-factor authentication to continue.');
      return;
    }
    await finish(data.returnTo);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitting(true);
    setError('');
    try {
      if (mode === 'setup') {
        const data = await post('/api/auth/setup', { email, displayName, password });
        await afterLogin(data);
      } else if (mode === 'login') {
        const data = await post('/api/auth/login', {
          email, password, returnTo: returnTo || undefined,
          totpCode: needsTotp ? totpCode : undefined,
        });
        await afterLogin(data);
      } else if (mode === 'forgot') {
        const data = await post('/api/auth/forgot-password', { email });
        setNotice(data.message);
        setMode('login');
      } else if (mode === 'reset') {
        const data = await post('/api/auth/reset-password', {
          token: queryParam('resetToken'), newPassword,
        });
        setNotice(data.message);
        window.history.replaceState(null, '', '/');
        setMode('login');
      } else if (mode === 'verify') {
        const data = await post('/api/auth/verify-email', { token: queryParam('verifyToken') });
        setNotice(data.message);
        window.history.replaceState(null, '', '/');
        setMode('login');
      } else if (mode === 'totp') {
        const data = await post('/api/auth/totp/complete', { code: totpCode });
        await afterLogin(data);
      } else if (mode === 'change') {
        await post('/api/auth/change-password', { currentPassword: password, newPassword });
        setMustChange(false);
        setPassword(newPassword);
        setNewPassword('');
        const me = await fetch('/api/auth/me').then((r) => r.json()).catch(() => ({}));
        if (config?.adminTotpRequired && me.user?.role === 'admin' && !me.user?.totpEnabled) {
          setMode('enroll');
          setNotice('Password updated. Now set up two-factor authentication.');
        } else {
          await finish();
        }
      } else if (mode === 'enroll') {
        if (!enrollSecret) {
          const data = await post('/api/auth/totp/enroll', { password });
          setEnrollSecret(data.secret);
          setNotice('Add this secret to your authenticator app, then enter a code to confirm.');
        } else {
          await post('/api/auth/totp/confirm', { code: totpCode });
          await finish();
        }
      }
    } catch (err: any) {
      if (err?.code === 'totp_required' && mode === 'login') {
        setNeedsTotp(true);
        setError('Enter the code from your authenticator app.');
      } else {
        setError(err instanceof Error ? err.message : 'Login failed');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const passwordField = (
    label: string, value: string, onChange: (v: string) => void,
    autoComplete: string, required = true,
  ) => (
    <>
      <label className="block text-xs font-semibold text-slate-300 mb-2">{label}</label>
      <div className="relative mb-4">
        <Lock className="absolute left-3 top-3 w-4 h-4 text-slate-500" />
        <input required={required} type={showPassword ? 'text' : 'password'} value={value}
          autoComplete={autoComplete}
          onChange={(e) => onChange(e.target.value)}
          className="w-full bg-slate-950 border border-slate-700 rounded-lg pl-10 pr-10 py-2.5 text-sm" />
        <button type="button" aria-label={showPassword ? 'Hide password' : 'Show password'}
          onClick={() => setShowPassword((v) => !v)}
          className="absolute right-3 top-2.5 text-slate-400 hover:text-slate-200">
          {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
        </button>
      </div>
    </>
  );

  const headings: Record<Mode, [string, string]> = {
    login: ['Sign in to the console', 'Use your NovaCloud administrator account.'],
    setup: ['Create your administrator account', 'First run: this account owns the console. Setup closes as soon as it is created.'],
    forgot: ['Forgot your password?', 'Enter your account email and we will send a reset link if email delivery is set up.'],
    reset: ['Set a new password', 'At least 12 characters. This link can be used once.'],
    verify: ['Verify your email', 'Confirm this address belongs to your account.'],
    totp: ['Two-factor code', 'Enter the code from your authenticator app to finish signing in.'],
    change: ['Change your password', mustChange
      ? 'Your temporary password must be changed before you continue.'
      : 'Choose a new password of at least 12 characters.'],
    enroll: ['Set up two-factor authentication', 'Protect this administrator account with an authenticator app.'],
  };
  const [title, subtitle] = headings[mode];
  const submitLabel = submitting ? 'Working…'
    : mode === 'setup' ? 'Create administrator'
    : mode === 'login' ? 'Sign in'
    : mode === 'forgot' ? 'Send reset link'
    : mode === 'reset' ? 'Set new password'
    : mode === 'verify' ? 'Verify email'
    : mode === 'change' ? 'Change password'
    : mode === 'enroll' ? (enrollSecret ? 'Confirm code' : 'Start setup')
    : 'Verify code';

  return (
    <main className="min-h-screen bg-slate-950 text-white flex items-center justify-center p-5">
      <form onSubmit={submit} className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl p-5 sm:p-8 shadow-2xl">
        <div className="w-12 h-12 bg-cyan-500 rounded-xl flex items-center justify-center text-slate-950 mb-5"><Cloud /></div>
        <div className="text-xs font-mono font-bold tracking-widest text-cyan-500">CYVERAX NOVA</div>
        <h1 className="text-2xl font-bold mt-1">{title}</h1>
        <p className="text-sm text-slate-400 mt-2 mb-6">{subtitle}</p>

        {(mode === 'login' || mode === 'forgot' || mode === 'setup') && (
          <>
            <label className="block text-xs font-semibold text-slate-300 mb-2">Email or username</label>
            <div className="relative mb-4">
              <Mail className="absolute left-3 top-3 w-4 h-4 text-slate-500" />
              <input required type="text" value={email} autoComplete="username"
                onChange={(e) => setEmail(e.target.value)}
                className="w-full bg-slate-950 border border-slate-700 rounded-lg pl-10 pr-3 py-2.5 text-sm" />
            </div>
          </>
        )}
        {mode === 'setup' && (
          <>
            <label className="block text-xs font-semibold text-slate-300 mb-2">Your name</label>
            <input type="text" value={displayName} autoComplete="name"
              onChange={(e) => setDisplayName(e.target.value)}
              className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2.5 text-sm mb-4" />
          </>
        )}
        {mode === 'setup' && passwordField('Password (at least 12 characters)', password, setPassword, 'new-password')}
        {mode === 'login' && passwordField('Password', password, setPassword, 'current-password')}
        {mode === 'login' && needsTotp && (
          <>
            <label className="block text-xs font-semibold text-slate-300 mb-2">Two-factor code</label>
            <input required inputMode="numeric" autoComplete="one-time-code" value={totpCode}
              onChange={(e) => setTotpCode(e.target.value)}
              className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2.5 text-sm mb-4" />
          </>
        )}
        {mode === 'change' && passwordField('Current password', password, setPassword, 'current-password')}
        {(mode === 'reset' || mode === 'change')
          && passwordField('New password', newPassword, setNewPassword, 'new-password')}
        {mode === 'enroll' && !enrollSecret
          && passwordField('Confirm your password', password, setPassword, 'current-password')}
        {mode === 'enroll' && enrollSecret && (
          <>
            <div className="mb-4 text-sm bg-slate-950 border border-slate-700 rounded-lg p-3 break-all">
              <span className="text-slate-400">Authenticator secret: </span>{enrollSecret}
            </div>
            <label className="block text-xs font-semibold text-slate-300 mb-2">Code from your app</label>
            <input required inputMode="numeric" autoComplete="one-time-code" value={totpCode}
              onChange={(e) => setTotpCode(e.target.value)}
              className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2.5 text-sm mb-4" />
          </>
        )}
        {mode === 'totp' && (
          <>
            <label className="block text-xs font-semibold text-slate-300 mb-2">Two-factor code</label>
            <input required inputMode="numeric" autoComplete="one-time-code" value={totpCode}
              onChange={(e) => setTotpCode(e.target.value)}
              className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2.5 text-sm mb-4" />
          </>
        )}

        {notice && <div className="mb-4 text-sm text-cyan-300" role="status">{notice}</div>}
        {error && <div className="mb-4 text-sm text-red-400" role="alert">{error}</div>}
        <button disabled={submitting}
          className="w-full bg-cyan-500 hover:bg-cyan-400 disabled:opacity-60 text-slate-950 font-bold rounded-lg py-2.5 text-sm">
          {submitLabel}
        </button>

        {mode === 'login' && config?.externalOidc.configured && (
          <a href={`/api/auth/external/start${returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : ''}`}
            className="block text-center w-full mt-3 border border-slate-700 hover:border-slate-500 rounded-lg py-2.5 text-sm">
            Continue with {config.externalOidc.label || 'single sign-on'}
          </a>
        )}
        {mode === 'login' && (
          <button type="button" onClick={() => { setMode('forgot'); setError(''); }}
            className="block mx-auto mt-4 text-sm text-slate-400 hover:text-slate-200">
            Forgot password?
          </button>
        )}
        {mode === 'forgot' && (
          <button type="button" onClick={() => setMode('login')}
            className="block mx-auto mt-4 text-sm text-slate-400 hover:text-slate-200">
            Back to sign in
          </button>
        )}
      </form>
    </main>
  );
}
