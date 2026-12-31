# NovaMail protocol servers

NovaMail is the Exchange-equivalent mail plane inside NovaCloud. The hybrid
admin plane already managed mail domains, mailboxes, aliases, distribution
lists, quotas and legal hold; this slice adds the real data plane behind
them: SMTP receive, authenticated submission, IMAP4rev1 mailbox access and
an outbound MX relay queue, all over PostgreSQL (`mail_folders`,
`mail_messages`, `mail_outbound_queue`).

## Enabling (opt-in, like the NovaGate LDAP server)

| Env | Listener | Notes |
|---|---|---|
| `NOVAMAIL_SMTP_PORT` | SMTP receive (e.g. 25, or 2525 unprivileged) | Local recipients only (mailbox/alias/list, lists expanded loop-safe); unknown local recipient → 550; relay to external domains denied |
| `NOVAMAIL_SUBMISSION_PORT` | SMTP submission (e.g. 587, or 1587) | AUTH LOGIN/PLAIN required; MAIL FROM must be the authenticated mailbox or one of its aliases (553 otherwise); local mail delivers, external mail queues; a copy is filed in Sent |
| `NOVAMAIL_IMAP_PORT` | IMAP4rev1 (e.g. 143, or 1143) | LOGIN with mailbox address (or alias/UPN/email) + the owning directory user's password |
| `NOVAMAIL_POP3_PORT` | POP3 (e.g. 110, or 1110 unprivileged) | USER/PASS with the same mailbox login; INBOX only; DELE applies only on QUIT |
| `NOVAMAIL_POP3S_PORT` | POP3 over implicit TLS (e.g. 995, or 4995) | Same PEM requirement as IMAPS |
| `NOVAMAIL_RELAY=1` | Outbound relay worker | Every minute, delivers queued mail to each recipient domain's MX hosts (implicit-MX fallback); 4xx/connection failures requeue with backoff, 5xx or 10 attempts → failed |
| `NOVAMAIL_HOSTNAME` | SMTP greeting / EHLO name | Default `novamail.local` |
| `NOVAMAIL_MAX_MESSAGE_BYTES` | Size cap | Default 25 MiB; advertised in EHLO SIZE, enforced on DATA/APPEND |
| `NOVAMAIL_TLS_CERT_FILE` + `NOVAMAIL_TLS_KEY_FILE` | STARTTLS | PEM pair; STARTTLS advertised on SMTP, submission and IMAP, STLS on POP3. Submission AUTH, IMAP LOGIN and POP3 USER then require TLS first (AUTH not advertised pre-TLS; IMAP advertises LOGINDISABLED). Without the files, listeners are plain text and the status API says so |
| `NOVAMAIL_SMTPS_PORT` | Submission over implicit TLS (e.g. 465, or 4465 unprivileged) | TLS from the first byte; requires the PEM pair below — without it the listener stays off and status says why. AUTH + sender ownership as on 587 |
| `NOVAMAIL_IMAPS_PORT` | IMAP over implicit TLS (e.g. 993, or 4993) | Same PEM requirement; LOGIN available immediately (no LOGINDISABLED) |
| `NOVAMAIL_INBOUND_AUTH=1` | Inbound SPF/DKIM/DMARC evaluation | Receive mail is checked against the sender's published SPF record, DKIM selector TXT and DMARC policy; a real `Authentication-Results` header is stamped. DNS failures report `temperror`, never a fake pass |
| `NOVAMAIL_DMARC_ENFORCE=1` | DMARC policy enforcement (implies inbound auth) | Aligned-fail mail under `p=reject` is refused `550 5.7.1`; `p=quarantine` is filed in Junk; `pct=` sampling honored |
| `NOVAMAIL_DKIM_DOMAIN` + `NOVAMAIL_DKIM_SELECTOR` + `NOVAMAIL_DKIM_PRIVATE_KEY_FILE` | DKIM signing | rsa-sha256, relaxed/relaxed, From oversigned. Authenticated submission mail from the domain is signed before delivery/queue/Sent; queued mail is signed at relay time if unsigned. Inbound receive traffic is never signed. `GET /api/novamail/status` reports the exact selector TXT record to publish in DNS |

Live state: `GET /api/novamail/status` (authenticated) reports each
listener honestly as listening/not-enabled plus real domain/mailbox/message/
queued counts. Admin: `GET /api/novamail/queue`,
`POST /api/novamail/queue/:id/retry`, `POST /api/novamail/relay/run`.
`GET /api/hybrid/mail/status` mirrors the summary.

## What is real

- **SMTP**: EHLO/HELO, AUTH PLAIN/LOGIN (submission), MAIL/RCPT/DATA with
  dot-unstuffing, SIZE enforcement, recipient validation against
  mailboxes/aliases/lists, quota enforcement (552, never a silent drop),
  `Received:` header, RSET/NOOP/QUIT. Max 100 recipients/connection set.
- **IMAP**: CAPABILITY, LOGIN, LIST/LSUB, CREATE/DELETE folders,
  SELECT/EXAMINE (UIDVALIDITY/UIDNEXT/UNSEEN), STATUS, APPEND with flags
  and APPENDUID, FETCH/UID FETCH (FLAGS, UID, RFC822.SIZE, INTERNALDATE,
  ENVELOPE, BODY[]/BODY.PEEK[], BODY[HEADER], BODY[TEXT], ALL/FAST/FULL),
  STORE/UID STORE (+FLAGS/-FLAGS/FLAGS, .SILENT), SEARCH/UID SEARCH
  (ALL, flag criteria, SUBJECT/FROM/TO/TEXT/BODY, UID sets), COPY/UID COPY,
  EXPUNGE/UID EXPUNGE, CLOSE, CHECK, NOOP, LOGOUT. Default folders INBOX,
  Sent, Drafts, Trash, Junk are created per mailbox; UIDs are monotonic
  per folder and UIDVALIDITY is stable. BODY[] marks \Seen, BODY.PEEK[]
  does not.
