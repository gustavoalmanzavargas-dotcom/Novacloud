CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('admin', 'operator', 'viewer')),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_login_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS resources (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  type TEXT NOT NULL,
  provider TEXT,
  external_id TEXT,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (provider, external_id)
);

CREATE INDEX IF NOT EXISTS resources_type_idx ON resources(type);
CREATE INDEX IF NOT EXISTS resources_data_idx ON resources USING GIN(data);

CREATE TABLE IF NOT EXISTS activity_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  resource TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'SUCCESS',
  source_ip INET,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);


CREATE TABLE IF NOT EXISTS nova_hosts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'offline' CHECK (status IN ('online','offline','degraded','maintenance')),
  capabilities JSONB NOT NULL DEFAULT '{}'::jsonb,
  telemetry JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS nova_hosts_status_idx ON nova_hosts(status);
CREATE INDEX IF NOT EXISTS nova_hosts_last_seen_idx ON nova_hosts(last_seen_at);

CREATE TABLE IF NOT EXISTS jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind TEXT NOT NULL,
  resource_type TEXT,
  resource_id TEXT,
  host_id UUID REFERENCES nova_hosts(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
  requested_by UUID REFERENCES users(id) ON DELETE SET NULL,
  input JSONB NOT NULL DEFAULT '{}'::jsonb,
  output JSONB NOT NULL DEFAULT '{}'::jsonb,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS jobs_status_idx ON jobs(status);
CREATE INDEX IF NOT EXISTS jobs_resource_idx ON jobs(resource_type, resource_id);
CREATE INDEX IF NOT EXISTS jobs_created_at_idx ON jobs(created_at DESC);

-- ===========================================================================
-- Nova Identity + Hybrid foundation (additive; existing rows keep working).
-- AD DS / GPO / AD FS / SCCM / MDT-Autopilot / WSUS / Exchange / SharePoint /
-- file+backup / managed SQL / stack integration control planes.
-- Protocol servers that are not built yet (SAML signing, SMTP/IMAP/POP3,
-- SMB, Veeam API, LDAP/Kerberos) have registry/status rows only; the API
-- reports them honestly instead of simulating them.
-- ===========================================================================

CREATE TABLE IF NOT EXISTS tenants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS domains (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  fqdn TEXT NOT NULL UNIQUE,
  is_primary BOOLEAN NOT NULL DEFAULT FALSE,
  verified_at TIMESTAMPTZ,
  verification_token TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS organizational_units (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  parent_id UUID REFERENCES organizational_units(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  path TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, path)
);

-- Directory attributes on the existing users table (additive only).
ALTER TABLE users ADD COLUMN IF NOT EXISTS tenant_id UUID REFERENCES tenants(id) ON DELETE SET NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS upn TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS ou_id UUID REFERENCES organizational_units(id) ON DELETE SET NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS manager_id UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS job_title TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS department TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'cloud' CHECK (source IN ('cloud','onprem','federated'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS external_id TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_logins INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_secret TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_enabled BOOLEAN NOT NULL DEFAULT FALSE;
CREATE UNIQUE INDEX IF NOT EXISTS users_tenant_upn_idx ON users(tenant_id, lower(upn)) WHERE upn IS NOT NULL;

CREATE TABLE IF NOT EXISTS directory_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'security' CHECK (type IN ('security','distribution')),
  scope TEXT NOT NULL DEFAULT 'global' CHECK (scope IN ('global','universal','domain_local')),
  ou_id UUID REFERENCES organizational_units(id) ON DELETE SET NULL,
  source TEXT NOT NULL DEFAULT 'cloud' CHECK (source IN ('cloud','onprem','federated')),
  external_id TEXT,
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  hostname TEXT NOT NULL,
  ou_id UUID REFERENCES organizational_units(id) ON DELETE SET NULL,
  os TEXT,
  os_version TEXT,
  serial TEXT,
  join_type TEXT NOT NULL DEFAULT 'cloud' CHECK (join_type IN ('cloud','hybrid','onprem')),
  owner_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  compliance_state TEXT NOT NULL DEFAULT 'unknown' CHECK (compliance_state IN ('compliant','noncompliant','unknown')),
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('nova-agent','nexusrmm','novamdm','manual','sync')),
  external_id TEXT,
  attributes JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS devices_tenant_idx ON devices(tenant_id);

CREATE TABLE IF NOT EXISTS group_members (
  group_id UUID NOT NULL REFERENCES directory_groups(id) ON DELETE CASCADE,
  member_type TEXT NOT NULL CHECK (member_type IN ('user','group','device')),
  member_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (group_id, member_type, member_id)
);

CREATE TABLE IF NOT EXISTS service_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  service_account_id UUID NOT NULL REFERENCES service_accounts(id) ON DELETE CASCADE,
  key_hash TEXT NOT NULL UNIQUE,
  scopes TEXT[] NOT NULL DEFAULT '{}',
  expires_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS directory_roles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  permissions TEXT[] NOT NULL DEFAULT '{}',
  is_builtin BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS role_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  role_id UUID NOT NULL REFERENCES directory_roles(id) ON DELETE CASCADE,
  principal_type TEXT NOT NULL CHECK (principal_type IN ('user','group','service_account')),
  principal_id UUID NOT NULL,
  scope_type TEXT NOT NULL DEFAULT 'tenant' CHECK (scope_type IN ('tenant','ou','group','device_collection')),
  scope_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (role_id, principal_type, principal_id, scope_type, scope_id)
);

INSERT INTO directory_roles (tenant_id, name, permissions, is_builtin)
SELECT NULL, v.name, v.permissions, TRUE FROM (VALUES
  ('Global Admin', ARRAY['*']),
  ('Directory Admin', ARRAY['directory.*']),
  ('Policy Admin', ARRAY['policy.*','deployment.*','update.*']),
  ('Helpdesk', ARRAY['directory.read','device.read','password.reset']),
  ('Auditor', ARRAY['*.read','audit.read']),
  ('Read Only', ARRAY['*.read'])
) AS v(name, permissions)
WHERE NOT EXISTS (
  SELECT 1 FROM directory_roles r WHERE r.tenant_id IS NULL AND r.name = v.name
);

-- Group Policy equivalent -----------------------------------------------------
CREATE TABLE IF NOT EXISTS policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS policy_settings (
  policy_id UUID NOT NULL REFERENCES policies(id) ON DELETE CASCADE,
  setting_key TEXT NOT NULL,
  value JSONB NOT NULL,
  PRIMARY KEY (policy_id, setting_key)
);

CREATE TABLE IF NOT EXISTS policy_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_id UUID NOT NULL REFERENCES policies(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL CHECK (target_type IN ('tenant','domain','ou','group','device_collection')),
  target_id UUID NOT NULL,
  link_order INTEGER NOT NULL DEFAULT 1,
  enforced BOOLEAN NOT NULL DEFAULT FALSE,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  security_group_id UUID REFERENCES directory_groups(id) ON DELETE SET NULL,
  filter JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS policy_results (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id UUID NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  policy_id UUID REFERENCES policies(id) ON DELETE SET NULL,
  policy_version INTEGER,
  settings_hash TEXT,
  reported_settings JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL CHECK (status IN ('applied','failed','not-applicable')),
  detail TEXT,
  reported_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS policy_results_device_idx ON policy_results(device_id, reported_at DESC);

-- Federation (OIDC provider; SAML registry only until vetted XMLDSig lands) --
CREATE TABLE IF NOT EXISTS oidc_signing_keys (
  kid TEXT PRIMARY KEY,
  public_key_pem TEXT NOT NULL,
  private_key_encrypted TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  retired_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS oidc_clients (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL UNIQUE,
  client_secret_hash TEXT,
  name TEXT NOT NULL,
  redirect_uris TEXT[] NOT NULL DEFAULT '{}',
  grant_types TEXT[] NOT NULL DEFAULT ARRAY['authorization_code','refresh_token'],
  scopes TEXT[] NOT NULL DEFAULT ARRAY['openid','profile','email'],
  is_first_party BOOLEAN NOT NULL DEFAULT FALSE,
  stack_service_kind TEXT,
  claims_mapping JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'openid',
  nonce TEXT,
  code_challenge TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  family_id UUID NOT NULL,
  client_id TEXT NOT NULL,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL DEFAULT 'openid',
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  replaced_by_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS saml_service_providers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  acs_url TEXT,
  name_id_format TEXT NOT NULL DEFAULT 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
  claims_mapping JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'registered' CHECK (status IN ('registered','disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- SCCM / Configuration Manager equivalent ------------------------------------
CREATE TABLE IF NOT EXISTS device_collections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  rule JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS collection_members (
  collection_id UUID NOT NULL REFERENCES device_collections(id) ON DELETE CASCADE,
  device_id UUID NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  source TEXT NOT NULL DEFAULT 'static' CHECK (source IN ('static','dynamic')),
  PRIMARY KEY (collection_id, device_id)
);

CREATE TABLE IF NOT EXISTS packages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT '1.0.0',
  platform TEXT NOT NULL DEFAULT 'windows',
  source TEXT NOT NULL DEFAULT 'upload' CHECK (source IN ('upload','url','nexusrmm','novamdm')),
  source_ref TEXT,
  install_command TEXT,
  uninstall_command TEXT,
  detection_rule JSONB NOT NULL DEFAULT '{}'::jsonb,
  sha256 TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS deployments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  package_id UUID NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
  collection_id UUID NOT NULL REFERENCES device_collections(id) ON DELETE CASCADE,
  action TEXT NOT NULL DEFAULT 'install' CHECK (action IN ('install','uninstall')),
  schedule_at TIMESTAMPTZ,
  deadline_at TIMESTAMPTZ,
  maintenance_window JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','completed','cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS deployment_results (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  deployment_id UUID NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
  device_id UUID NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('pending','installing','installed','failed','not-applicable')),
  detail TEXT,
  reported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (deployment_id, device_id)
);

CREATE TABLE IF NOT EXISTS inventory_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id UUID NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  source TEXT NOT NULL DEFAULT 'manual',
  hardware JSONB NOT NULL DEFAULT '{}'::jsonb,
  software JSONB NOT NULL DEFAULT '{}'::jsonb,
  collected_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS compliance_baselines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS baseline_items (
  baseline_id UUID NOT NULL REFERENCES compliance_baselines(id) ON DELETE CASCADE,
  setting_key TEXT NOT NULL,
  expected JSONB NOT NULL,
  PRIMARY KEY (baseline_id, setting_key)
);

-- Hybrid sync (on-prem + cloud together) --------------------------------------
CREATE TABLE IF NOT EXISTS hybrid_sites (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'onprem' CHECK (type IN ('onprem','cloud')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sync_agents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES hybrid_sites(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  key_hash TEXT,
  enrollment_code_hash TEXT,
  enrollment_expires_at TIMESTAMPTZ,
  version TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','online','offline','revoked')),
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sync_queue (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id UUID REFERENCES sync_agents(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('inbound','outbound')),
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  operation TEXT NOT NULL CHECK (operation IN ('upsert','delete','command','report')),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  entity_version INTEGER NOT NULL DEFAULT 1,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','delivered','acked','failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  acked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS sync_queue_agent_idx ON sync_queue(agent_id, status, created_at);

CREATE TABLE IF NOT EXISTS sync_conflicts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  attribute TEXT NOT NULL,
  base_value JSONB,
  local_value JSONB,
  remote_value JSONB,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved-local','resolved-remote')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  resolved_by UUID REFERENCES users(id) ON DELETE SET NULL
);

-- MDT / Autopilot equivalent (control plane; imaging via ReForge) -------------
CREATE TABLE IF NOT EXISTS provisioning_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  join_type TEXT NOT NULL DEFAULT 'hybrid' CHECK (join_type IN ('cloud','hybrid','onprem')),
  ou_id UUID REFERENCES organizational_units(id) ON DELETE SET NULL,
  policy_ids UUID[] NOT NULL DEFAULT '{}',
  package_ids UUID[] NOT NULL DEFAULT '{}',
  naming_template TEXT,
  locale TEXT,
  timezone TEXT,
  keyboard TEXT,
  skip_oobe_steps JSONB NOT NULL DEFAULT '{}'::jsonb,
  admin_account_mode TEXT NOT NULL DEFAULT 'managed',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS device_registrations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  serial TEXT,
  hardware_hash TEXT,
  macs TEXT[] NOT NULL DEFAULT '{}',
  profile_id UUID REFERENCES provisioning_profiles(id) ON DELETE SET NULL,
  assigned_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'registered' CHECK (status IN ('registered','provisioning','provisioned','failed','retired')),
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('csv','api','agent','manual')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS device_registrations_serial_idx ON device_registrations(lower(serial));

CREATE TABLE IF NOT EXISTS task_sequences (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  mode TEXT NOT NULL DEFAULT 'zero-touch' CHECK (mode IN ('lite-touch','zero-touch')),
  steps JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS provisioning_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  registration_id UUID NOT NULL REFERENCES device_registrations(id) ON DELETE CASCADE,
  sequence_id UUID REFERENCES task_sequences(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','failed')),
  current_step INTEGER NOT NULL DEFAULT 0,
  step_results JSONB NOT NULL DEFAULT '[]'::jsonb,
  error TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- WSUS / Nova Update equivalent (catalog from real agent reports only) --------
CREATE TABLE IF NOT EXISTS update_catalog (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL,
  title TEXT NOT NULL,
  product TEXT,
  classification TEXT NOT NULL DEFAULT 'security' CHECK (classification IN ('security','critical','feature','driver','definition')),
  severity TEXT,
  release_date DATE,
  supersedes TEXT[] NOT NULL DEFAULT '{}',
  reboot_required BOOLEAN NOT NULL DEFAULT FALSE,
  source TEXT NOT NULL DEFAULT 'agent-report' CHECK (source IN ('agent-report','vendor-feed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, external_id)
);

CREATE TABLE IF NOT EXISTS device_updates (
  device_id UUID NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  update_id UUID NOT NULL REFERENCES update_catalog(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('needed','approved','installing','installed','failed','declined')),
  error_code TEXT,
  reported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (device_id, update_id)
);

CREATE TABLE IF NOT EXISTS update_approvals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  update_id UUID NOT NULL REFERENCES update_catalog(id) ON DELETE CASCADE,
  collection_id UUID REFERENCES device_collections(id) ON DELETE CASCADE,
  ring TEXT CHECK (ring IN ('pilot','broad','critical')),
  action TEXT NOT NULL DEFAULT 'approve' CHECK (action IN ('approve','decline','uninstall')),
  deadline_at TIMESTAMPTZ,
  auto_approve_rule JSONB,
  approved_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- NovaMail (Exchange equivalent) control plane --------------------------------
-- Mailbox/domain/list administration is real; SMTP/IMAP/POP3/CalDAV protocol
-- servers are NOT built in this slice and are reported as not-built.
CREATE TABLE IF NOT EXISTS mail_domains (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  domain TEXT NOT NULL UNIQUE,
  dkim_selector TEXT,
  spf_status TEXT NOT NULL DEFAULT 'unverified',
  dmarc_status TEXT NOT NULL DEFAULT 'unverified',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mailboxes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  address TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL DEFAULT 'user' CHECK (type IN ('user','shared','room','equipment')),
  quota_mb INTEGER NOT NULL DEFAULT 51200,
  retention_days INTEGER,
  legal_hold BOOLEAN NOT NULL DEFAULT FALSE,
  location TEXT NOT NULL DEFAULT 'cloud' CHECK (location IN ('cloud','onprem','hybrid')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mail_aliases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mailbox_id UUID NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  alias TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS distribution_lists (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  address TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS distribution_members (
  list_id UUID NOT NULL REFERENCES distribution_lists(id) ON DELETE CASCADE,
  member_address TEXT NOT NULL,
  PRIMARY KEY (list_id, member_address)
);

-- SharePoint equivalent control plane (sites/libraries/documents/lists) -------
CREATE TABLE IF NOT EXISTS nova_sites (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  template TEXT NOT NULL DEFAULT 'team' CHECK (template IN ('team','communication','project')),
  owner_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, slug)
);

CREATE TABLE IF NOT EXISTS site_members (
  site_id UUID NOT NULL REFERENCES nova_sites(id) ON DELETE CASCADE,
  principal_type TEXT NOT NULL CHECK (principal_type IN ('user','group')),
  principal_id UUID NOT NULL,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','member','visitor')),
  PRIMARY KEY (site_id, principal_type, principal_id)
);

CREATE TABLE IF NOT EXISTS site_libraries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES nova_sites(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  versioning BOOLEAN NOT NULL DEFAULT TRUE,
  checkout_required BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS site_documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  library_id UUID NOT NULL REFERENCES site_libraries(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  current_version INTEGER NOT NULL DEFAULT 1,
  size_bytes BIGINT NOT NULL DEFAULT 0,
  sha256 TEXT,
  content_type TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  checked_out_by UUID REFERENCES users(id) ON DELETE SET NULL,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (library_id, path)
);

CREATE TABLE IF NOT EXISTS site_document_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id UUID NOT NULL REFERENCES site_documents(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  author_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  comment TEXT,
  blob_ref TEXT,
  sha256 TEXT,
  size_bytes BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (document_id, version)
);

CREATE TABLE IF NOT EXISTS site_lists (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES nova_sites(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  schema JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS site_list_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  list_id UUID NOT NULL REFERENCES site_lists(id) ON DELETE CASCADE,
  values JSONB NOT NULL DEFAULT '{}'::jsonb,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sharing_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  object_type TEXT NOT NULL CHECK (object_type IN ('site','library','document','list')),
  object_id UUID NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  access TEXT NOT NULL DEFAULT 'view' CHECK (access IN ('view','edit')),
  expires_at TIMESTAMPTZ,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- File / backup (LightNas SMB + own backup + standard Veeam targets) ---------
CREATE TABLE IF NOT EXISTS backup_targets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('local','lightnas','s3','smb','nfs','novacloud')),
  endpoint TEXT,
  immutable BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS backup_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK (source_type IN ('share','vm','container','novacloud-db','novamail','sites','managed-sql')),
  source_ref TEXT,
  target_id UUID REFERENCES backup_targets(id) ON DELETE SET NULL,
  schedule TEXT,
  retention JSONB NOT NULL DEFAULT '{}'::jsonb,
  encryption BOOLEAN NOT NULL DEFAULT TRUE,
  verify_after_backup BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS backup_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id UUID NOT NULL REFERENCES backup_jobs(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','verified','restore-tested')),
  size_bytes BIGINT,
  checksum TEXT,
  detail TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Managed SQL (PostgreSQL-first; no T-SQL/Azure SQL equivalence claim) ---------
CREATE TABLE IF NOT EXISTS managed_sql_instances (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  engine TEXT NOT NULL DEFAULT 'postgresql' CHECK (engine IN ('postgresql','mysql','mariadb')),
  version TEXT,
  size_tier TEXT NOT NULL DEFAULT 'single',
  storage_gb INTEGER NOT NULL DEFAULT 20,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('provisioning','running','stopped','failed')),
  endpoint TEXT,
  port INTEGER,
  schema_name TEXT,
  ha_mode TEXT NOT NULL DEFAULT 'single' CHECK (ha_mode IN ('single','standby-async')),
  backup_policy JSONB NOT NULL DEFAULT '{}'::jsonb,
  firewall_rules JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS managed_sql_databases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  instance_id UUID NOT NULL REFERENCES managed_sql_instances(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (instance_id, name)
);

CREATE TABLE IF NOT EXISTS managed_sql_logins (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  instance_id UUID NOT NULL REFERENCES managed_sql_instances(id) ON DELETE CASCADE,
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  privileges TEXT[] NOT NULL DEFAULT ARRAY['connect'],
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (instance_id, username)
);

-- Managed SQL data plane: each database is a real schema beside the instance
-- schema; each login is a real PostgreSQL role (role_name) granted only on
-- its own instance's schemas. Backups are real snapshot schemas copied table
-- by table (data only: indexes/constraints/views/sequences are not copied,
-- and the API says so); checksum covers the table inventory + row counts.
ALTER TABLE managed_sql_databases ADD COLUMN IF NOT EXISTS schema_name TEXT;
ALTER TABLE managed_sql_logins ADD COLUMN IF NOT EXISTS role_name TEXT;
CREATE TABLE IF NOT EXISTS managed_sql_backups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  instance_id UUID NOT NULL REFERENCES managed_sql_instances(id) ON DELETE CASCADE,
  schema_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'succeeded' CHECK (status IN ('succeeded','failed','restore-tested','restored')),
  table_count INTEGER NOT NULL DEFAULT 0,
  row_count BIGINT NOT NULL DEFAULT 0,
  checksum TEXT,
  detail TEXT,
  restore_tested_at TIMESTAMPTZ,
  restored_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Stack registry (Horus SIEM/EDR, Nexus Workspace Teams, RMM, MDM, LightNas…) -
CREATE TABLE IF NOT EXISTS stack_services (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('horus','workspace','nexusrmm','novamdm','lightnas','novamail','sites','reforge','managed-sql','novacloud')),
  name TEXT NOT NULL,
  base_url TEXT,
  health_path TEXT NOT NULL DEFAULT '/api/health',
  oidc_client_id TEXT,
  status TEXT NOT NULL DEFAULT 'not-configured' CHECK (status IN ('not-configured','online','offline','degraded')),
  last_health_at TIMESTAMPTZ,
  health_detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  capabilities JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Terms & Conditions acceptance ------------------------------------------------
CREATE TABLE IF NOT EXISTS terms_versions (
  version TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  effective_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS terms_acceptances (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE SET NULL,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version TEXT NOT NULL REFERENCES terms_versions(version),
  ip INET,
  accepted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, version, tenant_id)
);

-- Nova Sites document data plane: content-addressed blobs (dedup by sha256),
-- checkout timestamps, sharing-link revocation + access accounting.
CREATE TABLE IF NOT EXISTS site_document_blobs (
  sha256 TEXT PRIMARY KEY,
  content BYTEA NOT NULL,
  size_bytes BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE site_documents ADD COLUMN IF NOT EXISTS checked_out_at TIMESTAMPTZ;
ALTER TABLE sharing_links ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;
ALTER TABLE sharing_links ADD COLUMN IF NOT EXISTS access_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sharing_links ADD COLUMN IF NOT EXISTS last_accessed_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS site_documents_library_idx ON site_documents(library_id) WHERE deleted_at IS NULL;

-- ===========================================================================
-- NovaGate (identity authority) + replication + graph service + Nova Horizon.
-- NovaCloud is the infrastructure cloud; Nova Horizon is the suite entrance
-- running on it. SAML signing, LDAP directory protocol, RSAT-style journaled
-- operations with both-ways replication, Kerberos principal registry (KDC
-- wire protocol not built — status API says so), managed graph instances.
-- ===========================================================================

-- Suite apps beyond the original stack kinds (HorusSupport, Nexus CRM).
ALTER TABLE stack_services DROP CONSTRAINT IF EXISTS stack_services_kind_check;
ALTER TABLE stack_services ADD CONSTRAINT stack_services_kind_check
  CHECK (kind IN ('horus','horussupport','workspace','nexusrmm','nexuscrm','novamdm','lightnas','novamail','sites','reforge','managed-sql','novacloud'));

-- Append-only directory change journal: every RSAT/LDAP/console/peer write.
CREATE TABLE IF NOT EXISTS directory_changes (
  seq BIGSERIAL PRIMARY KEY,
  change_id UUID NOT NULL UNIQUE,
  origin TEXT NOT NULL,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('user','group','ou','policy','device')),
  entity_id TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('create','update','delete','password-reset','policy-refresh')),
  base_version INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  actor TEXT NOT NULL DEFAULT 'system',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS directory_changes_entity_idx ON directory_changes(entity_type, entity_id, seq);

CREATE TABLE IF NOT EXISTS directory_entity_versions (
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  origin TEXT NOT NULL DEFAULT 'local',
  tombstone BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (entity_type, entity_id)
);

-- Replication peers: other NovaCloud instances / on-prem NovaGate sites.
-- Shared secret is shown once; only its hash is stored. Payloads are
-- HMAC-SHA256 signed with the secret itself (peer presents it per sync).
CREATE TABLE IF NOT EXISTS replication_peers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  base_url TEXT,
  secret_hash TEXT NOT NULL,
  direction TEXT NOT NULL DEFAULT 'both' CHECK (direction IN ('both','pull-only','push-only')),
  status TEXT NOT NULL DEFAULT 'registered' CHECK (status IN ('registered','online','offline','disabled')),
  last_sync_at TIMESTAMPTZ,
  last_pulled_seq BIGINT NOT NULL DEFAULT 0,
  last_pushed_seq BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- gpupdate-style forced policy refresh queue (RSAT "Group Policy Update").
CREATE TABLE IF NOT EXISTS policy_refresh_queue (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id UUID REFERENCES devices(id) ON DELETE CASCADE,
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  requested_by TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'console' CHECK (source IN ('console','rsat','ldap','replication')),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','delivered','applied','failed','expired')),
  detail TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS policy_refresh_queue_status_idx ON policy_refresh_queue(status, created_at);

-- Kerberos principals: real RFC 3962 AES256 keys, encrypted at rest with the
-- same host key scheme as OIDC signing keys. KDC protocol server: not built.
CREATE TABLE IF NOT EXISTS kerberos_principals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  principal TEXT NOT NULL,
  realm TEXT NOT NULL,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  key_encrypted TEXT NOT NULL,
  kvno INTEGER NOT NULL DEFAULT 1,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (realm, principal)
);

-- Managed graph database service (provisions Horus's graph instance).
CREATE TABLE IF NOT EXISTS graph_instances (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'general' CHECK (purpose IN ('general','horus','identity','assets')),
  mode TEXT NOT NULL DEFAULT 'standalone' CHECK (mode IN ('standalone','hybrid')),
  status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready','disabled')),
  api_key_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS graph_nodes (
  instance_id UUID NOT NULL REFERENCES graph_instances(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  labels TEXT[] NOT NULL DEFAULT '{}',
  properties JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (instance_id, node_id)
);

CREATE TABLE IF NOT EXISTS graph_edges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  instance_id UUID NOT NULL REFERENCES graph_instances(id) ON DELETE CASCADE,
  from_node TEXT NOT NULL,
  to_node TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'RELATED',
  properties JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (instance_id, from_node, to_node, type)
);
CREATE INDEX IF NOT EXISTS graph_edges_from_idx ON graph_edges(instance_id, from_node);
CREATE INDEX IF NOT EXISTS graph_edges_to_idx ON graph_edges(instance_id, to_node);

-- NovaMail data plane: real message store behind SMTP/IMAP. Folders carry
-- stable UIDVALIDITY and a monotonic next_uid; messages keep raw RFC 5322
-- bytes; external mail waits in the outbound queue until the MX relay
-- actually delivers it (never marked sent early).
CREATE TABLE IF NOT EXISTS mail_folders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mailbox_id UUID NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  uid_validity BIGINT NOT NULL,
  next_uid BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (mailbox_id, name)
);

CREATE TABLE IF NOT EXISTS mail_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mailbox_id UUID NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  folder_id UUID NOT NULL REFERENCES mail_folders(id) ON DELETE CASCADE,
  uid BIGINT NOT NULL,
  message_id TEXT,
  envelope_from TEXT NOT NULL DEFAULT '',
  subject TEXT,
  raw BYTEA NOT NULL,
  size_bytes INTEGER NOT NULL,
  flags TEXT[] NOT NULL DEFAULT '{}',
  internal_date TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (folder_id, uid)
);
CREATE INDEX IF NOT EXISTS mail_messages_mailbox_idx ON mail_messages(mailbox_id);
CREATE INDEX IF NOT EXISTS mail_messages_folder_uid_idx ON mail_messages(folder_id, uid);

CREATE TABLE IF NOT EXISTS mail_outbound_queue (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  envelope_from TEXT NOT NULL DEFAULT '',
  recipient TEXT NOT NULL,
  raw BYTEA NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS mail_outbound_queue_due_idx
  ON mail_outbound_queue(status, next_attempt_at);

-- Login-10 / user-11 audit (additive): email verification, TOTP replay
-- guard, and single-use expiring auth tokens (password reset + email
-- verification). Tokens are stored only as SHA-256 hashes.
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_last_counter BIGINT;
-- totp_secret now holds enc:v1: AES-GCM ciphertext (see server/authCore.ts),
-- never the plaintext secret.
CREATE TABLE IF NOT EXISTS auth_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (purpose IN ('password_reset', 'email_verify')),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  requested_ip INET,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS auth_tokens_user_purpose_idx
  ON auth_tokens(user_id, purpose, created_at DESC);
-- Terms acceptance with a NULL tenant: the table UNIQUE cannot dedupe NULLs,
-- so two concurrent accepts could both insert. Partial index closes that.
CREATE UNIQUE INDEX IF NOT EXISTS terms_acceptances_user_version_no_tenant_idx
  ON terms_acceptances(user_id, version) WHERE tenant_id IS NULL;

-- Nova Sites WOPI host locks (external editor co-editing; 30-minute TTL,
-- expired rows are treated as unlocked and overwritten on next LOCK).
CREATE TABLE IF NOT EXISTS wopi_locks (
  document_id UUID PRIMARY KEY REFERENCES site_documents(id) ON DELETE CASCADE,
  lock_id TEXT NOT NULL,
  holder TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Settings > Mail (SMTP GUI slice): singleton outbound relay /
-- smart-host settings + branded templates. Smart-host password is
-- AES-GCM ciphertext inside the JSON, never plaintext, never returned.
CREATE TABLE IF NOT EXISTS mail_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  settings JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
