'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { createNotifier } = require('../src/notify');
const { startApp, seedFamily } = require('./helpers');
const {
  parseChannelUrl,
  buildPayload,
  buildRequest,
  isBlockedAddress,
  guardedLookup,
  createSender,
  maskUrl,
} = require('../src/services/notifyChannels');

// Made-up addresses with the right shape. No real network is ever used.
const DISCORD = 'https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz_ABCD-1234';
// Built in pieces so secret scanners do not mistake this made-up address for a real one.
const SLACK = ['https://hooks.slack', '.com/services/T0AAAAAAA/B0BBBBBBB/', 'abcdefghijklmnopqrstuvwx'].join('');
const TEAMS = 'https://prod-12.westus.logic.azure.com/workflows/0a1b2c3d4e5f/triggers/manual/paths/invoke?api-version=2016-06-01&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=SECRETSIGNATURE123';
const GCHAT = 'https://chat.googleapis.com/v1/spaces/AAAA1234/messages?key=KEYKEYKEYKEY&token=TOKENTOKENTOKEN';
const NTFY = 'https://ntfy.sh/family-alerts-x7k2';
const SLACK_HOST = new URL(SLACK).hostname;

/** Hostnames of every http(s) URL found in some text, parsed rather than substring-matched. */
const hostsIn = (text) => (String(text).match(/https?:\/\/[^\s"'\\<>]+/g) || []).map((u) => new URL(u).hostname);

// --- URL validation ------------------------------------------------------

test('parseChannelUrl accepts each provider address and nothing else', () => {
  for (const [kind, url] of [['discord', DISCORD], ['slack', SLACK], ['teams', TEAMS], ['gchat', GCHAT], ['ntfy', NTFY]]) {
    assert.equal(parseChannelUrl(kind, url).ok, true, kind);
  }
  assert.equal(parseChannelUrl('discord', DISCORD.replace('discord.com', 'discordapp.com')).ok, true);
  assert.equal(parseChannelUrl('ntfy', 'https://ntfy.example.org/alerts_1').ok, true, 'self-hosted ntfy host');
  assert.equal(
    parseChannelUrl('teams', TEAMS.replace('prod-12.westus.logic.azure.com', 'x.environment.api.powerplatform.com').replace('/workflows/', '/powerautomate/automations/direct/workflows/')).ok,
    true
  );
});

test('parseChannelUrl rejects wrong hosts, http, IP literals, tricks and the wrong provider', () => {
  const bad = [
    ['discord', DISCORD.replace('https:', 'http:')],
    ['discord', DISCORD.replace('discord.com', 'evil.example.com')],
    ['discord', DISCORD.replace('discord.com', 'discord.com.evil.example')],
    ['discord', 'https://discord.com@evil.example/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz'],
    ['discord', 'https://user:pw@discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz'],
    ['discord', 'https://discord.com:8443/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz'],
    ['discord', `${DISCORD}?wait=true`],
    ['discord', `${DISCORD}#x`],
    ['discord', 'https://discord.com/api/channels/1'],
    ['slack', 'https://hooks.slack.com.evil.example/services/T0AAAAAAA/B0BBBBBBB/abcdefghijklmnopqrstuvwx'],
    ['slack', 'https://hooks.slack.com/other/T0AAAAAAA/B0BBBBBBB/abcdefghijklmnopqrstuvwx'],
    ['slack', SLACK.replace('hooks.slack.com', 'slack.com')],
    ['teams', 'https://evil.example/workflows/0a1b2c3d4e5f/triggers/manual/paths/invoke?sig=SECRETSIGNATURE123'],
    ['teams', 'https://evillogic.azure.com/workflows/0a1b2c3d4e5f/triggers/manual/paths/invoke?sig=SECRETSIGNATURE123'],
    ['teams', TEAMS.replace(/&sig=.*/, '')],
    ['teams', 'https://contoso.webhook.office.com/webhookb2/abc/IncomingWebhook/def/ghi'],
    ['gchat', GCHAT.replace('chat.googleapis.com', 'googleapis.com')],
    ['gchat', GCHAT.replace('&token=TOKENTOKENTOKEN', '')],
    ['ntfy', 'http://ntfy.sh/topic'],
    ['ntfy', 'https://127.0.0.1/topic'],
    ['ntfy', 'https://[::1]/topic'],
    ['ntfy', 'https://2130706433/topic'],
    ['ntfy', 'https://localhost/topic'],
    ['ntfy', 'https://ntfy.sh/a/b'],
    ['ntfy', 'https://ntfy.sh/'],
    ['ntfy', 'https://ntfy.sh/topic?auth=x'],
    ['carrier-pigeon', NTFY],
    ['slack', ''],
    ['slack', 'not a url'],
    ['slack', `${SLACK}\n${SLACK}`],
    ['slack', 'x'.repeat(700)],
  ];
  for (const [kind, url] of bad) {
    assert.equal(parseChannelUrl(kind, url).ok, false, `${kind} ${url.slice(0, 60)}`);
  }
  assert.equal(parseChannelUrl('slack', DISCORD).ok, false, 'a Discord address is not a Slack one');
  assert.match(parseChannelUrl('teams', 'https://contoso.webhook.office.com/webhookb2/abc').error, /retired/);
});

test('maskUrl shows host and the last four characters only', () => {
  const m = maskUrl(SLACK);
  assert.equal(m, 'hooks.slack.com/\u2026uvwx');
  assert.ok(!m.includes('T0AAAAAAA'));
});

test('maskUrl hides the suffix when it would reveal a short secret', () => {
  assert.equal(maskUrl('https://ntfy.sh/test'), 'ntfy.sh/\u2026');
  assert.equal(maskUrl(NTFY), 'ntfy.sh/\u2026x7k2');
});

// --- Address guard (SSRF) ------------------------------------------------

test('isBlockedAddress blocks private, loopback, link-local, metadata and mapped addresses', () => {
  for (const a of [
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1',
    '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fd00::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:10.0.0.1', 'not-an-ip',
  ]) {
    assert.equal(isBlockedAddress(a), true, a);
  }
  for (const a of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
    assert.equal(isBlockedAddress(a), false, a);
  }
});

function stubDns(addresses) {
  return (host, opts, cb) => cb(null, addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
}

test('guardedLookup refuses a name that resolves to a private address, even among public ones', async () => {
  const run = (addresses, options = {}) =>
    new Promise((resolve) => guardedLookup(stubDns(addresses))('hooks.example.org', options, (err, a, f) => resolve({ err, a, f })));
  assert.equal((await run(['10.0.0.5'])).err.code, 'BLOCKED_ADDRESS');
  assert.equal((await run(['93.184.216.34', '127.0.0.1'])).err.code, 'BLOCKED_ADDRESS');
  assert.equal((await run([])).err.code, 'BLOCKED_ADDRESS');
  const ok = await run(['93.184.216.34']);
  assert.equal(ok.err, null);
  assert.equal(ok.a, '93.184.216.34');
  const all = await run(['93.184.216.34'], { all: true });
  assert.deepEqual(all.a, [{ address: '93.184.216.34', family: 4 }]);
});

test('createSender: a private DNS answer is never connected to; redirects and slow servers fail', async () => {
  const blocked = createSender({ lookup: stubDns(['10.0.0.9']), request: https.request });
  assert.deepEqual(await blocked({ url: SLACK, body: {} }), { ok: false, reason: 'blocked_address' });
  assert.deepEqual(await createSender()({ url: 'http://hooks.slack.com/x', body: {} }), { ok: false, reason: 'not_https' });

  const withStatus = (statusCode) =>
    createSender({
      request: (opts, cb) => {
        assert.equal(opts.port, 443);
        assert.equal(opts.method, 'POST');
        assert.equal(typeof opts.lookup, 'function');
        return Object.assign(new EventEmitter(), {
          destroy() {},
          end() {
            setImmediate(() => cb({ statusCode, resume() {} }));
          },
        });
      },
    });
  assert.equal((await withStatus(204)({ url: SLACK, body: {} })).ok, true);
  assert.deepEqual(await withStatus(302)({ url: SLACK, body: {} }), { ok: false, status: 302, reason: 'http_302' });

  const hang = createSender({
    timeoutMs: 20,
    request: () => Object.assign(new EventEmitter(), { destroy() {}, end() {} }),
  });
  assert.deepEqual(await hang({ url: SLACK, body: {} }), { ok: false, reason: 'timeout' });
});

// --- Payloads ------------------------------------------------------------

const NASTY = {
  title: 'Alex asked: @everyone <@123> <!channel> *bold*',
  text: 'Hello @here <@&99> <users/all> [click](https://evil.example) _x_ `code` & more',
  url: 'https://family.example.org/admin',
};

test('payloads never carry a working mention or markup from the text', () => {
  const discord = buildPayload('discord', NASTY);
  assert.deepEqual(discord.allowed_mentions, { parse: [] });
  assert.ok(!discord.content.includes('@everyone') && !discord.content.includes('@here'));
  assert.ok(!discord.content.includes('<@') && !discord.content.includes('[click]'));
  assert.ok(discord.content.includes('Review: <https://family.example.org/admin>'));

  const slack = buildPayload('slack', NASTY);
  assert.equal(slack.mrkdwn, false);
  assert.ok(!slack.text.includes('<!channel>') && !slack.text.includes('<@') && !slack.text.includes('@here'));
  assert.ok(slack.text.includes('&amp; more') && slack.text.includes('&lt;'));

  const gchat = buildPayload('gchat', NASTY);
  assert.ok(!gchat.text.includes('<users/all>') && !gchat.text.includes('@here') && !gchat.text.includes('*'));

  const teams = JSON.stringify(buildPayload('teams', NASTY));
  assert.ok(!teams.includes('<@') && !teams.includes('[click]'));
  assert.ok(teams.includes('Action.OpenUrl'));

  const ntfy = buildRequest('ntfy', NTFY, NASTY);
  assert.equal(ntfy.url, 'https://ntfy.sh/');
  assert.equal(ntfy.body.topic, 'family-alerts-x7k2');
  assert.equal(ntfy.body.click, 'https://family.example.org/admin');
});

test('a non-web link is dropped and long text is cut', () => {
  const p = buildPayload('slack', { title: 't', text: 'x'.repeat(5000), url: 'javascript:alert(1)' });
  assert.ok(!p.text.includes('javascript'));
  assert.ok(p.text.length < 1200);
});

// --- App behaviour -------------------------------------------------------

function makeSender(responder = () => ({ ok: true, status: 200 })) {
  const calls = [];
  const send = async (req) => {
    calls.push(req);
    return responder(req, calls.length);
  };
  send.calls = calls;
  return send;
}

async function boot(t, responder) {
  const sender = makeSender(responder);
  const notifier = createNotifier({ transport: 'memory', channelSender: sender, channelOptions: { sleep: async () => {} } });
  const env = await startApp({ notifier });
  t.after(env.close);
  const people = await seedFamily(env, { twoGuardians: true });
  const a = env.client();
  const b = env.client();
  await a.login('parent@test.com');
  await b.login('parent2@test.com');
  return { env, sender, notifier, a, b, ...people };
}

const addChannel = (c, kind, url, label = '') => c.post('/settings/notifications/channels', { kind, url, label });

function userDoc(env, id) {
  return env.store.findUserById(id);
}

test('guardian adds a channel: sealed at rest, masked on the page, no secret in audit or email', async (t) => {
  const { env, a, parent, notifier } = await boot(t);
  const res = await addChannel(a, 'slack', SLACK, 'Family chat');
  assert.equal(res.status, 302);
  const doc = await userDoc(env, parent.id);
  const stored = JSON.stringify(doc.notifyChannels);
  assert.ok(!stored.includes('/services/') && !stored.includes('abcdefghijklmnopqrstuvwx'), 'sealed, not plain');
  const page = (await a.get('/settings/notifications')).body;
  assert.ok(page.includes('hooks.slack.com/\u2026uvwx'));
  assert.ok(page.includes('Family chat'));
  assert.ok(page.includes('Email (parent@test.com)'), 'own address shown');
  assert.ok(!page.includes('abcdefghijklmnopqrstuvwx') && !page.includes('T0AAAAAAA'));
  const audit = JSON.stringify(await env.store.listSecurityAuditEvents());
  assert.ok(audit.includes('notify.channel_added'));
  assert.ok(!audit.includes('abcdefghijklmnopqrstuvwx') && !hostsIn(audit).includes(SLACK_HOST) && !audit.includes('uvwx'));
  // The guardian is told by email that a channel was added, without the address.
  const mail = notifier.sent.find((m) => /channel was added/.test(m.subject));
  assert.ok(mail && mail.to === 'parent@test.com' && !mail.text.includes('abcdefghijklmnopqrstuvwx'));
});

test('a bad address is refused with a message and stores nothing', async (t) => {
  const { env, a, parent } = await boot(t);
  await addChannel(a, 'slack', 'https://evil.example/hook');
  assert.match((await a.get('/settings/notifications')).body, /not a Slack incoming webhook/);
  assert.equal(((await userDoc(env, parent.id)).notifyChannels || { channels: [] }).channels.length, 0);
});

test('the other guardian cannot see, test, change or remove my channel; members and visitors cannot reach the page', async (t) => {
  const { env, sender, a, b, parent } = await boot(t);
  await addChannel(a, 'discord', DISCORD, 'Mine');
  const id = (await userDoc(env, parent.id)).notifyChannels.channels[0].id;

  const theirs = (await b.get('/settings/notifications')).body;
  assert.ok(!theirs.includes('Mine') && !theirs.includes('discord.com/api') && !theirs.includes(id));

  await b.post(`/settings/notifications/channels/${id}/test`);
  assert.equal(sender.calls.length, 0, 'no message sent through another guardian\'s channel');
  await b.post(`/settings/notifications/channels/${id}/delete`);
  assert.equal((await userDoc(env, parent.id)).notifyChannels.channels.length, 1);

  // Saving their own grid never touches mine.
  await b.post('/settings/notifications/events', { email_approval: 'on', [`ch_${id}_approval`]: 'on' });
  assert.equal((await userDoc(env, parent.id)).notifyChannels.channels[0].events.activity, false);

  const m = env.client();
  await m.login('member@test.com');
  assert.equal((await m.get('/settings/notifications')).status, 403);
  await m.post('/settings/notifications/channels', { kind: 'ntfy', url: NTFY });
  assert.equal((await env.store.findUserByEmail('member@test.com')).notifyChannels, undefined);
  assert.equal((await env.client().get('/settings/notifications')).status, 404);
});

test('every change needs the CSRF token', async (t) => {
  const { env, a, parent } = await boot(t);
  await a.get('/settings/notifications');
  const res = await a.post('/settings/notifications/channels', { kind: 'ntfy', url: NTFY }, { csrf: false });
  assert.equal(res.status, 403);
  assert.equal((await userDoc(env, parent.id)).notifyChannels, undefined);
});

test('stale sign-in confirmation blocks adding a channel (hijacked session)', async (t) => {
  const { env, a, parent } = await boot(t);
  const config = require('../src/config');
  const keep = config.parentAuth.stepUpTtlMs;
  config.parentAuth.stepUpTtlMs = -1;
  t.after(() => {
    config.parentAuth.stepUpTtlMs = keep;
  });
  const res = await addChannel(a, 'ntfy', NTFY);
  assert.equal(res.location, '/reauth');
  assert.equal((await userDoc(env, parent.id)).notifyChannels, undefined);
});

test('Send test posts to my channel once, records the result, and is rate limited', async (t) => {
  const { env, sender, a, parent } = await boot(t);
  await addChannel(a, 'ntfy', NTFY);
  const id = (await userDoc(env, parent.id)).notifyChannels.channels[0].id;
  await a.post(`/settings/notifications/channels/${id}/test`);
  assert.equal(sender.calls.length, 1);
  assert.equal(sender.calls[0].url, 'https://ntfy.sh/');
  assert.equal(sender.calls[0].body.topic, 'family-alerts-x7k2');
  const doc = await userDoc(env, parent.id);
  assert.equal(doc.notifyStatus[id].lastStatus, 'ok');
  assert.equal(doc.notifyChannels.channels[0].lastStatus, undefined, 'status is kept apart from settings');
  for (let i = 0; i < 6; i += 1) {
    await a.post(`/settings/notifications/channels/${id}/test`);
  }
  assert.equal(sender.calls.length, 5, 'five tests per ten minutes');
  const audit = JSON.stringify(await env.store.listSecurityAuditEvents());
  assert.ok(audit.includes('notify.channel_tested') && !audit.includes('family-alerts-x7k2'));
});

test('a pending approval alerts the OTHER guardian only, by their chosen channels', async (t) => {
  const { notifier, sender, a, b } = await boot(t);
  await addChannel(a, 'slack', SLACK);
  await addChannel(b, 'discord', DISCORD);
  notifier.sent.length = 0;

  await a.post('/admin/access-codes', { note: 'for Grandpa' });
  await notifier.idle();

  assert.equal(sender.calls.length, 1);
  assert.equal(sender.calls[0].url, DISCORD, 'only Sam\'s Discord');
  assert.match(sender.calls[0].body.content, /needs your approval/);
  assert.match(sender.calls[0].body.content, /Review: </);
  assert.deepEqual(sender.calls.map((c) => new URL(c.url).hostname), [new URL(DISCORD).hostname]);
  assert.ok(!hostsIn(JSON.stringify(sender.calls)).includes(SLACK_HOST));
  const to = notifier.sent.map((m) => m.to);
  assert.deepEqual(to, ['parent2@test.com'], 'email (default on) goes to the other guardian only');
});

test('decisions go back to the guardian who asked', async (t) => {
  const { env, notifier, sender, a, b, parent } = await boot(t);
  await addChannel(a, 'slack', SLACK);
  await a.post('/admin/access-codes', { note: 'for Grandpa' });
  await notifier.idle();
  sender.calls.length = 0;
  const [req] = await env.store.listGovernanceRequests({ status: 'pending' });
  await b.post(`/admin/governance/${req.id}/approve`);
  await notifier.idle();
  assert.equal(sender.calls.length, 1);
  assert.equal(sender.calls[0].url, SLACK);
  assert.match(sender.calls[0].body.text, /Your request was approved/);
  assert.ok(notifier.sent.some((m) => m.to === 'parent@test.com' && /Your request was approved/.test(m.subject)));
  assert.ok(parent.id);
});

test('email is the fallback for "needs my approval" when every chosen channel fails', async (t) => {
  const { env, notifier, sender, a, b, parent2 } = await boot(t, () => ({ ok: false, status: 500, reason: 'http_500' }));
  await addChannel(b, 'discord', DISCORD);
  const id = (await userDoc(env, parent2.id)).notifyChannels.channels[0].id;
  // Sam turns email off for approvals and keeps the channel on.
  await b.post('/settings/notifications/events', { [`ch_${id}_approval`]: 'on' });
  notifier.sent.length = 0;
  sender.calls.length = 0;

  await a.post('/admin/access-codes', { note: 'for Grandpa' });
  await notifier.idle();

  assert.ok(sender.calls.length >= 1);
  assert.deepEqual(notifier.sent.map((m) => m.to), ['parent2@test.com'], 'fallback email');
  const doc = await userDoc(env, parent2.id);
  assert.equal(doc.notifyStatus[id].lastStatus, 'failed');
  assert.ok(!JSON.stringify(doc.notifyStatus).includes('abcdefghijklmnopqrstuvwxyz_ABCD'));
});

test('a failed status write does not stop the approval fallback email', async (t) => {
  const { env, notifier, a, b, parent2 } = await boot(t, () => ({ ok: false, status: 400, reason: 'http_400' }));
  await addChannel(b, 'discord', DISCORD);
  const id = (await userDoc(env, parent2.id)).notifyChannels.channels[0].id;
  await b.post('/settings/notifications/events', { [`ch_${id}_approval`]: 'on' });
  notifier.sent.length = 0;
  // The Postgres suite shares one store object across tests, so always put the real method back.
  const original = env.store.updateUser;
  t.after(() => {
    env.store.updateUser = original;
  });
  const update = original.bind(env.store);
  env.store.updateUser = async (uid, changes) => {
    if (changes.notifyStatus) {
      throw new Error('database down');
    }
    return update(uid, changes);
  };
  await a.post('/admin/access-codes', { note: 'for Grandpa' });
  await notifier.idle();
  assert.deepEqual(notifier.sent.map((m) => m.to), ['parent2@test.com']);
});

test('recording a delivery result never restores a removed channel or undoes a setting', async (t) => {
  const { env, notifier, b, parent2 } = await boot(t);
  await addChannel(b, 'discord', DISCORD);
  const before = await userDoc(env, parent2.id);
  const id = before.notifyChannels.channels[0].id;
  // A delivery started, then the guardian removed the channel before it finished.
  await b.post(`/settings/notifications/channels/${id}/delete`);
  await notifier.channels.testChannel(env.store, before, id, { title: 't', text: 'x' });
  const after = await userDoc(env, parent2.id);
  assert.equal(after.notifyChannels.channels.length, 0);
  assert.deepEqual(after.notifyStatus || {}, {});
});

test('no fallback email when the channel delivered; none for other events', async (t) => {
  const { env, notifier, a, b, parent2 } = await boot(t);
  await addChannel(b, 'discord', DISCORD);
  const id = (await userDoc(env, parent2.id)).notifyChannels.channels[0].id;
  await b.post('/settings/notifications/events', { [`ch_${id}_approval`]: 'on', [`ch_${id}_security`]: 'on' });
  notifier.sent.length = 0;
  await a.post('/admin/access-codes', { note: 'for Grandpa' });
  await notifier.idle();
  assert.equal(notifier.sent.length, 0, 'delivered to the channel, email was off');
});

test('client errors are not retried; server errors are, a bounded number of times', async (t) => {
  let status = 404;
  const { env, notifier, sender, a, parent } = await boot(t, () => ({ ok: false, status, reason: `http_${status}` }));
  await addChannel(a, 'ntfy', NTFY);
  const alert = () => notifier.notifyGuardians(env.store, { subject: 's', text: 't', onlyUserId: parent.id });
  await alert();
  await notifier.idle();
  assert.equal(sender.calls.length, 1, '404 is final');
  sender.calls.length = 0;
  status = 503;
  await alert();
  await notifier.idle();
  assert.equal(sender.calls.length, 3, '503 is tried three times, then dropped');
});

test('a guardian\'s export never contains channel secrets', async (t) => {
  const { a } = await boot(t);
  await addChannel(a, 'slack', SLACK);
  await a.refreshToken();
  const res = await a.post('/settings/export');
  assert.equal(res.status, 200);
  const raw = res.buffer.toString('latin1');
  assert.ok(!raw.includes('notifyChannels') && !hostsIn(raw).includes(SLACK_HOST) && !raw.includes('/services/T0AAAAAAA'));
});
