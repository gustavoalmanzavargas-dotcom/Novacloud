# Vendored: @cyverax/nova-engine 0.2.2

- Pin: Ceyeberkepp/NovaEngine `7744e91769f89e737a8f464dd4a1e41ad4711fa9` (`@cyverax/nova-engine@0.2.2`)
- Vendored contents: `dist/` (compiled JS + types), `package.json`,
  `README.md`, `LICENSE`. No build step or registry access needed at install
  time; the host bundler (esbuild) inlines the relative import.
- Native components (Rust/C/Go in the engine repo) are not vendored here:
  this host is a Node service and the adopted hot path (rate limiting) runs
  the TypeScript primitive. Native adoption is per-host where a measured
  gain and a real binding exist — see the engine's `docs/NATIVE.md`.
- License: proprietary, not open source (see `LICENSE`), vendored under the
  owner's explicit public/proprietary decision (Gustavo, 2026-12-21).
- Scope: Nexus Workspace / NovaNexus is excluded from Nova Engine by the
  owner's direction and must not integrate this package.
- Update procedure: replace `dist/`, `package.json`, `README.md`, `LICENSE`
  from the new pinned NovaEngine commit, update the pin above, run
  `node --test test/nova-engine.test.mjs`.
