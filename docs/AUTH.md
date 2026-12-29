# NovaCloud / Nova Horizon auth

Login-10 + user-11 audit, 2026-12-29. Auth (password, TOTP, external OIDC)
is separate from the session cookie (`nova.sid`, httpOnly, SameSite=Lax,
Secure on HTTPS, 8-hour rolling idle timeout, regenerated on sign-in) and
from OIDC access/refresh tokens issued to suite apps. Signing out revokes
the user's refresh tokens; changing or resetting a password invalidates
older sessions and refresh tokens.

## Login checklist

| Item | State |
| --- | --- |
| Forgot password | `POST /api/auth/forgot-password`, generic response whether or not the account exists; link delivered via NovaMail queue+relay when configured, otherwise an admin issues a link (`POST /api/auth/admin/link/:userId`) |
| Expiring reset | 30-minute, single-use, hashed at rest, atomic consume; a new link invalidates older ones |
| Failed-login limits | Nova Engine login rate limiter + persisted account lockout (5 failures / 15 min) shared by web login and LDAP bind |
| Email verification | 24-hour single-use links; installer admin starts verified; external OIDC verified-email marks it; status in `/api/auth/me`, Horizon Settings, and OIDC/SAML `email_verified` |
| Show password | Both sign-in screens (console + Horizon) |
| Google / OIDC | Configured-only external OIDC (Google = issuer value); code+PKCE, JWKS-verified ID token, verified email must match an existing account, no auto-provisioning; no button when unconfigured |
| Admin 2FA | TOTP enroll/confirm/disable (encrypted secret, replay-safe); `NOVA_REQUIRE_ADMIN_TOTP=true` forces admin enrollment; TOTP also gates external sign-in |
| Session timeout | 8-hour rolling idle cookie; deactivated/changed-password sessions die promptly |
| Generic errors | Login/forgot/reset do not reveal whether an account exists; 5xx responses are generic, detail stays in server logs |
| Hashed passwords | bcrypt cost 12; 12–72 byte policy (bcrypt truncation rejected); temporary passwords must be changed |

## User-11 checklist

| Item | State |
| --- | --- |
| Readable errors | Server messages surfaced on both sign-in screens; expected conflicts readable, internals generic |
| Loading | Sign-in buttons disable with a working label; Horizon activity shows a loading state |
| Empty states | Horizon tiles/activity/needs-attention already honest-empty; kept |
| Input | Length caps, password policy, scope/grant validation, RelayState/returnTo allowlists (no open redirect) |
| Rate limits | Login limiter on login/forgot/reset/verify/TOTP-complete; write limiter on mutations; LDAP lockout + bounded buffer/timeout |
| Tenant isolation | Tenant-bound non-admins pinned to their tenant in entity CRUD, overview, Horizon launch, OIDC authorize, SAML SSO, and LDAP search; admins global |
| Backups | Managed-SQL snapshot backups with restore-test/restore and database snapshots already existed; unchanged by this slice |
| Secrets | TOTP secret AES-GCM encrypted; reset/verify tokens and client secrets hashed; signing key encrypted; no secrets in logs/audit |
| Logging | Auth success/failure, reset, verification, TOTP, external sign-in audited in `activity_events` without passwords/codes; non-admins see only their own activity |
| Two-user concurrency | Atomic single-use claims for reset/verify tokens, OIDC codes, refresh rotation (reuse revokes family), TOTP counters, terms acceptance |

## Federation notes

- OIDC provider (AD FS equivalent): authorize now checks active account,
  must-change-password, client tenant, requested scopes, and grant types;
  userinfo accepts access tokens only.
- SAML IdP (NovaGate): tenant check, `InResponseTo` echoed, `email_verified`
  attribute. AuthnRequest signatures are still not verified — stated, not hidden.
- LDAP: empty-password bind rejected, unknown-identity timing equalized,
  shared lockout, tenant-scoped search, 1 MiB reassembly cap, idle timeout.
  Plain LDAP still needs a private network or LDAPS-terminating proxy.

## Configuration (all optional, configured-only)

See `.env.example`: `NOVA_EXTERNAL_OIDC_*`, `NOVA_AUTH_MAIL_FROM`,
`NOVAMAIL_RELAY`, `NOVA_REQUIRE_ADMIN_TOTP`, `NOVA_PUBLIC_URL`.

Not claimed: real Google tenant proof, real mail delivery proof, LDAPS,
SAML AuthnRequest signature verification, Kerberos KDC. Those need the
operator's keys/infrastructure to prove.
