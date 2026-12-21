'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const tools = require('../src/services/devTools');

test('parseFrom flags unparsable, localhost and dotless domains, accepts a real one', () => {
  assert.deepEqual(tools.parseFrom('Cubhouse <no-reply@localhost>'), { domain: 'localhost', problem: 'local' });
  assert.deepEqual(tools.parseFrom('a@intranet'), { domain: 'intranet', problem: 'local' });
  assert.equal(tools.parseFrom('Cubhouse').problem, 'unparsable');
  assert.equal(tools.parseFrom('').problem, 'unparsable');
  assert.equal(tools.parseFrom('<>').problem, 'unparsable');
  assert.deepEqual(tools.parseFrom('Cubhouse <No-Reply@Mail.Example.com>'), { domain: 'mail.example.com', problem: null });
});

test('hints: From problems, and Resend needs a verified From domain', () => {
  const resend = tools.parseSmtpUrl('smtp://resend:key@smtp.resend.com:2587');
  const hints = (from, smtp = resend) => tools.smtpHints({ smtp, from, transport: 'smtp' }).join(' | ');
  assert.match(hints('Cubhouse <no-reply@localhost>'), /on "localhost"/);
  assert.match(hints('Cubhouse <no-reply@localhost>'), /verified in Resend \(now: localhost\)/);
  assert.match(hints('not an address'), /not a valid address/);
  assert.match(hints('A <a@example.com>'), /verified in Resend \(now: example\.com\)/);
  assert.doesNotMatch(hints('A <a@example.com>', tools.parseSmtpUrl('smtp://u:p@mail.example:2587')), /Resend|NOTIFY_FROM/);
  assert.ok(!hints('A <a@example.com>').includes('key'));
});

test('describeSendError adds the SMTP reply, masks addresses, hides URLs and caps at 200', () => {
  const err = Object.assign(new Error('Message failed'), {
    responseCode: 550,
    response: '550 The sender <no-reply@localhost> domain is not verified for bob@example.com\r\nsecond line',
  });
  const text = tools.describeSendError(err);
  assert.match(text, /server said: 550 550 The sender <\[address\]> domain is not verified for \[address\]/);
  assert.ok(!text.includes('localhost'));
  assert.ok(!text.includes('bob@'));
  assert.ok(!text.includes('second line'));
  assert.ok(!tools.describeSendError(new Error('x smtp://u:secret@h:1 y')).includes('secret'));
  assert.equal(tools.describeSendError(new Error('z'.repeat(500))).length, 200);
  // A message that already carries the reply is not repeated.
  const dup = Object.assign(new Error('550 domain not verified'), { response: '550 domain not verified' });
  assert.equal(tools.describeSendError(dup), '550 domain not verified');
});
