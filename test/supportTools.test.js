'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../src/config');
const totp = require('../src/security/totp');
const { deriveKey, sealText } = require('../src/security/secretBox');
const { createNotifier } = require('../src/notify');
const tools = require('../src/services/devTools');
const { startApp, seedFamily, seedUser, PASSWORD } = require('./helpers');

const OP_EMAIL = 'support@test.com';

async function signInOperator(env) {
  const op = await seedUser(env.store, { email: OP_EMAIL, role: 'operator', displayName: 'Site Dev' });
  const secret = totp.generateSecret();
  await env.store.updateUser(op.id, {
    mfaEnabled: true,
    mfaSecretSealed: sealText(deriveKey(config.encryptionKey), secret, `mfa:${op.id}`),
    mfaLastCounter: -1,
  });
  const c = env.client();
  await c.post('/login', { email: OP_EMAIL, password: PASSWORD });
  const step2 = await c.post('/login/mfa', { code: totp.generate(secret) });
  assert.equal(step2.location, '/home');
  c.authed = true;
  return c;
}

async function setup(t, options) {
  const env = await startApp(options);
  t.after(env.close);
  const people = await seedFamily(env);
  const o = await signInOperator(env);
  return { env, o, ...people };
}

const auditOf = async (env, type) => (await env.store.listSecurityAuditEvents()).filter((e) => e.type === type);

test('authz: anonymous is sent to sign in; parent, member and dev get 403 on every tools route', async (t) => {
  const { env } = await setup(t);
  await seedUser(env.store, { email: 'dev@test.com', role: 'dev', displayName: 'Dev' });
  const anon = env.client();
  assert.equal((await anon.get('/support/tools')).location, '/login');
  assert.equal((await anon.post('/support/tools/email/test', {})).location, '/login');

  for (const email of ['parent@test.com', 'member@test.com', 'dev@test.com']) {
    const c = env.client();
    await c.login(email);
    assert.equal((await c.get('/support/tools')).status, 403, `${email} read the tools`);
    for (const path of ['/support/tools/email/test', '/support/tools/email/verify', '/support/tools/checks']) {
      assert.equal((await c.post(path, { recipient: 'x@example.org' })).status, 403, `${email} posted ${path}`);
    }
  }
  assert.equal(env.notifier.sent.length, 0, 'no mail may be sent by a non-operator');
});

test('POST without a CSRF token is refused', async (t) => {
  const { o, env } = await setup(t);
  const res = await o.post('/support/tools/email/test', {}, { csrf: false });
  assert.equal(res.status, 403);
  assert.equal(env.notifier.sent.length, 0);
});

test('test email goes to the operator by default, fixed text, masked audit event', async (t) => {
  const { env, o } = await setup(t);
  const page = await o.get('/support/tools');
  assert.equal(page.status, 200);
  const res = await o.post('/support/tools/email/test', { recipient: '' });
  assert.equal(res.status, 200);
  assert.match(res.body, /OK\./);
  assert.equal(env.notifier.sent.length, 1);
  assert.equal(env.notifier.sent[0].to, OP_EMAIL);
  assert.equal(env.notifier.sent[0].subject, tools.TEST_EMAIL.subject);
  assert.ok(env.notifier.sent[0].text.includes(tools.TEST_EMAIL.text));
  assert.match(env.notifier.sent[0].html, /<table/);
  assert.ok(!res.body.includes(OP_EMAIL), 'the full address is not echoed');
  const [ev] = await auditOf(env, 'support.test_email');
  assert.equal(ev.details.recipient, 's\u2022\u2022\u2022@test.com');
  assert.equal(ev.details.ok, true);
  assert.ok(!JSON.stringify(ev).includes(OP_EMAIL));
});

test('test email: one outside address is allowed; accounts, lists and junk are refused', async (t) => {
  const { env, o } = await setup(t);
  const ok = await o.post('/support/tools/email/test', { recipient: 'Friend@Outside.example' });
  assert.equal(ok.status, 200);
  assert.equal(env.notifier.sent[0].to, 'friend@outside.example');

  // Each request counts toward the 5-per-15-minutes limit, so only two here;
  // the address shapes are covered by parseSingleAddress below.
  for (const bad of ['PARENT@test.com', 'a@b.example, c@d.example']) {
    const res = await o.post('/support/tools/email/test', { recipient: bad });
    assert.equal(res.status, 400, `accepted ${JSON.stringify(bad)}`);
  }
  assert.equal(env.notifier.sent.length, 1, 'only the one valid outside address was mailed');
});

test('test email is limited to 5 per 15 minutes', async (t) => {
  const { env, o } = await setup(t);
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await o.post('/support/tools/email/test', {})).status, 200);
  }
  assert.equal((await o.post('/support/tools/email/test', {})).status, 429);
  assert.equal(env.notifier.sent.length, 5);
});

test('a failing send shows a masked reason and is audited as failed', async (t) => {
  const notifier = createNotifier({ transport: 'memory' });
  notifier.sendEmail = async () => {
    throw new Error('550 <friend@outside.example>: rejected by smtp://user:hunter2@mail.example:2587');
  };
  const { env, o } = await setup(t, { notifier });
  const res = await o.post('/support/tools/email/test', { recipient: 'friend@outside.example' });
  assert.equal(res.status, 502);
  assert.match(res.body, /Failed\./);
  assert.match(res.body, /\[address\]/);
  assert.ok(!res.body.includes('friend@outside.example'));
  assert.ok(!res.body.includes('hunter2'));
  const [ev] = await auditOf(env, 'support.test_email');
  assert.equal(ev.details.ok, false);
});

