'use strict';

const { formatInZone } = require('../timeZone');
const { renderEmail, escapeHtml, oneLine } = require('./emailLayout');

/**
 * The invite email: an HTML message plus a plain-text alternative, drawn by
 * the shared layout (src/services/emailLayout.js) with a code box and a join
 * button.
 *
 * Content is deliberately minimal: the app name, the inviting guardian's
 * display name, the code, a join link and the expiry. No photos, no child's
 * name, no other family details.
 */

/**
 * "Fri, Nov 13, 2026, 4:46 PM EST" in the family's time zone (src/timeZone.js),
 * plus a rough "about 3 days". An email cannot know the reader's own zone, so
 * the zone is always named.
 */
function describeExpiry(expiresAt, now = Date.now(), timeZone = 'UTC') {
  const at = Date.parse(expiresAt || '');
  if (!Number.isFinite(at)) {
    return null;
  }
  const when = formatInZone(at, timeZone);
  const hours = Math.max(1, Math.round((at - now) / 3600000));
  const rough = hours >= 48 ? `about ${Math.round(hours / 24)} days` : `about ${hours} hour${hours === 1 ? '' : 's'}`;
  return { when, rough };
}

/**
 * Join link. The code rides in the URL FRAGMENT, which browsers never send to
 * the server, so it stays out of access logs and Referer headers. The
 * register page copies it into the form (prefill only; validation unchanged).
 */
function joinLink(origin, code) {
  return `${String(origin).replace(/\/+$/, '')}/register#code=${encodeURIComponent(code)}`;
}

function buildInviteEmail({ appName, origin, code, inviterName, firstName, expiresAt, timeZone = 'UTC', now = Date.now() }) {
  const app = oneLine(appName, 60) || 'Cubhouse';
  const inviter = oneLine(inviterName, 80) || 'A guardian';
  const name = oneLine(firstName, 60);
  const link = joinLink(origin, code);
  const registerUrl = `${String(origin).replace(/\/+$/, '')}/register`;
  const expiry = describeExpiry(expiresAt, now, timeZone);
  const subject = `You're invited to join ${app}`;

  const greeting = name ? `Hi ${name},` : 'Hi there,';
  const expiryLine = expiry ? `The code works once and expires in ${expiry.rough} (${expiry.when}).` : 'The code works once.';
  const ignoreLine = "If you weren't expecting this, you can ignore it. Nothing happens unless the code is used.";

  const { html, text } = renderEmail({
    appName: app,
    subject,
    text: `${greeting}\n\n${inviter} has invited you to join ${app}, a private family photo space.`,
    codeBox: { label: 'Your invite code', code },
    button: { label: `Join ${app}`, url: link },
    after:
      `The button fills in the code for you. Or open ${registerUrl} and enter it.\n\n` +
      `${expiryLine}\n\n${ignoreLine}`,
    footerNote: `Sent by ${app} on behalf of ${inviter}.`,
  });

  return { subject, text, html, link };
}

module.exports = { buildInviteEmail, joinLink, describeExpiry, escapeHtml };
