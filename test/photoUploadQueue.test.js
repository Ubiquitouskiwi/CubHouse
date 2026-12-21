'use strict';

/*
 * The auto-queue, the duplicate check and the report, run in Node with a fake
 * clock. (There is no browser harness in this repo, so mount() itself, the
 * part that touches the page, is covered by hand and by the server tests of the
 * markup it reads.)
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const upload = require('../public/photo-upload');

const tick = async () => {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
};

function clock() {
  let t = 1_000_000;
  const timers = [];
  return {
    now: () => t,
    later(fn, ms) {
      timers.push({ id: timers.length + 1, at: t + ms, fn, dead: false });
      return timers.length;
    },
    unlater(id) {
      const hit = timers.find((x) => x.id === id);
      if (hit) {
        hit.dead = true;
      }
    },
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        const next = timers.filter((x) => !x.dead && x.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) {
          break;
        }
        next.dead = true;
        t = Math.max(t, next.at);
        next.fn();
        await tick();
      }
      t = end;
      await tick();
    },
  };
}

// Answers each call from a script, in order; records what was sent.
function scripted(results, sent) {
  let n = 0;
  return function send(item, onProgress) {
    const answer = results[n] || { ok: true, photo: { id: `p${n}` } };
    n += 1;
    sent.push(item.name);
    return {
      promise: new Promise((resolve) => setImmediate(() => {
        onProgress(item.size, item.size);
        resolve(answer);
      })),
      abort() {},
    };
  };
}

const file = (name, size = 1000, type = 'image/jpeg') => ({ name, size, type, lastModified: 0 });

function makeQueue(results, extra = {}) {
  const c = clock();
  const sent = [];
  const q = upload.createQueue({
    send: scripted(results, sent),
    maxBytes: 15e6,
    concurrency: 1,
    now: c.now,
    later: c.later,
    unlater: c.unlater,
    ...extra,
  });
  return { q, c, sent };
}

// -- Rate limit: wait, never drop ------------------------------------------------

test('a 429 puts the photo back in line and it starts after Retry-After, not before', async () => {
  const { q, c, sent } = makeQueue([{ ok: false, code: 'rate_limited', retryAfter: 10 }, { ok: true, photo: { id: '1' } }]);
  q.add([file('a.jpg')]);
  q.start();
  await tick();
  assert.deepEqual(sent, ['a.jpg']);
  assert.equal(q.counts().failed, 0, 'a wait is not a failure');
  assert.equal(q.counts().queued, 1);
  assert.ok(q.waitSeconds() >= 10 && q.waitSeconds() <= 11, `waits ${q.waitSeconds()}s`);
  assert.equal(upload.stateText(q.items()[0], 'parent', q.waitSeconds()).startsWith('Waiting, starts in about'), true);

  await c.advance(5000);
  assert.equal(sent.length, 1, 'not yet');
  await c.advance(6000);
  assert.equal(sent.length, 2);
  assert.equal(q.counts().done, 1);
  assert.equal(q.isRunning(), false);
});

test('a 429 holds every waiting photo, and none are lost while they wait', async () => {
  const { q, c, sent } = makeQueue([{ ok: false, code: 'rate_limited', retryAfter: 4 }]);
  q.add(Array.from({ length: 5 }, (_, i) => file(`p${i}.jpg`, 1000 + i)));
  q.start();
  await tick();
  assert.equal(q.counts().queued, 5);
  await c.advance(2000);
  assert.equal(sent.length, 1);
  await c.advance(30000);
  assert.equal(q.counts().done, 5);
  assert.equal(q.counts().failed + q.counts().cancelled + q.counts().skipped, 0);
});

test('"busy" backs off further each time, up to a ceiling', async () => {
  assert.equal(upload.retryDelayMs({ code: 'busy', retryAfter: 2 }, 1), 2000);
  assert.equal(upload.retryDelayMs({ code: 'busy', retryAfter: 2 }, 2), 4000);
  assert.equal(upload.retryDelayMs({ code: 'busy', retryAfter: 2 }, 9), 30000);
  assert.equal(upload.retryDelayMs({ code: 'rate_limited', retryAfter: 7 }, 1), 7250);
  // A 429 with no Retry-After still backs off instead of hammering.
  assert.equal(upload.retryDelayMs({ code: 'rate_limited' }, 3), 8000);
});

test('when the allowance is used up the queue waits for the window, then re-reads it', async () => {
  const reads = [];
  const c = clock();
  const sent = [];
  const q = upload.createQueue({
    send: scripted([], sent),
    maxBytes: 15e6,
    concurrency: 3,
    now: c.now,
    later: c.later,
    unlater: c.unlater,
    refresh: () => {
      reads.push(c.now());
      return Promise.resolve({ remaining: 5, resetTime: null });
    },
  });
  q.setAllowance({ remaining: 2, resetTime: new Date(c.now() + 30000).toISOString() });
  q.add(Array.from({ length: 4 }, (_, i) => file(`p${i}.jpg`, 1000 + i)));
  q.start();
  await tick();
  assert.equal(sent.length, 2, 'only what the allowance covers starts');
  assert.equal(q.counts().queued, 2);
  assert.ok(q.waitSeconds() > 0);
  await c.advance(29000);
  assert.equal(sent.length, 2);
  await c.advance(2000);
  assert.equal(reads.length, 1, 'asks the server again once the window has moved');
  assert.equal(sent.length, 4);
  assert.equal(q.counts().done, 4);
});

test('a duplicate answer from the server is "already on the site", not an error, and gives the room back', async () => {
  const { q } = makeQueue([{ ok: true, duplicate: true, photo: null }]);
  q.setAllowance({ remaining: 3, resetTime: null });
  q.add([file('a.jpg')]);
  q.start();
  await tick();
  const [item] = q.items();
  assert.equal(item.state, 'already');
  assert.equal(item.retryable, false);
  assert.equal(q.counts().failed, 0);
  assert.equal(upload.messageFor('already_uploaded'), 'Already on the site, so it was skipped.');
});

test('a network failure is still a failure with Retry; a sign-out still holds the rest', async () => {
  const { q } = makeQueue([{ ok: false, code: 'signed_out' }]);
  q.add([file('a.jpg'), file('b.jpg', 2000)]);
  q.start();
  await tick();
  assert.equal(q.counts().failed, 2);
  assert.ok(q.items().every((it) => it.retryable));
  assert.equal(q.retryFailed(), true);
});

// -- Hash and "already on the site" ---------------------------------------------

test('sha256Hex matches the standard test vector and degrades to null without Web Crypto', async () => {
  const blob = new Blob(['abc']);
  assert.equal(await upload.sha256Hex(blob),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(await upload.sha256Hex(blob, {}), null);
  assert.equal(await upload.sha256Hex({}, globalThis.crypto), null);
});

function hashed(map) {
  return (f) => Promise.resolve(map[f.name] === undefined ? null : map[f.name]);
}

test('new photos are checked first: known ones become "already", the rest wait, and the summary says so', async () => {
  const asked = [];
  let prepared = null;
  const { q, sent } = makeQueue([], {
    hash: hashed({ 'a.jpg': 'h1', 'b.jpg': 'h2', 'c.jpg': 'h3' }),
    check: (list) => {
      asked.push(list);
      return Promise.resolve(['h2']);
    },
    onPrepared: (r) => { prepared = r; },
  });
  q.add([file('a.jpg'), file('b.jpg', 2000), file('c.jpg', 3000)]);
  assert.equal(q.counts().checking, 3);
  assert.equal(q.start(), false, 'nothing to start until the check is done');
  await tick();
  assert.deepEqual(asked, [['h1', 'h2', 'h3']]);
  assert.deepEqual(prepared, { total: 3, already: 1, same: 0, fresh: 2, checked: true });
  assert.equal(upload.precheckText(prepared), '1 of these is already on the site and will be skipped, 2 are new.');
  assert.equal(q.counts().already, 1);
  q.start();
  await tick();
  await tick();
  assert.deepEqual(sent.sort(), ['a.jpg', 'c.jpg'], 'only the new ones are sent');
});

test('the same content picked under two names is skipped once, and the check list is deduplicated', async () => {
  const asked = [];
  let prepared = null;
  const { q } = makeQueue([], {
    hash: hashed({ 'a.jpg': 'same', 'copy of a.jpg': 'same', 'b.jpg': 'other' }),
    check: (list) => {
      asked.push(list);
      return Promise.resolve([]);
    },
    onPrepared: (r) => { prepared = r; },
  });
  q.add([file('a.jpg'), file('copy of a.jpg', 1001), file('b.jpg', 1002)]);
  await tick();
  assert.deepEqual(asked, [['same', 'other']]);
  assert.equal(prepared.same, 1);
  assert.equal(prepared.fresh, 2);
  assert.equal(q.counts().skipped, 1);
});

test('the check is sent in chunks no bigger than the server accepts', async () => {
  const sizes = [];
  const map = {};
  const files = Array.from({ length: 7 }, (_, i) => {
    map[`p${i}.jpg`] = `h${i}`;
    return file(`p${i}.jpg`, 1000 + i);
  });
  const { q } = makeQueue([], {
    hash: hashed(map),
    checkMax: 3,
    check: (list) => {
      sizes.push(list.length);
      return Promise.resolve([]);
    },
  });
  q.add(files);
  await tick();
  await tick();
  assert.deepEqual(sizes, [3, 3, 1]);
  assert.equal(q.counts().queued, 7);
});

test('if the check fails or there is no Web Crypto, photos still queue and the server decides', async () => {
  let prepared = null;
  const failing = makeQueue([], {
    hash: hashed({ 'a.jpg': 'h1' }),
    check: () => Promise.reject(new Error('down')),
    onPrepared: (r) => { prepared = r; },
  });
  failing.q.add([file('a.jpg')]);
  await tick();
  assert.equal(failing.q.counts().queued, 1);
  assert.equal(prepared.checked, false);
  assert.match(upload.precheckText(prepared), /could not check/);

  const noCrypto = makeQueue([], { hash: hashed({}), check: () => Promise.reject(new Error('never asked')) });
  noCrypto.q.add([file('a.jpg')]);
  await tick();
  assert.equal(noCrypto.q.counts().queued, 1);
});

test('a cancelled photo is not hashed or checked, and a later batch is compared with earlier ones', async () => {
  const asked = [];
  let prepared = null;
  const { q } = makeQueue([], {
    hash: hashed({ 'a.jpg': 'h1', 'b.jpg': 'h1', 'c.jpg': 'h3' }),
    check: (list) => {
      asked.push(list);
      return Promise.resolve([]);
    },
    onPrepared: (r) => { prepared = r; },
  });
  q.add([file('a.jpg')]);
  await tick();
  q.add([file('b.jpg', 2000), file('c.jpg', 3000)]);
  const c = q.items().find((it) => it.name === 'c.jpg');
  q.cancel(c.id);
  await tick();
  assert.equal(prepared.same, 1, 'b.jpg has the same content as the earlier a.jpg');
  assert.deepEqual(asked.at(-1), ['h1']);
  assert.equal(q.counts().cancelled, 1);
});

test('hasPending is true while photos are checking, waiting, or uploading, and false once everything has settled', async () => {
  const { q } = makeQueue([], { hash: hashed({ 'a.jpg': 'h1' }), check: () => Promise.resolve([]) });
  assert.equal(q.hasPending(), false);
  q.add([file('a.jpg')]);
  assert.equal(q.hasPending(), true, 'still checking');
  await tick();
  assert.equal(q.hasPending(), true, 'picked but not started: leaving would lose it');
  q.start();
  await tick();
  await tick();
  assert.equal(q.hasPending(), false);
});

// -- Report and wording --------------------------------------------------------------

test('buildReport groups by outcome, keeps order, and leaves out empty groups', () => {
  const items = [
    { name: 'a', state: 'done' },
    { name: 'b', state: 'already' },
    { name: 'c', state: 'failed' },
    { name: 'd', state: 'skipped' },
    { name: 'e', state: 'queued' },
    { name: 'f', state: 'cancelled' },
    { name: 'g', state: 'done' },
  ];
  const report = upload.buildReport(items);
  assert.deepEqual(report.map((g) => g.key), ['done', 'already', 'waiting', 'failed']);
  assert.deepEqual(report[0].items.map((i) => i.name), ['a', 'g']);
  assert.deepEqual(report[1].items.map((i) => i.name), ['b', 'd']);
  assert.deepEqual(report[2].items.map((i) => i.name), ['e', 'f']);
  assert.deepEqual(upload.buildReport([{ name: 'a', state: 'done' }]).map((g) => g.key), ['done']);
  assert.deepEqual(upload.buildReport([]), []);
});

test('summarize mentions photos that were already on the site', () => {
  const c = { done: 2, failed: 0, cancelled: 0, skipped: 0, already: 3, awaitingGuardian: 0, rejected: 0 };
  const s = upload.summarize(c, 'parent');
  assert.ok(s.lines.some((l) => /3 photos were already on the site and skipped/.test(l)));
  assert.equal(s.tone, 'success');
});

test('state words: Checking, Waiting with a countdown, Starting, Uploading n%, Already on the site', () => {
  const t = (state, extra = {}, wait = 0) => upload.stateText({ state, size: 1000, loaded: 0, ...extra }, 'parent', wait);
  assert.equal(t('checking'), 'Checking');
  assert.equal(t('queued'), 'Waiting');
  assert.equal(t('queued', {}, 20), 'Waiting, starts in about 20 seconds');
  assert.equal(t('queued', {}, 1), 'Waiting, starts in about 1 second');
  assert.equal(t('uploading'), 'Starting');
  assert.equal(t('uploading', { loaded: 500 }), 'Uploading 50%');
  assert.equal(t('already'), 'Already on the site');
});

test('overall text adds the countdown while photos are held back', () => {
  const c = { done: 1, failed: 0, rejected: 0, uploading: 0, processing: 0, queued: 4 };
  assert.equal(upload.overallText(c, { percent: 10, eta: NaN }, 12),
    'Uploading: 1 of 5 finished, 10%, the next photo starts in about 12 seconds');
});

test('interpretResponse reads Retry-After from the body or the header, and a duplicate answer', () => {
  assert.deepEqual(upload.interpretResponse(429, { ok: false, error: { code: 'busy', message: 'm', retryAfter: 2 } }),
    { ok: false, code: 'busy', serverMessage: 'm', retryAfter: 2 });
  assert.equal(upload.interpretResponse(429, null, false, '15').retryAfter, 15);
  assert.equal(upload.interpretResponse(429, null).code, 'rate_limited');
  const dup = upload.interpretResponse(200, { ok: true, duplicate: true, photo: null, message: 'x' });
  assert.equal(dup.ok, true);
  assert.equal(dup.duplicate, true);
  assert.equal(upload.interpretResponse(201, { ok: true, photo: { id: '1' } }).duplicate, false);
});

test('limits are explained in plain words, and a zero allowance says photos will wait, not that picking is off', () => {
  const now = Date.parse('2026-01-01T12:00:00Z');
  const reset = new Date(now + 3 * 60 * 1000).toISOString();
  assert.equal(upload.limitsText({ rate: 60, windowSeconds: 600, concurrency: 3 }),
    'Photos upload 3 at a time, up to 60 in any 10 minutes. Pick as many as you like: larger selections queue ' +
    'automatically and nothing is left out.');
  assert.equal(upload.allowanceText({ remaining: 5, limit: 60, resetTime: null }, now),
    'You can add 5 photos right now. Any beyond that wait in line and start on their own.');
  assert.match(upload.allowanceText({ remaining: 0, limit: 60, resetTime: reset }, now),
    /wait in line and start on their own, the next one in about 3 minutes\.$/);
  assert.match(upload.allowanceText({ remaining: 0, limit: 60, resetTime: null }, now), /start on their own shortly\.$/);
});

test('after a closed page, the reminder names the photos that never went up', () => {
  assert.match(upload.strandedText(['a.jpg', 'b.jpg']), /^2 photos were still waiting .*\(a\.jpg, b\.jpg\)\. .*pick them again/);
  const many = upload.strandedText(Array.from({ length: 12 }, (_, i) => `p${i}.jpg`));
  assert.match(many, /and 4 more/);
});
