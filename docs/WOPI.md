# Nova Sites WOPI host

NovaCloud is a WOPI host for Nova Sites documents. An external office
editor (Collabora Online, OnlyOffice Document Server) opens and
co-edits a file where it lives in Nova Sites — the document bytes,
versions and membership stay in NovaCloud's PostgreSQL blob store.

**No editor is bundled or simulated.** Without an operator-configured
editor, WOPI sessions report `configured: false` and no editor URL is
invented. Interop is proven against the WOPI contract tests in this
repo (`test/wopi-host.test.mjs`); it is not yet proven against a
deployed Collabora/OnlyOffice on a real instance — test your editor
before production reliance.

## Configure an editor (pick one)

Template launch URL (Collabora example; `{src}` is replaced with the
URL-encoded WOPI source, or `WOPISrc` is appended when no placeholder
is present):

```bash
NOVA_WOPI_EDITOR_URL="https://office.example.com/browser/<hash>/cool.html"
```

Or WOPI discovery (the editor's `/hosting/discovery` XML; the edit
action for the file extension is used):

```bash
NOVA_WOPI_DISCOVERY_URL="https://office.example.com/hosting/discovery"
```

Optional: `NOVA_WOPI_SECRET` overrides the token signing key (default:
derived from the required `SESSION_SECRET`, so tokens survive
restarts with no extra secret). `NOVA_PUBLIC_URL` sets the public base
used for the WOPI source URL when NovaCloud sits behind a proxy/tunnel
— the editor must be able to reach `<public base>/wopi/files/<id>`.

## Flow

1. Signed-in user: `POST /api/hybrid/site-documents/:id/wopi-session`
   (site membership enforced; visitor = read token, member/owner =
   write token). Returns `editorUrl`, `wopiSrc`, `accessToken`,
   `accessTokenTtl`, `canWrite`, `configured`.
2. The browser launches the editor with a form POST of `access_token`
   to `editorUrl` (standard WOPI launch).
3. The editor calls, with `?access_token=`:
   - `GET /wopi/files/:id` — CheckFileInfo
   - `GET /wopi/files/:id/contents` — GetFile
   - `POST /wopi/files/:id/contents` — PutFile (`X-WOPI-Lock` required
     for a non-empty file; writes a real new Sites version, or
     overwrites in place when library versioning is off)
   - `POST /wopi/files/:id` with `X-WOPI-Override: LOCK | UNLOCK |
     REFRESH_LOCK | GET_LOCK` (30-minute locks, unlock-and-relock via
     `X-WOPI-OldLock`, conflicts answer 409 with `X-WOPI-Lock`)
4. `GET /api/hybrid/wopi/status` — host/editor state, active locks,
   supported extensions.

Access tokens are HMAC-signed, bound to one document + one user +
read/write role, and expire after 8 hours. PutRelativeFile and rename
are not supported (`UserCanNotWriteRelative`, `SupportsRename: false`).
A library with checkout-required still enforces checkout on PutFile:
the editing user must hold the checkout. Supported extensions:
docx/doc/odt/rtf/txt, xlsx/xls/ods/csv, pptx/ppt/odp, pdf.
