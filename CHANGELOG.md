# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Release workflow with deployable artifacts.** When CI, CodeQL and Secret scan all pass on a push to
  `production`, `.github/workflows/release.yml` publishes a GitHub Release tagged
  `v<UTC commit date>-<short sha>` with a reproducible source tarball (`git archive` of the commit),
  a CycloneDX SBOM, `SHA256SUMS` and a build provenance attestation, so StarlingTek can pull a
  verified release instead of cloning. Never overwrites a tag, never releases another branch. See
  [docs/RELEASES.md](docs/RELEASES.md).

### Changed

- **Photo upload limit is now rolling and only protects the server.** It was a fixed hourly window
  (120 per hour, reset all at once, counted per request). It is now per person: at most
  `UPLOAD_RATE_LIMIT` uploads (default 60) in any rolling `UPLOAD_RATE_WINDOW_SECONDS` (default 600),
  and `UPLOAD_CONCURRENCY` (default 3) at the same moment. A slot frees exactly one window after it
  was used, a refused upload gets `429` with an exact `Retry-After`, and the limit never caps how many
  photos a person can keep. Duplicates cost no slot. State is per app process (one container).
- **Nothing picked is dropped any more.** The old "keep the first N, drop the rest" selection cap is
  gone. Extra photos wait in the browser, show Waiting / Starting / Uploading / Done / Already on the
  site / Failed, show "starts in about N seconds" when known, and start by themselves as the limit
  allows (Retry-After honoured, with a backoff). A persistent note tells people to keep the page
  open, a prompt appears if they try to leave with photos pending, and a reload says which photos
  were still waiting (names only, in `sessionStorage`; never file bytes).

### Security

- **Browser "Save image" paths are closed for photos a viewer cannot download.** Thumbnails, the
  lightbox, the photo page and the home feed block the right-click / long-press menu and dragging
  on those images only (not the page, so text, links, copy, keyboard and screen readers still work;
  alt text is unchanged). Parents, and members on a downloads-on photo, are unaffected and keep the
  traced Download button. This is a deterrent: it cannot stop screenshots or developer tools. The
  new `public/photo-protect.js` is a same-origin file, so the Content-Security-Policy is unchanged.
- **Audit of what a member can save** is in `docs/PHOTO_SAVE_AUDIT.md`, with a recommended
  follow-up (a visible Ref code on viewed copies).

### Added

- **Guardian notification channels** (Settings, Notifications; guardians only). Each guardian chooses
  how they are alerted, per event: email (default on, branded layout), Discord, Slack, Microsoft Teams
  (Workflows webhook; Office 365 connectors are retired), Google Chat, and ntfy. Events: needs my
  approval, my request was decided, security and account events, everyday activity. Every guardian
  alert now goes through one dispatcher (`notifier.notifyGuardians(store, { event })`), so a pending
  approval reaches only the OTHER guardian, on that guardian's own channels. Approvals, declines and
  cancellations now tell the requester. Chat delivery runs in the background with 3 tries and backoff;
  failures are logged quietly (reason code only), and email is the fallback for "needs my approval".
  Each channel is one URL, validated against the provider's host allowlist (https, no IP literals,
  no ports, no credentials), sealed with the app key, shown only as `host/...abcd`, never logged or
  put in audit details or exports. Sends resolve DNS through a guard that refuses private, loopback,
  link-local and metadata addresses and connect to the checked address, follow no redirects, time out
  at 5 seconds, and are rate limited per channel. Messages are short, carry no photos, and neutralise
  `@everyone`, `@here`, `<@id>` and markup (Discord `allowed_mentions` is empty). Adding or removing a
  channel needs a fresh password check and emails the guardian. No SQL migration: settings live on the
  guardian's own user document. Not included: Pushover and Telegram (two secrets each) and a generic
  any-https-URL webhook (cannot be allowlisted). Builds on the shared email layout.
- **Duplicate photos are skipped.** The browser computes a SHA-256 of each picked file (Web Crypto;
  skipped quietly where unavailable) and asks `POST /photos/upload/check` (signed in, CSRF, at most
  500 hashes, 30 checks per 10 minutes) which ones the person already uploaded, then says "N of these
  are already on the site and will be skipped, M are new" before uploading only the new ones. The
  upload route recomputes the hash from the bytes it receives (a hash sent by the browser is never
  trusted) and answers an already-uploaded file with a non-error `200 { ok: true, duplicate: true }`.
  Checked per uploader only: two family members may upload the same picture, nobody sees anyone
  else's hashes, and deleting a photo forgets its hash. **Database:** run
  `deploy/sql/006_photo_content_hash.sql` (two generated nullable columns and one index on
  `app_photos`; needs PostgreSQL 12+). Until it is applied the app still runs and simply does not
  detect duplicates.
- **Upload report** after each batch: Uploaded, Already on the site, Waiting or not sent, Failed
  (with a plain reason and a Retry per photo), with file names and small previews, plus **Retry all
  failed**. Announced to screen readers and fully keyboard-operable. The limits are explained next to
  the picker.