test('email not configured: nothing is sent and the page says so', async (t) => {
  const notifier = createNotifier({ transport: 'console' });
  const { o } = await setup(t, { notifier });
  const res = await o.post('/support/tools/email/test', {});
  assert.equal(res.status, 400);
  assert.match(res.body, /not set up/);
});

test('SMTP status: host, port, scheme and hints shown; credentials never shown; verify failure displayed', async (t) => {
  const saved = { ...config.notifications };
  t.after(() => Object.assign(config.notifications, saved));
  config.notifications.transport = 'smtp';
  config.notifications.smtpUrl = 'smtps://apikey:hunter2secret@smtp.example.com:2587';
  config.notifications.from = 'Cubhouse <no-reply@localhost>';
  const notifier = createNotifier({
    transport: 'smtp',
    createTransport: () => ({
      verify: async () => {
        throw new Error('connect ETIMEDOUT for ops@example.com');
      },
      sendMail: async () => {},
    }),
  });
  const { o } = await setup(t, { notifier });

  const page = await o.get('/support/tools');
  assert.equal(page.status, 200);
  for (const want of ['smtp.example.com', '2587', 'smtps', 'implicit TLS', 'on &#34;localhost&#34;', 'domain: localhost', 'sent through smtp.example.com']) {
    assert.ok(page.body.includes(want) || new RegExp(want).test(page.body), `missing ${want}`);
  }
  assert.match(page.body, /use smtp:\/\/ \(STARTTLS\)/);
  assert.ok(!page.body.includes('hunter2secret'));
  assert.ok(!page.body.includes('apikey'));

  const res = await o.post('/support/tools/email/verify', {});
  assert.equal(res.status, 200);
  assert.match(res.body, /State: failing/);
  assert.ok(!res.body.includes('ops@example.com'));
  assert.ok(!res.body.includes('hunter2secret'));
  assert.equal(notifier.status().email, 'failing');
});

test('checks: database and media pass; config names are listed without values', async (t) => {
  const { o } = await setup(t);
  const res = await o.post('/support/tools/checks', {});
  assert.equal(res.status, 200);
  assert.match(res.body, /Database:<\/strong> OK/);
  assert.match(res.body, /Media storage \(\w+\):<\/strong>\s*OK/);
  assert.match(res.body, /SESSION_SECRET/);
  assert.ok(!res.body.includes(config.encryptionKey || '\u0000never'));
});

test('parseSmtpUrl never returns credentials; smtpHints cover the common mistakes', () => {
  const p = tools.parseSmtpUrl('smtp://user:pw@smtp.example.com:2587');
  assert.deepEqual(p, { set: true, valid: true, scheme: 'smtp', host: 'smtp.example.com', port: 2587, hasAuth: true });
  assert.ok(!JSON.stringify(p).includes('pw'));
  assert.deepEqual(tools.parseSmtpUrl(''), { set: false });
  assert.equal(tools.parseSmtpUrl('::nope').valid, false);
  const from = 'A <a@example.com>';
  const h = (smtp) => tools.smtpHints({ smtp, from, transport: 'smtp' }).join(' | ');
  assert.match(h(tools.parseSmtpUrl('smtps://u:p@h.example:587')), /use smtp:\/\//);
  assert.match(h(tools.parseSmtpUrl('smtp://u:p@h.example:465')), /use smtps:\/\//);
  assert.match(h(tools.parseSmtpUrl('smtp://u:p@h.example:465')), /DigitalOcean/);
  assert.doesNotMatch(h(tools.parseSmtpUrl('smtp://u:p@h.example:2587')), /DigitalOcean|STARTTLS|implicit/);
});

test('parseSingleAddress accepts one plain address only', () => {
  assert.equal(tools.parseSingleAddress(' A@B.example '), 'a@b.example');
  for (const bad of ['', 'x', 'a@b', 'a@b.example, c@d.example', 'a@b.example;c@d.example', '<a@b.example>',
    'A <a@b.example>', 'a@b.example\nBcc: c@d.example', 'a b@c.example', `${'a'.repeat(250)}@b.example`]) {
    assert.equal(tools.parseSingleAddress(bad), null, JSON.stringify(bad));
  }
});

test('email previews: operator-only, GET, fixed samples, framed with their own narrow policy', async (t) => {
  const { env, o } = await setup(t);
  const page = await o.get('/support/tools');
  assert.equal(page.status, 200);
  assert.match(page.body, /Email previews/);
  assert.match(page.body, /<iframe sandbox=""[^>]*src="\/support\/tools\/email-preview\/invite\/light"/);
  assert.match(page.body, /email-preview\/invite\/dark/);
  assert.doesNotMatch(page.body, /srcdoc|allow-scripts|allow-same-origin/);

  const frame = await o.get('/support/tools/email-preview/invite/dark');
  assert.equal(frame.status, 200);
  assert.match(frame.body, /@media all \{/);
  assert.match(frame.body, /SAMPLE-AAAA-BBBB-CCCC/);
  const csp = frame.headers['content-security-policy'];
  assert.match(csp, /default-src 'none'/);
  assert.doesNotMatch(csp, /script-src|allow-/);
  assert.match(csp, /frame-ancestors 'self'/);
  assert.equal(frame.headers['x-frame-options'], 'SAMEORIGIN');

  assert.equal((await o.get('/support/tools/email-preview/nope/light')).status, 404);
  assert.equal((await o.get('/support/tools/email-preview/invite/purple')).status, 404);
  assert.equal(env.notifier.sent.length, 0, 'previews send nothing');
});

test('email previews: anonymous and non-operators are refused', async (t) => {
  const { env } = await setup(t);
  assert.equal((await env.client().get('/support/tools/email-preview/invite/light')).location, '/login');
  const c = env.client();
  await c.login('parent@test.com');
  assert.equal((await c.get('/support/tools/email-preview/invite/light')).status, 403);
});
