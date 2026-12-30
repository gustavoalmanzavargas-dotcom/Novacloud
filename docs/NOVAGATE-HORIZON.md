# NovaGate + Nova Horizon

Two layers, kept separate:

- **NovaCloud** is the infrastructure cloud (AWS/Azure equivalent): VMs,
  containers, virtual networking/VPC/firewalls/load balancing, block/object/
  file storage, managed databases (SQL + graph), **NovaGate** identity,
  backups/replication, monitoring, hybrid on-prem sync (LightNas/Proxmox).
- **Nova Horizon** is the suite entrance running **on** NovaCloud (Zoho-style):
  one account/login, app launcher tiles with live status, client workspace,
  all Nova apps integrated both ways, Horus protecting them, HorusSupport
  ticketing. Tagline: *Endless solutions. Endless support.* Oracle is
  Horus-system only and is not a Horizon surface.

## NovaGate identity

NovaGate is the Entra ID / AD DS / AD FS equivalent inside NovaCloud.
`GET /api/novagate/status` reports every piece honestly.

| Piece | State |
|---|---|
| OIDC provider | Built earlier: code + PKCE, refresh rotation/reuse detection, JWKS, claims mapping (`/.well-known/openid-configuration`) |
| SAML 2.0 IdP | **Built**: enveloped XMLDSig assertion signing (RSA-SHA256, exclusive C14N — assertions are emitted already in canonical form), IdP metadata at `GET /saml/metadata`, SSO at `GET/POST /saml/sso?sp=<entityID>` (POST binding to the **registered** ACS, never a request-supplied one), NameID email/persistent/unspecified, attributes email/name/upn/groups/roles/department/title with per-SP claims mapping, 5-minute validity, self-signed signing certificate in metadata + KeyInfo. Admin self-test: `POST /api/novagate/saml/test-assertion`. **Limits:** interop is proven against NovaGate's own verifier — test each real SP (Entra, AWS, …) before production reliance; AuthnRequest signatures are not verified yet; no SLO/encrypted assertions yet |
| LDAP directory server | **Built, opt-in**: set `NOVAGATE_LDAP_PORT` (389 as root, or e.g. 3389). LDAPv3 simple bind (UPN/email + password, bcrypt-checked), rootDSE, search (base/one/sub scope, RFC 4515 filters incl. substrings/present/not), add/modify/delete for admin binds (users, groups, membership, password reset). Entries: `ou=Users/Groups/Computers` under `dc=…` from `NOVAGATE_DOMAIN` or the primary registered domain. **Limits:** plain LDAP only — private network or an LDAPS-terminating proxy in front; SASL/Kerberos bind not built; ADUC-specific RPC not implemented (LDAP-speaking RSAT-style tools work) |
| Kerberos | **KDC built, opt-in**: set `NOVAGATE_KDC_PORT` (88 as root, or e.g. 8888; UDP+TCP). `POST/GET /api/novagate/kerberos/principals` derives real RFC 3962 AES256-CTS-HMAC-SHA1-96 keys (PBKDF2-HMAC-SHA1 + DK), stored AES-GCM-encrypted, kvno on rotation; the `krbtgt/<REALM>` key is generated on first use and stored the same way. AS-REQ requires PA-ENC-TIMESTAMP preauthentication (no-preauth gets KRB-ERROR 25 + PA-ETYPE-INFO2 with the real salt); TGS-REQ validates the TGT, authenticator, checksum and replay cache before issuing a service ticket. **Limits:** aes256 (etype 18) only; no PAC/authorization data, cross-realm/referrals, FAST, PKINIT, or ticket renewal; interop is proven against NovaGate's own wire codec + the RFC 3962 Appendix B CTS vectors — test a real MIT krb5/Windows client against a deployed instance before production reliance, and the status API says so |
| RSAT-style operations | **Built**: create/update/disable user, reset password, create GPO (policy + typed settings), forced policy refresh (`gpupdate` equivalent — queued, devices apply on agent check-in and report; never-reported stays unknown). `POST/PATCH/DELETE /api/novagate/rsat/…`. Same result from the cloud console, the API, or LDAP |
| Both-ways replication | **Built**: every directory write (console/API/LDAP/peer) lands in an append-only journal (`directory_changes`) with origin, per-entity version and idempotency key. Peers (`POST /api/novagate/replication/peers`, secret shown once, hash stored) push/pull HMAC-SHA256-signed journal entries; applying is idempotent and version-checked — a stale-base update goes to the conflict queue, never a silent overwrite. `POST …/peers/:id/sync-now` runs pull+push against a peer `base_url`. Passwords replicate only as bcrypt hashes inside signed payloads. **Limits:** this is NovaGate-to-NovaGate replication (instances + on-prem sites); native AD DS replication protocol compatibility is not claimed |
| Managed graph service | **Built**: `POST /api/novacloud/graph-instances` (+ `provision-horus` one-call, idempotent), API key shown once (hash stored, `x-graph-key` header for Horus), nodes/edges CRUD, label query, BFS traversal, shortest path — over real stored adjacency. Standalone or hybrid mode flag; hybrid graph sync rides the replication journal direction, not yet a separate graph sync protocol |

