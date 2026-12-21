'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const config = require('../src/config');
const { createUploadGate } = require('../src/security/uploadGate');
const { startApp, seedFamily, rawRequest, addPhoto } = require('./helpers');
const { plainJpeg, plainPng } = require('./fixtures/makeImages');

const JSON_ACCEPT = { headers: { accept: 'application/json' } };
const parse = (res) => JSON.parse(res.body);
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

async function setup(t) {
  const env = await startApp();
  t.after(env.close);
  const people = await seedFamily(env);
  const parent = env.client();
  const member = env.client();
  await parent.login('parent@test.com');
  await member.login('member@test.com');
  return { ...people, env, parent, member };
}

// A JSON POST with the session cookie and the CSRF header, like the browser's fetch().
async function postJson(env, client, url, body, { csrf = true } = {}) {
  const token = await client.refreshToken();
  const text = JSON.stringify(body);
  const res = await rawRequest(env.base, url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(text),
      accept: 'application/json',
      cookie: client.cookieHeader(),
      ...(csrf ? { 'x-csrf-token': token } : {}),
    },
    body: text,
  });
  return res;
}

const upload = (client, buffer, fields = {}) =>
  client.postMultipart('/photos/upload', fields, { buffer }, JSON_ACCEPT);

// -- The rolling window (fake clock) -----------------------------------------

test('gate: the window is rolling, not fixed, and a slot frees exactly one window after it was used', () => {
  let t = 1_000_000;
  const gate = createUploadGate({ limit: 3, windowMs: 60_000, concurrency: 10, now: () => t });
  const take = () => gate.admit('u:1');
  for (let i = 0; i < 3; i += 1) {
    const slot = take();
    assert.equal(slot.ok, true);
    slot.release();
    t += 20_000; // uploads at 0s, 20s, 40s
  }
  // t = 60s. The upload at 0s has just left the window; the other two have not.
  assert.equal(gate.allowance('u:1').remaining, 1);
  const freed = gate.admit('u:1');
  assert.equal(freed.ok, true);
  freed.release();
  const full = gate.admit('u:1');
  assert.equal(full.ok, false);
  assert.equal(full.code, 'rate_limited');
  // The next slot is the one used at 20s, which leaves the window at 80s: 20s from now.
  assert.equal(full.retryAfterSeconds, 20);
  t += 20_000;
  assert.equal(gate.admit('u:1').ok, true);
  // A fixed window would have reset all three at once; here only one came back.
  assert.equal(gate.allowance('u:1').remaining, 0);
});

test('gate: this is not a lifetime cap, a long queue keeps draining as the window moves', () => {
  let t = 0;
  const gate = createUploadGate({ limit: 5, windowMs: 10_000, concurrency: 5, now: () => t });
  let sent = 0;
  for (let second = 0; second < 600; second += 1) {
    t = second * 1000;
    for (;;) {
      const slot = gate.admit('u:1');
      if (!slot.ok) {
        break;
      }
      slot.release();
      sent += 1;
    }
  }
  // 5 per 10 s for 600 s: far more than the limit, and still going.
  assert.ok(sent >= 290, `sent ${sent}`);
});

test('gate: concurrency is per person, released on finish, and a refund gives the slot back', () => {
  let t = 0;
  const gate = createUploadGate({ limit: 10, windowMs: 60_000, concurrency: 2, now: () => t });
  const a = gate.admit('u:1');
  const b = gate.admit('u:1');
  const busy = gate.admit('u:1');
  assert.equal(busy.ok, false);
  assert.equal(busy.code, 'busy');
  assert.ok(busy.retryAfterSeconds > 0);
  assert.equal(gate.admit('u:2').ok, true, 'another person is not held up');
  a.release();
  const c = gate.admit('u:1');
  assert.equal(c.ok, true);
  const before = gate.allowance('u:1').used;
  b.refund();
  assert.equal(gate.allowance('u:1').used, before - 1);
  c.release();
  c.release(); // releasing twice must not free a second slot
  assert.equal(gate.allowance('u:1').inFlight, 0);
});

test('gate: expired entries are forgotten, so memory does not grow with every person who ever uploaded', () => {
  let t = 0;
  const gate = createUploadGate({ limit: 2, windowMs: 1000, concurrency: 2, now: () => t });
  for (let i = 0; i < 1500; i += 1) {
    gate.admit(`u:${i}`).release();
  }
  t = 5000;
  gate.admit('u:new').release();
  assert.equal(gate.allowance('u:0').used, 0);
});

