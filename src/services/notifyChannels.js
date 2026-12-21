'use strict';

const dns = require('node:dns');
const https = require('node:https');
const net = require('node:net');

/**
 * Chat and push channels a guardian can receive alerts on, besides email.
 *
 * Each channel is ONE secret string (a webhook or topic URL). This module is
 * the only place that knows about providers:
 *
 *   parseChannelUrl(kind, raw)   strict allowlist validation, https only
 *   buildPayload(kind, message)  provider JSON with every mention neutralised
 *   maskUrl(url)                 "host/...abcd" for display
 *   createSender(opts)           outbound POST that cannot reach private
 *                                networks, follows no redirects, and gives up
 *                                after a few seconds
 *
 * Secrets never appear in an error, a log line or a return value here: callers
 * get short reason codes ('timeout', 'http_404', 'blocked_address').
 *
 * Not supported on purpose (see CHANGELOG): a generic "any https URL"
 * webhook, Pushover (two secrets), Telegram (token plus chat id).
 */

const MAX_URL_LENGTH = 600;
const MAX_TEXT = 900;
const ZWSP = '\u200b';

/** Providers, in the order the settings page lists them. */
const KINDS = {
  discord: { label: 'Discord', placeholder: 'https://discord.com/api/webhooks/...' },
  slack: { label: 'Slack', placeholder: 'https://hooks.slack.com/services/...' },
  teams: { label: 'Microsoft Teams (Workflows)', placeholder: 'https://...logic.azure.com/workflows/...' },
  gchat: { label: 'Google Chat', placeholder: 'https://chat.googleapis.com/v1/spaces/...' },
  ntfy: { label: 'ntfy', placeholder: 'https://ntfy.sh/your-private-topic' },
};

const fail = (error) => ({ ok: false, error });

function hasParams(u, names) {
  return names.every((n) => (u.searchParams.get(n) || '').length >= 8);
}

