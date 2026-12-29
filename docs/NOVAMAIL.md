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
| `NOVAMAIL_RELAY=1` | Outbound relay worker | Every minute, delivers queued mail to each recipient domain's MX hosts (implicit-MX fallback); 4xx/connection failures requeue with backoff, 5xx or 10 attempts → failed |
| `NOVAMAIL_HOSTNAME` | SMTP greeting / EHLO name | Default `novamail.local` |
| `NOVAMAIL_MAX_MESSAGE_BYTES` | Size cap | Default 25 MiB; advertised in EHLO SIZE, enforced on DATA/APPEND |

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
- **Relay**: real SMTP client to MX hosts; a message is marked `sent` only
  after the receiving MX accepts DATA. Failures stay queued with the error
  recorded — external mail is never reported sent early.

## Honest limits

- **Plain text only**: no STARTTLS yet (SMTP or IMAP) — run on a private
  network or behind a TLS-terminating proxy, same as NovaGate LDAP.
- No POP3, CalDAV, CardDAV, ActiveSync, MAPI or EWS (status API says so).
- No DKIM signing yet (selector/SPF/DMARC administration exists; signing
  and DNS publishing are operator work still to build).
- Shared/room/equipment mailboxes without an owning directory user can
  receive mail but cannot log in; delegate access is not built.
- No IMAP IDLE/MOVE/THREAD/SORT/CONDSTORE, no Sieve/rules, no spam/AV
  filtering, no journaling/retention enforcement beyond the admin fields.
- Legal hold is an admin flag; expunge does not yet consult it.
- No Exchange equivalence is claimed.