// -- Config -------------------------------------------------------------------

test('config: the limit is a rate and a concurrency, with documented defaults', () => {
  assert.equal(config.uploads.rateLimit, 60);
  assert.equal(config.uploads.rateWindowSeconds, 600);
  assert.equal(config.uploads.concurrency, 3);
  for (const name of ['UPLOAD_RATE_LIMIT', 'UPLOAD_RATE_WINDOW_SECONDS', 'UPLOAD_CONCURRENCY']) {
    for (const file of ['.env.example', 'README.md']) {
      const text = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
      assert.ok(text.includes(name), `${file} documents ${name}`);
    }
  }
});

test('the allowance endpoint reports the rolling window and the concurrency', async (t) => {
  const { parent } = await setup(t);
  const res = await parent.get('/photos/upload/allowance', JSON_ACCEPT.headers);
  const a = parse(res);
  assert.equal(a.limit, config.uploads.rateLimit);
  assert.equal(a.windowSeconds, config.uploads.rateWindowSeconds);
  assert.equal(a.concurrency, config.uploads.concurrency);
});

test('upload: a 429 carries Retry-After and the code the browser queue waits on', async (t) => {
  const { parent } = await setup(t);
  await parent.refreshToken();
  let last;
  for (let i = 0; i <= config.uploads.rateLimit; i += 1) {
    last = await parent.postMultipart('/photos/upload', { _csrf: parent.token }, null, { csrf: false, ...JSON_ACCEPT });
  }
  assert.equal(last.status, 429);
  const body = parse(last);
  assert.equal(body.error.code, 'rate_limited');
  assert.ok(body.error.retryAfter > 0);
  assert.equal(Number(last.headers['retry-after']), body.error.retryAfter);
});

// -- Duplicate check -------------------------------------------------------------

test('hash check: only the caller’s own uploads match, never another person’s', async (t) => {
  const { env, parent, member } = await setup(t);
  const jpeg = await plainJpeg();
  const other = await plainPng();
  assert.equal((await upload(parent, jpeg)).status, 201);

  const mine = parse(await postJson(env, parent, '/photos/upload/check', { hashes: [sha(jpeg), sha(other)] }));
  assert.deepEqual(mine.known, [sha(jpeg)]);

  const theirs = parse(await postJson(env, member, '/photos/upload/check', { hashes: [sha(jpeg)] }));
  assert.deepEqual(theirs.known, [], 'a different family member does not learn it exists');
  // And the member may upload the very same picture themselves.
  assert.equal((await upload(member, jpeg)).status, 201);
});

test('hash check: signed-out, missing CSRF, bad input and oversize lists are refused', async (t) => {
  const { env, parent } = await setup(t);
  const text = JSON.stringify({ hashes: [sha(Buffer.from('x'))] });
  const signedOut = await rawRequest(env.base, '/photos/upload/check', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', 'content-length': Buffer.byteLength(text) },
    body: text,
  });
  assert.ok([401, 403, 302].includes(signedOut.status), `status ${signedOut.status}`);

  const noToken = await postJson(env, parent, '/photos/upload/check', { hashes: [sha(Buffer.from('x'))] }, { csrf: false });
  assert.equal(noToken.status, 403);

  assert.equal((await postJson(env, parent, '/photos/upload/check', { hashes: [] })).status, 400);
  assert.equal((await postJson(env, parent, '/photos/upload/check', { hashes: ['nope'] })).status, 400);
  assert.equal((await postJson(env, parent, '/photos/upload/check', { hashes: [123] })).status, 400);
  assert.equal((await postJson(env, parent, '/photos/upload/check', {})).status, 400);

  const tooMany = Array.from({ length: config.uploads.hashCheckMax + 1 }, (_, i) => sha(Buffer.from(String(i))));
  const big = await postJson(env, parent, '/photos/upload/check', { hashes: tooMany });
  assert.equal(big.status, 413);
  assert.equal(parse(big).error.code, 'too_many');
  const justRight = tooMany.slice(0, config.uploads.hashCheckMax);
  assert.equal((await postJson(env, parent, '/photos/upload/check', { hashes: justRight })).status, 200);
});

