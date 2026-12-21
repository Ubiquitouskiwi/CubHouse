'use strict';

const pkg = require('../../package.json');

/**
 * Developer test tools for the Support page (operator only). Everything here
 * is read-only or sends one fixed message. Nothing reads photos, albums,
 * comments or any guardian data, and no secret value is ever returned: only
 * the host, port and scheme of SMTP_URL, and the NAMES of environment
 * variables.
 */

const EMAIL_RE = /^[^\s@<>",;():\\]+@[^\s@<>",;():\\]+\.[^\s@<>",;():\\]+$/;

/** One plain address, no lists, no display name, no header-injection characters. */
function parseSingleAddress(value) {
  const v = String(value || '').trim();
  if (v.length > 254 || !EMAIL_RE.test(v) || v.includes('\n') || v.includes('\r')) {
    return null;
  }
  return v.toLowerCase();
}

/** Remove anything URL-shaped or address-shaped from text; cap its length. */
function scrub(text) {
  return String(text)
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]')
    .replace(/[^\s<>@"']+@[^\s<>@"']+/g, '[address]')
    .slice(0, 200);
}

function cleanError(err) {
  return scrub((err && err.message) || 'unknown error');
}

/**
 * Why a send failed, with the provider's own rejection text. nodemailer puts
 * the SMTP reply line in err.response and its code in err.responseCode; the
 * message can be generic or cut, so add the reply when the message lacks it.
 * Masked and capped at 200 characters like every other error shown here.
 */
function describeSendError(err) {
  const message = String((err && err.message) || 'unknown error');
  const response = err && typeof err.response === 'string' ? err.response.split(/\r?\n/)[0] : '';
  const code = err && err.responseCode ? `${err.responseCode} ` : '';
  const text = response && !message.includes(response) ? `${message} (server said: ${code}${response})` : message;
  return scrub(text);
}

/** The From header's domain and whether it looks usable (problem is null when it does). */
function parseFrom(from) {
  const raw = String(from || '');
  const address = ((/<([^<>]*)>/.exec(raw) || [null, raw])[1] || '').trim();
  const at = address.lastIndexOf('@');
  const domain = at > 0 ? address.slice(at + 1).toLowerCase() : '';
  let problem = null;
  if (!domain || /[\s<>,;"]/.test(address)) {
    problem = 'unparsable';
  } else if (domain === 'localhost' || !domain.includes('.')) {
    problem = 'local';
  } else if (!EMAIL_RE.test(address)) {
    problem = 'unparsable';
  }
  return { domain, problem };
}

/**
 * Host, port and scheme of SMTP_URL. The user name and password are never
 * copied out. Returns { set: false } when it is empty, { set: true, valid:
 * false } when it does not parse.
 */
function parseSmtpUrl(raw) {
  if (!raw) {
    return { set: false };
  }
  try {
    const u = new URL(raw);
    const scheme = u.protocol.replace(':', '');
    const port = u.port ? Number(u.port) : null;
    return { set: true, valid: true, scheme, host: u.hostname, port, hasAuth: Boolean(u.username) };
  } catch {
    return { set: true, valid: false };
  }
}

/** Hints for the usual mistakes. Plain sentences; never include a secret. */
function smtpHints({ smtp, from, transport }) {
  const hints = [];
  if (transport === 'console') {
    hints.push('The console transport only writes a log line. Set NOTIFY_TRANSPORT=smtp to send real email.');
  }
  if (transport === 'smtp' && !smtp.set) {
    hints.push('NOTIFY_TRANSPORT is smtp but SMTP_URL is empty.');
  }
  if (smtp.set && !smtp.valid) {
    hints.push('SMTP_URL does not parse. It should look like smtp://user:pass@host:2587 (special characters in the password must be percent-encoded).');
  }
  if (smtp.valid) {
    if (smtp.scheme !== 'smtp' && smtp.scheme !== 'smtps') {
      hints.push(`The scheme "${smtp.scheme}" is not smtp or smtps.`);
    }
    if (smtp.scheme === 'smtps' && smtp.port !== null && smtp.port !== 465) {
      hints.push(
        `smtps:// uses implicit TLS. Confirm port ${smtp.port} supports implicit TLS; if your provider requires STARTTLS, use smtp:// (STARTTLS) instead.`
      );
    }
    if (smtp.scheme === 'smtp' && smtp.port === 465) {
      hints.push('Port 465 expects implicit TLS: use smtps://, not smtp://.');
    }
    if ([25, 465, 587].includes(smtp.port)) {
      hints.push(
        `DigitalOcean blocks outbound SMTP ports 25, 465 and 587 on new droplets. Use the provider's alternate port (for example 2465, 2525 or 2587).`
      );
    }
    if (!smtp.hasAuth) {
      hints.push('SMTP_URL has no user name. Most providers require sign-in.');
    }
    if (/^(localhost|127\.|0\.0\.0\.0|\[?::1\]?$)/.test(smtp.host)) {
      hints.push('The SMTP host is this machine. Inside a container that is the container itself, not your provider.');
    }
  }
  const f = parseFrom(from);
  if (f.problem === 'unparsable') {
    hints.push('NOTIFY_FROM is not a valid address. Use name@your-domain.example or Name <name@your-domain.example>.');
  } else if (f.problem === 'local') {
    hints.push(
      `NOTIFY_FROM is on "${f.domain}" (the default is no-reply@localhost). ` +
        'Providers reject it: set a sender on a domain you verified.'
    );
  }
  if (smtp.valid && /resend/i.test(smtp.host)) {
    hints.push(
      `Resend only accepts a From address on a domain verified in Resend${f.domain ? ` (now: ${f.domain})` : ''}. ` +
        'Add and verify it in the Resend dashboard, then set NOTIFY_FROM to an address on it.'
    );
  }
  return hints;
}

/** Names only. A variable counts as set when it is non-empty. */
const REQUIRED_ENV = ['SESSION_SECRET', 'APP_ENCRYPTION_KEY', 'DATABASE_URL', 'PUBLIC_ORIGIN'];
const EMAIL_ENV = ['NOTIFY_TRANSPORT', 'SMTP_URL', 'NOTIFY_FROM'];
const SPACES_ENV = ['DO_SPACES_ENDPOINT', 'DO_SPACES_BUCKET', 'DO_SPACES_KEY', 'DO_SPACES_SECRET'];

function envSanity(env = process.env, config) {
  const mark = (name) => ({ name, set: Boolean(env[name]) });
  return {
    required: REQUIRED_ENV.map(mark),
    email: EMAIL_ENV.map(mark),
    // Only meaningful with the Spaces backend.
    spaces: config.media.backend === 'spaces' ? SPACES_ENV.map(mark) : [],
  };
}

function emailStatus({ config, notifier }) {
  const smtp = parseSmtpUrl(config.notifications.smtpUrl);
  const status = notifier.status();
  const transport = config.notifications.transport;
  return {
    transport,
    available: notifier.emailAvailable(),
    state: status.email,
    lastFailureAt: status.lastFailureAt,
    smtp,
    from: config.notifications.from,
    fromDomain: parseFrom(config.notifications.from).domain,
    fromProblem: parseFrom(config.notifications.from).problem,
    hints: smtpHints({ smtp, from: config.notifications.from, transport }),
  };
}

/** Time the call; report ok or a cleaned reason. Never throws. */
async function timed(fn) {
  const t0 = Date.now();
  try {
    await fn();
    return { ok: true, ms: Date.now() - t0 };
  } catch (err) {
    return { ok: false, ms: Date.now() - t0, reason: cleanError(err) };
  }
}

// A key that cannot match any real photo. Reading it proves the media backend
// answers without touching any family content (a missing object is "not found").
const PROBE_PHOTO = Object.freeze({ mediaId: '00000000-0000-4000-8000-000000000000' });

async function mediaCheck({ media }) {
  const r = await timed(async () => {
    await media.read(PROBE_PHOTO, 'thumb');
  });
  return { ...r, backend: media.backendKind };
}

async function databaseCheck({ store }) {
  return timed(() => store.ping());
}

function appInfo({ config, now = new Date() }) {
  return {
    name: config.app.name,
    version: pkg.version,
    // Display only. Set APP_COMMIT at build/deploy time to see it here.
    commit: String(process.env.APP_COMMIT || '').slice(0, 40) || null,
    node: process.version,
    environment: config.isProduction ? 'production' : 'development',
    timeZone: config.app.timeZone || 'UTC',
    serverTimeUtc: now.toISOString(),
    serverTimeLocal: new Intl.DateTimeFormat('en-US', {
      timeZone: config.app.timeZone || 'UTC',
      dateStyle: 'medium',
      timeStyle: 'long',
    }).format(now),
  };
}

const TEST_EMAIL = Object.freeze({
  subject: 'Test email from the site developer',
  text:
    'This is a test message sent by the site developer from the Support page to check that email ' +
    'delivery works. Nothing is wrong and no action is needed. You can delete it.',
});

module.exports = {
  parseSingleAddress,
  cleanError,
  describeSendError,
  parseFrom,
  parseSmtpUrl,
  smtpHints,
  envSanity,
  emailStatus,
  mediaCheck,
  databaseCheck,
  appInfo,
  TEST_EMAIL,
};