const CHECKS = {
  discord(u) {
    const hosts = ['discord.com', 'ptb.discord.com', 'canary.discord.com', 'discordapp.com'];
    if (!hosts.includes(u.hostname) || u.search || !/^\/api\/webhooks\/\d{5,25}\/[\w.-]{20,}$/.test(u.pathname.replace(/^\/api\/v\d{1,3}\//, '/api/'))) {
      return 'That is not a Discord webhook URL. It looks like https://discord.com/api/webhooks/<id>/<token>.';
    }
    return null;
  },
  slack(u) {
    const hosts = ['hooks.slack.com', 'hooks.slack-gov.com'];
    if (!hosts.includes(u.hostname) || u.search || !/^\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{16,}$/.test(u.pathname)) {
      return 'That is not a Slack incoming webhook URL. It looks like https://hooks.slack.com/services/T.../B.../...';
    }
    return null;
  },
  teams(u) {
    if (u.hostname.endsWith('.webhook.office.com') || u.hostname === 'outlook.office.com') {
      return 'Office 365 connector webhooks were retired by Microsoft. Create a Workflows webhook instead (see the guide).';
    }
    const flow =
      u.hostname.endsWith('.logic.azure.com') && /^\/workflows\/[\w-]+\/triggers\/[\w-]+\/paths\/invoke\/?$/.test(u.pathname);
    const pa =
      u.hostname.endsWith('.api.powerplatform.com') &&
      /^\/powerautomate\/automations\/direct\/workflows\/[\w-]+\/triggers\/[\w-]+\/paths\/invoke\/?$/.test(u.pathname);
    if (!(flow || pa) || !hasParams(u, ['sig'])) {
      return 'That is not a Teams Workflows webhook URL. It looks like https://prod-NN.<region>.logic.azure.com/workflows/... with a sig= part.';
    }
    return null;
  },
  gchat(u) {
    if (u.hostname !== 'chat.googleapis.com' || !/^\/v1\/spaces\/[\w-]+\/messages$/.test(u.pathname) || !hasParams(u, ['key', 'token'])) {
      return 'That is not a Google Chat webhook URL. It looks like https://chat.googleapis.com/v1/spaces/<id>/messages?key=...&token=...';
    }
    return null;
  },
  ntfy(u) {
    // ntfy.sh, or a self-hosted server the guardian typed in. The address
    // guard in the sender still keeps it off private networks.
    if (!u.hostname.includes('.') || u.search || !/^\/[\w-]{1,64}$/.test(u.pathname)) {
      return 'Give the topic address, like https://ntfy.sh/your-private-topic (https only, a single topic name).';
    }
    return null;
  },
};

/**
 * Validate a user-supplied URL for one provider. Returns { ok: true, url }
 * (normalised) or { ok: false, error } with a message safe to show.
 */
function parseChannelUrl(kind, raw) {
  if (!Object.prototype.hasOwnProperty.call(KINDS, kind)) {
    return fail('Choose a channel type.');
  }
  const text = typeof raw === 'string' ? raw.trim() : '';
  // eslint-disable-next-line no-control-regex
  if (!text || text.length > MAX_URL_LENGTH || /[\s\u0000-\u001f\u007f]/.test(text)) {
    return fail('Paste the address as one line, without spaces.');
  }
  let u;
  try {
    u = new URL(text);
  } catch {
    return fail('That does not look like a web address.');
  }
  if (u.protocol !== 'https:') {
    return fail('The address must start with https://');
  }
  if (u.username || u.password || u.hash || (u.port && u.port !== '443')) {
    return fail('The address cannot contain a password, a #part or a custom port.');
  }
  // Hostnames only: IP literals (v4 or v6) are never accepted.
  if (net.isIP(u.hostname) || u.hostname.startsWith('[') || /^[\d.]+$/.test(u.hostname)) {
    return fail('Use the provider address, not an IP number.');
  }
  const problem = CHECKS[kind](u);
  return problem ? fail(problem) : { ok: true, url: u.href };
}

/** "hooks.slack.com/...abcd": enough to recognise it, not to use it. */
function maskUrl(url) {
  const u = new URL(url);
  // A short secret (a brief ntfy topic) would be shown whole by its last four
  // characters, so only longer ones get a suffix.
  const secret = `${u.pathname.split('/').pop()}${u.search}`;
  return secret.length >= 16 ? `${u.hostname}/\u2026${url.slice(-4)}` : `${u.hostname}/\u2026`;
}

// --- Message text --------------------------------------------------------

function clean(text, max = MAX_TEXT) {
  const s = String(text === null || text === undefined ? '' : text)
    // Control characters (keep newlines), then collapse runs of blank lines.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}\u2026` : s;
}

// Break @everyone, @here, <@id>, <!channel>, <users/all> style pings.
const noPing = (s) => s.replace(/@/g, `@${ZWSP}`).replace(/</g, `<${ZWSP}`);

const escapeMarkdown = (s) => noPing(s).replace(/([\\*_~`|>#[\]])/g, '\\$1');

// Slack's own rule: only & < > need escaping in text with mrkdwn off.
const escapeSlack = (s) => noPing(s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'));

// Google Chat has no escape character: drop its formatting marks instead.
const escapeGchat = (s) => noPing(s.replace(/[*_~`]/g, ''));

/**
 * Provider JSON for one message { title, text, url }. The URL is this site's
 * own admin page link (never user input) and is added after escaping.
 */
function buildPayload(kind, { title, text, url }) {
  const t = clean(title, 150);
  const body = clean(text);
  const link = url && /^https?:\/\/[^\s"'<>]+$/i.test(url) ? url : null;
  switch (kind) {
    case 'discord': {
      const lines = [`**${escapeMarkdown(t)}**`, escapeMarkdown(body)];
      if (link) {
        lines.push(`Review: <${link}>`);
      }
      return { content: lines.join('\n'), allowed_mentions: { parse: [] }, flags: 4 };
    }
    case 'slack': {
      const lines = [escapeSlack(t), escapeSlack(body)];
      if (link) {
        lines.push(`Review: ${link}`);
      }
      return { text: lines.join('\n'), mrkdwn: false };
    }
    case 'teams': {
      const blocks = [
        { type: 'TextBlock', text: escapeMarkdown(t), weight: 'Bolder', wrap: true },
        { type: 'TextBlock', text: escapeMarkdown(body), wrap: true },
      ];
      const content = {
        type: 'AdaptiveCard',
        $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
        version: '1.4',
        body: blocks,
        ...(link ? { actions: [{ type: 'Action.OpenUrl', title: 'Open the admin page', url: link }] } : {}),
      };
      return { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content }] };
    }
    case 'gchat': {
      const lines = [escapeGchat(t), escapeGchat(body)];
      if (link) {
        lines.push(`Review: ${link}`);
      }
      return { text: lines.join('\n') };
    }
    case 'ntfy':
      // Plain text (markdown is off by default); control chars already stripped.
      return { title: t, message: body, priority: 3, ...(link ? { click: link } : {}) };
    default:
      throw new Error('unknown channel kind');
  }
}

/** Where to POST. ntfy publishes JSON to the server root with the topic in the body. */
function buildRequest(kind, url, message) {
  const payload = buildPayload(kind, message);
  if (kind === 'ntfy') {
    const u = new URL(url);
    return { url: `${u.origin}/`, body: { topic: u.pathname.slice(1), ...payload } };
  }
  return { url, body: payload };
}

// --- Outbound safety -----------------------------------------------------

const BLOCKED = new net.BlockList();
[
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
].forEach(([a, p]) => BLOCKED.addSubnet(a, p, 'ipv4'));
[
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
  ['2001:db8::', 32],
  ['64:ff9b::', 96],
  ['100::', 64],
].forEach(([a, p]) => BLOCKED.addSubnet(a, p, 'ipv6'));

/** True for loopback, private, link-local, multicast and other non-public addresses. */
function isBlockedAddress(address) {
  const family = net.isIP(address);
  if (!family) {
    return true;
  }
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) {
    return BLOCKED.check(mapped[1], 'ipv4');
  }
  return BLOCKED.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

/**
 * A dns.lookup replacement that refuses to hand back a non-public address.
 * The connection uses the address it returns, so there is no second lookup
 * for an attacker's DNS to answer differently (rebinding).
 */
function guardedLookup(lookup = dns.lookup) {
  return (hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const opts = typeof options === 'function' ? {} : options || {};
    lookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
      if (err) {
        return cb(err);
      }
      const list = Array.isArray(addresses) ? addresses : [];
      if (list.length === 0 || list.some((a) => isBlockedAddress(a.address))) {
        const blocked = new Error('blocked_address');
        blocked.code = 'BLOCKED_ADDRESS';
        return cb(blocked);
      }
      return opts.all ? cb(null, list) : cb(null, list[0].address, list[0].family);
    });
  };
}