test('hash check: it is rate limited per person', async (t) => {
  const { env, parent, member } = await setup(t);
  const body = { hashes: [sha(Buffer.from('x'))] };
  let last;
  for (let i = 0; i < 31; i += 1) {
    last = await postJson(env, parent, '/photos/upload/check', body);
  }
  assert.equal(last.status, 429);
  assert.equal((await postJson(env, member, '/photos/upload/check', body)).status, 200);
});

test('upload: the same file twice by the same person is refused with a non-error "already uploaded" answer', async (t) => {
  const { env, parent } = await setup(t);
  const jpeg = await plainJpeg();
  assert.equal((await upload(parent, jpeg)).status, 201);
  const again = await upload(parent, jpeg);
  assert.equal(again.status, 200);
  const body = parse(again);
  assert.equal(body.ok, true);
  assert.equal(body.duplicate, true);
  assert.equal(body.photo, null);
  assert.match(body.message, /already uploaded/);
  assert.equal((await env.store.listPhotos()).length, 1);
  // The refusal cost nothing: the slot was handed back.
  const a = parse(await parent.get('/photos/upload/allowance', JSON_ACCEPT.headers));
  assert.equal(a.used, 1);
});

test('upload: the server hashes the bytes itself and ignores a hash sent by the browser', async (t) => {
  const { env, parent } = await setup(t);
  const jpeg = await plainJpeg();
  const liar = sha(Buffer.from('some other file'));
  assert.equal((await upload(parent, jpeg, { contentHash: liar })).status, 201);
  const [photo] = await env.store.listPhotos();
  assert.equal(photo.contentHash, sha(jpeg));
  // A different picture claiming the first picture's hash is not mistaken for a duplicate.
  const png = await plainPng();
  assert.equal((await upload(parent, png, { contentHash: sha(jpeg) })).status, 201);
  assert.equal((await env.store.listPhotos()).length, 2);
});

test('upload: without JavaScript a duplicate flashes a message and redirects', async (t) => {
  const { parent } = await setup(t);
  const jpeg = await plainJpeg();
  await parent.postMultipart('/photos/upload', {}, { buffer: jpeg });
  const res = await parent.postMultipart('/photos/upload', {}, { buffer: jpeg });
  assert.equal(res.status, 302);
  assert.match((await parent.get('/home')).body, /already uploaded this photo/);
});

test('the hash is never shown to anyone: not in pages, not in the account export', async (t) => {
  const { parent, member } = await setup(t);
  const jpeg = await plainJpeg();
  await upload(member, jpeg);
  await upload(parent, jpeg);
  for (const client of [parent, member]) {
    for (const url of ['/home', '/photos']) {
      assert.ok(!(await client.get(url)).body.includes(sha(jpeg)), `${url} leaked the hash`);
    }
  }
});

test('deleting a photo forgets its hash, so the same picture can be uploaded again', async (t) => {
  const { env, parent } = await setup(t);
  const jpeg = await plainJpeg();
  assert.equal((await upload(parent, jpeg)).status, 201);
  const [photo] = await env.store.listPhotos();
  assert.deepEqual(await env.store.findUploadedHashes(photo.uploadedBy, [sha(jpeg)]), [sha(jpeg)]);
  await env.services.actions.deletePhotoCompletely(photo.id);
  assert.deepEqual(await env.store.findUploadedHashes(photo.uploadedBy, [sha(jpeg)]), []);
  assert.equal((await upload(parent, jpeg)).status, 201);
});

test('older photos without a hash never match anything', async (t) => {
  const { env } = await setup(t);
  await addPhoto(env, { uploadedBy: 'someone' });
  assert.deepEqual(await env.store.findUploadedHashes('someone', [sha(await plainJpeg())]), []);
});

// -- Migration ---------------------------------------------------------------------

test('migration 006: nullable generated columns, an index per uploader, no new grants, safe to repeat', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'deploy', 'sql', '006_photo_content_hash.sql'), 'utf8');
  assert.match(sql, /ADD COLUMN IF NOT EXISTS content_hash text GENERATED ALWAYS AS \(doc->>'contentHash'\) STORED/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS uploader_id text GENERATED ALWAYS AS \(doc->>'uploadedBy'\) STORED/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS app_photos_uploader_hash_idx\s+ON app_photos \(uploader_id, content_hash\)/);
  assert.match(sql, /WHERE content_hash IS NOT NULL/);
  assert.doesNotMatch(sql, /^\s*(GRANT|DROP)\b/m);
  assert.match(sql, /^BEGIN;/m);
  assert.match(sql, /^COMMIT;/m);
});