- One shared HTML email layout (`src/services/emailLayout.js`, `renderEmail({ subject, text })`) for
  every email the site sends: invites, guardian notices, member notices, support-action notices,
  the test email and the operator alerts (`scripts/send-alert.js`: backup failed, backup didn't
  run). A caller gives only a subject and body text; the layout adds the branded header, light and
  dark colours, footer, inbox preview line and the plain-text part, built from the same text so the
  two never drift. Body rules: blank line = paragraph, newline = line break, `- ` lines = bullets,
  bare http(s) URLs become links; everything is escaped. Optional code box and button. No images,
  remote fonts or tracking. `sendBrandedEmail(notifier, { to, subject, text })` sends a new email
  with just those fields, and `notifier.sendEmail` wraps any text-only message in the layout, so no
  plain-text-only email can leave. Subjects, the `[App]` prefix and masking are unchanged. The
  layout imports nothing from the app, so the alert script loads it without config or a database.
- **Email previews** under **Support, Test tools** (support account only, rate limited): every
  template with made-up sample data, light and dark side by side, plus the plain-text version.
  Each preview is a sandboxed iframe (no scripts) served by a GET route with its own narrow content
  policy (no network, inline styles only, framed by this site only). Nothing is sent and no family
  data is read.
- Developer test tools under Support (**Support, Test tools**, support account only; guardians and
  members get 403). **Send a test email**: one fixed message to the support account's own address,
  or to one other outside address (never to an address that belongs to an account on the site);
  limited to 5 per 15 minutes; shows OK or the provider's rejection text (SMTP reply, addresses
  masked, 200 characters); each send is audit-logged as `support.test_email` with the address
  masked. It needs sign-in with two-step verification and a CSRF token but no fresh authenticator
  code, because the message is fixed and changes nothing. **Email settings**: transport, delivery
  state and last failure, SMTP host, port and scheme (never the user name or password), the From
  address with its domain next to the SMTP host, a **Verify connection** button, and hints for
  common mistakes (smtps on port 587 or 2587, port 465 with smtp, ports 25/465/587 blocked on
  DigitalOcean, From at localhost or not a valid address, Resend needing a verified From domain).
  **Site checks**: version, optional `APP_COMMIT`, time zone and server time, a database check, a
  media-storage check (asks for an object that cannot exist), and which required settings are set
  (names only). With `NOTIFY_TRANSPORT=smtp` the server logs a warning at start when `NOTIFY_FROM`
  is unset or not on a real domain. No database change.
- Invitee emails in Admin are masked by default, with a per-row **Show** button. On **Changes
  waiting on a guardian** and in the invite codes table, the address is no longer in the page;
  **Show** fetches that one row's address (guardians only, rate limited, never cached), reveals it
  for about 15 seconds, and hides it again when you press **Hide**, show another row, switch tabs or
  leave the page. Each reveal is audit-logged as `email.revealed` (who, which row; never the
  address). No database change.
- Photo selection is limited to what you can still upload: the **Add a photo** form on Home says
  "You can add N more photos right now" before you pick. If you pick or drop more, it keeps the
  first ones in the order you chose, says how many it kept, lists the ones it left out and when
  your limit resets, and at zero it switches picking off and says when it resets. The count is
  re-read from the site after each batch. The number comes from the same hourly limiter that
  enforces the limit, via a new `GET /photos/upload/allowance` (signed in, no-store, read-only);
  the site still refuses extra uploads if the page is bypassed. No migration.
- Family time zone for emails: times written into emails are now in the family's time zone with
  the zone named, for example "Fri, Nov 13, 2026, 4:46 PM EST", instead of UTC. That covers the
  invite code's expiry, the solo safety delay's "takes effect" time (in the guardian email and on
  the Admin page), and when a guardian's delayed reset code starts working. A guardian picks the
  zone in Admin, **Family settings** (searchable list, "Use my current time zone", live example);
  any one guardian can change it, it is not governed, and each change is audit-logged as
  `settings.time_zone` (old and new zone). `APP_TIME_ZONE` (an IANA zone such as
  `America/New_York`) is now only the default when no guardian has chosen one; with neither, UTC.
  Stored in a new `app_site_settings` table: apply `deploy/sql/005_site_settings.sql`.
- Bulk photo upload on Home: pick or drag in many photos, three upload at a time, each with its own
  status (waiting, uploading %, saving, added or failed with a plain reason), Retry and Cancel per
  photo and for all, an end summary with a link to the new photos, and a warning before leaving
  mid-upload. Videos, HEIC and oversized files fail at once, before upload. With JavaScript off the
  form still uploads one photo.
- `POST /photos/upload` answers JSON (`{ ok, photo }` or `{ ok: false, error: { code, message } }`)
  when asked with `Accept: application/json`. So do the rate limiter and the error handler (codes
  `rate_limited`, `expired`, `signed_out`, `server_error`). All existing auth, CSRF, rate-limit
  and file checks are unchanged.
