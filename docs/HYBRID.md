# Nova Identity + Hybrid Management

NovaCloud's Microsoft on-prem → cloud parity layer, built hybrid-first:
on-prem and cloud are managed together through one directory, one policy
engine, one federation provider and one sync protocol.

**No fake equivalence.** Every row below states what is real, what is
partial, and what is not built. The same states are served live by
`GET /api/hybrid/overview` and shown in the Identity view.

## Parity, honestly

| Microsoft row | Nova equivalent | State |
|---|---|---|
| AD DS → Entra ID | Tenants, domains (TXT verification token), OUs, users (UPN login, manager/department/title, source cloud/onprem/federated), nested security/distribution groups with cycle rejection, devices, service accounts + hashed API keys, built-in roles (Global/Directory/Policy Admin, Helpdesk, Auditor, Read Only) + scoped assignments | **Partial** — NovaGate LDAP server (simple bind/search/add/modify/delete, journaled), RSAT-style ops + both-ways replication, Kerberos KDC AS/TGS wire protocol, opt-in port, aes256 + preauth (real krb5/Windows client interop still to prove — see docs/NOVAGATE-HORIZON.md); no conditional-access depth, identity protection, or B2B/external identities yet |
| GPO → Intune | Typed setting catalog (password/lockout, MFA required, firewall, disk encryption, screen lock, removable media, software allow/block, update ring/channel, telemetry, Windows registry, Linux sysctl/config), policy links to tenant/domain/OU/group/collection, enforced + link-order + security filtering + attribute filters, deterministic precedence, RSoP (`GET /api/hybrid/policy/effective` returns merged settings + winning source per setting), agent result reporting | **Partial** — apply/verify depends on NexusRMM/NovaMDM/Nova agent reporting from real devices; never-reported is "unknown", never green |
| AD FS → federation | OIDC provider: discovery, authorization code + PKCE S256 (required for public clients), exact redirect match, 60s single-use codes, refresh rotation with reuse detection + family revocation, client credentials, userinfo, JWKS, RS256 keys generated on host with private key AES-GCM-encrypted at rest, per-client claims mapping (rename/allowlist), groups/roles claims | **Partial** — SAML 2.0 IdP built (NovaGate): enveloped XMLDSig RSA-SHA256 assertion signing in exclusive-C14N canonical form, IdP metadata, POST-binding SSO to the registered ACS — per-SP interop still to prove, AuthnRequest signatures not verified yet (docs/NOVAGATE-HORIZON.md). TOTP fields exist; enrollment UI/WebAuthn/push MFA not built |
| SCCM → Configuration Manager | Device collections (static + dynamic attribute rules, recompute), packages, deployments with schedule/deadline/maintenance window, per-device results, inventory snapshots, compliance baselines evaluated from real reports | **Partial** — execution runs through NexusRMM/NovaMDM when configured as stack services; unconfigured means no fake devices or results |
| MDT → Autopilot | Provisioning profiles (join type, OU, policies/packages, naming, locale, OOBE skips), device registrations (serial/hardware-hash, CSV/API/agent/manual), task sequences (typed steps; scripts must be hash-pinned; `apply_image` references ReForge gold images; `enroll_agent` rmm/mdm/horus), provisioning runs with per-step results, exact-match endpoint — unregistered devices are refused, never auto-provisioned | **Partial** — no zero-touch proof on real Windows hardware yet; macOS ADE / Android zero-touch need vendor programs + credentials |
| WSUS → Nova Update | Update catalog populated **only** by agent scan reports (or explicit admin entry), device update states, approvals per collection/ring with deadlines + auto-approve rules, pilot→broad promotion gate from real failure rates, compliance + stale-device reporting | **Partial** — no WSUS protocol compatibility; catalog completeness depends on agent scan fidelity |
| Exchange → NovaMail | Mail domains (DKIM selector, SPF/DMARC status), mailboxes (user/shared/room/equipment, quota, retention, legal hold, cloud/onprem/hybrid location), aliases, distribution lists, **real SMTP receive + authenticated submission, IMAP4rev1 + POP3 mailbox access and outbound MX relay queue** over PostgreSQL (opt-in ports, `docs/NOVAMAIL.md`) | **Partial** — STARTTLS + DKIM signing when operator cert/key configured; CalDAV/CardDAV **not built**; ActiveSync/MAPI/EWS not claimed; shared mailboxes without an owning user cannot log in. Repo decision (new NovaMail repo vs in-NovaCloud) still Gustavo's |
| SharePoint → Nova Sites | Sites (team/communication/project), members (user/group, owner/member/visitor, enforced on every document operation), libraries with **real blob upload/download** (content-addressed sha256 dedup in PostgreSQL, 25 MiB default cap via `NOVA_SITES_MAX_UPLOAD_BYTES`), versioning (or in-place overwrite when off), check-out/check-in/discard with holder + checkout-required enforcement, version restore, soft-delete/recycle, typed lists + items, hashed sharing links that actually resolve (`GET /api/shared/:token`, download, edit-link content write; view links cannot edit; revoked/expired → 410; access counted) | **Partial** — WOPI host built (CheckFileInfo/GetFile/PutFile/Lock, session tokens, editor template/discovery config; co-editing needs an operator Collabora/OnlyOffice and interop is not yet proven on a deployed editor — docs/WOPI.md), no SharePoint API/SPFx compatibility, no sync client, blobs live in PostgreSQL (object-store/LightNas tiering later). Product name still Gustavo's |
| File/OneDrive + Backup → LightNas | Backup targets (local/LightNas/S3/SMB/NFS/NovaCloud, immutable flag), backup jobs (share/VM/container/DB/mail/sites/SQL, schedule, retention, encryption, verify-after-backup), backup runs incl. `verified`/`restore-tested` states, LightNas stack registration + health probe + capability verification endpoint | **Unverified** — LightNas SMB shares, its own backup engine and Veeam interop are not proven until tested on a real LightNas; `GET /api/hybrid/lightnas/verify` reports only what LightNas itself reports. Veeam model is standard SMB/NFS/S3 repository targets; no native Veeam API claim |
| SQL → Azure SQL | Managed SQL, PostgreSQL-first data plane: instance = real schema on the NovaCloud database, databases = real sub-schemas, logins = real PostgreSQL roles (password shown once) granted only on their own instance's schemas, validated firewall allow-list CIDRs (IPv4/IPv6) with default-deny `firewall-check` decision, validated backup policy, snapshot backups (real copied schemas) with restore-test + confirmed restore, instance/database/login delete with confirm, live metrics (schema size vs storage limit, tables, databases/logins/backups, connections) | **Partial** — single-node (no HA claim), no T-SQL/Azure SQL compatibility; MySQL/MariaDB return 501 not-built; SQL Server would need a licensed image supplied by the operator; firewall rules are a decision API for gateways/agents — direct PostgreSQL network access is still governed by `pg_hba.conf`/host firewall, which NovaCloud does not rewrite; snapshots copy table data only (indexes/constraints/views/sequences not copied) and the checksum covers table inventory + row counts, not row content; login creation needs `CREATEROLE` on the NovaCloud database user |
| SIEM/EDR → Horus | Stack-service registry, first-party OIDC client registration (SSO with groups/roles claims), real health probe with stored detail | **Integration** — security data stays in Horus; NovaCloud shows no placeholder incidents/metrics |
| Skype → Teams | Nexus Workspace stack registration + OIDC SSO + health probe | **Integration** — chat/video stays in Nexus Workspace |
| Hybrid | Sites (onprem/cloud), sync agents with one-time enrollment codes → agent key (hashed, shown once, revocable by status), idempotent push (duplicate keys acknowledged, not re-applied), per-attribute conflict detection into an admin resolution queue (base value kept, never silent overwrite), outbound queue pull/ack, queue/agent status with staleness | **Partial** — unproven until an on-prem sync agent runs against it; passwords never sync in plaintext |