VMs and containers are the existing Nova Agent data plane (KVM/QEMU VMs,
container lifecycle) — NovaGate/Horizon surface them, they were not rebuilt.
NovaMail SMTP/IMAP are built (opt-in, `docs/NOVAMAIL.md`); Sites
WOPI/coauthoring and LightNas SMB/Veeam remain unverified/not built exactly
as `docs/HYBRID.md` states; Horizon tiles
say "Not configured" rather than inventing status or counts.

## Nova Horizon portal

Served at **`/horizon`** (same account/session as the NovaCloud console at
`/`). Built to the approved mock: full-height Liquid Glass sidebar with the
exact approved logo (concept A, `src/horizon/logo.ts` — scaled approved
artwork, never redrawn) and one-line "Nova Horizon" wordmark inside the top,
Settings pinned at the sidebar bottom, search + workspace + notifications +
avatar in the glass toolbar, greeting + tagline, Apps/Activity/Health tabs,
app tiles (Eye of Horus, NexusRMM, HorusSupport, Nexus CRM, NovaMDM, Nexus
Workspace, NovaMail, Sites & Files, LightNas) with real status, and right
**Needs attention / Suite health / NovaCloud infrastructure** panels in the
same grid rows as the tiles (same size/alignment, top-aligned with the first
row). Logo appears once; **no version on the dashboard** — version is only in
Settings > About (`GET /api/horizon/about`). Settings also carries the Terms
& Conditions (view + accept; abuse/misuse → all available legal remedies).

Apple HIG visual design: Liquid Glass functional layer (sidebar/toolbar)
over standard-material content cards, semantic system colors in light and
dark (`prefers-color-scheme`), SF typography hierarchy, color used sparingly,
bright airy horizon gradient wash — neither neon nor washed out, not generic
dark SaaS. Desktop layout is separate from mobile: under 760px the sidebar
becomes a top glass bar with horizontal nav and cards stack. Android/iPhone
reuse this mobile web app with native functionality (notifications etc.)
added on top in their shells.

Home data: `GET /api/horizon/home` composes real stack-service registrations
and counts only. Launch: `POST /api/horizon/apps/:kind/launch` returns the
registered base URL, or a NovaGate OIDC authorize URL when the app has a
registered OIDC client (SSO), or an honest 409 "not configured". Register
HorusSupport/Nexus CRM/etc. as stack services (kinds `horussupport`,
`nexuscrm` now accepted) with base URLs to light their tiles up.

## Own instance + transitional shim

Nova Horizon now lives in its own repository/instance
(`Ceyeberkepp/novahorizon`, own login/domain, running on NovaCloud
infrastructure). Set `NOVAHORIZON_URL` on NovaCloud to that instance and
`GET /horizon` here 302-redirects to it (subpath + query preserved,
traversal rejected, credentials in the URL rejected). Unset or invalid,
requests fall through to the embedded surface below — so the console
keeps working until the own instance is deployed and verified in the
operator's container, after which the embedded code can be removed.
The token-authenticated `GET /api/horizon/infra-summary` stays: it is
how the Horizon instance reads real infrastructure counts.

## Configuration

- `NOVAGATE_LDAP_PORT` — enable the LDAP server (unset/0 = off).
- `NOVAGATE_KDC_PORT` — enable the Kerberos KDC (unset/0 = off);
  `NOVAGATE_KDC_HOST` bind address (default `0.0.0.0`), `NOVAGATE_REALM`
  overrides the realm (default: `NOVAGATE_DOMAIN` uppercased).
- `NOVAGATE_DOMAIN` — directory domain for LDAP base DN / Kerberos realm
  (default: primary registered domain, else `novacloud.local`).
- `NOVAGATE_INSTANCE_ID` — replication origin name for this instance
  (default `novacloud-local`); peers must use distinct ids, and a peer's
  registered name on this side should match its instance id so its own
  changes are not echoed back.
- `NOVAHORIZON_URL` — deployed Nova Horizon instance URL; enables the
  `/horizon` redirect shim (unset = embedded surface).
- `NOVA_PUBLIC_URL` — public issuer/base URL for SAML/OIDC (existing).

Keys, hosting, DNS/TLS and real-device/SP interop proof remain operator-side.
Nothing here claims full production or Microsoft equivalence.
