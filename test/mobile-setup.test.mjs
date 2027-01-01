// v1.1.0: mobile dashboard (<=768px bottom nav/drawer, stacked, no
// page overflow; desktop preserved) + GUI first-admin setup.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs'; import path from 'node:path';
const root = path.resolve(import.meta.dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('mobile shell is scoped to <=768px with bottom nav and drawer', () => {
  const css = read('src/index.css');
  assert.match(css, /@media \(max-width: 768px\)/);
  assert.match(css, /\.mobile-bottom-nav, \.mobile-only, \.mobile-drawer-overlay \{ display: none; \}/);
  assert.match(css, /#cyverax-left-sidebar\.mobile-drawer-open/);
  assert.match(css, /overflow-x: hidden/);
  const nav = read('src/components/MobileBottomNav.tsx');
  for (const label of ['Home', 'Compute', 'Apps', 'Network', 'More']) assert.ok(nav.includes(label), label);
  assert.match(read('src/App.tsx'), /<MobileBottomNav/);
  assert.match(read('src/components/TopNav.tsx'), /mobile-nav-open-btn/);
});

test('GUI first-admin setup exists and closes after first user', () => {
  const server = read('server.ts');
  assert.match(server, /app\.post\('\/api\/auth\/setup'/);
  assert.match(server, /needsSetup: userCount === 0/);
  assert.match(server, /pg_advisory_xact_lock/);
  assert.match(server, /Setup is already complete/);
  const login = read('src/components/LoginScreen.tsx');
  assert.match(login, /Create your administrator account/);
  assert.match(login, /\/api\/auth\/setup/);
});

test('version bumped', () => {
  assert.equal(JSON.parse(read('package.json')).version, '1.1.0');
  assert.match(read('server.ts'), /version: '1\.1\.0'/);
});