## Terms & Conditions

Versioned terms (`server/hybridCore.ts` `TERMS_BODY`, seeded into
`terms_versions`) cover proprietary licensing, authorized use, abuse/misuse
prohibitions (unauthorized access, circumvention of licensing/enforcement,
unlawful use, interference), suspension/termination, and preservation of
all available legal remedies. Acceptance is recorded per user (and tenant)
with IP and timestamp, audit-logged, shown as a banner in the Identity
view, and **required before tenant creation**. Re-acceptance is required
when the version changes. This is general drafting — counsel review is
recommended before commercial reliance.

## API shape

- Generic tenant-scoped CRUD: `GET/POST /api/hybrid/:entity`,
  `GET/PATCH/DELETE /api/hybrid/:entity/:id` for tenants, domains,
  organizational-units, groups, devices, service-accounts, roles,
  role-assignments, policies, policy-links, oidc-clients,
  saml-service-providers, device-collections, packages, deployments,
  compliance-baselines, hybrid-sites, sync-agents, sync-conflicts,
  provisioning-profiles, device-registrations, task-sequences,
  update-catalog, update-approvals, mail-domains, mailboxes, mail-aliases,
  distribution-lists, nova-sites, site-libraries, site-documents,
  site-lists, site-list-items, backup-targets, backup-jobs, backup-runs,
  (site-documents is deliberately not generic CRUD — documents exist only
  via real blob upload, never metadata-only rows),
  stack-services. Body fields are snake_case column names (whitelisted);
  `?tenantId=` scopes reads and cross-tenant reads return 404. Writes are
  admin-only; secret hashes are never returned; one-time secrets (OIDC
  client secret, API key, sharing token, sync enrollment code) are shown
  exactly once.