/**
 * Create the real sender: send({ url, body }) -> { ok, status?, reason? }.
 * Never throws and never puts the URL in its result. One request, https only,
 * no redirects, a hard time limit, and at most a few KB of response read.
 */
function createSender({ lookup = dns.lookup, timeoutMs = 5000, request = https.request } = {}) {
  const guarded = guardedLookup(lookup);
  return function send({ url, body }) {
    return new Promise((resolve) => {
      let done = false;
      let req = null;
      const finish = (result) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve(result);
          if (req) {
            req.destroy();
          }
        }
      };
      const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), timeoutMs);
      try {
        const u = new URL(url);
        if (u.protocol !== 'https:') {
          return finish({ ok: false, reason: 'not_https' });
        }
        const data = Buffer.from(JSON.stringify(body));
        req = request(
          {
            protocol: 'https:',
            hostname: u.hostname,
            port: 443,
            path: `${u.pathname}${u.search}`,
            method: 'POST',
            agent: false,
            lookup: guarded,
            headers: {
              'content-type': 'application/json',
              'content-length': data.length,
              'user-agent': 'cubhouse-guardian-notify',
            },
          },
          (res) => {
            // A redirect is a failure: it is never followed.
            const status = res.statusCode || 0;
            res.resume();
            finish(status >= 200 && status < 300 ? { ok: true, status } : { ok: false, status, reason: `http_${status}` });
          }
        );
        req.on('error', (err) => {
          finish({ ok: false, reason: err && err.code === 'BLOCKED_ADDRESS' ? 'blocked_address' : 'network_error' });
        });
        req.end(data);
      } catch {
        return finish({ ok: false, reason: 'network_error' });
      }
      return undefined;
    });
  };
}

module.exports = {
  KINDS,
  parseChannelUrl,
  maskUrl,
  buildPayload,
  buildRequest,
  isBlockedAddress,
  guardedLookup,
  createSender,
};
