'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../src/config');
const { renderEmail } = require('../src/services/emailLayout');
const { buildNoticeEmail, createNotifier, sendBrandedEmail } = require('../src/notify');
const { previewEmails, forceScheme } = require('../src/services/emailPreviews');
const { buildAlert, sendAlert } = require('../scripts/send-alert');

/** The markers every branded email carries, whoever sent it. */
function assertBranded(html, text, label) {
  assert.match(html, /^<!DOCTYPE html>/, label);
  assert.match(html, /name="color-scheme" content="light dark"/, label);
  assert.match(html, /prefers-color-scheme: dark/, label);
  assert.match(html, /width="560"[^>]*max-width:560px/, label);
  assert.match(html, /class="ch-badge"/, label);
  assert.match(html, /<div style="display:none;[^"]*">[^<]+<\/div>/, `${label}: preheader`);
  // Nothing is fetched when the email opens, and nothing runs.
  assert.doesNotMatch(html, /<img|<link|@import|url\(|src=|background=|<script/i, label);
  assert.ok(text && !/<(table|p|a|td|div)\b/i.test(text), `${label}: text part is plain`);
}

test('layout: subject and text are all a caller needs', () => {
  const { html, text } = renderEmail({ subject: 'Hello there', text: 'First line.\nSecond line.\n\nNew paragraph.' });
  assertBranded(html, text, 'minimal');
  assert.match(html, /<h1[^>]*>Hello there<\/h1>/);
  assert.match(html, />First line\.<br>Second line\.<\/p>/);
  assert.match(html, />New paragraph\.<\/p>/);
  assert.match(html, /display:none[^>]*>First line\.</, 'preheader is the first line');
  assert.match(html, /Sent by Cubhouse\./);
  assert.doesNotMatch(html, /class="ch-codebox"|class="ch-btn"/);
  assert.equal(text, 'First line.\nSecond line.\n\nNew paragraph.\n\n- Cubhouse\n\nSent by Cubhouse.');
});

test('layout: bullets and bare links, the same in HTML and text', () => {
  const { html, text } = renderEmail({
    subject: 's',
    text: 'Things:\n- one\n- see https://x.example/a?b=1&c=2.\n\nDone.',
  });
  assert.match(html, /<p[^>]*>Things:<\/p>\s*<ul[^>]*><li[^>]*>one<\/li><li[^>]*>see <a class="ch-link" href="https:\/\/x\.example\/a\?b=1&amp;c=2"/);
  assert.match(html, /<\/a>\.<\/li><\/ul>/, 'trailing full stop stays outside the link');
  assert.ok(text.startsWith('Things:\n- one\n- see https://x.example/a?b=1&c=2.\n\nDone.'));
});

test('layout: the [App] prefix stays in the subject but not in the heading', () => {
  const { html } = renderEmail({ appName: 'Our Photos', subject: '[Our Photos] Something', text: 't' });
  assert.match(html, /<h1[^>]*>Something<\/h1>/);
});

test('layout: optional code box and button, and links must be http(s)', () => {
  const { html, text } = renderEmail({
    subject: 's',
    text: 't',
    codeBox: { label: 'Your code', code: 'ABCD-1234' },
    button: { label: 'Go', url: 'https://x.example/go#code=ABCD-1234' },
    after: 'Below the button.',
  });
  assert.match(html, /class="ch-code"[^>]*>ABCD-1234</);
  assert.match(html, /<a href="https:\/\/x\.example\/go#code=ABCD-1234"[^>]*>Go<\/a>/);
  assert.ok(text.includes('Your code:\n\n    ABCD-1234'));
  assert.ok(text.includes('Go: https://x.example/go#code=ABCD-1234\n\nBelow the button.'));
  assert.throws(() => renderEmail({ subject: 's', button: { label: 'x', url: 'javascript:alert(1)' } }), /http\(s\)/);
  assert.throws(() => renderEmail({ subject: 's', button: { label: 'x', url: 'https://a" onclick="x' } }), /http\(s\)/);
});

test('layout: every value is escaped, including a javascript: lookalike in the text', () => {
  const evil = '<script>alert(1)</script>"\'& javascript:alert(2)';
  const { html } = renderEmail({
    appName: evil,
    subject: evil,
    text: `${evil}\n- ${evil}`,
    codeBox: { label: evil, code: evil },
    after: evil,
    footerNote: evil,
  });
  assert.doesNotMatch(html, /<script|href="javascript/i);
  assert.ok(html.includes('&lt;script&gt;'));
});

test('invite: uses the layout and keeps its code, link and expiry', () => {
  const { buildInviteEmail } = require('../src/services/inviteEmail');
  const msg = buildInviteEmail({ appName: 'Cubhouse', origin: 'https://p.example.org', code: 'INV-1', inviterName: 'Pat' });
  assertBranded(msg.html, msg.text, 'invite');
  assert.match(msg.html, /class="ch-code"[^>]*>INV-1</);
  assert.match(msg.html, /class="ch-btn"/);
});

async function memoryNotices(fn) {
  const notifier = createNotifier({ transport: 'memory' });
  const store = {
    listUsers: async () => [
      { id: 1, role: 'parent', email: 'g@test.com' },
      { id: 2, role: 'member', email: 'm@test.com' },
    ],
  };
  await fn(notifier, store);
  return notifier.sent;
}

test('guardian notice: layout, admin button, [App] subject, text keeps the admin link', async () => {
  const sent = await memoryNotices((n, store) =>
    n.notifyGuardians(store, { subject: 'Something happened', text: 'Line one.\n\nLine two <b>.' })
  );
  assert.equal(sent.length, 1);
  assertBranded(sent[0].html, sent[0].text, 'guardian notice');
  assert.equal(sent[0].subject, `[${config.app.name}] Something happened`);
  assert.match(sent[0].html, /Open the admin page/);
  assert.match(sent[0].html, /Line two &lt;b&gt;\./);
  assert.ok(sent[0].text.includes(`${config.publicOrigin}/admin`));
});

test('user notice: layout and [App] subject, no admin button', async () => {
  const sent = await memoryNotices((n) =>
    n.notifyUser({ email: 'm@test.com' }, { subject: 'Your password was changed', text: 'It changed.' })
  );
  assertBranded(sent[0].html, sent[0].text, 'user notice');
  assert.equal(sent[0].subject, `[${config.app.name}] Your password was changed`);
  assert.doesNotMatch(sent[0].html, /class="ch-btn"/);
});

test('sendBrandedEmail and sendEmail: no plain-text-only message can leave', async () => {
  const sent = await memoryNotices(async (n) => {
    await sendBrandedEmail(n, { to: 'x@example.org', subject: 'Hi', text: 'Body.' });
    await n.sendEmail({ to: 'y@example.org', subject: 'Bare', text: 'Only text.' });
  });
  assert.equal(sent.length, 2);
  for (const m of sent) {
    assertBranded(m.html, m.text, m.subject);
  }
  assert.equal(sent[0].subject, 'Hi', 'no [App] prefix for direct sends');
});

test('a bad origin drops the admin button, not the notice', () => {
  const mail = buildNoticeEmail({ appName: 'A', origin: 'not a url', subject: 's', text: 't', adminLink: true });
  assert.doesNotMatch(mail.html, /class="ch-btn"/);
  assert.match(mail.text, /^t\n/);
});

test('operator alert: branded HTML and text, sent with both parts', async () => {
  const a = buildAlert('family-photos-backup.service', 'host1', 'Cubhouse');
  assert.equal(a.subject, '[Cubhouse] family-photos-backup.service failed on host1');
  assertBranded(a.html, a.text, 'alert');
  assert.match(a.html, /journalctl -u family-photos-backup\.service/);
  assert.match(a.text, /journalctl -u family-photos-backup\.service/);
  const mails = [];
  await sendAlert({
    unit: 'u.service',
    hostname: 'h',
    env: { SMTP_URL: 'smtp://x', ALERT_EMAIL: 'ops@example.org' },
    createTransport: () => ({ sendMail: async (m) => mails.push(m) }),
  });
  assert.equal(mails.length, 1);
  assertBranded(mails[0].html, mails[0].text, 'sent alert');
});

test('previews: fixed samples for every template, light and dark forced', () => {
  const all = previewEmails({ appName: 'Cubhouse' });
  assert.deepEqual(
    all.map((p) => p.id),
    [
      'invite',
      'guardian-notice',
      'member-notice',
      'support-member',
      'support-guardian',
      'test-email',
      'alert-backup',
      'alert-backup-check',
    ]
  );
  for (const p of all) {
    assertBranded(p.html, p.text, p.id);
    assert.ok(p.subject, p.id);
    assert.match(forceScheme(p.html, 'dark'), /@media all \{/);
    assert.match(forceScheme(p.html, 'light'), /@media not all \{/);
    assert.doesNotMatch(forceScheme(p.html, 'dark'), /prefers-color-scheme: dark\)/);
  }
});
