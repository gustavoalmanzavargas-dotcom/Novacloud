import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(root, 'scripts/nova-preflight.sh');
function run(osRelease, arch = 'x86_64') {
  const dir = mkdtempSync(join(tmpdir(), 'nova-preflight-'));
  const f = join(dir, 'os-release'); writeFileSync(f, osRelease);
  const r = spawnSync('bash', [script, '--json'], { encoding: 'utf8', env: { ...process.env, NOVA_OS_RELEASE: f, NOVA_ARCH: arch, NOVA_KVM_DEVICE: join(dir, 'no-kvm') } });
  return { status: r.status, json: JSON.parse(r.stdout) };
}
test('Debian 12 and 13 supported', () => {
  for (const v of ['12', '13']) { const r = run(`ID=debian\nVERSION_ID="${v}"\nPRETTY_NAME="Debian ${v}"\n`); assert.equal(r.status, 0); assert.equal(r.json.supported, true); assert.equal(r.json.compute.kvm, false); }
});
test('Ubuntu 22.04/24.04 supported, 20.04 rejected', () => {
  for (const v of ['22.04', '24.04']) assert.equal(run(`ID=ubuntu\nVERSION_ID="${v}"\n`).json.supported, true);
  const old = run('ID=ubuntu\nVERSION_ID="20.04"\n'); assert.equal(old.status, 2); assert.match(old.json.reason, /22\.04/);
});
test('unsupported OS and arch rejected honestly', () => {
  assert.equal(run('ID=fedora\nVERSION_ID="40"\n').status, 2);
  const a = run('ID=debian\nVERSION_ID="12"\n', 'riscv64'); assert.equal(a.status, 2); assert.match(a.json.reason, /architecture/);
  assert.equal(run('ID=ubuntu\nVERSION_ID="24.04"\n', 'aarch64').json.supported, true);
});
test('os-release is parsed, never executed', () => {
  const r = run('ID=debian\nVERSION_ID="12"\nPRETTY_NAME="$(touch /tmp/nova-preflight-pwned)"\n');
  assert.equal(r.json.supported, true);
  assert.throws(() => readFileSync('/tmp/nova-preflight-pwned'));
});
test('bootstrap clones the correct owner repo and gates Ubuntu', () => {
  const b = readFileSync(join(root, 'bootstrap.sh'), 'utf8');
  assert.match(b, /gustavoalmanzavargas-dotcom\/Novacloud/);
  assert.doesNotMatch(b, /Ceyeberkepp\/Novacloud/);
  assert.match(b, /Ubuntu 22\.04/); assert.match(b, /install -y ca-certificates curl git/);
});
test('installer: GUI first-admin default, seeded admin only via env', () => {
  const s = readFileSync(join(root, 'install.sh'), 'utf8');
  assert.doesNotMatch(s, /read -rsp "Administrator password/);
  assert.match(s, /created in the GUI/);
  assert.match(s, /if \[\[ -n "\$\{ADMIN_EMAIL\}" \]\]; then[\s\S]*admin:create/);
  execFileSync('bash', ['-n', join(root, 'install.sh')]);
  execFileSync('bash', ['-n', join(root, 'bootstrap.sh')]);
});