- Invite codes can be emailed. On **Invite a family member**, tick **Email the code to the address
  above** (optionally with a first name). The email goes out when the code is created: on the other
  guardian's approval, or after the solo safety delay. Nothing is sent if the request is declined,
  cancelled or expires. Open codes also get a **Send by email** action. The email is HTML plus plain
  text in the site's palette, with light and dark modes, and it loads nothing remote. The Join link
  carries the code in the URL fragment, so it stays out of server logs; the sign-up page only
  prefills it and validation is unchanged. Sends are rate-limited per guardian (10 an hour) and
  audited as `invite.emailed` with a masked address, never the code. Without working email the
  form says so and the code is still shown.

### Fixed

- Password managers no longer put the email into the authenticator code box on Confirm it is you,
  turning off two-step verification, support confirmations and the settings password forms. Those
  forms carry a hidden sign-in name (the account's email) before the password, which the server
  ignores, and the code boxes are marked as one-time codes. Confirm boxes (DELETE, ERASE, support
  words), reset codes and access codes tell password managers to leave them empty.

### Security

- Removing a guardian now needs the other guardian's approval, and nobody can approve their own
  governance request. Before, one guardian could remove the other and then approve their own
  pending requests, including erasing the archive. The removed guardian is emailed.
- Sharing a photo with every member by name, or with groups covering most of the family, now needs
  the other guardian, the same as sharing with "everyone".
- Development mode refuses to start in an environment that looks deployed. Production never
  creates a new media key when photos already exist.
- Turning on two-step verification needs a recent password confirmation.

### Added

- Two-step verification setup shows a QR code that any authenticator app can scan. It is drawn on
  the server as inline SVG (`qrcode` 1.5.4) and appears only on the signed-in user's own setup
  page until setup is confirmed. The setup key stays available under "Can't scan? Enter this key",
  with a copy button.
- Support operator account for the site's developer, created only with
  `node scripts/create-operator.js`. It must use two-step verification and can open only the
  Support page: unlock an account, reset a password (temporary password shown once, changed at
  sign-in) or reset two-step verification. Each action needs a typed confirmation and a fresh
  authenticator code, and is audited and announced to the person and the guardians. It cannot see
  family content or act on itself or another operator, and guardians can remove it.
- PostgreSQL data store (`src/store/pgStore.js`, `deploy/sql/002_data_store.sql`). The whole test
  suite runs against it with `npm run test:pg`, and in CI.
- Account recovery: guardian-issued one-time reset codes (delayed and cancellable for guardians),
  ten one-time two-step recovery codes, and re-inviting a removed member's email.
- Backups of both the database and the encrypted media to a separate bucket, systemd timers, a
  "backup did not run" check, failure email alerts, and a restore drill that decrypts sample photos.
- Email delivery self-check at startup and every 6 hours; `/healthz` reports database and email
  status for external uptime monitoring.
- `APP_NAME` (default "Cubhouse", a placeholder), `APP_SLUG` and `APP_DOMAIN` settings.
- A real-names guard (`scripts/check-forbidden-names.js`) for tracked files, paths and commit
  messages: a CI job reading the `FORBIDDEN_NAMES` secret, plus pre-commit and commit-msg hooks
  reading a names file outside the repository. The names are never stored in the repository.
- Deployment guide, key escrow, restore, lost-phone and forgotten-password procedures.
- License (AGPL-3.0-only), security policy, contributing guide, code of conduct, issue and pull
  request templates, CodeQL, secret scanning, dependency review, OpenSSF Scorecard, and Dependabot.

- User guide (`docs/guide/`), published to the GitHub wiki by `.github/workflows/wiki-sync.yml`
  (`scripts/wiki-sync.js`) whenever it changes on `main`.
- Production `Dockerfile` (multi-stage, Debian slim, non-root, `HEALTHCHECK`) and `.dockerignore`.
- StarlingTek deployment guide (`docs/DEPLOY-STARLINGTEK.md`) and a systemd drop-in so the backup
  and alert units run on a StarlingTek host (`deploy/starlingtek/`).

### Changed

- Product name, file names, cookie, invite-code prefix (`INVITE-`), systemd units
  (`family-photos*`), paths (`/etc/family-photos`, `/opt/family-photos`) and the database role
  (`photos_app`) are now generic.
- `deploy/SPACES.md`: the bucket policy step is correctly described as denying non-TLS access.
- `/healthz` is now liveness only (`{"status":"ok"}`, no database or email check), for platform
  health gates that restart or roll back on failure. The database and email check moved to
  `/readyz`; point external uptime monitors there.
- The server drains and exits cleanly on SIGTERM. Development mode accepts a wildcard `HOST` only
  inside the container image (`APP_IN_CONTAINER=true`), and refuses to run under StarlingTek.

### Fixed

- On phones the header now wraps, so the account menu button is no longer off screen under the
  nav and Settings, Security and Sign out can be reached. The menu is a plain disclosure button
  (`aria-expanded`, `aria-controls`): opening it from the keyboard moves focus to the first link,
  and Escape or tabbing away closes it.

- The daily download digest is sent once per UTC day. Before, every boot sent one a minute after
  starting, and two instances running side by side during a deploy swap each sent their own.

## [0.1.0]

### Added

- Initial private family photo site: upload sanitization, private-by-default audiences, envelope
  encryption, traced downloads, two-guardian governance, two-step sign-in, audit trail, safe boot.