- Sites data plane: `PUT /api/hybrid/site-libraries/:id/documents?path=`
  (raw bytes), `GET .../documents`, `GET /api/hybrid/site-documents/:id`
  (+versions), `GET .../:id/download?version=`, `POST .../:id/checkout|
  checkin|discard-checkout|restore-version|delete|restore`,
  `GET/POST/DELETE /api/hybrid/nova-sites/:id/members`,
  `DELETE /api/hybrid/sharing-links/:id` (revoke), anonymous
  `GET /api/shared/:token`, `GET /api/shared/:token/download`,
  `PUT /api/shared/:token/content` (edit links only). Identity view has a
  Sites libraries panel (upload/download/check-out/share/delete).
- Specific endpoints: policy catalog/settings/RSoP, group members +
  effective members, device policy-results/inventory/update reports,
  collection recompute, device compliance, update compliance + ring gate,
  provisioning match/runs, sync enroll/push/pull/ack/status, stack health
  check, LightNas verify, mail/SAML status, terms
  current/status/accept, OIDC discovery/authorize/token/userinfo/JWKS/
  end-session.
- Managed SQL data plane: `POST/GET /api/hybrid/managed-sql`,
  `PATCH/DELETE /api/hybrid/managed-sql/:id` (delete needs
  `?confirm=<instance name>` and drops its schemas/logins),
  `GET .../:id/metrics`, `POST .../:id/firewall-check` (`{ip}` →
  default-deny decision), `GET/POST .../:id/databases` +
  `DELETE .../:id/databases/:databaseId?confirm=<name>`,
  `GET/POST .../:id/logins` (real role, password shown once) +
  `DELETE .../:id/logins/:loginId`, `GET/POST .../:id/backups`,
  `POST .../:id/backups/:backupId/restore-test` (probe-schema restore +
  checksum match) and `POST .../:id/backups/:backupId/restore`
  (`{confirm: "<instance name>"}`). Invalid firewall CIDRs, sizing,
  backup policy, database/login names and privileges are rejected with
  400 before anything is provisioned.
- Migration is additive (`database/schema.sql`, idempotent): existing
  users/resources/hosts/jobs keep working; login accepts email or UPN.

## Tests

`npm test` covers group nesting/cycles, tenant isolation, policy catalog
validation, RSoP precedence matrix, collection rules, compliance
unknown-state, PKCE, RS256 JWT/JWK, claims mapping, sync
idempotency/conflicts, ring gate, provisioning match, task-sequence
validation, sites path/checkout/sharing gates, the terms gate, and managed-SQL firewall CIDR validation/default-deny (IPv4+IPv6), create/patch sizing + backup-policy validation, database/login naming + privileges, and backup checksum determinism. The
Sites data plane was proven against real PostgreSQL (PGlite WASM build,
schema applied twice; 31 checks: membership enforcement, traversal
rejection, checkout-required + holder blocking, version download/restore,
blob dedup, sharing resolve/download/view-only/revoke/410, soft-delete/
recycle, metadata-only fabrication refused). The managed-SQL data plane was proven against real PostgreSQL (PGlite,
schema applied twice; 46 checks: invalid CIDR/sizing rejected with nothing
provisioned, MySQL 501, instance/database schemas and login role really in
the catalog, login grants scoped to its instance, default-deny firewall
decisions, snapshot backup → mutate → restore-test checksum match →
confirmed restore with data back, confirm-gated deletes dropping schemas
and roles, NovaMail protocol status still honestly not-built; SAML signing now built (NovaGate)). Schema + routes were additionally proven
against real PostgreSQL (migration applied twice; full OIDC flow incl.
code replay and refresh-reuse family revocation; sync enroll/push
duplicate/conflict) during development.