- **POP3**: CAPA (TOP/UIDL/USER/STLS/EXPIRE NEVER), USER/PASS (5 failed
  attempts close the connection; APOP not offered — passwords are hashed),
  STAT, LIST, RETR (dot-stuffed, marks \\Seen), TOP, DELE/RSET, UIDL
  (`<uidValidity>-<uid>`, stable across sessions), NOOP, QUIT. Message
  numbers snapshot INBOX at PASS; DELE marks delete only in the UPDATE
  state on QUIT — a dropped connection deletes nothing, and only the
  marked UIDs go (IMAP \\Deleted flags on other messages are untouched).
  One POP3 session per mailbox per process (maildrop lock).
- **Relay**: real SMTP client to MX hosts; a message is marked `sent` only
  after the receiving MX accepts DATA. Failures stay queued with the error
  recorded — external mail is never reported sent early. When the MX
  advertises STARTTLS the relay upgrades (certificate verified by default);
  a failed handshake keeps the mail queued for retry instead of silently
  downgrading to plaintext.
- **STARTTLS**: SMTP/submission/IMAP upgrade in place (RFC 3207 / RFC 3501),
  session state reset after upgrade, pipelined plaintext discarded.
- **DKIM**: sign + verify helpers (`server/novamailCore.ts`), including the
  DNS TXT record rendering and public-key parsing from a TXT value for
  inbound verification. Publishing DNS stays an operator action.
- **Inbound authentication** (`server/mailAuth.ts`, opt-in): SPF
  evaluation (ip4/ip6/a/mx/include/exists/redirect, qualifiers, RFC 7208
  10-lookup and 2-void limits), DKIM verification against the sender's
  published selector key (up to 5 signatures), DMARC alignment
  (relaxed/strict, `sp=` for subdomains, `pct=`) with optional policy
  enforcement. Organizational domain is approximated without the full
  public suffix list (last two labels, three for common two-label
  suffixes) — that can only make alignment stricter, never a false pass.
- **Implicit TLS**: SMTPS (465), IMAPS (993) and POP3S (995) listeners alongside
  STARTTLS, using the same operator PEM pair.

## Settings > Mail (SMTP GUI)

NovaCloud is the infrastructure console; Nova Horizon is the separate
suite entrance. Console mail is branded NovaCloud. Admins configure
outbound delivery in **Settings > Mail** (no restart; the relay worker
re-reads settings every pass):

- **Mode**: direct to recipient MX, or smart host (SMTP provider)
  host/port with STARTTLS (required, fails closed if not advertised),
  implicit SSL, or none (credentials refused over plaintext).
  Username + write-only password, stored AES-GCM encrypted in the
  `mail_settings` singleton row, never returned by the API.
- **From name/address + footer**, relay on/off (or follow
  `NOVAMAIL_RELAY`). GUI settings win over the
  `NOVA_AUTH_MAIL_FROM` / `NOVAMAIL_RELAY` /
  `NOVAMAIL_SMARTHOST_*` env bootstrap.
- **Auto-discovery** from a mailbox address: DNS SRV
  (`_submission`/`_submissions`/`_imaps`/`_imap`) labelled
  *discovered*, known providers *provider-preset*, common
  `smtp.`/`mail.`/`imap.` hostnames *guessed* — a guess is never
  presented as fact; confirm it with the provider (e.g. BonoHost
  host/port for contact@cyverax.com is not confirmed anywhere).
- **Branded templates** for password reset, email verification and
  test mail (`{{name}} {{link}} {{expiry}} {{appName}}`), editable
  with sample preview; auth mail sends multipart text+HTML through
  the outbound queue. Reset/verify templates must keep `{{link}}`.
- **Test send**: smart-host tests are *verified* only when the
  provider accepts the message; MX tests queue honestly as
  configured_unverified until the relay delivers. States:
  not_configured / configured_unverified / verified / failed.
- API (admin): `GET|PUT /api/novamail/settings`,
  `POST /api/novamail/settings/discover|preview|test`.

## Honest limits

- **Plain text until configured**: STARTTLS and implicit TLS (465/993)
  need the operator's PEM cert/key files; DKIM needs the operator's
  private key file plus publishing the selector TXT record in DNS. The
  status API reports configured / not-configured honestly for all of it.
- No CalDAV, CardDAV, ActiveSync, MAPI or EWS (status API says so).
  POP3 is INBOX-only (no folder access, as POP3 defines) and its
  maildrop lock is per-process, not across controller replicas.
- Inbound SPF/DKIM/DMARC evaluation is opt-in (`NOVAMAIL_INBOUND_AUTH=1`)
  and enforcement is a separate opt-in (`NOVAMAIL_DMARC_ENFORCE=1`);
  neither is on until the operator turns it on. No ARC, no DMARC
  aggregate/forensic report sending, no BIMI.
- Shared/room/equipment mailboxes without an owning directory user can
  receive mail but cannot log in; delegate access is not built.
- No IMAP IDLE/MOVE/THREAD/SORT/CONDSTORE, no Sieve/rules, no spam/AV
  filtering, no journaling/retention enforcement beyond the admin fields.
- Legal hold is an admin flag; expunge does not yet consult it.
- No Exchange equivalence is claimed.
