'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { startApp, seedFamily, addPhoto, rawRequest } = require('./helpers');

async function setup(t) {
  const env = await startApp();
  t.after(env.close);
  await seedFamily(env);
  const member = env.client();
  await member.login('member@test.com');
  const parent = env.client();
  await parent.login('parent@test.com');
  const locked = await addPhoto(env, { audienceType: 'everyone', downloadable: false });
  const open = await addPhoto(env, { audienceType: 'everyone', downloadable: true });
  return { env, member, parent, locked, open };
}

// A tag for one specific photo's thumb or display image, and its container.
function around(body, photo, variant) {
  const i = body.indexOf(`/media/${photo.id}/${variant}`);
  assert.ok(i > 0, `markup references ${variant} of ${photo.id}`);
  return body.slice(Math.max(0, i - 400), i + 300);
}

test('photo page: a member without download gets a protected, still-labelled image', async (t) => {
  const { member, locked } = await setup(t);
  const page = await member.get(`/photos/${locked.id}`);
  assert.match(page.body, /data-protect-photo/);
  const chunk = around(page.body, locked, 'display');
  assert.match(chunk, /draggable="false"/);
  assert.match(chunk, /alt="[^"]*"/);
  assert.doesNotMatch(page.body, />Download<\/a>/);
});

test('photo page: a downloadable photo stays normal and keeps the traced Download link', async (t) => {
  const { member, open } = await setup(t);
  const page = await member.get(`/photos/${open.id}`);
  assert.doesNotMatch(page.body, /data-protect-photo/);
  assert.match(page.body, new RegExp(`href="/photos/${open.id}/download"`));
});

test('photo page: parents are never protected', async (t) => {
  const { parent, locked } = await setup(t);
  const page = await parent.get(`/photos/${locked.id}`);
  assert.doesNotMatch(page.body, /data-protect-photo/);
});

test('gallery: only the downloads-off tile is marked', async (t) => {
  const { member, locked, open } = await setup(t);
  const page = await member.get('/photos');
  assert.match(around(page.body, locked, 'display'), /data-protect-photo/);
  assert.doesNotMatch(around(page.body, open, 'display'), /data-protect-photo/);
});

test('home feed: marks downloads-off photos for a member, none for a parent', async (t) => {
  const { member, parent } = await setup(t);
  assert.match((await member.get('/home')).body, /feed-card"[^>]*>\s*<span class="photo-protect-wrap" data-protect-photo/);
  assert.doesNotMatch((await parent.get('/home')).body, /data-protect-photo/);
});

test('every page loads photo-protect.js from the site itself, with no inline script added', async (t) => {
  const { env, member } = await setup(t);
  const page = await member.get('/photos');
  assert.match(page.body, /<script src="\/photo-protect\.js\?v=[^"]+" defer><\/script>/);
  assert.match(page.body, /<script src="\/lightbox\.js\?v=[^"]+"><\/script>/);
  const csp = page.headers['content-security-policy'];
  assert.doesNotMatch(csp, /unsafe-inline/);
  const js = await rawRequest(env.base, '/photo-protect.js');
  assert.equal(js.status, 200);
});

test('image variants keep their authorization: full and unknown variants are 404 for a member', async (t) => {
  const { env, member, locked, open } = await setup(t);
  for (const p of [locked, open]) {
    assert.equal((await member.get(`/media/${p.id}/display`)).status, 200);
    assert.equal((await member.get(`/media/${p.id}/full`)).status, 404);
    assert.equal((await member.get(`/media/${p.id}/original`)).status, 404);
  }
  const anon = await rawRequest(env.base, `/media/${locked.id}/display`);
  assert.equal(anon.status, 302);
});

// -- client script, run against a minimal fake DOM ---------------------------

function loadClient() {
  const listeners = {};
  const document = { addEventListener: (type, fn) => (listeners[type] = fn) };
  const sandbox = { window: undefined, document, module: { exports: {} } };
  sandbox.window = sandbox;
  const src = fs.readFileSync(path.join(__dirname, '../public/photo-protect.js'), 'utf8');
  vm.runInNewContext(src, sandbox);
  return listeners;
}

function node(protectedAncestor) {
  return { closest: (sel) => (sel === '[data-protect-photo]' && protectedAncestor ? {} : null) };
}

test('client: context menu and drag are blocked inside a protected container only', () => {
  const listeners = loadClient();
  for (const type of ['contextmenu', 'dragstart']) {
    let prevented = 0;
    listeners[type]({ target: node(true), preventDefault: () => (prevented += 1) });
    assert.equal(prevented, 1, `${type} blocked on a protected photo`);
    listeners[type]({ target: node(false), preventDefault: () => (prevented += 1) });
    assert.equal(prevented, 1, `${type} untouched elsewhere (text, links, inputs)`);
  }
});
